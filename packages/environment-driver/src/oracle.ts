// Thin mode only. A single checked address, no listener redirects, external authentication,
// TNS aliases or driver plugins. Binds carry data; scope-checked identifiers are quoted.
import oracledb from 'oracledb';
import { setTimeout as wait } from 'node:timers/promises';
import { Fault } from './mysql.js';
import { authorizeOracleTarget } from './oracle-socket.js';
import type { DriverTarget, DriverOperation, Scalar } from './request.js';

function name(v: unknown): string {
  if (typeof v !== 'string' || !/^[A-Za-z][A-Za-z0-9_$#]{0,63}$/u.test(v))
    throw new Fault('ScopeDenied');
  return '"' + v + '"';
}
function value(v: Scalar): string | number | null {
  return typeof v === 'boolean' ? (v ? 1 : 0) : v;
}
function query(op: DriverOperation) {
  const limit = op.limit ?? 100,
    offset = op.offset ?? 0;
  if (
    !Number.isInteger(limit) ||
    limit < 1 ||
    limit > 100 ||
    !Number.isInteger(offset) ||
    offset < 0 ||
    offset > 100000
  )
    throw new Fault('ResultLimitExceeded');
  if (op.kind === 'check')
    return {
      sql: "SELECT SYS_CONTEXT('USERENV','SESSION_USER') FROM DUAL",
      bind: [],
      write: false,
    };
  if (op.kind === 'tables') {
    const scope = op.fields ?? [];
    scope.forEach(name);
    return {
      sql: scope.length
        ? 'SELECT TABLE_NAME FROM USER_TABLES WHERE TABLE_NAME IN (' +
          scope.map((_s, i) => ':' + String(i + 1)).join(',') +
          ') ORDER BY TABLE_NAME FETCH FIRST 100 ROWS ONLY'
        : 'SELECT TABLE_NAME FROM USER_TABLES WHERE 1=0',
      bind: scope,
      write: false,
    };
  }
  const table = name(op.table);
  if (op.kind === 'columns')
    return {
      sql: 'SELECT COLUMN_NAME, DATA_TYPE, NULLABLE FROM USER_TAB_COLUMNS WHERE TABLE_NAME=:1 ORDER BY COLUMN_ID FETCH FIRST 100 ROWS ONLY',
      bind: [String(op.table)],
      write: false,
    };
  if (op.kind === 'indexes')
    return {
      sql: 'SELECT INDEX_NAME, COLUMN_NAME FROM USER_IND_COLUMNS WHERE TABLE_NAME=:1 ORDER BY INDEX_NAME,COLUMN_POSITION FETCH FIRST 100 ROWS ONLY',
      bind: [String(op.table)],
      write: false,
    };
  if (op.kind === 'count') return { sql: 'SELECT COUNT(*) FROM ' + table, bind: [], write: false };
  const fields = op.fields?.map(name) ?? [];
  const args = op.values?.map(value) ?? [];
  if (op.kind === 'select' && fields.length)
    return {
      sql:
        'SELECT ' + fields.join(',') + ' FROM ' + table + ' OFFSET :1 ROWS FETCH NEXT :2 ROWS ONLY',
      bind: [offset, limit],
      write: false,
    };
  if (op.kind === 'insert' && fields.length && args.length === fields.length)
    return {
      sql:
        'INSERT INTO ' +
        table +
        ' (' +
        fields.join(',') +
        ') VALUES (' +
        args.map((_v, i) => ':' + String(i + 1)).join(',') +
        ')',
      bind: args,
      write: true,
    };
  if (op.matchValue === undefined || op.matchValue === null)
    throw new Fault('UnsupportedOperation');
  const filter = name(op.matchColumn);
  if (op.kind === 'delete')
    return {
      sql: 'DELETE FROM ' + table + ' WHERE ' + filter + '=:1 AND ROWNUM<=1',
      bind: [value(op.matchValue)],
      write: true,
    };
  if (op.kind === 'update' && fields.length && args.length === fields.length)
    return {
      sql:
        'UPDATE ' +
        table +
        ' SET ' +
        fields.map((f, i) => f + '=:' + String(i + 1)).join(',') +
        ' WHERE ' +
        filter +
        '=:' +
        String(args.length + 1) +
        ' AND ROWNUM<=1',
      bind: [...args, value(op.matchValue)],
      write: true,
    };
  throw new Fault('UnsupportedOperation');
}

export async function runOracle(target: DriverTarget, op: DriverOperation, password: string) {
  if (!/^[A-Za-z0-9_.-]{1,128}$/u.test(target.database) || !oracledb.thin)
    throw new Fault('UnsupportedOperation');
  const statement = query(op);
  authorizeOracleTarget(target);
  try {
    return await runStatement(target, password, op, statement);
  } catch (error) {
    // Oracle can invalidate a read-only snapshot immediately after DDL. A fresh
    // transaction may retry this specific read once; writes never take this path.
    if (statement.write || !(error instanceof Fault) || error.driverCode !== 'ORA-01466')
      throw error;
    await wait(1200);
    return runStatement(target, password, op, statement);
  }
}

async function runStatement(
  target: DriverTarget,
  password: string,
  op: DriverOperation,
  statement: ReturnType<typeof query>,
) {
  const protocol = target.transport === 'verified' ? 'TCPS' : 'TCP';
  const descriptor =
    '(DESCRIPTION=(TRANSPORT_CONNECT_TIMEOUT=5)(RETRY_COUNT=0)(ADDRESS=(PROTOCOL=' +
    protocol +
    ')(HOST=' +
    target.host +
    ')(PORT=' +
    String(target.port) +
    '))(CONNECT_DATA=(SERVICE_NAME=' +
    target.database +
    '))(SECURITY=(SSL_SERVER_DN_MATCH=YES)))';
  let connection: oracledb.Connection | undefined;
  let mayHaveCommitted = false;
  try {
    const strictTls = { sslAllowWeakDNMatch: false, useEzTLS: false };
    connection = await oracledb.getConnection({
      ...strictTls,
      user: target.user,
      password,
      connectString: descriptor,
      sslServerDNMatch: true,
      ...(target.ca ? { walletContent: target.ca } : {}),
    });
    connection.callTimeout = 15000;
    if (statement.write) {
      const result = await connection.execute(statement.sql, statement.bind, { autoCommit: false });
      mayHaveCommitted = true;
      await connection.commit();
      mayHaveCommitted = false;
      return { affectedRows: result.rowsAffected ?? null, commit: 'committed' };
    }
    await connection.execute('SET TRANSACTION READ ONLY');
    const result = await connection.execute<unknown[] | undefined>(statement.sql, statement.bind, {
      outFormat: oracledb.OUT_FORMAT_ARRAY,
      resultSet: true,
      fetchArraySize: 1,
      prefetchRows: 1,
    });
    if (!result.resultSet) throw new Fault('OperationFailed');
    const rows: unknown[][] = [];
    let size = 0;
    try {
      for (;;) {
        const row = await result.resultSet.getRow();
        if (row === undefined) break;
        if (
          rows.length >= 100 ||
          row.some((v) => v !== null && !['number', 'string', 'boolean'].includes(typeof v))
        )
          throw new Fault('ResultLimitExceeded');
        size += Buffer.byteLength(JSON.stringify(row));
        if (size > 256 * 1024) throw new Fault('ResultLimitExceeded');
        rows.push(row);
      }
    } finally {
      await result.resultSet.close();
    }
    if (op.kind === 'check')
      return { authenticated: true, version: connection.oracleServerVersionString };
    return { columns: result.metaData?.map((col) => col.name) ?? [], rows };
  } catch (e) {
    if (e instanceof Fault) throw e;
    const code = typeof e === 'object' && e !== null && 'code' in e ? String(e.code) : '';
    if (['ORA-01017', 'ORA-28000', 'ORA-28001'].includes(code)) throw new Fault('AuthFailed');
    if (['ORA-01031', 'ORA-00942'].includes(code)) throw new Fault('PermissionDenied');
    if (
      ['NJS-505', 'NJS-506', 'NJS-507', 'NJS-508', 'ORA-29024'].includes(code) &&
      target.transport === 'verified'
    )
      throw new Fault('TlsFailed', code);
    throw new Fault(
      mayHaveCommitted ? 'OutcomeUnknown' : 'OperationFailed',
      code || (e instanceof Error ? e.name : undefined),
    );
  } finally {
    if (connection) await connection.close();
  }
}
