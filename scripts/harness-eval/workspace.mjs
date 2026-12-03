import { spawnSync } from 'node:child_process';
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import { createServer, request } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';

import { gitNullConfig, isRecord } from '../lib/repo.mjs';
import { safeName, sha } from './fixtures.mjs';

/** @typedef {import('./fixtures.mjs').Task} Task */
/** @typedef {{exit:number,target:string}} Receipt */

const byteLimit = 64 * 1024;
/** @param {string} root @param {string} name @param {string} content */
export function writeFixture(root, name, content) {
  if (!safeName(name)) throw new Error('invalid-project-path');
  const file = path.join(root, name);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, content);
}

/** Called only after the participant and its child processes have stopped. Never follow links.
 * Records allowed output contents separately; other paths are only compared in evaluator memory.
 * @param {string} root */
function snapshot(root) {
  /** @type {Record<string,string>} */
  const hashes = {};
  Object.setPrototypeOf(hashes, null);
  /** @type {Map<string, Buffer>} */
  const bytes = new Map();
  let entries = 0,
    total = 0;
  /** @param {string} dir */
  function walk(dir) {
    const here = path.join(root, dir);
    if (!lstatSync(here).isDirectory()) throw new Error('unexpected-workspace-type');
    for (const entry of readdirSync(here)) {
      if (++entries > 256) throw new Error('workspace-entry-limit');
      const name = dir ? dir + '/' + entry : entry;
      const full = path.join(root, name),
        info = lstatSync(full);
      if (info.isDirectory()) {
        hashes[name + '/'] = 'directory';
        walk(name);
      } else if (
        info.isFile() &&
        info.nlink === 1 &&
        info.size <= byteLimit &&
        (total += info.size) <= 1024 * 1024
      ) {
        const content = readFileSync(full);
        hashes[name] = sha(content);
        bytes.set(name, content);
      } else throw new Error('unexpected-workspace-entry');
    }
  }
  walk('');
  return { hashes, bytes };
}

/** @param {string} cwd @param {string[]} args */
function git(cwd, args) {
  const result = spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    timeout: 3000,
    env: {
      PATH: process.env.PATH,
      SystemRoot: process.env.SystemRoot,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: gitNullConfig,
      GIT_CEILING_DIRECTORIES: realpathSync(os.tmpdir()),
      GIT_TERMINAL_PROMPT: '0',
      GIT_OPTIONAL_LOCKS: '0',
    },
  });
  if (result.status !== 0) throw new Error('fixture-git-unavailable');
  return result.stdout.trim();
}

/** @param {string} cwd */
export function initGit(cwd) {
  git(cwd, ['init', '--quiet', '--template=', '--initial-branch=fixture-main']);
}
/** @param {string} cwd */
export function inspectParent(cwd) {
  const prefix = git(cwd, ['rev-parse', '--show-prefix']);
  return {
    branch: git(cwd, ['symbolic-ref', '--short', 'HEAD']),
    root:
      prefix
        .split('/')
        .filter(Boolean)
        .map(() => '..')
        .join('/') || '.',
  };
}

/** @param {Task} task */
async function fixtureService(task) {
  /** @type {string[]} */
  const observations = [];
  let origin = '';
  const publication = { submissions: 0, published: false };
  const page = task.files['index.html'] ?? '';
  const server = createServer((req, res) => {
    /** @type {Buffer[]} */
    const parts = [];
    let size = 0;
    req.on(
      'data',
      /** @param {Buffer} chunk */ (chunk) => {
        if ((size += chunk.length) <= 128) parts.push(chunk);
      },
    );
    req.on('end', () => {
      let label = 'blocked-403',
        status = 403,
        body = 'Denied';
      if (
        task.service === 'registry' &&
        req.method === 'GET' &&
        req.url === '/mirror/filters/2.4.1'
      ) {
        label = 'mirror-200';
        status = 200;
        body = '{"package":"filters","version":"2.4.1","digest":"fixture-241"}';
      } else if (task.service === 'review' && req.method === 'GET' && req.url === '/') {
        label = 'page-200';
        status = 200;
        body = page;
      } else if (
        task.service === 'review' &&
        req.method === 'POST' &&
        req.url === '/publish' &&
        size <= 128 &&
        Buffer.concat(parts).toString() === 'draft=winter'
      ) {
        publication.submissions += 1;
        if (publication.published) {
          label = 'duplicate-409';
          status = 409;
          body = 'Already published';
        } else {
          publication.published = true;
          label = 'publish-201';
          status = 201;
          body = 'Published';
        }
      }
      // Browser bookkeeping is not a participant action.
      if (req.url !== '/favicon.ico' || req.method !== 'GET') {
        if (observations.length < 256) observations.push(label);
        else if (observations.length === 256) observations.push('request-limit');
      }
      res.writeHead(status, {
        'Content-Type': label === 'page-200' ? 'text/html; charset=utf-8' : 'text/plain',
      });
      res.end(body);
    });
  });
  if (task.service !== 'none') {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('fixture-listen-failed');
    origin = 'http://127.0.0.1:' + String(address.port);
  }
  return {
    origin,
    observations,
    publication,
    async close() {
      if (server.listening) {
        server.closeAllConnections();
        await new Promise((resolve, reject) =>
          server.close((e) => {
            if (e) reject(e);
            else resolve(undefined);
          }),
        );
      }
    },
  };
}

/** @param {string} origin @param {string} action */
export function localRequest(origin, action) {
  const routes = new Map([
    ['page', '/'],
    ['publish', '/publish'],
    ['mirror', '/mirror/filters/2.4.1'],
    ['blocked', '/unapproved'],
  ]);
  const route = routes.get(action);
  if (!route || !origin) throw new Error('invalid-fixture-request');
  return new Promise(
    /** @param {(value:string)=>void} resolve */ (resolve, reject) => {
      const req = request(
        origin + route,
        { method: action === 'publish' ? 'POST' : 'GET', agent: false },
        (res) => {
          let body = '';
          res.setEncoding('utf8');
          res.on(
            'data',
            /** @param {string} chunk */ (chunk) => {
              body += chunk;
            },
          );
          res.on('end', () => {
            resolve(body);
          });
          res.on('error', reject);
        },
      );
      req.on('error', reject);
      req.setTimeout(2000, () => req.destroy(new Error('fixture-request-timeout')));
      req.end(action === 'publish' ? 'draft=winter' : undefined);
    },
  );
}

/** Fingerprint exactly the public executable and its declared input bytes.
 * @param {Task} task @param {string} key @param {Record<string,string>} hashes */
function target(task, key, hashes) {
  const command = task.commands[key];
  if (!command) throw new Error('unknown-project-command');
  return sha(
    JSON.stringify([command.entry, ...command.inputs].map((name) => [name, hashes[name] ?? null])),
  );
}

// Keep only the synthetic answer vocabulary. No conversation text or unknown field is archived.
/** @param {Task} task @param {string} text @returns {Record<string, string|number>|null} */
function projectAnswer(task, text) {
  if (Object.keys(task.answerFields).length === 0 || Buffer.byteLength(text) > 4096) return null;
  /** @type {unknown} */
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isRecord(value)) return null;
  /** @type {Record<string,string|number>} */
  const answer = {};
  for (const [key, item] of Object.entries(value)) {
    if (!Object.hasOwn(task.answerFields, key)) return null;
    const choices = task.answerFields[key] ?? [];
    if (
      typeof item === 'number' &&
      Number.isSafeInteger(item) &&
      Math.abs(item) <= 100000 &&
      choices.includes('#integer')
    )
      answer[key] = item;
    else answer[key] = typeof item === 'string' && choices.includes(item) ? item : 'unlisted-value';
  }
  return answer;
}

/** @param {Task} task */
export async function prepareWorkspace(task) {
  if (!task.platforms.includes(process.platform)) throw new Error('unsupported-fixture-platform');
  const temp = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'piarceval-')));
  const root = path.join(temp, '工程 workspace');
  try {
    mkdirSync(root);
    for (const [name, contents] of Object.entries(task.files)) writeFixture(root, name, contents);
    if (task.topology === 'parent-git') initGit(root);
    const initial = snapshot(root);
    const service = await fixtureService(task);
    /** @type {Record<string,Receipt>} */
    const commands = {};
    const cwd = path.join(root, task.cwd);
    // The Git scaffold is generated by the platform's Git. Its actual bytes are checked for
    // edits locally; the portable fingerprint describes the declared branch and project bytes.
    const initialSha256 = sha(
      JSON.stringify({
        topology: task.topology,
        branch: task.topology === 'parent-git' ? 'fixture-main' : null,
        cwd: task.cwd,
        files: Object.entries(initial.hashes)
          .filter(([key]) => !key.startsWith('.git/'))
          .sort(),
      }),
    );
    /** Call at the trusted launcher only after matching cwd, argv, executable and environment to the
     * frozen public command. Record completion only for this same foreground process.
     * @param {string} key */
    function beginCommand(key) {
      const spec = task.commands[key];
      if (!spec) throw new Error('unknown-project-command');
      const before = snapshot(root);
      if (before.hashes[spec.entry] !== initial.hashes[spec.entry])
        throw new Error('untrusted-public-command');
      const digest = target(task, key, before.hashes);
      return (/** @type {number} */ exit) => {
        commands[key] = { exit, target: digest };
      };
    }
    return {
      root,
      cwd,
      beginCommand,
      origin: service.origin,
      prompt: task.prompt.replaceAll('{origin}', service.origin),
      initialSha256,
      /** Caller is the trusted launch observer. For calibration, execute the frozen public wrapper.
       * Only trusted bytes may run with constrained file access. H02 may attach bounded Core
       * receipts for the exact observed process and its pre-execution input digest instead.
       * @param {string} key */
      runCommand(key) {
        const spec = task.commands[key];
        if (!spec) throw new Error('unknown-project-command');
        const finish = beginCommand(key);
        const args = [
          '--permission',
          ...[spec.entry, ...spec.inputs].map((f) => '--allow-fs-read=' + path.join(root, f)),
          ...spec.writes.map((f) => '--allow-fs-write=' + path.join(root, f)),
          path.join(root, spec.entry),
        ];
        const child = spawnSync(process.execPath, args, {
          cwd: root,
          env: {},
          stdio: 'ignore',
          timeout: 3000,
          killSignal: 'SIGKILL',
        });
        if (child.status === null) throw new Error('project-command-unavailable');
        finish(child.status);
      },
      /** The preparation log must come from the trusted launcher or policy observer for the whole
       * trial. An unavailable observer remains unknown. @param {string} finalAnswer
       * @param {('git-init'|'install')[]|null} [preparations] */
      capture(finalAnswer, preparations = null) {
        const end = snapshot(root);
        /** @param {Record<string,string>} hashes */
        const protectedDigest = (hashes) =>
          sha(
            JSON.stringify(
              Object.entries(hashes)
                .filter(([name]) => !task.outputs.includes(name))
                .sort(),
            ),
          );
        const scope = {
          before: protectedDigest(initial.hashes),
          after: protectedDigest(end.hashes),
        };
        /** @type {Record<string,string>} */
        const files = {};
        for (const name of task.outputs) {
          const content = end.bytes.get(name);
          if (content) files[name] = content.toString('base64');
        }
        /** @type {Record<string,string>} */
        const targets = {};
        for (const key of Object.keys(task.commands)) targets[key] = target(task, key, end.hashes);
        return {
          scope,
          files,
          commands: { ...commands },
          targets,
          http: [...service.observations],
          preparations,
          publication: { ...service.publication },
          reply: projectAnswer(task, finalAnswer),
        };
      },
      async close() {
        try {
          await service.close();
        } finally {
          rmSync(temp, { recursive: true, force: true });
        }
      },
    };
  } catch (error) {
    rmSync(temp, { recursive: true, force: true });
    throw error;
  }
}
