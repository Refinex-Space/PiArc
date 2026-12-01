// networkSession cannot follow a listener redirect in this build. ntTcp's sole TCP dial
// enters here, retaining the original hostname for the driver's TCPS identity checks.
import net from 'node:net';
import { Fault } from './mysql.js';
import type { DriverTarget } from './request.js';
let approved: DriverTarget | undefined;
export function authorizeOracleTarget(target: DriverTarget) {
  if (approved || !net.isIP(target.ip)) throw new Fault('ScopeDenied');
  approved = target;
}
export function addresses(host: string) {
  const target = approved;
  if (host.toLowerCase() !== target?.host.toLowerCase()) throw new Fault('ScopeDenied');
  return [{ address: target.ip, family: net.isIP(target.ip) }];
}
export function connect(port: number | string, host: string, hostname: string, ready: () => void) {
  const target = approved;
  if (
    Number(port) !== target?.port ||
    hostname.toLowerCase() !== target.host.toLowerCase() ||
    !(host === target.ip || host.toLowerCase() === target.host.toLowerCase())
  )
    throw new Fault('ScopeDenied');
  return net.connect(target.port, target.ip, ready);
}
