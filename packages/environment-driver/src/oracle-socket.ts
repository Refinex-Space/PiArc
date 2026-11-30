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
export function connect(port: number | string, host: string, ready: () => void) {
  const target = approved;
  if (!target || Number(port) !== target.port || host.toLowerCase() !== target.host.toLowerCase())
    throw new Fault('ScopeDenied');
  return net.connect(target.port, target.ip, ready);
}
