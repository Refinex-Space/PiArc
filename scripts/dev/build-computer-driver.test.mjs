import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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
});
