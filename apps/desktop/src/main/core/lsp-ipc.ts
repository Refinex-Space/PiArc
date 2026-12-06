// Code intelligence commands of `window.piarc` (ADR-0148): the settings window's page lists a
// workspace's language servers, restarts one, and turns code intelligence or one server on or
// off. Core reads and writes the user-level `lsp` setting; changes arrive on `core/lsp`.
import path from 'node:path';

import { IPC_CHANNELS } from '../../shared/ipc.js';
import type { RegisterHandler } from '../ipc/register.js';
import type { CoreRuntime } from './native/piarc-core.js';

/** The part of Core these commands use. */
export type LspCore = Pick<CoreRuntime, 'lspStatus' | 'lspRestart' | 'lspSetEnabled'>;

function workspace(value: unknown): string {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.length > 4096 ||
    !path.isAbsolute(value)
  ) {
    throw new TypeError('workspace must be an absolute path');
  }
  return value;
}

/** Server ids as Core accepts them (`piarc_lsp::catalog`). */
function serverId(value: unknown): string {
  if (typeof value !== 'string' || !/^[A-Za-z0-9._-]{1,64}$/u.test(value)) {
    throw new TypeError('server must be a language server id');
  }
  return value;
}

export function registerLspHandlers(registerHandler: RegisterHandler, core: LspCore): void {
  registerHandler(IPC_CHANNELS.lspStatus, (_event, [dir]) => core.lspStatus(workspace(dir)));
  registerHandler(IPC_CHANNELS.lspRestart, (_event, [dir, id]) =>
    core.lspRestart(workspace(dir), serverId(id)),
  );
  registerHandler(IPC_CHANNELS.lspSetEnabled, (_event, [id, enabled]) => {
    if (typeof enabled !== 'boolean') throw new TypeError('enabled must be a boolean');
    return core.lspSetEnabled(id === null ? undefined : serverId(id), enabled);
  });
}
