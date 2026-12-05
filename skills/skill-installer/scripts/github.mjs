// Resolve a source without executing repository code. Stage the exact Git blobs selected.
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

/** @typedef {(url: string, max?: number) => Promise<unknown>} Load */
/** @typedef {{path: string, type: string, mode: string, sha: string, size: number}} Entry */
/** @typedef {{repo: string, commit: string, directory: string, name: string}} Candidate */
/** @typedef {{repo: string, commit: string, directory: string, source: string, staging: string}} Staged */
/** @typedef {{matches: Candidate[], checkedRepositories: string[], unavailable: {repo: string, error: string}[], moreRepositories: boolean}} Search */

const catalogs = ['openai/skills', 'anthropics/skills'];
const limit = 16 * 1024 * 1024;
const sha = /^[a-f0-9]{40}$/u;
const api = 'https://api.github.com/repos/';
const rawOrigin = 'https://raw.githubusercontent.com';

class RateLimitError extends Error {}

/** @param {unknown} value @returns {value is Record<string, unknown>} */
function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** @param {string} repo */
function repoPath(repo) {
  if (!/^[\w.-]+\/[\w.-]+$/u.test(repo) || repo.split('/').some((s) => /^\.+$/u.test(s))) {
    throw new Error('Expected a GitHub owner/repository.');
  }
  return api + repo;
}

/** @param {string} name */
function portableComponent(name) {
  return (
    name.length > 0 &&
    name !== '.' &&
    name !== '..' &&
    !/[\\/:*?"<>|\p{Cc}]/u.test(name) &&
    !/[. ]$/u.test(name) &&
    !/^(?:\.git|con|prn|aux|nul|(?:com|lpt)[1-9¹²³])(?:\.|$)/iu.test(name)
  );
}

/** @param {string} url @param {number} [max] @returns {Promise<unknown>} */
async function request(url, max = limit) {
  const target = new URL(url);
  const raw = target.origin === rawOrigin;
  const response = await fetch(target, {
    redirect: 'error',
    signal: AbortSignal.timeout(30000),
    headers: {
      Accept: raw ? '*/*' : 'application/vnd.github+json',
      'User-Agent': 'PiArc-Skill-Installer',
    },
  });
  if (!response.ok) {
    await response.body?.cancel();
    const status = response.status;
    const message = `GitHub HTTP ${String(status)} for ${target.hostname}${target.pathname}`;
    if (status === 403 || status === 429) {
      const retry = response.headers.get('retry-after');
      if (retry && /^\d{1,10}$/u.test(retry)) {
        throw new RateLimitError(message + '; retry after ' + retry + ' seconds.');
      }
      if (response.headers.get('x-ratelimit-remaining') === '0') {
        const reset = response.headers.get('x-ratelimit-reset');
        const when =
          reset && /^\d{1,10}$/u.test(reset)
            ? new Date(Number(reset) * 1000).toISOString()
            : undefined;
        throw new RateLimitError(
          message + '; GitHub API rate limit reached' + (when ? '; resets at ' + when : '') + '.',
        );
      }
      if (status === 429) throw new RateLimitError(message + '; GitHub throttled this request.');
    }
    throw new Error(message);
  }
  if (!response.body) throw new Error('Empty GitHub response.');
  let size = 0;
  const chunks = [];
  for await (const chunk of response.body) {
    if (!(chunk instanceof Uint8Array)) throw new Error('Invalid GitHub response body.');
    size += chunk.byteLength;
    if (size > max) throw new Error('GitHub response exceeds the size limit.');
    chunks.push(chunk);
  }
  const bytes = Buffer.concat(chunks);
  if (raw) return bytes;
  /** @type {unknown} */
  const payload = JSON.parse(bytes.toString('utf8'));
  return payload;
}

/** @param {string} repo @param {string | undefined} ref @param {Load} load */
async function tree(repo, ref, load) {
  const base = repoPath(repo);
  const commit = await load(base + '/commits/' + encodeURIComponent(ref ?? 'HEAD'));
  if (
    !isRecord(commit) ||
    typeof commit.sha !== 'string' ||
    !sha.test(commit.sha) ||
    !isRecord(commit.commit) ||
    !isRecord(commit.commit.tree) ||
    typeof commit.commit.tree.sha !== 'string' ||
    !sha.test(commit.commit.tree.sha)
  ) {
    throw new Error('Invalid Git commit.');
  }
  const data = await load(base + '/git/trees/' + commit.commit.tree.sha + '?recursive=1');
  if (!isRecord(data) || data.truncated !== false || !Array.isArray(data.tree)) {
    throw new Error('Incomplete GitHub tree. Use a local checkout of the selected revision.');
  }
  /** @type {Entry[]} */
  const entries = [];
  for (const entry of data.tree) {
    if (
      !isRecord(entry) ||
      typeof entry.path !== 'string' ||
      typeof entry.type !== 'string' ||
      typeof entry.mode !== 'string' ||
      typeof entry.sha !== 'string' ||
      !sha.test(entry.sha)
    ) {
      throw new Error('Invalid Git tree entry.');
    }
    entries.push({
      path: entry.path,
      type: entry.type,
      mode: entry.mode,
      sha: entry.sha,
      size: typeof entry.size === 'number' ? entry.size : -1,
    });
  }
  return { commit: commit.sha, entries };
}

/** @param {string} repo @param {string} commit @param {Entry[]} entries @returns {Candidate[]} */
function candidates(repo, commit, entries) {
  return entries
    .filter(
      (e) =>
        e.type === 'blob' &&
        /^100(644|755)$/u.test(e.mode) &&
        path.posix.basename(e.path) === 'SKILL.md',
    )
    .map((e) => {
      const directory = path.posix.dirname(e.path);
      return {
        repo,
        commit,
        directory,
        name: directory === '.' ? path.posix.basename(repo) : path.posix.basename(directory),
      };
    });
}

/** @param {string} link @param {Load} load @returns {Promise<Candidate[]>} */
async function resolveUrl(link, load) {
  const url = new URL(link);
  if (url.origin !== 'https://github.com' || url.username || url.password)
    throw new Error('Expected a public GitHub URL.');
  const [owner, name, kind, ...rest] = url.pathname
    .split('/')
    .filter(Boolean)
    .map(decodeURIComponent);
  if (!owner || !name) throw new Error('Expected a GitHub owner/repository.');
  const repo = owner + '/' + name;
  if (!kind) {
    const found = await tree(repo, undefined, load);
    return candidates(repo, found.commit, found.entries);
  }
  if (
    !['blob', 'tree'].includes(kind) ||
    !rest.length ||
    (kind === 'blob' && rest.at(-1) !== 'SKILL.md')
  ) {
    throw new Error('Expected a repository, tree or SKILL.md URL.');
  }
  // GitHub tree links do not separate a slash-containing ref from the directory.
  for (let n = 1; n <= rest.length; n++) {
    const parts = rest.slice(n);
    if (kind === 'blob') parts.pop();
    if (parts.some((part) => !portableComponent(part))) throw new Error('Invalid skill directory.');
    const dir = parts.join('/') || '.';
    try {
      const found = await tree(repo, rest.slice(0, n).join('/'), load);
      const entries = candidates(repo, found.commit, found.entries);
      const exact = entries.find((s) => s.directory === dir);
      if (exact) return [exact];
      if (kind === 'tree') {
        const matches = entries.filter((s) => dir === '.' || s.directory.startsWith(dir + '/'));
        if (matches.length) return matches;
      }
    } catch (err) {
      if (!(err instanceof Error) || !/^GitHub HTTP (404|422) /u.test(err.message)) throw err;
    }
  }
  return [];
}

/** @param {Entry[]} entries @param {string} dir */
function selectedFiles(entries, dir) {
  const prefix = dir === '.' ? '' : dir + '/';
  const files = entries
    .filter((e) => e.path.startsWith(prefix) && e.type !== 'tree')
    .map((entry) => ({ ...entry, path: entry.path.slice(prefix.length) }));
  if (!files.some((e) => e.path === 'SKILL.md'))
    throw new Error('No SKILL.md at the selected path.');
  if (files.length > 512) throw new Error('Skill has more than 512 files.');
  /** @type {Map<string, string>} */
  const names = new Map();
  let total = 0;
  for (const entry of files) {
    const parts = entry.path.split('/');
    if (
      !parts.every(portableComponent) ||
      !/^100(644|755)$/u.test(entry.mode) ||
      entry.type !== 'blob' ||
      !Number.isSafeInteger(entry.size) ||
      entry.size < 0
    ) {
      throw new Error('Unsupported repository member: ' + entry.path);
    }
    let relative = '';
    for (const [index, part] of parts.entries()) {
      relative = relative ? relative + '/' + part : part;
      const directory = index < parts.length - 1;
      const spelling = relative + (directory ? '/' : '');
      const key = relative.normalize('NFC').toLowerCase();
      const previous = names.get(key);
      if (previous !== undefined && (!directory || previous !== spelling))
        throw new Error('Conflicting repository members at ' + relative);
      names.set(key, spelling);
    }
    total += entry.size;
  }
  if (total > limit) throw new Error('Skill exceeds 16 MiB.');
  return files;
}

/** Inspect a bounded sample of ranked public repositories. A search hit alone is insufficient.
 * @param {string} name @param {Load} load @returns {Promise<Search>}
 */
async function searchRepositories(name, load) {
  if (!/^[\p{L}\p{N}_.-]{1,64}$/u.test(name)) throw new Error('Expected a skill name.');
  const pageSize = 6;
  const url = new URL('https://api.github.com/search/repositories');
  url.searchParams.set('q', '"' + name + '" skill in:name,description,readme');
  url.searchParams.set('per_page', String(pageSize));
  const search = await load(url.toString());
  if (!isRecord(search) || !Array.isArray(search.items))
    throw new Error('Invalid GitHub repository search response.');
  /** @type {Search} */
  const result = {
    matches: [],
    checkedRepositories: [],
    unavailable: [],
    moreRepositories:
      search.incomplete_results === true ||
      (typeof search.total_count === 'number' && search.total_count > pageSize),
  };
  for (const item of search.items.slice(0, pageSize)) {
    if (!isRecord(item) || typeof item.full_name !== 'string')
      throw new Error('Invalid GitHub repository search item.');
    const repo = item.full_name;
    try {
      const found = await tree(repo, undefined, load);
      result.checkedRepositories.push(repo);
      result.matches.push(
        ...candidates(repo, found.commit, found.entries).filter(
          (s) => s.name.toLowerCase() === name.toLowerCase(),
        ),
      );
    } catch (error) {
      if (error instanceof RateLimitError) throw error;
      result.unavailable.push({
        repo,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return result;
}

/** @param {string[]} args @param {{load?: Load, cwd?: string}} options @returns {Promise<Candidate[] | Staged | Search>} */
export async function run(args, { load = request, cwd = process.cwd() } = {}) {
  const [action, first, second, third] = args;
  if (action === 'find' && first) {
    const matches = [];
    for (const repo of second ? [second] : catalogs) {
      const found = await tree(repo, third, load);
      matches.push(
        ...candidates(repo, found.commit, found.entries).filter(
          (s) => first === '-' || s.name.toLowerCase() === first.toLowerCase(),
        ),
      );
    }
    return matches;
  }
  if (action === 'url' && first) return resolveUrl(first, load);
  if (action === 'search' && first) return searchRepositories(first, load);
  if (action !== 'fetch' || !first || !second || !sha.test(second) || !third) {
    throw new Error(
      'Use find NAME [OWNER/REPO [REF]], search NAME, url URL, or fetch OWNER/REPO COMMIT DIRECTORY.',
    );
  }
  const repo = first,
    dir = third;
  if (dir !== '.' && !dir.split('/').every(portableComponent))
    throw new Error('Invalid skill directory.');
  const { commit, entries } = await tree(repo, second, load);
  if (commit !== second) throw new Error('GitHub returned a different commit.');
  const files = selectedFiles(entries, dir);
  const leaf = path.posix.basename(dir === '.' ? repo : dir);
  if (!portableComponent(leaf)) throw new Error('Unsupported skill directory name.');
  const staging = await mkdtemp(path.join(cwd, '.piarc-skill-'));
  const folder = path.join(staging, leaf);
  try {
    for (const entry of files) {
      const relative = dir === '.' ? entry.path : dir + '/' + entry.path;
      const encoded = relative.split('/').map(encodeURIComponent).join('/');
      const bytes = await load(`${rawOrigin}/${repo}/${commit}/${encoded}`, entry.size);
      if (!(bytes instanceof Uint8Array)) throw new Error('Invalid Git blob.');
      if (
        bytes.length !== entry.size ||
        createHash('sha1')
          .update('blob ' + String(bytes.length) + '\0')
          .update(bytes)
          .digest('hex') !== entry.sha
      )
        throw new Error('Git blob integrity check failed.');
      const dest = path.join(folder, entry.path);
      await mkdir(path.dirname(dest), { recursive: true, mode: 0o700 });
      await writeFile(dest, bytes, { flag: 'wx', mode: entry.mode === '100755' ? 0o700 : 0o600 });
    }
    return { repo, commit, directory: dir, source: folder, staging };
  } catch (err) {
    await rm(staging, { recursive: true, force: true });
    throw err;
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    console.log(JSON.stringify(await run(process.argv.slice(2)), null, 2));
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  }
}
