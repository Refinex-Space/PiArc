// Which checks a change needs (docs/engineering/testing.md section 2.1, ADR-0112). The CI
// workflow's `changes` job runs this on the files a pull request changes and passes the scope
// to the verify and L4 smoke jobs:
//
//   docs      only prose: no build, no tests (the required checks still report success);
//   frontend  only the desktop app's sources, its L4 specs and the design tokens: verify without
//             the Rust and L2 steps (`npm run verify -- --scope frontend`), and the L4 smoke;
//   full      anything else, or a change that cannot be listed: every verify step and the smoke.
//
// Usage: node scripts/ci/changes.mjs --base <rev> [--head <rev>]
// Prints `scope=<scope>` and appends it to $GITHUB_OUTPUT when that is set. Any failure to list
// the changed files gives `full`.
import { appendFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';

import { capture, isMain } from '../lib/repo.mjs';

/** @typedef {'docs' | 'frontend' | 'full'} Scope */

/**
 * Prose that a check reads (the threat map and chapter 11 parse the architecture, the
 * capability and threat coverage pages are generated and compared).
 */
const CHECKED_DOCS = ['docs/architecture/ARCHITECTURE.md', 'docs/product/', 'docs/security/'];

/** Files inside the frontend folders that a Rust test reads. */
const READ_BY_RUST = ['apps/desktop/src/renderer/terminal/frame/frame-samples.json'];

/** Folders whose files only the TypeScript steps and the L4 smoke can see. */
const FRONTEND = ['apps/desktop/src/', 'apps/desktop/e2e/', 'design/'];

/**
 * @param {string} file repository-relative, with `/`
 * @returns {Scope}
 */
export function scopeOf(file) {
  const name = file.split('/').at(-1) ?? '';
  const prose =
    (file.startsWith('docs/') || name === 'AGENTS.md' || name === 'CLAUDE.md') &&
    !CHECKED_DOCS.some((prefix) => file === prefix || file.startsWith(prefix));
  if (prose) return 'docs';
  if (READ_BY_RUST.includes(file)) return 'full';
  if (FRONTEND.some((prefix) => file.startsWith(prefix))) return 'frontend';
  return 'full';
}

/**
 * The scope of a change: the widest scope of its files. No files (an empty diff) is `full`,
 * so that a change that could not be listed is never treated as nothing.
 * @param {readonly string[]} files
 * @returns {Scope}
 */
export function classify(files) {
  if (files.length === 0) return 'full';
  const scopes = new Set(files.map(scopeOf));
  if (scopes.has('full')) return 'full';
  return scopes.has('frontend') ? 'frontend' : 'docs';
}

/**
 * Files changed between two revisions, renames listed under both names.
 * @param {string} base
 * @param {string} head
 * @returns {Promise<string[]>}
 */
async function changedFiles(base, head) {
  const out = await capture('git', ['diff', '--name-status', '--no-renames', base, head]);
  return out
    .split('\n')
    .map((line) => line.split('\t').slice(1))
    .flat()
    .filter((file) => file !== '');
}

async function main() {
  const { values } = parseArgs({
    options: { base: { type: 'string' }, head: { type: 'string', default: 'HEAD' } },
  });
  /** @type {Scope} */
  let scope = 'full';
  if (values.base !== undefined && values.base !== '') {
    try {
      const files = await changedFiles(values.base, values.head);
      scope = classify(files);
      console.log(`${String(files.length)} changed files:`);
      for (const file of files) console.log(`  ${scopeOf(file).padEnd(8)} ${file}`);
    } catch (error) {
      console.log(
        `could not list the changes (${error instanceof Error ? error.message : String(error)})`,
      );
    }
  } else {
    console.log('no base revision: every check runs');
  }
  console.log(`scope=${scope}`);
  const output = process.env.GITHUB_OUTPUT;
  if (output !== undefined && output !== '') await appendFile(output, `scope=${scope}\n`);
}

if (isMain(import.meta.url)) {
  await main();
}
