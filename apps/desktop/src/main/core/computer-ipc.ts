import path from 'node:path';
import { app, BrowserWindow, dialog, globalShortcut } from 'electron';
import { IPC_CHANNELS } from '../../shared/ipc.js';
import { parseComputerAdmin, type ComputerApp } from '../../shared/computer.js';
import { packagedIconUrl } from './computer-icons.js';
import { holdSessionImage, imageType, revokeComputerImages } from './session-images.js';
import type { Translator } from '../../shared/i18n/index.js';
import type { RegisterHandler } from '../ipc/register.js';
import type { CoreRuntime } from './native/piarc-core.js';

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function registerComputerHandlers(
  register: RegisterHandler,
  core: Pick<CoreRuntime, 'computerAdmin'>,
  translator: () => Translator,
  changed: () => Promise<void>,
  recent: (id: number) => boolean,
  isWorkbench: (id: number) => boolean,
) {
  let ownsShortcut = false;
  const icons = new Map<string, string>();
  register(IPC_CHANNELS.computerAdmin, async (event, args) => {
    if (args.length !== 1) throw new TypeError('expected one computer command');
    if (event.senderFrame !== event.sender.mainFrame || !isWorkbench(event.sender.id))
      throw new TypeError('expected a workbench window');
    const command = parseComputerAdmin(args[0]);
    if (['enable', 'connect', 'resume', 'detail'].includes(command.op) && !recent(event.sender.id))
      throw new Error(translator().t('computer.inputRequired'));
    if (
      command.op === 'enable' ||
      (process.platform !== 'darwin' && (command.op === 'connect' || command.op === 'resume'))
    ) {
      const win = BrowserWindow.fromWebContents(event.sender);
      if (!win) throw new Error('missing application window');
      const intl = translator();
      const answer = await dialog.showMessageBox(win, {
        type: 'question',
        message: intl.t('computer.consent'),
        detail: intl.t('computer.consentDetail'),
        buttons: [intl.t('computer.cancel'), intl.t('computer.continue')],
        cancelId: 0,
        defaultId: 0,
      });
      if (answer.response !== 1) return core.computerAdmin('{"op":"status"}');
    }
    const chord = 'CommandOrControl+Alt+Shift+F12';
    if (
      (command.op === 'enable' || command.op === 'connect' || command.op === 'resume') &&
      (!ownsShortcut || !globalShortcut.isRegistered(chord))
    ) {
      const ok = globalShortcut.register(chord, () => {
        revokeComputerImages();
        void core.computerAdmin('{"op":"stop"}').catch((e: unknown) => {
          console.error('[computer] stop failed', e);
        });
      });
      ownsShortcut = ok;
      if (!ok) throw new Error(translator().t('computer.shortcutBusy'));
    }
    let response: string;
    try {
      response = await core.computerAdmin(JSON.stringify(command));
    } finally {
      if (command.op === 'enable' || command.op === 'disable') await changed();
    }

    if (command.op === 'stop' || command.op === 'disable' || command.op === 'pause') {
      revokeComputerImages();
      if (ownsShortcut) globalShortcut.unregister(chord);
      ownsShortcut = false;
    }
    if (command.op === 'detail') {
      const data: unknown = JSON.parse(response);
      if (!record(data)) throw new TypeError('invalid desktop detail');
      const preview = data.preview;
      if (record(preview)) {
        const png = preview.png;
        delete preview.png;
        if (typeof png === 'string' && png.length <= 8 * 1024 * 1024) {
          const bytes = Buffer.from(png, 'base64');
          if (imageType(bytes) === 'image/png')
            preview.url = holdSessionImage(event.sender, 'image/png', bytes, true);
        }
      }
      return JSON.stringify(data);
    }
    if (command.op !== 'search') return response;
    const rows: unknown = JSON.parse(response);
    if (!Array.isArray(rows)) throw new TypeError('invalid computer catalog');
    const apps: ComputerApp[] = await Promise.all(
      rows.slice(0, 20).map(async (raw: unknown): Promise<ComputerApp> => {
        if (
          !record(raw) ||
          typeof raw.id !== 'string' ||
          typeof raw.name !== 'string' ||
          typeof raw.running !== 'boolean'
        )
          throw new TypeError('invalid computer app');
        let icon = icons.get(raw.id) ?? packagedIconUrl(raw.iconPng);
        if (
          !icon &&
          typeof raw.iconPath === 'string' &&
          path.isAbsolute(raw.iconPath) &&
          !raw.iconPath.startsWith('\\\\') &&
          (process.platform !== 'darwin' ||
            raw.iconPath.startsWith('/Applications/') ||
            raw.iconPath.startsWith('/System/Applications/'))
        ) {
          try {
            // 32 px drawn in a 16 px box stays sharp on high-DPI displays.
            const image = await app.getFileIcon(raw.iconPath, { size: 'normal' });
            if (!image.isEmpty()) {
              icon = image.toDataURL();
              if (icons.size >= 256) icons.clear();
              icons.set(raw.id, icon);
            }
          } catch {
            /* A removed app still has a usable catalog row with the generic app icon. */
          }
        }
        return { id: raw.id, name: raw.name, running: raw.running, ...(icon ? { icon } : {}) };
      }),
    );
    return JSON.stringify(apps);
  });
}
