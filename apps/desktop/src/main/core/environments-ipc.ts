// Environment catalog updates are accepted only from a workbench main frame. Core resolves
// both sides of a reassociation. The main process confirms the same revisions it submits.
import path from 'node:path';
import { BrowserWindow, type WebContents, type IpcMainInvokeEvent } from 'electron';
import { IPC_CHANNELS } from '../../shared/ipc.js';
import { environmentChoice, choicesOf } from '../../shared/environment-selection.js';
import { record, uuid } from '../../shared/environment-resources.js';
import { catalogChange, parseCatalog, parseDetached } from '../../shared/environments.js';
import type { Translator } from '../../shared/i18n/index.js';
import type { RegisterHandler } from '../ipc/register.js';
import type { CoreRuntime } from './native/piarc-core.js';
import type { NativeConfirm } from './plugins-ipc.js';
import type { TerminalOwners } from './terminal-ipc.js';

export function registerEnvironmentHandlers(
  register: RegisterHandler,
  core: Pick<
    CoreRuntime,
    | 'environmentCatalog'
    | 'editEnvironment'
    | 'detachedEnvironmentOwners'
    | 'environmentChoices'
    | 'selectEnvironment'
    | 'environmentApproval'
  >,
  isWorkbench: (sender: WebContents) => boolean,
  input: Pick<TerminalOwners, 'hasRecentInput'>,
  confirm: NativeConfirm,
  translator: () => Translator,
) {
  const verify = (event: IpcMainInvokeEvent) => {
    if (event.senderFrame !== event.sender.mainFrame || !isWorkbench(event.sender))
      throw new Error('Environment settings require a workbench window');
  };
  const workspace = (value: unknown) => {
    if (
      typeof value !== 'string' ||
      value.length > 4096 ||
      !path.isAbsolute(value) ||
      value.includes('\0')
    )
      throw new TypeError('Invalid workspace');
    return value;
  };
  register(IPC_CHANNELS.environmentChoices, (event, [raw, session, preferred]) => {
    verify(event);
    if (session !== undefined && !uuid(session)) throw new TypeError('Invalid session');
    if (preferred !== undefined && preferred !== '' && !uuid(preferred))
      throw new TypeError('Invalid environment selection');
    return core.environmentChoices(workspace(raw), session, preferred);
  });
  register(IPC_CHANNELS.selectEnvironment, async (event, [raw, session, inputChange]) => {
    verify(event);
    const dest = workspace(raw);
    if (!uuid(session)) throw new TypeError('Invalid session');
    const choice = environmentChoice(inputChange);
    const current = choicesOf(await core.environmentChoices(dest, session));
    if (
      current.fingerprint !== choice.fingerprint ||
      current.owner?.id !== choice.owner.id ||
      current.revision !== choice.revision
    )
      throw new TypeError('Environment selection changed');
    const next = current.choices.find((e) => e.id === choice.environment);
    if (choice.environment !== null && !next) throw new TypeError('Environment unavailable');
    if (next?.kind === 'production') {
      const language = translator();
      if (
        !(await confirm.ask(
          BrowserWindow.fromWebContents(event.sender),
          {
            message: language.t('env.productionChoice'),
            detail: language.t('env.confirmChoice', { name: next.name, path: dest }),
          },
          [language.t('env.confirm'), language.t('env.cancel')],
        ))
      )
        return false;
      verify(event);
    }
    await core.selectEnvironment(session, JSON.stringify(choice));
    return true;
  });
  register(IPC_CHANNELS.confirmEnvironmentOperation, async (event, [raw]) => {
    verify(event);
    if (
      !input.hasRecentInput(event.sender.id) ||
      !record(raw) ||
      !uuid(raw.requestId) ||
      typeof raw.sessionId !== 'string' ||
      raw.decision !== 'allowOnce' ||
      typeof raw.revision !== 'number' ||
      typeof raw.connectionEpoch !== 'number'
    )
      throw new TypeError('Invalid environment approval');
    const reply = {
      sessionId: raw.sessionId,
      requestId: raw.requestId,
      revision: raw.revision,
      connectionEpoch: raw.connectionEpoch,
      decision: 'allowOnce',
    };
    const facts: unknown = JSON.parse(await core.environmentApproval(JSON.stringify(reply), false));
    if (!record(facts) || typeof facts.detail !== 'string')
      return JSON.stringify({ status: 'stale' });
    const language = translator();
    const accepted = await confirm.ask(
      BrowserWindow.fromWebContents(event.sender),
      {
        message:
          facts.tool === 'MediaGeneration' && typeof facts.environment === 'string'
            ? language.t('media.confirm', { provider: facts.environment })
            : language.t(
                facts.tool === 'ComputerControl' ? 'computer.confirmAction' : 'env.confirmWrite',
              ),
        detail: facts.detail,
      },
      [language.t('env.confirmOnce'), language.t('env.cancel')],
    );
    verify(event);
    return core.environmentApproval(
      JSON.stringify({ ...reply, decision: accepted ? 'allowOnce' : 'deny' }),
      true,
    );
  });
  register(IPC_CHANNELS.environmentCatalog, (event, [target]) => {
    verify(event);
    return core.environmentCatalog(workspace(target));
  });
  register(IPC_CHANNELS.detachedEnvironmentOwners, (event, args) => {
    verify(event);
    if (args.length !== 0)
      throw new TypeError('Unexpected arguments for detached environment owners');
    return core.detachedEnvironmentOwners();
  });
  register(IPC_CHANNELS.editEnvironment, async (event, [target, raw]) => {
    verify(event);
    if (!input.hasRecentInput(event.sender.id))
      throw new Error('Environment changes require user input');
    const dest = workspace(target);
    const change = catalogChange(raw);
    const current = parseCatalog(await core.environmentCatalog(dest));
    if (current.fingerprint !== change.fingerprint) throw new Error('Workspace identity changed');
    const language = translator();
    const edit = change.edit;
    let detail: string | undefined;
    if (edit.op === 'reassociate') {
      const detached = parseDetached(await core.detachedEnvironmentOwners());
      const source = detached.find(
        (o) => o.owner.id === edit.source.id && o.owner.revision === edit.source.revision,
      );
      if (!source) throw new Error('Environment owner changed');
      detail = language.t('env.confirmReassociate', { source: source.path, target: dest });
    } else if (edit.op !== 'create') {
      const entry =
        current.catalog.status === 'ready' &&
        current.catalog.environments.find((e) => e.id === edit.id && e.revision === edit.revision);
      if (!entry) throw new Error('Environment revision changed');
      if (edit.op === 'delete')
        detail = language.t('env.confirmDelete', { name: entry.name, path: dest });
      else if (entry.kind !== edit.fields.kind || entry.enabled !== edit.fields.enabled)
        detail = language.t('env.confirmRisk', {
          name: entry.name,
          path: dest,
          oldKind: language.t(`env.kind.${entry.kind}`),
          kind: language.t(`env.kind.${edit.fields.kind}`),
          state: language.t(edit.fields.enabled ? 'env.enabled' : 'env.disabled'),
        });
    }
    if (detail !== undefined) {
      const ok = await confirm.ask(
        BrowserWindow.fromWebContents(event.sender),
        { message: language.t('env.confirmTitle'), detail },
        [language.t('env.confirm'), language.t('env.cancel')],
      );
      if (!ok) return false;
      verify(event);
    }
    await core.editEnvironment(dest, JSON.stringify(change));
    return true;
  });
}
