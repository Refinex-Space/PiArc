import { grantDetails } from '../../shared/automation-details.js';
// A renderer cannot approve an unattended grant by replaying a chat card or fabricating its text.
import { BrowserWindow, powerMonitor } from 'electron';
import { IPC_CHANNELS } from '../../shared/ipc.js';
import type { Translator } from '../../shared/i18n/index.js';
import type { RegisterHandler } from '../ipc/register.js';
import type { CoreRuntime } from './native/piarc-core.js';
import type { NativeConfirm } from './plugins-ipc.js';
function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}
export function registerAutomationHandlers(
  register: RegisterHandler,
  core: Pick<CoreRuntime, 'automationRequest'>,
  language: () => Translator,
  confirm: NativeConfirm,
): void {
  register(IPC_CHANNELS.automationRequest, async (event, [raw]) => {
    if (typeof raw !== 'string' || raw.length > 131072)
      throw new TypeError('invalid automation request');
    const command: unknown = JSON.parse(raw);
    if (
      !record(command) ||
      typeof command.action !== 'string' ||
      ![
        'resources',
        'unread',
        'list',
        'get',
        'runs',
        'getRun',
        'preview',
        'create',
        'update',
        'status',
        'pauseMany',
        'runNow',
        'cancel',
        'read',
        'proposal',
        'confirm',
        'card',
        'dismiss',
      ].includes(command.action)
    )
      throw new TypeError('unknown automation action');
    let display = command;
    if (command.action === 'confirm') {
      const text = await core.automationRequest(
        JSON.stringify({ action: 'proposal', id: command.id }),
      );
      const saved: unknown = JSON.parse(text);
      if (!record(saved)) throw new Error('invalid stored proposal');
      display = command.spec === undefined ? saved : { ...saved, spec: command.spec };
    }
    if (
      ['create', 'update', 'runNow', 'pauseMany'].includes(String(display.action)) ||
      (display.action === 'status' && display.status === 'active')
    ) {
      const t = language();
      let details: string[];
      if (record(display.spec)) details = grantDetails(display.spec, t);
      else if (typeof display.id === 'string') {
        const current: unknown = JSON.parse(
          await core.automationRequest(JSON.stringify({ action: 'get', id: display.id })),
        );
        if (!record(current) || !record(current.spec))
          throw new Error('Scheduled task unavailable');
        details = record(display.patch)
          ? [
              String(current.spec.title),
              String(current.spec.workspace),
              ...grantDetails(display.patch, t, true),
            ]
          : grantDetails(current.spec, t);
      } else if (display.action === 'pauseMany' && Array.isArray(display.targets)) {
        details = [
          t.t('automation.pauseListed'),
          ...display.targets.filter(record).map((target) => String(target.id)),
        ];
      } else throw new Error('Missing automation grant details');
      if (
        !(await confirm.ask(
          BrowserWindow.fromWebContents(event.sender),
          { message: t.t('automation.authorize'), detail: details.join('\n') },
          [t.t('automation.confirm'), t.t('dialog.cancel')],
        ))
      )
        throw new Error(t.t('automation.cancelled'));
    }
    return core.automationRequest(raw);
  });
  powerMonitor.on('resume', () => {
    void core.automationRequest('{"action":"wake"}').catch((error: unknown) => {
      console.error('[automation] resume failed', error);
    });
  });
}
