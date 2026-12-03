// Build only the named Git object in a fresh directory. The evaluator never loads a product
// binary or bundle from the active checkout or from a release worktree.
import { spawnSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  lstatSync,
  renameSync,
  rmSync,
} from 'node:fs';
import path from 'node:path';
import { AGENT_HOST_EXTERNALS } from '../../apps/desktop/packaging/agent-host-layout.mjs';
import { coreBinaryName } from '../../apps/desktop/core-binary.mjs';
import { isMain, isRecord, readJsonFile, repoRoot } from '../lib/repo.mjs';
import { sha, fileHash } from './fixtures.mjs';
import { save } from './grade.mjs';

export const productCache = path.join(
  repoRoot,
  'tmp',
  'harness-products',
  'runtime-v2',
  process.platform + '-' + process.arch,
);
const hash = /^[a-f0-9]{40}$/;
/** @param {string} command @param {string[]} args @param {string} [cwd] */
function output(command, args, cwd = repoRoot) {
  const res = spawnSync(command, args, {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, GIT_NO_REPLACE_OBJECTS: '1' },
  });
  if (res.status !== 0) throw new Error('product-source-unavailable');
  return res.stdout.trim();
}
/** @param {string} commit */
export function sourceIdentity(commit) {
  if (
    !hash.test(commit) ||
    output('git', ['rev-parse', '--verify', commit + '^{commit}']) !== commit
  )
    throw new Error('invalid-product-commit');
  return {
    commit,
    tree: output('git', ['rev-parse', commit + '^{tree}']),
    npmLock: output('git', ['rev-parse', commit + ':package-lock.json']),
    cargoLock: output('git', ['rev-parse', commit + ':Cargo.lock']),
    recipe: 'git-archive-offline-npm-ci-locked-core-development-and-agent-host/2',
  };
}

/** Hash every loadable file including every split chunk, the loader and Pi's package metadata.
 * @param {string} root */
function runtimeIdentity(root) {
  /** @type {string[]} */
  const entries = [];
  /** @param {string} relative */
  function walk(relative) {
    const p = path.join(root, relative);
    const st = lstatSync(p);
    if (st.isFile()) entries.push(relative + ':' + fileHash(p));
    else if (st.isDirectory())
      for (const name of readdirSync(p).sort()) walk(relative + '/' + name);
    else throw new Error('unexpected-product-file');
  }
  walk('agent-host/dist/bundle');
  walk('target/piarc-core/development');
  return sha(entries.join('\n'));
}
/** @param {string} commit */
export function product(commit) {
  if (!hash.test(commit)) throw new Error('invalid-product-commit');
  const dir = path.join(productCache, commit);
  const root = path.join(dir, 'source');
  const receipt = readJsonFile(path.join(dir, 'build.json'));
  const source = sourceIdentity(commit);
  if (
    !isRecord(receipt) ||
    JSON.stringify(receipt.source) !== JSON.stringify(source) ||
    receipt.platform !== process.platform ||
    receipt.arch !== process.arch ||
    receipt.runtimeSha256 !== runtimeIdentity(root)
  )
    throw new Error('product-build-mismatch');
  return {
    source,
    runtimeSha256: receipt.runtimeSha256,
    nodeVersion: typeof receipt.node === 'string' ? receipt.node : null,
    rustVersion: typeof receipt.rust === 'string' ? receipt.rust : null,
    root,
    binary: path.join(
      root,
      'target',
      'piarc-core',
      'development',
      coreBinaryName(process.platform, process.arch),
    ),
    bundle: path.join(root, 'agent-host', 'dist', 'bundle'),
  };
}

/** @param {string} commit */
export function buildProduct(commit) {
  const source = sourceIdentity(commit);
  mkdirSync(productCache, { recursive: true });
  const dest = path.join(productCache, commit);
  if (existsSync(dest)) return product(commit);
  const scratch = mkdtempSync(path.join(productCache, 'build-'));
  const root = path.join(scratch, 'source');
  const archive = path.join(scratch, 'source.tar');
  mkdirSync(root);
  try {
    output('git', ['archive', '--format=tar', '--output', archive, commit]);
    output('tar', ['-xf', archive, '-C', root]);
    rmSync(archive);
    // npm bundled with the Node executable (including a Windows Node installation).
    const npmCli = [
      path.join(
        path.dirname(process.execPath),
        '..',
        'lib',
        'node_modules',
        'npm',
        'bin',
        'npm-cli.js',
      ),
      path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js'),
    ].find(existsSync);
    if (!npmCli) throw new Error('npm-cli-unavailable');
    const env = {
      ...process.env,
      CARGO_NET_OFFLINE: 'true',
      PIARC_GHOSTTY_VT_OFFLINE: '1',
      PIARC_GHOSTTY_VT_CACHE: path.join(repoRoot, '.tools', 'cache', 'ghostty-vt'),
      CARGO_TARGET_DIR: path.join(root, 'target'),
    };
    for (const args of [
      [npmCli, 'ci', '--offline', '--ignore-scripts', '--no-audit', '--no-fund'],
      ['scripts/dev/build-agent-host.mjs'],
      ['scripts/dev/build-core.mjs', '--flavor', 'development'],
    ]) {
      if (spawnSync(process.execPath, args, { cwd: root, env, stdio: 'inherit' }).status !== 0)
        throw new Error('isolated-build-failed');
    }
    const image = path.join(scratch, 'image');
    for (const location of ['agent-host/dist/bundle', 'target/piarc-core/development']) {
      const target = path.join(image, location);
      mkdirSync(path.dirname(target), { recursive: true });
      renameSync(path.join(root, location), target);
    }
    for (const name of AGENT_HOST_EXTERNALS) {
      const src = path.join(root, 'node_modules', name),
        dest = path.join(image, 'agent-host', 'dist', 'bundle', 'node_modules', name);
      cpSync(src, dest, { recursive: true, dereference: true });
    }
    const rust = output('rustc', ['--version'], root);
    rmSync(root, { recursive: true });
    renameSync(image, root);
    save(path.join(scratch, 'build.json'), {
      source,
      platform: process.platform,
      arch: process.arch,
      runtimeSha256: runtimeIdentity(root),
      node: process.version,
      rust,
    });
    renameSync(scratch, dest);
    return product(commit);
  } finally {
    if (existsSync(scratch)) rmSync(scratch, { recursive: true, force: true });
  }
}

if (isMain(import.meta.url)) {
  const commit = process.argv[2] ?? '';
  console.log(buildProduct(commit).runtimeSha256);
}
