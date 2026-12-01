// One MySQL connection per authorized operation. The caller supplies Core's pinned IP.
// Only the statement forms below reach the driver. User data always uses bind parameters.
import net from 'node:net';
import { Duplex, Transform } from 'node:stream';
import mysql, { type ResultSetHeader, type RowDataPacket } from 'mysql2/promise';
import type { DriverTarget, DriverOperation, Scalar } from './request.js';

const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/u;
const WIRE_BUDGET = 2 * 1024 * 1024;
const RESULT_BUDGET = 256 * 1024;

function identifier(value: unknown) {
  if (typeof value !== 'string' || !IDENTIFIER.test(value)) throw new Fault('ScopeDenied');
  return '`' + value + '`';
}

export class Fault extends Error {
  readonly code: string;
  readonly driverCode?: string;
  constructor(code: string, driverCode?: string) {
    super(code);
    this.code = code;
    if (driverCode && /^(?:ORA-\d{5}|NJS-\d{3}|EvalError|TypeError)$/u.test(driverCode))
      this.driverCode = driverCode;
  }
}
/** Only these database errors leave the process. Server text may contain SQL or credentials.
 * @param {unknown} error @param {boolean} pendingWrite */
export function safeError(error: unknown, pendingWrite: boolean) {
  if (error instanceof Fault) return error.code;
  const code =
    typeof error === 'object' && error !== null && 'code' in error ? error.code : undefined;
  if (code === 'ER_ACCESS_DENIED_ERROR' || code === 'PUBLIC_KEY_RETRIEVAL_NOT_ALLOWED')
    return 'AuthFailed';
  if (
    code === 'ER_TABLEACCESS_DENIED_ERROR' ||
    code === 'ER_DBACCESS_DENIED_ERROR' ||
    code === 'ER_PROCACCESS_DENIED_ERROR'
  )
    return 'PermissionDenied';
  if (typeof code === 'string' && /CERT|SSL|TLS|ISSUER|UNABLE_TO_VERIFY_LEAF_SIGNATURE/u.test(code))
    return 'TlsFailed';
  if (pendingWrite) return 'OutcomeUnknown';
  if (code === 'ETIMEDOUT') return 'ConnectionTimeout';
  if (code === 'ENETUNREACH' || code === 'ECONNREFUSED' || code === 'EHOSTUNREACH')
    return 'NetworkUnreachable';
  return 'OperationFailed';
}

function socket(ip: string, port: number) {
  if (!net.isIP(ip) || !Number.isInteger(port) || port < 1 || port > 65535)
    throw new Fault('ScopeDenied');
  const raw = net.connect(port, ip);
  let received = 0;
  // Count on the original socket even after the driver wraps its stream in TLS.
  const capped = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      received += chunk.length;
      if (received > WIRE_BUDGET) {
        callback(new Fault('ResultLimitExceeded'));
        return;
      }
      callback(null, chunk);
    },
  });
  raw.on('error', (err) => {
    capped.destroy(err);
  });
  const channel = Duplex.from({ readable: raw.pipe(capped), writable: raw });
  channel.once('close', () => {
    raw.destroy();
  });
  return channel;
}

const metadata: Record<string, readonly [string, boolean]> = {
  tables: [
    'SELECT TABLE_NAME, TABLE_TYPE FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() ORDER BY TABLE_NAME LIMIT ? OFFSET ?',
    false,
  ],
  columns: [
    'SELECT COLUMN_NAME, DATA_TYPE, IS_NULLABLE FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? ORDER BY ORDINAL_POSITION LIMIT ? OFFSET ?',
    true,
  ],
  indexes: [
    'SELECT INDEX_NAME, COLUMN_NAME, NON_UNIQUE FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? ORDER BY INDEX_NAME, SEQ_IN_INDEX LIMIT ? OFFSET ?',
    true,
  ],
  routines: [
    'SELECT ROUTINE_NAME, ROUTINE_TYPE FROM information_schema.ROUTINES WHERE ROUTINE_SCHEMA = DATABASE() ORDER BY ROUTINE_NAME LIMIT ? OFFSET ?',
    false,
  ],
};

function scalar(v: unknown): v is Scalar {
  return (
    v === null ||
    typeof v === 'boolean' ||
    (typeof v === 'number' && Number.isFinite(v)) ||
    (typeof v === 'string' && Buffer.byteLength(v) <= 16384)
  );
}

function statement(operation: DriverOperation): { sql: string; bind: Scalar[]; write: boolean } {
  const kind = operation.kind;
  if (kind === 'check')
    return { sql: 'SELECT VERSION() AS version, DATABASE() AS db', bind: [], write: false };
  const limit = operation.limit ?? 100;
  const offset = operation.offset ?? 0;
  if (
    !Number.isInteger(limit) ||
    limit < 1 ||
    limit > 100 ||
    !Number.isSafeInteger(offset) ||
    offset < 0 ||
    offset > 100000
  )
    throw new Fault('ResultLimitExceeded');
  if (kind === 'tables') {
    const tables = operation.fields;
    if (!tables?.length)
      return {
        sql: 'SELECT TABLE_NAME, TABLE_TYPE FROM information_schema.TABLES WHERE FALSE',
        bind: [],
        write: false,
      };
    if (tables.length > 128) throw new Fault('ScopeDenied');
    tables.forEach(identifier);
    return {
      sql:
        'SELECT TABLE_NAME,TABLE_TYPE FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME IN (' +
        tables.map(() => '?').join(',') +
        ') ORDER BY TABLE_NAME LIMIT ? OFFSET ?',
      bind: [...tables, limit, offset],
      write: false,
    };
  }
  const meta = metadata[kind];
  if (meta) {
    const [sql, table] = meta;
    if (table) identifier(operation.table);
    return {
      sql,
      bind: table ? [String(operation.table), limit, offset] : [limit, offset],
      write: false,
    };
  }
  const table = identifier(operation.table);
  if (kind === 'count')
    return { sql: 'SELECT COUNT(*) AS total FROM ' + table, bind: [], write: false };
  const fields = operation.fields;
  if (kind === 'insert' || kind === 'update' || kind === 'select') {
    if (
      !Array.isArray(fields) ||
      !fields.length ||
      fields.length > 32 ||
      new Set(fields).size !== fields.length
    )
      throw new Fault('ScopeDenied');
    const names = fields.map(identifier);
    if (kind === 'select')
      return {
        sql: 'SELECT ' + names.join(', ') + ' FROM ' + table + ' LIMIT ? OFFSET ?',
        bind: [limit, offset],
        write: false,
      };
    const values = operation.values;
    if (!Array.isArray(values) || values.length !== names.length || !values.every(scalar))
      throw new Fault('ScopeDenied');
    if (kind === 'insert')
      return {
        sql:
          'INSERT INTO ' +
          table +
          ' (' +
          names.join(', ') +
          ') VALUES (' +
          names.map(() => '?').join(', ') +
          ')',
        bind: values,
        write: true,
      };
    if (!scalar(operation.matchValue) || operation.matchValue === null)
      throw new Fault('ScopeDenied');
    return {
      sql:
        'UPDATE ' +
        table +
        ' SET ' +
        names.map((n) => n + ' = ?').join(', ') +
        ' WHERE ' +
        identifier(operation.matchColumn) +
        ' = ? LIMIT 1',
      bind: [...values, operation.matchValue],
      write: true,
    };
  }
  if (kind === 'delete' && scalar(operation.matchValue) && operation.matchValue !== null)
    return {
      sql: 'DELETE FROM ' + table + ' WHERE ' + identifier(operation.matchColumn) + ' = ? LIMIT 1',
      bind: [operation.matchValue],
      write: true,
    };
  throw new Fault('UnsupportedOperation');
}

export async function runMysql(target: DriverTarget, op: DriverOperation, password: string) {
  const query = statement(op);
  if (
    typeof target.host !== 'string' ||
    !target.host.length ||
    !net.isIP(target.ip) ||
    typeof password !== 'string' ||
    !['verified', 'developmentPlaintext'].includes(target.transport)
  )
    throw new Fault('ScopeDenied');
  const ssl =
    target.transport === 'verified'
      ? { rejectUnauthorized: true, verifyIdentity: true, ...(target.ca ? { ca: target.ca } : {}) }
      : undefined;
  let connection: mysql.Connection | undefined;
  let pending = false;
  try {
    connection = await mysql.createConnection({
      host: target.host,
      stream: () => socket(target.ip, target.port),
      port: target.port,
      database: target.database,
      user: target.user,
      password,
      ...(ssl ? { ssl } : {}),
      connectTimeout: 5000,
      multipleStatements: false,
      flags: ['-LOCAL_FILES', '-MULTI_STATEMENTS'],
      disableEval: true,
      rowsAsArray: true,
      supportBigNumbers: true,
      bigNumberStrings: true,
      dateStrings: true,
      maxPreparedStatements: 8,
    });
    if (query.write) {
      await connection.beginTransaction();
    } else {
      await connection.query('START TRANSACTION READ ONLY');
    }
    if (query.write) {
      // Even nontransactional tables may already have changed if the connection is lost.
      pending = true;
      const [result] = await connection.execute<ResultSetHeader>(query.sql, query.bind);
      await connection.commit();
      pending = false;
      return { affectedRows: result.affectedRows, commit: 'committed' };
    }
    const [rows, columns] = await connection.execute<RowDataPacket[]>(query.sql, query.bind);
    await connection.rollback();
    if (op.kind === 'check') {
      const result: unknown = rows[0];
      if (!Array.isArray(result) || typeof result[0] !== 'string' || result[1] !== target.database)
        throw new Fault('ScopeDenied');
      return { authenticated: true, version: result[0].slice(0, 96) };
    }
    if (Buffer.byteLength(JSON.stringify(rows)) > RESULT_BUDGET)
      throw new Fault('ResultLimitExceeded');
    return { columns: columns.map((c) => c.name), rows };
  } catch (error) {
    throw new Fault(
      safeError(
        error,
        pending && !(typeof error === 'object' && error !== null && 'sqlState' in error),
      ),
    );
  } finally {
    connection?.destroy();
  }
}
