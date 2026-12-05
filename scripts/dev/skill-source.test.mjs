// Reproduce GitHub skill resolution and staging without network access or user profiles.
import { createHash } from 'node:crypto';
import { mkdtemp, readdir, readFile, rm, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { run } from '../../skills/skill-installer/scripts/github.mjs';

const commit = 'f'.repeat(40);
const tree = 'a'.repeat(40);
const repo = 'example/collection';
const doc = Buffer.from('---\nname: review\ndescription: Review proposed edits.\n---\n');
const icon = Buffer.from([0, 0xff, 0x80, 0x25, 0xd8]);
const script = Buffer.from('process.exit(1);\n');
let cwd = '';

/** @param {string} name @param {Buffer} content @param {string} [mode] */
function blob(name, content, mode = '100644') {
  const id = createHash('sha1')
    .update(`blob ${String(content.length)}\0`)
    .update(content)
    .digest('hex');
  return { entry: { path: name, type: 'blob', mode, sha: id, size: content.length }, content };
}
const bundle = [
  blob('one/review/SKILL.md', doc),
  blob('one/review/assets/icon.bin', icon),
  blob('one/review/scripts/check.mjs', script, '100755'),
  blob('one/review/examples/inner/SKILL.md', doc),
  blob('two/review/SKILL.md', doc),
];

/** @param {ReturnType<typeof blob>[]} files @param {string[]} [refs] */
function source(files, refs = ['HEAD', 'feature/new', commit]) {
  /** @param {string} address */
  return (address) => {
    const url = new URL(address);
    if (url.origin !== 'https://api.github.com') throw new Error('Unexpected API origin');
    const endpoint = url.pathname.split('/').slice(4).join('/');
    const decoded = decodeURIComponent(endpoint);
    if (refs.some((ref) => decoded === 'commits/' + ref)) {
      return Promise.resolve({ sha: commit, commit: { tree: { sha: tree } } });
    }
    if (endpoint === 'git/trees/' + tree && url.search === '?recursive=1') {
      return Promise.resolve({ truncated: false, tree: files.map((f) => f.entry) });
    }
    const match = files.find((f) => endpoint === 'git/blobs/' + f.entry.sha);
    if (match)
      return Promise.resolve({ encoding: 'base64', content: match.content.toString('base64') });
    throw new Error('GitHub HTTP 404 for ' + url.pathname);
  };
}

beforeEach(async () => {
  cwd = await mkdtemp(path.join(os.tmpdir(), 'piarc-skill-test-'));
});
afterEach(async () => {
  await rm(cwd, { recursive: true, force: true });
});

describe('GitHub skill sources', () => {
  it('presents conflicting exact names from both catalogs with repo, commit and directory', async () => {
    const matches = await run(['find', 'review'], { cwd, load: source(bundle) });
    expect(matches).toEqual(
      ['openai/skills', 'anthropics/skills'].flatMap((r) =>
        ['one/review', 'two/review'].map((directory) => ({
          name: 'review',
          repo: r,
          directory,
          commit,
        })),
      ),
    );
    expect(await readdir(cwd)).toEqual([]);
  });
  it('searches public repository metadata, verifies exact skill folders, and reports incomplete sources', async () => {
    const loadTree = source(bundle);
    /** @type {string[]} */
    const requests = [];
    /** @param {string} url */
    function load(url) {
      requests.push(url);
      if (url.startsWith('https://api.github.com/search/repositories?')) {
        const query = new URL(url);
        expect(query.searchParams.get('q')).toContain('review');
        return Promise.resolve({
          items: [{ full_name: 'community/skills' }, { full_name: 'archived/library' }],
          incomplete_results: false,
        });
      }
      if (url.includes('/archived/library/'))
        throw new Error('GitHub HTTP 404 for archived/library');
      return loadTree(url);
    }
    const result = await run(['search', 'review'], { cwd, load });
    expect(result).toMatchObject({
      matches: ['one/review', 'two/review'].map((directory) => ({
        repo: 'community/skills',
        directory,
        name: 'review',
        commit,
      })),
      unavailable: [{ repo: 'archived/library' }],
    });
    expect(requests.some((url) => url.includes('/git/blobs/'))).toBe(false);
    expect(await readdir(cwd)).toEqual([]);
  });
  it('explicit SKILL.md URLs select just that skill, including a branch with slashes', async () => {
    const matches = await run(
      ['url', 'https://github.com/' + repo + '/blob/feature/new/one/review/SKILL.md'],
      { cwd, load: source(bundle) },
    );
    expect(matches).toEqual([{ repo, commit, directory: 'one/review', name: 'review' }]);
  });
  it('a truncated remote tree produces an explicit failure instead of an incomplete match', async () => {
    await expect(
      run(['find', 'unknown', repo], {
        cwd,
        load: (url) =>
          url.includes('/git/trees/')
            ? Promise.resolve({ truncated: true, tree: [] })
            : source(bundle)(url),
      }),
    ).rejects.toThrow(/Incomplete GitHub tree/u);
  });
  it('stages only the chosen subtree, preserving binary files and portable execute permissions', async () => {
    const installed = await run(['fetch', repo, commit, 'one/review'], {
      cwd,
      load: source(bundle),
    });
    if (Array.isArray(installed) || !('source' in installed))
      throw new Error('Expected a staged skill');
    expect(installed.commit).toBe(commit);
    expect(path.dirname(installed.staging)).toBe(cwd);
    expect(await readFile(path.join(installed.source, 'assets', 'icon.bin'))).toEqual(icon);
    expect(await readFile(path.join(installed.source, 'scripts', 'check.mjs'))).toEqual(script);
    if (process.platform !== 'win32')
      expect((await stat(path.join(installed.source, 'scripts', 'check.mjs'))).mode & 0o100).toBe(
        0o100,
      );
    expect(await readdir(installed.staging)).toEqual(['review']);
  });
  it('cleans a partially populated staging directory on blob integrity failure', async () => {
    const files = [blob('review/SKILL.md', doc), blob('review/assets/icon.bin', icon)];
    const corrupted = files.map((item) =>
      item.entry.path.endsWith('.bin') ? { ...item, content: Buffer.from('bad') } : item,
    );
    await expect(
      run(['fetch', repo, commit, 'review'], { cwd, load: source(corrupted) }),
    ).rejects.toThrow(/integrity/u);
    expect(await readdir(cwd)).toEqual([]);
  });
  it.each([
    ['symlink', blob('review/link', doc, '120000')],
    ['path outside the selected skill', blob('review/../other.md', doc)],
    ['case-insensitive directory alias', blob('review/ASSETS/other.bin', doc)],
    ['file and directory alias', blob('review/Assets', doc)],
  ])('rejects a %s on all supported filesystems', async (_label, member) => {
    if (typeof member === 'string') throw new Error('Invalid fixture');
    const files = [blob('review/SKILL.md', doc), blob('review/assets/icon.bin', icon), member];
    await expect(
      run(['fetch', repo, commit, 'review'], { cwd, load: source(files) }),
    ).rejects.toThrow(/Unsupported|conflict/iu);
    expect(await readdir(cwd)).toEqual([]);
  });
});
