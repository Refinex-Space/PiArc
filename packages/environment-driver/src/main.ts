// One bounded frame on inherited stdin and one bounded reply on stdout. No listener, config
// file, CLI operation or environment-based credentials. Driver exception text stays private.
import { isIP } from 'node:net';
import { Fault, runMysql, safeError } from './mysql.js';
import type { DriverOperation, DriverTarget, Scalar } from './request.js';

const FRAME = 128 * 1024;
function record(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}
function text(v: unknown, max: number): v is string {
  return typeof v === 'string' && v.length > 0 && Buffer.byteLength(v) <= max && !v.includes('\0');
}
function scalar(v: unknown): v is Scalar {
  return (
    v === null ||
    typeof v === 'boolean' ||
    (typeof v === 'number' && Number.isFinite(v)) ||
    (typeof v === 'string' && Buffer.byteLength(v) <= 16384)
  );
}
function target(v: unknown): v is DriverTarget {
  return (
    record(v) &&
    typeof v.engine === 'string' &&
    ['mysql', 'oracle', 'redis', 'elasticsearch', 'http', 'nacos'].includes(v.engine) &&
    text(v.host, 253) &&
    /^[A-Za-z0-9:.-]+$/u.test(v.host) &&
    text(v.ip, 46) &&
    isIP(v.ip) !== 0 &&
    Number.isInteger(v.port) &&
    typeof v.port === 'number' &&
    v.port > 0 &&
    v.port <= 65535 &&
    (text(v.database, 256) ||
      (v.database === '' && (v.engine === 'elasticsearch' || v.engine === 'nacos'))) &&
    (text(v.user, 128) ||
      (v.user === '' && (v.engine === 'http' || v.engine === 'elasticsearch'))) &&
    (v.transport === 'verified' || v.transport === 'developmentPlaintext') &&
    (v.ca === undefined || v.ca === '' || text(v.ca, 65536))
  );
}
function operation(v: unknown): v is DriverOperation {
  return (
    record(v) &&
    text(v.kind, 32) &&
    (v.object === undefined || text(v.object, 260)) &&
    (v.content === undefined ||
      (typeof v.content === 'string' && Buffer.byteLength(v.content) <= 16384)) &&
    (v.document === undefined || text(v.document, 128)) &&
    (v.table === undefined || text(v.table, 64)) &&
    (v.fields === undefined ||
      (Array.isArray(v.fields) &&
        v.fields.length <= (v.kind === 'tables' ? 128 : 32) &&
        v.fields.every((s: unknown) => text(s, 64)))) &&
    (v.values === undefined ||
      (Array.isArray(v.values) && v.values.length <= 32 && v.values.every(scalar))) &&
    (v.matchColumn === undefined || text(v.matchColumn, 64)) &&
    (v.matchValue === undefined || scalar(v.matchValue)) &&
    (v.limit === undefined || Number.isSafeInteger(v.limit)) &&
    (v.offset === undefined || Number.isSafeInteger(v.offset))
  );
}

async function run() {
  const chunks: Buffer[] = [];
  let length = 0;
  for await (const part of process.stdin) {
    if (!Buffer.isBuffer(part)) throw new Fault('InvalidRequest');
    length += part.length;
    if (length > FRAME) throw new Fault('ResultLimitExceeded');
    chunks.push(part);
  }
  const bytes = Buffer.concat(chunks);
  for (const chunk of chunks) chunk.fill(0);
  let input: unknown;
  try {
    input = JSON.parse(bytes.toString('utf8'));
  } finally {
    bytes.fill(0);
  }
  if (
    !record(input) ||
    input.version !== 1 ||
    !target(input.target) ||
    !operation(input.operation) ||
    typeof input.password !== 'string' ||
    Buffer.byteLength(input.password) > 16384
  )
    throw new Fault('InvalidRequest');
  if (input.target.engine === 'oracle') {
    const { runOracle } = await import('./oracle.js');
    return runOracle(input.target, input.operation, input.password);
  }
  if (input.target.engine === 'redis') {
    const { runRedis } = await import('./key-value.js');
    return runRedis(input.target, input.operation, input.password);
  }
  if (input.target.engine !== 'mysql') {
    const { runHttpResource } = await import('./http-resources.js');
    return runHttpResource(input.target, input.operation, input.password);
  }
  return runMysql(input.target, input.operation, input.password);
}
const timer = setTimeout(() => process.exit(124), 20000);
try {
  const data = await run();
  process.stdout.write(JSON.stringify({ status: 'success', data }));
} catch (error) {
  process.stdout.write(
    JSON.stringify({
      status: 'failed',
      code: safeError(error, false),
      ...(error instanceof Fault && error.driverCode ? { driverCode: error.driverCode } : {}),
    }),
  );
} finally {
  clearTimeout(timer);
}
