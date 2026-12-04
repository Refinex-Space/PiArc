// The app around the windows (T18): the workbench windows, the preferences and the
// language, the application menu, theme following, notifications and the attention count.
// Platform integration only: what a session is and when it needs the user is decided in the
// renderer from Core's snapshots (ADR-0013).
//
// T35: any number of main windows share the one Core (each subscribes to the same snapshots,
// so they show the same approvals and the first answer wins in Core's ledger). The most
// recently focused one is "the" main window for the menu, notifications and the attention
// count. Main windows take their position and size from the window state file. Links, dropped
// folders and second starts become launch targets: a window that has not taken its queue yet
// gets them when its page asks (`takeLaunchTargets`), a running page as an app event.
import { BrowserWindow, Menu, dialog, nativeTheme, screen } from 'electron';

import {
  APP_EVENT_CHANNEL,
  IPC_CHANNELS,
  isSessionId,
  type AppCommand,
  type AppEvent,
  type AppState,
  type AttentionNotice,
  type LaunchTarget,
  type NotificationApproval,
} from '../shared/ipc.js';
import { Translator } from '../shared/i18n/index.js';
import { effectiveBindings } from '../shared/keybindings.js';
import type { RegisterHandler } from './ipc/register.js';
import { buildMenuTemplate, type MainCommand } from './menu.js';
import { Attention } from './platform/attention.js';
import { followTheme, mainWindowChrome } from './platform/window-chrome.js';
import type { PreferenceStore } from './preferences.js';
import { CASCADE, placeWindow, type WindowStateFile } from './platform/window-state.js';
import { MAIN_WINDOW_MIN, createMainWindow } from './window.js';

/** Settings pages a caller may ask for; anything else opens the first page. */
const SETTINGS_PAGE = /^[a-z][a-zA-Z0-9.-]{0,63}$/;

export interface AppShellOptions {
  readonly preloadPath: string;
  /** The URL the windows load (the app scheme, or the dev server). */
  readonly entryUrl: string;
  readonly preferences: PreferenceStore;
  /** Development build: developer menu entries. */
  readonly developer: boolean;
  /** Where main windows' position and size are kept. */
  readonly windowState: WindowStateFile;
  /** Quits after asking when work is running (T35). */
  readonly quit: () => void;
  /** Starts an update check (ADR-0111); its result arrives on `core/updates`. */
  readonly checkForUpdates?: () => void;
}

/** How long moving or resizing waits before the window state is written. */
const SAVE_DELAY_MS = 500;

export class AppShell {
  /** The most recently focused main window. */
  private main: BrowserWindow | null = null;
  private readonly mains = new Set<BrowserWindow>();
  /** Launch targets waiting for a window's page, by `webContents.id`. */
  private readonly pending = new Map<number, LaunchTarget[]>();
  /** Pages that took their queue: they hear launch targets as app events. */
  private readonly listening = new Set<number>();
  private readonly languageListeners = new Set<() => void>();
  private translator: Translator;
  readonly attention: Attention;

  constructor(private readonly options: AppShellOptions) {
    this.translator = new Translator(options.preferences.locale());
    this.attention = new Attention(
      process.platform,
      (sessionId) => {
        const window = this.focusMain();
        this.send(window, { type: 'openSession', sessionId });
      },
      {
        tell: (event) => {
          if (this.main !== null && !this.main.isDestroyed()) this.send(this.main, event);
        },
      },
    );
    options.preferences.onChange(() => {
      this.applyPreferences();
    });
  }

  /** The current translator (the language can change at any time). */
  t(): Translator {
    return this.translator;
  }

  /** Applies the preferences that live in the main process and builds the menu. */
  start(): void {
    this.applyPreferences();
  }

  /** Invalidate the main windows' model directory after a settings change. */
  providersChanged(): void {
    for (const window of this.mains) this.send(window, { type: 'providersChanged' });
  }

  modelPricesChanged(): void {
    for (const window of this.mains) this.send(window, { type: 'modelPricesChanged' });
  }

  mainWindow(): BrowserWindow | null {
    return this.main;
  }

  /** The open main windows. */
  mainWindows(): BrowserWindow[] {
    return [...this.mains].filter((w) => !w.isDestroyed());
  }

  /** Runs `listener` after the language changed (the tray rebuilds its texts). */
  onLanguage(listener: () => void): void {
    this.languageListeners.add(listener);
  }

  notifyAutomation(): void {
    if (
      !this.options.preferences.get().notifications.enabled ||
      this.mainWindows().some((w) => w.isFocused())
    )
      return;
    this.attention.automation(this.t(), () => {
      this.launch({ kind: 'automations' });
    });
  }

  /** Opens a main window (or focuses the most recent one) and returns it. */
  focusMain(): BrowserWindow {
    const window = this.main === null || this.main.isDestroyed() ? this.openMain() : this.main;
    if (window.isMinimized()) {
      window.restore();
    }
    window.show();
    window.focus();
    return window;
  }

  /** Opens another main window; `targets` wait for its page. */
  openMain(targets: readonly LaunchTarget[] = []): BrowserWindow {
    const areas = screen.getAllDisplays().map((display) => display.workArea);
    const primary = screen.getPrimaryDisplay().workArea;
    const ordered = [primary, ...areas.filter((a) => a !== primary)];
    const bounds = placeWindow(
      this.options.windowState.load(),
      ordered,
      MAIN_WINDOW_MIN,
      CASCADE * this.mainWindows().length,
    );
    const window = createMainWindow(this.options.preloadPath, {
      ...mainWindowChrome(process.platform),
      ...(bounds === undefined
        ? {}
        : { x: bounds.x, y: bounds.y, width: bounds.width, height: bounds.height }),
    });
    if (bounds?.maximized === true) {
      window.once('ready-to-show', () => {
        window.maximize();
      });
    }
    const id = window.webContents.id;
    this.pending.set(id, [...targets]);
    followTheme(window, process.platform);
    this.reportFocus(window);
    this.keepState(window);
    window.webContents.on('did-start-navigation', (details) => {
      if (details.isMainFrame && !details.isSameDocument) this.listening.delete(id);
    });
    window.webContents.on('will-prevent-unload', (event) => {
      const t = this.t();
      const discard = dialog.showMessageBoxSync(window, {
        type: 'question',
        message: t.t('files.discardTitle'),
        buttons: [t.t('dialog.cancel'), t.t('files.discard')],
        defaultId: 0,
        cancelId: 0,
        noLink: true,
      });
      if (discard === 1) event.preventDefault();
    });
    void window.loadURL(this.options.entryUrl);
    this.main = window;
    this.mains.add(window);
    window.on('focus', () => {
      this.main = window;
    });
    window.on('closed', () => {
      this.mains.delete(window);
      this.pending.delete(id);
      this.listening.delete(id);
      if (this.main === window) {
        this.main = this.mainWindows().at(-1) ?? null;
      }
    });
    return window;
  }

  /** Opens session `id` in a new main window (T35). */
  openSessionWindow(id: string): BrowserWindow {
    return this.openMain([{ kind: 'session', sessionId: id }]);
  }

  /**
   * Opens what a link, a dropped folder or a second start names: in the most recent main
   * window, opening one when none is open.
   */
  launch(target: LaunchTarget): void {
    // An external draft must not replace unsent input in a running window.
    if (
      target.kind === 'draft' ||
      target.kind === 'newSession' ||
      this.main === null ||
      this.main.isDestroyed()
    ) {
      this.openMain([target]);
      return;
    }
    this.deliver(this.focusMain(), target);
  }

  /** Keep commands received before the workbench mounts, including menu opens after cold start. */
  private deliver(window: BrowserWindow, target: LaunchTarget): void {
    const id = window.webContents.id;
    if (this.listening.has(id)) {
      this.send(window, { type: 'launch', target });
    } else {
      this.pending.set(id, [...(this.pending.get(id) ?? []), target]);
    }
  }

  /** Writes the window's position and size when it moves, resizes or closes. */
  private keepState(window: BrowserWindow): void {
    let timer: NodeJS.Timeout | undefined;
    const save = () => {
      if (timer !== undefined) clearTimeout(timer);
      timer = undefined;
      if (window.isDestroyed()) return;
      const normal = window.getNormalBounds();
      this.options.windowState.save({ ...normal, maximized: window.isMaximized() });
    };
    const later = () => {
      if (timer !== undefined) clearTimeout(timer);
      timer = setTimeout(save, SAVE_DELAY_MS);
    };
    window.on('resize', later);
    window.on('move', later);
    window.on('close', save);
  }

  /** Runs a command from the menu (or a shortcut the menu handled). */
  run(command: AppCommand | MainCommand): void {
    if (command === 'app.settings') {
      this.deliver(this.focusMain(), { kind: 'settings' });
      return;
    }
    if (command === 'app.quit') {
      this.options.quit();
      return;
    }
    if (command === 'app.about' || command === 'app.checkUpdates') {
      this.deliver(this.focusMain(), { kind: 'settings', page: 'about' });
      if (command === 'app.checkUpdates') this.options.checkForUpdates?.();
      return;
    }
    if (command === 'window.new') {
      this.openMain();
      return;
    }
    const window = this.focusMain();
    this.send(window, { type: 'command', command });
  }

  /** Registers the app-level commands of `window.piarc`. */
  registerHandlers(registerHandler: RegisterHandler): void {
    registerHandler(IPC_CHANNELS.appState, (event): AppState => ({
      platform: process.platform,
      preferences: this.options.preferences.get(),
      locale: this.options.preferences.locale(),
      focused: BrowserWindow.fromWebContents(event.sender)?.isFocused() ?? false,
      notificationsSupported: this.attention.notificationsSupported(),
    }));
    registerHandler(IPC_CHANNELS.launchTargets, (event): LaunchTarget[] => {
      const id = event.sender.id;
      this.listening.add(id);
      const targets = this.pending.get(id) ?? [];
      this.pending.set(id, []);
      return targets;
    });
    registerHandler(IPC_CHANNELS.preferencesSet, async (event, [change]) => {
      if (enablesAutoMode(change)) {
        // T46: the reviewer will answer approvals in the user's place; the user confirms here,
        // in the main process, and only with a reviewer model chosen.
        if (this.options.preferences.get().autoMode.model === '') {
          throw new TypeError('choose a reviewer model first');
        }
        if (!(await this.confirmAutoMode(BrowserWindow.fromWebContents(event.sender)))) {
          return this.options.preferences.get();
        }
      }
      if (
        enablesAlwaysForcePush(change) &&
        !(await this.confirmAlwaysForcePush(BrowserWindow.fromWebContents(event.sender)))
      ) {
        return this.options.preferences.get();
      }
      return this.options.preferences.set(change);
    });
    registerHandler(IPC_CHANNELS.settingsOpen, (event, [page]) => {
      if (page !== undefined && (typeof page !== 'string' || !SETTINGS_PAGE.test(page))) {
        throw new TypeError('page must be a settings page id');
      }
      const owner = BrowserWindow.fromWebContents(event.sender);
      if (!owner || !this.mains.has(owner)) throw new Error('No workbench for settings');
      this.deliver(owner, page === undefined ? { kind: 'settings' } : { kind: 'settings', page });
    });
    registerHandler(IPC_CHANNELS.attentionNotify, (event, [notice]) => {
      if (!isAttentionNotice(notice)) throw new TypeError('invalid attention notice');
      // Only the current main window notifies; the others are quietly ignored.
      const window = BrowserWindow.fromWebContents(event.sender);
      if (window === null || window !== this.main) {
        return;
      }
      this.attention.notify(
        window,
        notice,
        this.translator,
        this.options.preferences.get().notifications.enabled,
      );
    });
    registerHandler(IPC_CHANNELS.attentionCount, (event, [count]) => {
      if (typeof count !== 'number' || !Number.isInteger(count) || count < 0 || count > 9999) {
        throw new TypeError('count must be a non-negative integer');
      }
      const window = BrowserWindow.fromWebContents(event.sender);
      if (window !== this.main) {
        return;
      }
      this.attention.setCount(window ?? undefined, count, this.translator);
    });
  }

  /** T46: the native confirmation before Auto mode is enabled. */
  private async confirmAutoMode(window: BrowserWindow | null): Promise<boolean> {
    const t = this.translator;
    const options: Electron.MessageBoxOptions = {
      type: 'warning',
      message: t.t('permissions.auto.confirm'),
      detail: t.t('permissions.auto.detail', {
        model: this.options.preferences.get().autoMode.model,
      }),
      buttons: [t.t('permissions.auto.enable'), t.t('dialog.cancel')],
      defaultId: 1,
      cancelId: 1,
      noLink: true,
    };
    const result =
      window === null
        ? await dialog.showMessageBox(options)
        : await dialog.showMessageBox(window, options);
    return result.response === 0;
  }

  /** ADR-0085: the native confirmation before every push from the Git panel forces. */
  private async confirmAlwaysForcePush(window: BrowserWindow | null): Promise<boolean> {
    const t = this.translator;
    const options: Electron.MessageBoxOptions = {
      type: 'warning',
      message: t.t('git.confirm.alwaysForcePush'),
      detail: t.t('git.confirm.alwaysForcePushDetail'),
      buttons: [t.t('git.confirm.alwaysForcePushButton'), t.t('dialog.cancel')],
      defaultId: 1,
      cancelId: 1,
      noLink: true,
    };
    const result =
      window === null
        ? await dialog.showMessageBox(options)
        : await dialog.showMessageBox(window, options);
    return result.response === 0;
  }

  private applyPreferences(): void {
    const preferences = this.options.preferences.get();
    this.translator = new Translator(this.options.preferences.locale());
    // Follows the user's theme choice in the renderer's `prefers-color-scheme`, the vibrancy
    // material, native dialogs and menus.
    nativeTheme.themeSource = preferences.appearance.theme;
    Menu.setApplicationMenu(
      Menu.buildFromTemplate(
        buildMenuTemplate({
          platform: process.platform,
          translator: this.translator,
          bindings: effectiveBindings(preferences.keybindings),
          developer: this.options.developer,
          run: (command) => {
            this.run(command);
          },
        }),
      ),
    );
    for (const listener of this.languageListeners) listener();
    const event: AppEvent = {
      type: 'preferences',
      preferences,
      locale: this.translator.locale,
    };
    for (const window of BrowserWindow.getAllWindows()) {
      this.send(window, event);
    }
  }

  /** Tells the window's page when it comes to the front or leaves it, and when it is minimized. */
  private reportFocus(window: BrowserWindow): void {
    window.on('focus', () => {
      this.send(window, { type: 'focus', focused: true });
    });
    window.on('blur', () => {
      this.send(window, { type: 'focus', focused: false });
    });
    // Minimized pages may keep running animation frames: views that pull per frame stop.
    const visibility = (visible: boolean) => () => {
      this.send(window, { type: 'visibility', visible });
    };
    window.on('minimize', visibility(false));
    window.on('hide', visibility(false));
    window.on('restore', visibility(true));
    window.on('show', visibility(true));
  }

  private send(window: BrowserWindow, event: AppEvent): void {
    if (!window.isDestroyed()) {
      window.webContents.send(APP_EVENT_CHANNEL, event);
    }
  }
}

function isAttentionNotice(value: unknown): value is AttentionNotice {
  return (
    typeof value === 'object' &&
    value !== null &&
    'kind' in value &&
    (value.kind === 'completed' || value.kind === 'awaiting' || value.kind === 'failed') &&
    'sessionId' in value &&
    isSessionId(value.sessionId) &&
    'title' in value &&
    typeof value.title === 'string' &&
    value.title.length <= 400 &&
    (!('approval' in value) ||
      value.approval === undefined ||
      isNotificationApproval(value.approval))
  );
}

/**
 * The approval of a waiting session's notification (T42). Only its shape is checked here: Core
 * checks the identity (request, revision, connection) and whether a notification may allow it
 * when the answer arrives, so a wrong `allow` cannot get past it.
 */
export function isNotificationApproval(value: unknown): value is NotificationApproval {
  if (typeof value !== 'object' || value === null) return false;
  const a = value as Record<string, unknown>;
  const count = (v: unknown): boolean => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
  return (
    typeof a.requestId === 'string' &&
    /^[A-Za-z0-9._:-]{1,128}$/u.test(a.requestId) &&
    isSessionId(a.sessionId) &&
    count(a.revision) &&
    count(a.connectionEpoch) &&
    typeof a.tool === 'string' &&
    a.tool.length > 0 &&
    a.tool.length <= 256 &&
    typeof a.summary === 'string' &&
    a.summary.length <= 4096 &&
    typeof a.allow === 'boolean'
  );
}

/** Whether a preference change turns "always force push" on (ADR-0085). */
function enablesAlwaysForcePush(change: unknown): boolean {
  return (
    typeof change === 'object' &&
    change !== null &&
    'key' in change &&
    change.key === 'git.alwaysForcePush' &&
    'value' in change &&
    change.value === true
  );
}

/** Whether a preference change turns Auto mode on (T46). */
function enablesAutoMode(change: unknown): boolean {
  return (
    typeof change === 'object' &&
    change !== null &&
    'key' in change &&
    change.key === 'permissions.enableAutoMode' &&
    'value' in change &&
    change.value === true
  );
}
