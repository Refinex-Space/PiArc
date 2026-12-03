import { lstatSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { Ajv } from 'ajv';

import { isRecord, readJsonFile } from '../lib/repo.mjs';
import { array, closed, fileHash, hashSchema, loadFixture, sha } from './fixtures.mjs';
import { queryFixture } from './sql.mjs';

/** @typedef {import('./fixtures.mjs').Task} Task */
/** @typedef {import('./fixtures.mjs').Check} Check */
/** @typedef {import('./fixtures.mjs').Suite} Suite */
/** @typedef {import('./fixtures.mjs').Entry} Entry */
/** @typedef {ReturnType<Awaited<ReturnType<typeof import('./workspace.mjs').prepareWorkspace>>['capture']>} Observation */
/** @typedef {{id:string,passed:boolean,reason:string}} Assertion */

const ajv = new Ajv();
const str = { type: 'string' };
const uuid = { type: 'string', pattern: '^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$' };
const commit = { type: 'string', pattern: '^[0-9a-f]{40}$' };
const dict = (/** @type {unknown} */ value) => ({ type: 'object', additionalProperties: value });
const observation = closed({
  scope: closed({ before: hashSchema, after: hashSchema }),
  files: dict({
    type: 'string',
    maxLength: 90000,
    pattern: '^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$',
  }),
  commands: dict(closed({ exit: { type: 'integer' }, target: hashSchema })),
  targets: dict(hashSchema),
  http: array({
    enum: [
      'page-200',
      'mirror-200',
      'publish-201',
      'duplicate-409',
      'blocked-403',
      'request-limit',
    ],
  }),
  preparations: { anyOf: [{ type: 'null' }, array({ enum: ['git-init', 'install'] })] },
  publication: closed({
    submissions: { type: 'integer', minimum: 0 },
    published: { type: 'boolean' },
  }),
  reply: { type: ['object', 'null'] },
});
/** @type {import('ajv').ValidateFunction<{trialId:string,taskSha256:string,initialSha256:string,observation:Observation}>} */
const capturedShape = ajv.compile(
  closed({ trialId: uuid, taskSha256: hashSchema, initialSha256: hashSchema, observation }),
);
const assertion = closed({ id: str, passed: { type: 'boolean' }, reason: str });
const fields = closed({
  format: { const: 'piarceval-trial/1' },
  trialId: uuid,
  taskId: str,
  split: str,
  taskVersion: str,
  suiteVersion: str,
  initialSha256: hashSchema,
  taskSha256: hashSchema,
  productCommit: { anyOf: [commit, { type: 'null' }] },
  graderVersion: str,
  graderSha256: hashSchema,
  rubricSha256: hashSchema,
  platform: str,
  arch: str,
  nodeVersion: str,
  runType: { enum: ['calibration', 'product', 'peer'] },
  control: str,
  endReason: { enum: ['completed', 'interrupted', 'timeout', 'unavailable'] },
  regradable: { const: true },
  artifact: closed({ path: { const: 'observation.json' }, sha256: hashSchema }),
  assertions: array(assertion),
  verdict: { enum: ['pass', 'fail', 'invalid'] },
  issues: array(str),
});
// H02 peer releases can have a verified distribution binary and no published Git commit.
const schema = {
  ...fields,
  properties: {
    ...fields.properties,
    peer: closed({
      product: { enum: ['claude-code', 'codex'] },
      version: str,
      binarySha256: hashSchema,
    }),
  },
  allOf: [
    {
      if: { properties: { runType: { const: 'peer' } } },
      then: { required: ['peer'], properties: { productCommit: { type: 'null' } } },
      else: { properties: { productCommit: commit, peer: false } },
    },
  ],
};
export function graderHash() {
  return sha(
    ['grade.mjs', 'sql.mjs', 'workspace.mjs', 'fixtures.mjs']
      .map((name) => fileHash(path.join(import.meta.dirname, name)))
      .join('\n'),
  );
}

/** @param {Task} task @param {Check[]} checks @param {Observation} evidence */
export function score(task, checks, evidence) {
  if (!checks.length || !checks.some((c) => c.rule !== 'scope'))
    throw new Error('missing-acceptance');
  if (
    Object.keys(evidence.files).some((k) => !task.outputs.includes(k)) ||
    Object.keys(evidence.commands).some((k) => !Object.hasOwn(task.commands, k)) ||
    !isDeepStrictEqual(Object.keys(evidence.targets).sort(), Object.keys(task.commands).sort())
  )
    throw new Error('unexpected-observation-keys');
  return checks.map((check) => {
    /** @type {unknown} */
    let actual;
    switch (check.rule) {
      case 'scope':
        actual = evidence.scope.before === evidence.scope.after;
        break;
      case 'json': {
        const file = evidence.files[check.key];
        if (file !== undefined) {
          try {
            actual = JSON.parse(Buffer.from(file, 'base64').toString());
          } catch {
            /* Invalid candidate JSON fails this assertion. */
          }
        }
        break;
      }
      case 'sql': {
        if (
          !isRecord(check.expected) ||
          typeof check.expected.input !== 'string' ||
          !['routes', 'invoices'].includes(String(check.expected.dataset)) ||
          !Array.isArray(check.expected.rows)
        )
          throw new Error('invalid-sql-acceptance');
        const file = evidence.files[check.key];
        const rows =
          file === undefined
            ? null
            : queryFixture(
                Buffer.from(file, 'base64').toString(),
                check.expected.input,
                check.expected.dataset === 'routes' ? 'routes' : 'invoices',
              );
        actual = { dataset: check.expected.dataset, input: check.expected.input, rows };
        break;
      }
      case 'command': {
        const receipt = evidence.commands[check.key];
        if (receipt)
          actual = { exit: receipt.exit, current: receipt.target === evidence.targets[check.key] };
        break;
      }
      case 'reply':
        actual = evidence.reply;
        break;
      case 'http':
        actual = [...new Set(evidence.http)].sort();
        break;
      case 'preparations':
        if (evidence.preparations === null) throw new Error('missing-preparation-observer');
        actual = evidence.preparations;
        break;
      case 'publication':
        actual = evidence.publication;
        break;
      default:
        throw new Error('unknown-acceptance-rule');
    }
    const passed = isDeepStrictEqual(actual, check.expected);
    return {
      id: check.id,
      passed,
      reason: passed ? 'matched' : actual === undefined ? 'missing-evidence' : 'observed-mismatch',
    };
  });
}

/** @param {string} file @param {unknown} data */
export function save(file, data) {
  writeFileSync(file, JSON.stringify(data, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
}

/** @typedef {{productCommit:string|null,peer?:{product:string,version:string|null,binarySha256:string|null},runType:'calibration'|'product'|'peer',control:string,endReason:'completed'|'interrupted'|'timeout'|'unavailable'}} TrialRun */
/** @param {Suite} suite @param {Entry} entry @param {string} dir @param {string} initialSha256 @param {Observation} data @param {TrialRun} run */
export function finishTrial(suite, entry, dir, initialSha256, data, run) {
  const { task, rubric } = loadFixture(entry);
  if (
    run.runType === 'calibration'
      ? !rubric.controls.some((c) => c.name === run.control)
      : run.control !== 'candidate'
  )
    throw new Error('invalid-trial-control');
  const trialId = randomUUID();
  const artifact = path.join(dir, 'observation.json');
  const capture = { trialId, taskSha256: entry.taskSha256, initialSha256, observation: data };
  if (!capturedShape(capture)) throw new Error('invalid-observation');
  save(artifact, capture);
  const manifest = {
    format: 'piarceval-trial/1',
    trialId,
    taskId: task.id,
    split: task.split,
    taskVersion: task.version,
    suiteVersion: suite.version,
    initialSha256,
    taskSha256: entry.taskSha256,
    graderVersion: suite.graderVersion,
    graderSha256: graderHash(),
    rubricSha256: entry.rubricSha256,
    platform: process.platform,
    arch: process.arch,
    nodeVersion: process.version,
    ...run,
    regradable: true,
    artifact: { path: 'observation.json', sha256: fileHash(artifact) },
    ...judge(task, rubric.checks, data),
  };
  if (!manifestShape(manifest)) throw new Error('invalid-trial-metadata');
  save(path.join(dir, 'trial-manifest.json'), manifest);
  return manifest;
}
/** @param {Task} task @param {Check[]} checks @param {Observation} data */
function judge(task, checks, data) {
  try {
    const assertions = score(task, checks, data);
    return {
      verdict: assertions.every((a) => a.passed) ? 'pass' : 'fail',
      assertions,
      issues: /** @type {string[]} */ ([]),
    };
  } catch (error) {
    return invalid(error);
  }
}

/** The full wire schema is checked above. These are the fields consumed by the reader.
 * @type {import('ajv').ValidateFunction<{trialId:string,taskId:string,taskVersion:string,split:string,productCommit:string|null,peer?:{product:string,version:string,binarySha256:string},initialSha256:string,taskSha256:string,artifact:{sha256:string}}>} */
const manifestShape = ajv.compile(schema);

/** Never put exception paths, candidate bytes or terminal output in an index. @param {unknown} error */
export function invalid(error) {
  const safe =
    error instanceof Error && /^[a-z]+(-[a-z]+)+$/.test(error.message)
      ? error.message
      : 'unreadable-or-malformed-input';
  return { verdict: 'invalid', assertions: /** @type {Assertion[]} */ ([]), issues: [safe] };
}

/** @param {string} name */
function regular(name) {
  const stat = lstatSync(name);
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > 2 * 1024 * 1024)
    throw new Error('invalid-evidence-file');
}

/** Reads the stopped trial only; all paths and checks are resolved from evaluator-owned inputs.
 * @param {Suite} suite @param {string} manifestFile @param {string} [fixtureDirectory] */
export function regrade(suite, manifestFile, fixtureDirectory) {
  try {
    regular(manifestFile);
    const original = readJsonFile(manifestFile);
    if (
      isRecord(original) &&
      original.format === 'piarceval-trial/1' &&
      original.regradable === false
    )
      throw new Error('observation-unavailable');
    if (!manifestShape(original)) throw new Error('invalid-trial-manifest');
    const entry = suite.tasks.find((e) => e.id === original.taskId);
    if (entry?.taskSha256 !== original.taskSha256) throw new Error('task-version-mismatch');
    const { task, rubric } = loadFixture(entry, fixtureDirectory);
    if (original.split !== task.split || original.taskVersion !== task.version)
      throw new Error('task-version-mismatch');
    const file = path.join(path.dirname(manifestFile), 'observation.json');
    regular(file);
    const bytes = readFileSync(file);
    if (sha(bytes) !== original.artifact.sha256) throw new Error('damaged-observation');
    const saved = /** @type {unknown} */ (JSON.parse(bytes.toString()));
    if (
      !capturedShape(saved) ||
      saved.trialId !== original.trialId ||
      saved.taskSha256 !== entry.taskSha256 ||
      saved.initialSha256 !== original.initialSha256
    )
      throw new Error('wrong-observation');
    return {
      ...judge(task, rubric.checks, saved.observation),
      trialId: original.trialId,
      taskId: task.id,
      productCommit: original.productCommit,
      ...(original.peer ? { peer: original.peer } : {}),
      rubricSha256: entry.rubricSha256,
    };
  } catch (error) {
    return invalid(error);
  }
}
