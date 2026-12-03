import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

const here = path.dirname(fileURLToPath(import.meta.url));
const python = process.platform === 'win32' ? 'python' : 'python3';
const dirs = /** @type {string[]} */ ([]);

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** @param {string} cwd @param {string[]} args */
function git(cwd, args) {
  const result = spawnSync(
    'git',
    [
      '-c',
      'core.autocrlf=false',
      '-c',
      'user.name=t',
      '-c',
      'user.email=t@example.invalid',
      ...args,
    ],
    { cwd, encoding: 'utf8' },
  );
  if (result.status !== 0) throw new Error(result.stderr);
}

describe('pinned Cua Driver sources', () => {
  // Git for Windows installs core.autocrlf=true system-wide and defaults core.eol to native.
  // Either one rewrote the exported and patched tree to CRLF, so the pinned digest never matched.
  it('export and patch keep LF bytes under a CRLF-converting git configuration', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'piarc driver 源码-'));
    dirs.push(root);
    const repo = path.join(root, 'upstream');
    const out = path.join(root, 'out');
    git(root, ['init', '-q', repo]);
    writeFileSync(path.join(repo, 'a.rs'), 'one\ntwo\n');
    git(repo, ['add', 'a.rs']);
    git(repo, ['commit', '-q', '-m', 'fixture']);
    const patch = path.join(root, 'fix.patch');
    writeFileSync(
      patch,
      'diff --git a/a.rs b/a.rs\n--- a/a.rs\n+++ b/a.rs\n@@ -1,2 +1,2 @@\n one\n-two\n+three\n',
    );
    const hostile = path.join(root, 'crlf.gitconfig');
    writeFileSync(hostile, '[core]\n\tautocrlf = true\n\teol = crlf\n');
    const script = [
      'import importlib.util, sys',
      'from pathlib import Path',
      'sys.path.insert(0, sys.argv[1])',
      'spec = importlib.util.spec_from_file_location("driver", Path(sys.argv[1]) / "build-computer-driver.py")',
      'driver = importlib.util.module_from_spec(spec); spec.loader.exec_module(driver)',
      'out = Path(sys.argv[3]); out.mkdir()',
      'driver.export_tree(Path(sys.argv[2]), "HEAD", ["a.rs"], out)',
      'driver.apply_patch(out, Path(sys.argv[4]))',
    ].join('\n');
    const result = spawnSync(python, ['-I', '-c', script, here, repo, out, patch], {
      encoding: 'utf8',
      env: { ...process.env, GIT_CONFIG_SYSTEM: hostile, GIT_CONFIG_GLOBAL: hostile },
    });
    expect(result.stderr).toBe('');
    expect(result.status).toBe(0);
    expect(readFileSync(path.join(out, 'a.rs'), 'utf8')).toBe('one\nthree\n');
  });

  it('collects cross-target build dependencies and counts colored repeats once', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'piarc driver notices-'));
    dirs.push(root);
    const source = path.join(root, 'upstream');
    const workspace = path.join(source, 'libs', 'cua-driver', 'rust');
    const recipe = path.join(root, 'recipe');
    const out = path.join(root, 'out');
    const [target, targetOs] =
      process.platform === 'win32'
        ? ['aarch64-apple-darwin', 'macos']
        : ['aarch64-pc-windows-msvc', 'windows'];
    for (const { name, relative, dependencies } of [
      {
        name: 'cua-driver',
        relative: '',
        dependencies: [
          'branch = { path = "branch" }',
          'shared = { path = "shared" }',
          '[build-dependencies]',
          'builder = { path = "builder" }',
        ].join('\n'),
      },
      { name: 'branch', relative: 'branch', dependencies: 'shared = { path = "../shared" }' },
      { name: 'shared', relative: 'shared', dependencies: 'leaf = { path = "../leaf" }' },
      { name: 'leaf', relative: 'leaf', dependencies: '' },
      {
        name: 'builder',
        relative: 'builder',
        dependencies: `\n[target.'cfg(not(target_os = "${targetOs}"))'.dependencies]\nhost-only = { path = "../host-only" }`,
      },
      { name: 'host-only', relative: 'host-only', dependencies: '' },
    ]) {
      const crate = path.join(workspace, relative);
      mkdirSync(path.join(crate, 'src'), { recursive: true });
      writeFileSync(path.join(crate, 'src', 'lib.rs'), '');
      writeFileSync(
        path.join(crate, 'Cargo.toml'),
        `[package]\nname = "${name}"\nversion = "0.1.0"\nedition = "2024"\nlicense = "MIT"\n[dependencies]\n${dependencies}\n`,
      );
    }
    writeFileSync(path.join(workspace, 'build.rs'), 'fn main() {}\n');
    writeFileSync(path.join(source, 'LICENSE.md'), 'Fixture license');
    mkdirSync(path.join(recipe, 'licenses'), { recursive: true });
    writeFileSync(path.join(recipe, 'source.json'), '{"commit":"fixture"}');
    writeFileSync(path.join(recipe, 'licenses', 'sources.json'), '[]');
    mkdirSync(out);
    const manifest = path.join(workspace, 'Cargo.toml');
    const lock = spawnSync(
      'cargo',
      ['generate-lockfile', '--offline', '--manifest-path', manifest],
      {
        encoding: 'utf8',
      },
    );
    expect(lock.status, lock.stderr).toBe(0);
    const script = [
      'import re, subprocess, sys',
      'from pathlib import Path',
      'from unittest.mock import patch',
      'sys.path.insert(0, sys.argv[1])',
      'from computer_driver_notices import notices',
      'cargo = subprocess.check_output',
      'def registry_style(args, **options):',
      '    result = cargo(args, **options)',
      // Registry dependencies have no path between the version and the repeat marker.
      '    return re.sub(r"(?m)^(shared v0\\.1\\.0) \\([^\\n]*?\\)(?= |$)", r"\\1", result) if args[1] == "tree" else result',
      'with patch("computer_driver_notices.subprocess.check_output", registry_style):',
      '    notices(Path(sys.argv[2]), sys.argv[5], Path(sys.argv[3]), Path(sys.argv[4]))',
    ].join('\n');
    const result = spawnSync(python, ['-I', '-c', script, here, manifest, out, recipe, target], {
      encoding: 'utf8',
      env: { ...process.env, CARGO_TERM_COLOR: 'always' },
    });
    expect(result.status, result.stderr).toBe(0);
    const components = readFileSync(path.join(out, 'components.json'), 'utf8');
    expect(components.match(/"package": "shared@0\.1\.0"/gu)).toHaveLength(1);
    expect(components).toContain('"package": "leaf@0.1.0"');
    expect(components).toContain('"package": "host-only@0.1.0"');
  });
});
