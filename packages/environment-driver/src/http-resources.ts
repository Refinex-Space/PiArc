// Requests never follow redirects. The approved IP selects the socket, the configured host
// selects both the HTTP authority and the certificate identity.
import http from 'node:http';
import https from 'node:https';
import { isIP } from 'node:net';
import { checkServerIdentity, type PeerCertificate } from 'node:tls';
import { Fault } from './mysql.js';
import type { DriverOperation, DriverTarget } from './request.js';

const MAX_REPLY = 256 * 1024;
function request(
  t: DriverTarget,
  method: string,
  path: string,
  headers: Record<string, string>,
  body?: string,
): Promise<{ status: number; body: Buffer }> {
  const ssl = t.transport === 'verified';
  const authority = (isIP(t.host) === 6 ? '[' + t.host + ']' : t.host) + ':' + String(t.port);
  return new Promise((resolve, reject) => {
    const req = (ssl ? https : http).request(
      {
        hostname: t.ip,
        port: t.port,
        path,
        method,
        agent: false,
        headers: {
          ...headers,
          Host: authority,
          ...(body === undefined ? {} : { 'Content-Length': String(Buffer.byteLength(body)) }),
        },
        ...(ssl
          ? {
              servername: isIP(t.host) ? '' : t.host,
              rejectUnauthorized: true,
              ...(t.ca ? { ca: t.ca } : {}),
              checkServerIdentity: (_: string, cert: PeerCertificate) =>
                checkServerIdentity(t.host, cert),
            }
          : {}),
      },
      (res) => {
        const chunks: Buffer[] = [];
        let size = 0;
        res.on('data', (chunk: Buffer) => {
          size += chunk.length;
          if (size > MAX_REPLY) {
            res.destroy(new Fault('ResultLimitExceeded'));
            return;
          }
          chunks.push(chunk);
        });
        res.on('error', reject);
        res.on('end', () => {
          resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks) });
        });
      },
    );
    req.on('error', reject);
    req.end(body);
  });
}
function ok(status: number) {
  if (status === 401) throw new Fault('AuthFailed');
  if (status === 403) throw new Fault('PermissionDenied');
  if (status < 200 || status >= 300) throw new Fault('OperationFailed');
}
function objectData(body: Buffer): Record<string, unknown> {
  const data: unknown = JSON.parse(body.toString('utf8'));
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Fault('OperationFailed');
  return data as Record<string, unknown>;
}
const pathAllowed = (path: string) =>
  path === '/' ||
  (/^\/(?:[A-Za-z0-9_.-]+\/)*[A-Za-z0-9_.-]+$/u.test(path) &&
    !path.split('/').some((x) => x === '..' || x === '.'));
export async function runHttpResource(t: DriverTarget, op: DriverOperation, password: string) {
  const headers: Record<string, string> = {};
  let method: string, path: string, body: string | undefined;
  const writing = op.kind === 'putObject' || op.kind === 'removeObject';
  if (!['check', 'readObject', 'putObject', 'removeObject', 'searchIndex'].includes(op.kind))
    throw new Fault('UnsupportedOperation');
  if (t.engine === 'nacos') {
    const login = await request(
      t,
      'POST',
      '/nacos/v1/auth/login',
      { 'Content-Type': 'application/x-www-form-urlencoded' },
      new URLSearchParams({ username: t.user, password }).toString(),
    );
    ok(login.status);
    const token = objectData(login.body).accessToken;
    if (typeof token !== 'string' || !token || token.length > 16384) throw new Fault('AuthFailed');
    if (op.kind === 'check') return { authenticated: true };
    const pair = op.object?.split('/');
    if (pair?.length !== 2 || !pair.every((s) => /^[A-Za-z0-9_.-]{1,128}$/u.test(s)))
      throw new Fault('ScopeDenied');
    const [group = '', dataId = ''] = pair;
    const params = new URLSearchParams({ group, dataId, tenant: t.database });
    headers.accessToken = token;
    method = op.kind === 'putObject' ? 'POST' : op.kind === 'removeObject' ? 'DELETE' : 'GET';
    path = '/nacos/v1/cs/configs';
    if (method === 'POST') {
      params.set('content', op.content ?? '');
      body = params.toString();
      headers['Content-Type'] = 'application/x-www-form-urlencoded';
    } else path += '?' + params.toString();
  } else {
    headers.Authorization = t.user
      ? 'Basic ' + Buffer.from(t.user + ':' + password).toString('base64')
      : (t.engine === 'elasticsearch' ? 'ApiKey ' : 'Bearer ') + password;
    if (t.engine === 'elasticsearch') {
      method = op.kind === 'putObject' ? 'PUT' : op.kind === 'removeObject' ? 'DELETE' : 'GET';
      if (op.kind === 'check') path = '/_security/_authenticate';
      else if (op.kind === 'searchIndex') {
        if (
          !op.object ||
          !/^[a-z0-9][a-z0-9._-]{0,127}$/u.test(op.object) ||
          !op.field ||
          !/^[a-zA-Z0-9_][a-zA-Z0-9_.]{0,63}$/u.test(op.field) ||
          typeof op.term !== 'string' ||
          op.term.length > 1024 ||
          !Number.isSafeInteger(op.limit) ||
          !op.limit ||
          op.limit < 1 ||
          op.limit > 50
        )
          throw new Fault('ScopeDenied');
        method = 'POST';
        path = '/' + op.object + '/_search';
        headers['Content-Type'] = 'application/json';
        body = JSON.stringify({
          size: op.limit,
          timeout: '3s',
          _source: [op.field],
          query: { term: { [op.field]: op.term } },
        });
      } else {
        if (
          !op.object ||
          !/^[a-z0-9][a-z0-9._-]{0,127}$/u.test(op.object) ||
          !op.document ||
          !/^[A-Za-z0-9_-]{1,128}$/u.test(op.document)
        )
          throw new Fault('ScopeDenied');
        path = '/' + op.object + '/_doc/' + op.document;
        if (method === 'PUT') {
          objectData(Buffer.from(op.content ?? ''));
          body = op.content;
          headers['Content-Type'] = 'application/json';
        }
      }
    } else if (t.engine === 'http') {
      if (op.kind === 'check') {
        method = 'HEAD';
        path = t.database;
      } else {
        [method = '', path = ''] = (op.object ?? '').split(' ');
        if (
          op.kind === 'readObject'
            ? method !== 'GET'
            : op.kind === 'removeObject'
              ? method !== 'DELETE'
              : !['POST', 'PUT'].includes(method)
        )
          throw new Fault('ScopeDenied');
        if (op.kind === 'putObject') {
          body = op.content;
          headers['Content-Type'] = 'application/json';
        }
      }
      if (!pathAllowed(path)) throw new Fault('ScopeDenied');
    } else throw new Fault('UnsupportedOperation');
  }
  let reply;
  try {
    reply = await request(t, method, path, headers, body);
  } catch (error) {
    if (writing) throw new Fault('OutcomeUnknown');
    throw error;
  }
  if (op.kind === 'readObject' && reply.status === 404) return { found: false, bytes: 0 };
  if (writing && (reply.status >= 500 || (reply.status >= 300 && reply.status < 400)))
    throw new Fault('OutcomeUnknown');
  ok(reply.status);
  if (op.kind === 'searchIndex') {
    const result = objectData(reply.body);
    if (
      !result.hits ||
      typeof result.hits !== 'object' ||
      !('hits' in result.hits) ||
      !Array.isArray(result.hits.hits) ||
      result.timed_out === true
    )
      throw new Fault('OperationFailed');
    return {
      matched: result.hits.hits.length,
      localValue: result.hits.hits.map((hit: unknown) =>
        hit && typeof hit === 'object' && '_source' in hit ? hit._source : null,
      ),
    };
  }

  if (op.kind === 'check')
    return t.engine === 'http' ? { reachable: true } : { authenticated: true };
  if (writing) {
    if (t.engine === 'nacos' && reply.body.toString().trim() !== 'true')
      throw new Fault('OperationFailed');
    return { acknowledged: true };
  }
  return { found: true, bytes: reply.body.length, localValue: reply.body.toString('utf8') };
}
