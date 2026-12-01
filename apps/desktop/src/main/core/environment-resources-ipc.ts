import { BrowserWindow, type WebContents, type IpcMainInvokeEvent } from 'electron';
import { isAbsolute } from 'node:path';
import { isIP } from 'node:net';
import { IPC_CHANNELS } from '../../shared/ipc.js';
import {
  targetOf,
  resourceEdit,
  resourceRows,
  uuid,
  revision,
} from '../../shared/environment-resources.js';
import type { Translator } from '../../shared/i18n/index.js';
import type { CoreRuntime } from './native/piarc-core.js';
import type { RegisterHandler } from '../ipc/register.js';
import type { TerminalOwners } from './terminal-ipc.js';
import type { NativeConfirm } from './plugins-ipc.js';

export function registerResourceHandlers(
  register: RegisterHandler,
  core: CoreRuntime,
  isWorkbench: (contents: WebContents) => boolean,
  input: Pick<TerminalOwners, 'hasRecentInput'>,
  confirm: NativeConfirm,
  translate: () => Translator,
) {
  const target = (event: IpcMainInvokeEvent, raw: unknown, gesture = false) => {
    if (
      event.senderFrame !== event.sender.mainFrame ||
      !isWorkbench(event.sender) ||
      (gesture && !input.hasRecentInput(event.sender.id))
    )
      throw new Error('Resource settings require the workbench');
    const t = targetOf(raw);
    if (!isAbsolute(t.workspace)) throw new TypeError('Invalid workspace');
    return JSON.stringify(t);
  };
  register(IPC_CHANNELS.environmentResources, (e, [t]) => core.environmentResources(target(e, t)));
  register(IPC_CHANNELS.editEnvironmentResource, async (e, [raw, data]) => {
    const t = target(e, raw, true);
    const edit = resourceEdit(data);
    const language = translate();
    const old =
      edit.op === 'create'
        ? undefined
        : resourceRows(await core.environmentResources(t)).find(
            (r) => r.id === edit.id && r.revision === edit.revision,
          );
    if (edit.op !== 'create' && !old) throw new Error('Resource revision changed');
    const shown = edit.op === 'delete' ? old : edit;
    if (!shown) throw new Error('Resource unavailable');
    const overview = language.t('env.resource.confirmDetails', {
      name: shown.fields.name,
      alias: shown.fields.alias,
      host: shown.config.host,
      port: shown.config.port,
      database: shown.config.database,
      user: shown.config.user,
      transport: language.t(
        shown.config.developmentPlaintext ? 'env.resource.plain' : 'env.resource.tls',
      ),
      access: language.t(shown.fields.agentAccess ? 'env.enabled' : 'env.disabled'),
    });
    const detail =
      overview +
      '\n' +
      language.t('env.resource.scopeReview', {
        tables: shown.config.tables?.length
          ? shown.config.tables.join(', ')
          : language.t('env.none'),
        writes: language.t(shown.config.allowWrites ? 'env.enabled' : 'env.disabled'),
      });
    const approved = await confirm.ask(
      BrowserWindow.fromWebContents(e.sender),
      {
        message: language.t(
          edit.op === 'delete' ? 'env.resource.confirmDelete' : 'env.resource.confirmSave',
        ),
        detail,
      },
      [language.t('env.confirm'), language.t('env.cancel')],
    );
    if (!approved) return false;
    target(e, raw);
    await core.editEnvironmentResource(t, JSON.stringify(edit));
    return true;
  });
  register(IPC_CHANNELS.environmentResourceAction, async (e, [raw, id, rev, action]) => {
    const t = target(e, raw, true);
    if (
      !uuid(id) ||
      !revision(rev) ||
      !(action === 'check' || action === 'replace' || action === 'clear')
    )
      throw new TypeError('Invalid resource operation');
    const row = resourceRows(await core.environmentResources(t)).find(
      (r) => r.id === id && r.revision === rev,
    );
    if (!row) throw new Error('Resource revision changed');
    const language = translate();
    const title = language.t(
      action === 'replace'
        ? 'env.resource.setSecret'
        : action === 'clear'
          ? 'env.resource.clearSecret'
          : 'env.resource.check',
    );
    const detail = language.t('env.resource.secretTarget', {
      name: row.fields.name,
      host: row.config.host,
      port: row.config.port,
      user: row.config.user,
      database: row.config.database,
    });
    if (action === 'replace') {
      target(e, raw);
      return core.promptResourceSecret(
        t,
        id,
        rev,
        JSON.stringify({
          title,
          detail: detail + '\n\n' + language.t('env.resource.vaultUpgrade'),
          user: row.config.user,
          save: language.t('env.save'),
          cancel: language.t('env.cancel'),
        }),
      );
    }
    const addresses: unknown =
      action === 'check' ? JSON.parse(await core.resolveEnvironmentResource(t, id, rev)) : null;
    if (
      action === 'check' &&
      (!Array.isArray(addresses) ||
        !addresses.length ||
        !addresses.every((s: unknown) => typeof s === 'string' && isIP(s) !== 0))
    )
      throw new TypeError('Invalid approved addresses');
    const extra = Array.isArray(addresses) ? '\n' + addresses.join(', ') : '';
    const ok = await confirm.ask(
      BrowserWindow.fromWebContents(e.sender),
      { message: title, detail: detail + extra },
      [language.t('env.confirm'), language.t('env.cancel')],
    );
    if (!ok) return JSON.stringify(false);
    target(e, raw);
    return action === 'check'
      ? core.checkEnvironmentResource(t, id, rev, JSON.stringify(addresses))
      : core.clearResourceSecret(t, id, rev);
  });
}
