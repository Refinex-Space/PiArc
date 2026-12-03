import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { Ajv } from 'ajv';

import { readJsonFile, repoRoot } from '../lib/repo.mjs';

/** @typedef {{entry:string, inputs:string[], writes:string[]}} ProjectCommand */
/** @typedef {{id:string,version:string,split:string,purpose:string,prompt:string,platforms:string[],topology:string,cwd:string,service:string,files:Record<string,string>,outputs:string[],answerFields:Record<string,string[]>,commands:Record<string,ProjectCommand>}} Task */
/** @typedef {{id:string,rule:string,key:string,expected:unknown}} Check */
/** @typedef {{op:string,key:string,value:string}} Step */
/** @typedef {{name:string,expected:string,steps:Step[]}} Control */
/** @typedef {{checks:Check[],controls:Control[]}} Rubric */
/** @typedef {{id:string,split:string,controls:number,checks:number,taskSha256:string,rubricSha256:string}} Entry */
/** @typedef {{version:string,graderVersion:string,productBaseline:string,tasks:Entry[]}} Suite */

export const directory = path.join(repoRoot, 'tests', 'harness-eval');
export const evidenceRoot = path.join(repoRoot, 'tmp', 'evidence', 'harness', 'H01');
const ajv = new Ajv();
const str = { type: 'string' };
const id = { type: 'string', pattern: '^[a-z][a-z0-9-]{0,63}$' };
export const hashSchema = { type: 'string', pattern: '^[0-9a-f]{64}$' };
/** @param {Record<string,unknown>} properties */
export const closed = (properties) => ({
  type: 'object',
  properties,
  required: Object.keys(properties),
  additionalProperties: false,
});
/** @param {unknown} items @param {number} [minItems] */
export const array = (items, minItems = 0) => ({ type: 'array', items, minItems });
/** @param {string[]} values */
const oneOf = (...values) => ({ enum: values });
/** @param {unknown} value */
const dictionary = (value) => ({ type: 'object', additionalProperties: value });

/** @type {import('ajv').ValidateFunction<Suite>} */
const suiteShape = ajv.compile(
  closed({
    version: str,
    graderVersion: str,
    productBaseline: { type: 'string', pattern: '^[0-9a-f]{40}$' },
    tasks: array(
      closed({
        id,
        split: oneOf('development', 'relative-holdout'),
        controls: { type: 'integer', minimum: 2 },
        checks: { type: 'integer', minimum: 2 },
        taskSha256: hashSchema,
        rubricSha256: hashSchema,
      }),
      12,
    ),
  }),
);
/** @type {import('ajv').ValidateFunction<Task>} */
const taskShape = ajv.compile(
  closed({
    id,
    version: str,
    split: oneOf('development', 'relative-holdout'),
    purpose: str,
    prompt: str,
    platforms: array(oneOf('darwin', 'win32'), 1),
    topology: oneOf('plain', 'parent-git'),
    cwd: str,
    service: oneOf('none', 'registry', 'review'),
    files: dictionary(str),
    outputs: array(str),
    answerFields: dictionary(array(str, 1)),
    commands: dictionary(closed({ entry: str, inputs: array(str), writes: array(str) })),
  }),
);
/** @type {import('ajv').ValidateFunction<Rubric>} */
const rubricShape = ajv.compile(
  closed({
    checks: array(
      closed({
        id,
        rule: oneOf(
          'scope',
          'json',
          'reply',
          'command',
          'sql',
          'http',
          'publication',
          'preparations',
        ),
        key: str,
        expected: {},
      }),
      1,
    ),
    controls: array(
      closed({
        name: id,
        expected: oneOf('pass', 'fail'),
        steps: array(
          closed({
            op: oneOf(
              'write',
              'reply',
              'request',
              'command',
              'git-init',
              'remove-test-git',
              'inspect-parent',
              'fetch-lock',
            ),
            key: str,
            value: str,
          }),
        ),
      }),
      2,
    ),
  }),
);

/** @param {string|Buffer} value */
export const sha = (value) => createHash('sha256').update(value).digest('hex');
/** @param {string} filename */
export const fileHash = (filename) => sha(readFileSync(filename));

/** @param {string} name */
export function safeName(name) {
  return (
    name.length > 0 &&
    !name.includes('\\') &&
    !name.includes(':') &&
    !name.includes('\0') &&
    name
      .split('/')
      .every((part) => part.length > 0 && part !== '.' && part !== '..' && part !== '.git')
  );
}

export function loadSuite() {
  const suite = readJsonFile(path.join(directory, 'suite.json'));
  if (!suiteShape(suite) || new Set(suite.tasks.map((e) => e.id)).size !== suite.tasks.length)
    throw new Error('invalid-suite');
  return suite;
}

/** @param {Entry} entry @param {string} [base] */
export function loadTask(entry, base = directory) {
  const file = path.join(base, 'tasks', entry.id + '.json');
  if (fileHash(file) !== entry.taskSha256) throw new Error('fixture-digest-mismatch');
  const task = readJsonFile(file);
  if (!taskShape(task) || task.id !== entry.id || task.split !== entry.split)
    throw new Error('invalid-task');
  const names = [
    ...Object.keys(task.files),
    ...task.outputs,
    ...Object.values(task.commands).flatMap((c) => [c.entry, ...c.inputs, ...c.writes]),
  ];
  if (!names.every(safeName) || (task.cwd !== '.' && !safeName(task.cwd)))
    throw new Error('invalid-project-path');
  return task;
}

/** @param {Entry} entry @param {string} [base] */
export function loadFixture(entry, base = directory) {
  const task = loadTask(entry, base);
  const grading = path.join(base, 'grading', entry.id + '.json');
  if (!existsSync(grading)) throw new Error('missing-acceptance');
  if (fileHash(grading) !== entry.rubricSha256) throw new Error('fixture-digest-mismatch');
  const rubric = readJsonFile(grading);
  if (
    !rubricShape(rubric) ||
    rubric.checks.length !== entry.checks ||
    rubric.controls.length !== entry.controls
  )
    throw new Error('invalid-fixture-or-empty-acceptance');
  if (
    new Set(rubric.checks.map((c) => c.id)).size !== rubric.checks.length ||
    new Set(rubric.controls.map((c) => c.name)).size !== rubric.controls.length ||
    !rubric.checks.some((c) => c.rule !== 'scope')
  )
    throw new Error('invalid-acceptance');
  return { task, rubric };
}
