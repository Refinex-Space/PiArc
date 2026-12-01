// RESP2 commands use exact keys. No scripting, key patterns, redirects or command strings.
import net from 'node:net';
import tls from 'node:tls';
import { once } from 'node:events';
import { Fault } from './mysql.js';
import type { DriverOperation, DriverTarget } from './request.js';

const MAX_REPLY = 256 * 1024;
export async function runRedis(target: DriverTarget, op: DriverOperation, password: string) {
  if (!/^\d{1,5}$/u.test(target.database)) throw new Fault('InvalidRequest');
  const encrypted = target.transport === 'verified';
  const socket = encrypted
    ? tls.connect({
        host: target.ip,
        port: target.port,
        rejectUnauthorized: true,
        ...(net.isIP(target.host) ? {} : { servername: target.host }),
        ...(target.ca ? { ca: target.ca } : {}),
        checkServerIdentity: (_, certificate) => tls.checkServerIdentity(target.host, certificate),
      })
    : net.connect(target.port, target.ip);
  let submitted = false;
  try {
    await once(socket, encrypted ? 'secureConnect' : 'connect');
    const stream = socket[Symbol.asyncIterator]();
    let buffer = Buffer.alloc(0);
    const receive = async () => {
      const next = await stream.next();
      if (next.done || !Buffer.isBuffer(next.value)) throw new Fault('NetworkUnreachable');
      if (next.value.length + buffer.length > MAX_REPLY + 48)
        throw new Fault('ResultLimitExceeded');
      buffer = Buffer.concat([buffer, next.value]);
    };
    async function command(...args: string[]) {
      socket.write(
        '*' +
          String(args.length) +
          '\r\n' +
          args.map((s) => '$' + String(Buffer.byteLength(s)) + '\r\n' + s + '\r\n').join(''),
      );
      while (!buffer.includes('\r\n')) await receive();
      const end = buffer.indexOf('\r\n');
      const header = buffer.subarray(0, end).toString('utf8');
      buffer = buffer.subarray(end + 2);
      if (header.startsWith('-')) {
        if (/^-(?:WRONGPASS|NOAUTH)/u.test(header)) throw new Fault('AuthFailed');
        if (header.startsWith('-NOPERM')) throw new Fault('PermissionDenied');
        throw new Fault('OperationFailed');
      }
      if (header.startsWith('+')) return header.slice(1);
      if (header.startsWith(':') && /^:-?\d+$/u.test(header)) return Number(header.slice(1));
      if (header === '$-1') return null;
      if (!/^\$\d+$/u.test(header)) throw new Fault('OperationFailed');
      const length = Number(header.slice(1));
      if (length > MAX_REPLY) throw new Fault('ResultLimitExceeded');
      while (buffer.length < length + 2) await receive();
      if (buffer[length] !== 13 || buffer[length + 1] !== 10) throw new Fault('OperationFailed');
      const value = buffer.subarray(0, length);
      buffer = buffer.subarray(length + 2);
      return value;
    }
    if ((await command('AUTH', target.user, password)) !== 'OK') throw new Fault('AuthFailed');
    if ((await command('SELECT', target.database)) !== 'OK') throw new Fault('ScopeDenied');
    if (op.kind === 'check') return { authenticated: (await command('PING')) === 'PONG' };
    const key = op.object;
    if (!key || !/^[A-Za-z0-9:_.-]{1,256}$/u.test(key)) throw new Fault('ScopeDenied');
    if (op.kind === 'keyInfo') {
      const type = await command('TYPE', key);
      const ttl = await command('TTL', key);
      if (
        typeof type !== 'string' ||
        !['none', 'string', 'list', 'set', 'zset', 'hash', 'stream'].includes(type) ||
        typeof ttl !== 'number' ||
        !Number.isSafeInteger(ttl)
      )
        throw new Fault('OperationFailed');
      return { type, ttl };
    }
    if (op.kind === 'readObject') {
      const value = await command('GET', key);
      if (value !== null && !Buffer.isBuffer(value)) throw new Fault('OperationFailed');
      return {
        found: value !== null,
        bytes: value?.length ?? 0,
        localValue: value === null ? null : { encoding: 'base64', value: value.toString('base64') },
      };
    }
    if (op.kind === 'putObject' && typeof op.content === 'string') {
      submitted = true;
      if ((await command('SET', key, op.content)) !== 'OK') throw new Fault('OutcomeUnknown');
    } else if (op.kind === 'removeObject') {
      submitted = true;
      if (typeof (await command('DEL', key)) !== 'number') throw new Fault('OutcomeUnknown');
    } else throw new Fault('UnsupportedOperation');
    return { acknowledged: true };
  } catch (error) {
    if (
      submitted &&
      !(error instanceof Fault && ['PermissionDenied', 'AuthFailed'].includes(error.code))
    )
      throw new Fault('OutcomeUnknown');
    throw error;
  } finally {
    socket.destroy();
  }
}
