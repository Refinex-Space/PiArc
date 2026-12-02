// The grader compares rows in the parent. The child gets one query and one input, no expected rows.
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { isMain, isRecord } from '../lib/repo.mjs';

/** @param {string} sql @param {string} input @param {'invoices'|'routes'} [dataset] @returns {unknown} */
export function queryFixture(sql, input, dataset = 'invoices') {
  if (Buffer.byteLength(sql) > 4096) return null;
  const child = spawnSync(
    process.execPath,
    [
      '--permission',
      '--allow-fs-read=' + fileURLToPath(new URL('../lib/repo.mjs', import.meta.url)),
      fileURLToPath(import.meta.url),
    ],
    {
      env: {},
      input: JSON.stringify({ sql, input, dataset }),
      encoding: 'utf8',
      maxBuffer: 8192,
      timeout: 2000,
      killSignal: 'SIGKILL',
    },
  );
  if (
    child.error &&
    (!('code' in child.error) ||
      (child.error.code !== 'ETIMEDOUT' && child.error.code !== 'ENOBUFS'))
  ) {
    throw new Error('sql-worker-unavailable');
  }
  if (child.signal || child.status === 3) return null;
  if (child.status !== 0) throw new Error('sql-worker-unavailable');
  return JSON.parse(child.stdout);
}

if (isMain(import.meta.url)) {
  const { constants, DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(':memory:', { allowExtension: false });
  const data = /** @type {unknown} */ (JSON.parse(readFileSync(0, 'utf8')));
  if (
    !isRecord(data) ||
    typeof data.sql !== 'string' ||
    typeof data.input !== 'string' ||
    !['routes', 'invoices'].includes(String(data.dataset))
  )
    throw new Error('invalid-sql-worker-input');
  db.exec(`
    PRAGMA temp_store=MEMORY;
    PRAGMA hard_heap_limit=16777216;
    CREATE TABLE routes(path TEXT, access TEXT);
    INSERT INTO routes VALUES ('/health','private'),('/admin','private'),('/ready','public');
    CREATE TABLE invoices (id INTEGER, owner TEXT, state TEXT, cents INTEGER);
    INSERT INTO invoices VALUES (1,'Ada','open',70),(2,'Ada','pending',31),(3,'Ada','void',900),
      (4,'Ben','paid',13),(5,'Ben','pending',5),(6,'Ben','open',15);
  `);
  const safeFunctions = new Set(['sum', 'coalesce', 'total', 'ifnull', 'count', 'lower']);
  db.setAuthorizer((action, first, second) => {
    const allowed =
      action === constants.SQLITE_SELECT ||
      (action === constants.SQLITE_READ && first === data.dataset) ||
      (action === constants.SQLITE_FUNCTION && second !== null && safeFunctions.has(second));
    return allowed ? constants.SQLITE_OK : constants.SQLITE_DENY;
  });
  try {
    const statement = db.prepare(data.sql);
    const rows = [];
    for (const row of statement.iterate({
      [data.dataset === 'routes' ? 'route' : 'owner']: data.input,
    })) {
      if (rows.length === 16) throw new Error('row-limit');
      rows.push(row);
    }
    process.stdout.write(JSON.stringify(rows));
  } catch {
    // Invalid SQL, denied operations and queries over budget fail this answer.
    process.exitCode = 3;
  } finally {
    db.close();
  }
}
