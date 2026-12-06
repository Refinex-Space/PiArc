// Sandboxed preload (Electron 45): only `require('electron')` is available, so this file
// imports nothing else at runtime. It exposes the `window.piarc` allowlist and never
// `ipcRenderer` itself (Electron security checklist item 20). Event listeners receive the
// batch only, never an Electron event object.
import { contextBridge, ipcRenderer, webUtils } from 'electron';

import {
  APP_EVENT_CHANNEL,
  EVENTS_PORT_CHANNEL,
  IPC_CHANNELS,
  isAboutInfo,
  isUpdateInstallOutcome,
  type AppEvent,
  type AppState,
  type EventBatch,
  type EventListener,
  type LaunchTarget,
  type PiarcApi,
} from '../shared/ipc.js';
import type { Preferences } from '../shared/preferences.js';
import {
  isPasteOutcome,
  terminalInfoOf,
  terminalCommandOf,
  terminalLinkOf,
  terminalMatchesOf,
  terminalOpenedOf,
  terminalProfilesOf,
} from '../shared/terminal-results.js';

/** `value` checked by `check`, or a TypeError naming `what`. */
function expectShape<T>(value: unknown, check: (value: unknown) => T | undefined, what: string): T {
  const checked = check(value);
  if (checked === undefined) {
    throw new TypeError(`Unexpected IPC result: expected ${what}`);
  }
  return checked;
}

function expectString(value: unknown): string {
  if (typeof value !== 'string') {
    throw new TypeError('Unexpected IPC result: expected a string');
  }
  return value;
}

function expectBoolean(value: unknown): boolean {
  if (typeof value !== 'boolean') {
    throw new TypeError('Unexpected IPC result: expected a boolean');
  }
  return value;
}

/**
 * The part of the DOM `MessagePort` this file uses. The preload project has neither DOM nor
 * Node types, so Electron's `IpcRendererEvent.ports` cannot be typed here.
 */
interface IncomingPort {
  addEventListener(type: 'message', listener: (event: { readonly data: unknown }) => void): void;
  start(): void;
}

function isIncomingPort(value: unknown): value is IncomingPort {
  return (
    typeof value === 'object' &&
    value !== null &&
    'addEventListener' in value &&
    typeof value.addEventListener === 'function' &&
    'start' in value &&
    typeof value.start === 'function'
  );
}

function expectStringOrNull(value: unknown): string | null {
  if (value !== null && typeof value !== 'string') {
    throw new TypeError('Unexpected IPC result: expected a string or null');
  }
  return value;
}

/** The main process builds these objects itself; the renderer validates what it reads. */
function expectAppState(value: unknown): AppState {
  if (typeof value !== 'object' || value === null || !('preferences' in value)) {
    throw new TypeError('Unexpected IPC result: expected the app state');
  }
  return value as AppState;
}

function expectPreferences(value: unknown): Preferences {
  if (typeof value !== 'object' || value === null || !('appearance' in value)) {
    throw new TypeError('Unexpected IPC result: expected preferences');
  }
  return value as Preferences;
}

const appListeners = new Set<(event: AppEvent) => void>();
let appChannelOpen = false;

function launchTargetsOf(value: unknown): LaunchTarget[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const targets: LaunchTarget[] = [];
  for (const item of value as unknown[]) {
    if (typeof item !== 'object' || item === null) return undefined;
    const target = item as Record<string, unknown>;
    if (target.kind === 'workspace' && typeof target.path === 'string') {
      targets.push({ kind: 'workspace', path: target.path });
    } else if (
      target.kind === 'draft' &&
      typeof target.path === 'string' &&
      typeof target.text === 'string'
    ) {
      targets.push({ kind: 'draft', path: target.path, text: target.text });
    } else if (
      target.kind === 'settings' &&
      (target.page === undefined || typeof target.page === 'string')
    ) {
      targets.push(
        target.page === undefined ? { kind: 'settings' } : { kind: 'settings', page: target.page },
      );
    } else if (target.kind === 'newSession' || target.kind === 'chooseFolder') {
      targets.push({ kind: target.kind });
    } else if (target.kind === 'session' && typeof target.sessionId === 'string') {
      targets.push({ kind: 'session', sessionId: target.sessionId });
    } else {
      return undefined;
    }
  }
  return targets;
}

function onAppEvent(listener: (event: AppEvent) => void): () => void {
  if (typeof listener !== 'function') {
    throw new TypeError('listener must be a function');
  }
  if (!appChannelOpen) {
    appChannelOpen = true;
    // The Electron event object is dropped: pages get the message only.
    ipcRenderer.on(APP_EVENT_CHANNEL, (_event, message: unknown) => {
      if (typeof message !== 'object' || message === null || !('type' in message)) {
        console.error('[piarc] ignored a malformed app event');
        return;
      }
      for (const each of appListeners) {
        try {
          each(message as AppEvent);
        } catch (error) {
          console.error('[piarc] app event listener threw', error);
        }
      }
    });
  }
  appListeners.add(listener);
  return () => {
    appListeners.delete(listener);
  };
}

/** One listener per route key, called for each batch the main process posts. */
const listeners = new Map<string, EventListener>();
let connection: Promise<void> | undefined;

function isEventBatch(value: unknown): value is EventBatch {
  return (
    typeof value === 'object' &&
    value !== null &&
    'route' in value &&
    typeof value.route === 'string' &&
    'seq' in value &&
    typeof value.seq === 'number' &&
    'payload' in value &&
    value.payload instanceof Uint8Array
  );
}

function dispatch(message: unknown): void {
  const batches: unknown =
    typeof message === 'object' && message !== null && 'batches' in message
      ? message.batches
      : undefined;
  if (!Array.isArray(batches)) {
    console.error('[piarc] ignored a malformed event message');
    return;
  }
  for (const batch of batches) {
    if (!isEventBatch(batch)) {
      console.error('[piarc] ignored a malformed event batch');
      continue;
    }
    const listener = listeners.get(batch.route);
    if (listener === undefined) {
      continue;
    }
    try {
      listener(batch);
    } catch (error) {
      console.error(`[piarc] event listener for ${batch.route} threw`, error);
    }
  }
}

/** Asks the main process for this page's event port once and starts dispatching from it. */
function connectEvents(): Promise<void> {
  connection ??= new Promise<void>((resolve, reject) => {
    ipcRenderer.once(EVENTS_PORT_CHANNEL, (event) => {
      const ports: unknown = event.ports;
      const port: unknown = Array.isArray(ports) ? ports[0] : undefined;
      if (!isIncomingPort(port)) {
        reject(new Error('The main process sent no event port'));
        return;
      }
      port.addEventListener('message', (message) => {
        dispatch(message.data);
      });
      port.start();
      resolve();
    });
    ipcRenderer.invoke(IPC_CHANNELS.eventsConnect).catch((error: unknown) => {
      ipcRenderer.removeAllListeners(EVENTS_PORT_CHANNEL);
      reject(error instanceof Error ? error : new Error(String(error)));
    });
  }).catch((error: unknown) => {
    connection = undefined;
    throw error;
  });
  return connection;
}

const api: PiarcApi = {
  prepareToolWindow: (sessionId, panelId) =>
    ipcRenderer
      .invoke(IPC_CHANNELS.toolWindowPrepare, sessionId, panelId)
      .then((value: unknown) => expectString(value)),
  pinToolWindow: async (ticket, pinned) => {
    await ipcRenderer.invoke(IPC_CHANNELS.toolWindowPin, ticket, pinned);
  },
  getAppVersion: () =>
    ipcRenderer.invoke(IPC_CHANNELS.getAppVersion).then((value: unknown) => expectString(value)),
  openExternal: (url: string) =>
    ipcRenderer
      .invoke(IPC_CHANNELS.openExternal, url)
      .then((value: unknown) => expectBoolean(value)),
  subscribeEvents: async (route: string, listener: EventListener) => {
    if (typeof listener !== 'function') {
      throw new TypeError('listener must be a function');
    }
    await connectEvents();
    const previous = listeners.get(route);
    listeners.set(route, listener);
    try {
      await ipcRenderer.invoke(IPC_CHANNELS.eventsSubscribe, route);
    } catch (error) {
      if (previous === undefined) {
        listeners.delete(route);
      } else {
        listeners.set(route, previous);
      }
      throw error;
    }
  },
  unsubscribeEvents: async (route: string) => {
    listeners.delete(route);
    await ipcRenderer.invoke(IPC_CHANNELS.eventsUnsubscribe, route);
  },
  terminalProfiles: () =>
    ipcRenderer
      .invoke(IPC_CHANNELS.terminalProfiles)
      .then((value: unknown) => expectShape(value, terminalProfilesOf, 'terminal profiles')),
  openSessionTerminal: (sessionId, size, directory, profile) =>
    ipcRenderer
      .invoke(IPC_CHANNELS.terminalOpenSession, sessionId, size, directory, profile)
      .then((value: unknown) => expectShape(value, terminalOpenedOf, 'an opened terminal')),
  shareTerminal: (id, shared) =>
    ipcRenderer.invoke(IPC_CHANNELS.terminalShare, id, shared).then(expectBoolean),
  closeTerminal: async (id) => {
    await ipcRenderer.invoke(IPC_CHANNELS.terminalClose, id);
  },
  terminalInput: async (id, text) => {
    await ipcRenderer.invoke(IPC_CHANNELS.terminalInput, id, text);
  },
  terminalKey: async (id, key) => {
    await ipcRenderer.invoke(IPC_CHANNELS.terminalKey, id, key);
  },
  terminalMouse: async (id, event) => {
    await ipcRenderer.invoke(IPC_CHANNELS.terminalMouse, id, event);
  },
  terminalFocus: async (id, gained) => {
    await ipcRenderer.invoke(IPC_CHANNELS.terminalFocus, id, gained);
  },
  terminalPaste: (id, text, allowUnsafe) =>
    ipcRenderer
      .invoke(IPC_CHANNELS.terminalPaste, id, text, allowUnsafe)
      .then((value: unknown) =>
        expectShape(value, (v) => (isPasteOutcome(v) ? v : undefined), 'a paste outcome'),
      ),
  terminalResize: async (id, size) => {
    await ipcRenderer.invoke(IPC_CHANNELS.terminalResize, id, size);
  },
  requestTerminalFrame: (id, full, park) =>
    ipcRenderer
      .invoke(IPC_CHANNELS.terminalRequestFrame, id, full, park === true)
      .then((value: unknown) => {
        if (!(value instanceof Uint8Array)) {
          throw new TypeError('Unexpected IPC result: expected the frame bytes');
        }
        return value;
      }),
  terminalScroll: async (id, to) => {
    await ipcRenderer.invoke(IPC_CHANNELS.terminalScroll, id, to);
  },
  terminalColors: async (id, colors) => {
    await ipcRenderer.invoke(IPC_CHANNELS.terminalColors, id, colors);
  },
  terminalClearSelection: async (id) => {
    await ipcRenderer.invoke(IPC_CHANNELS.terminalClearSelection, id);
  },
  terminalCommandSnapshot: (id, session, seq) =>
    ipcRenderer
      .invoke(IPC_CHANNELS.terminalCommandSnapshot, id, session, seq)
      .then((value: unknown) =>
        expectShape(value, terminalCommandOf, 'a terminal command snapshot'),
      ),
  terminalSelectionText: (id) =>
    ipcRenderer.invoke(IPC_CHANNELS.terminalSelectionText, id).then(expectString),
  terminalLinkAt: (id, col, row) =>
    ipcRenderer
      .invoke(IPC_CHANNELS.terminalLinkAt, id, col, row)
      .then((value: unknown) => expectShape(value, terminalLinkOf, 'a terminal link')),
  terminalSearch: (id, query) =>
    ipcRenderer
      .invoke(IPC_CHANNELS.terminalSearch, id, query)
      .then((value: unknown) => expectShape(value, terminalMatchesOf, 'search matches')),
  terminalScreenText: (id) =>
    ipcRenderer.invoke(IPC_CHANNELS.terminalScreenText, id).then(expectString),
  terminalInfo: (id) =>
    ipcRenderer
      .invoke(IPC_CHANNELS.terminalInfo, id)
      .then((value: unknown) => expectShape(value, terminalInfoOf, 'terminal information')),
  getAppState: () =>
    ipcRenderer.invoke(IPC_CHANNELS.appState).then((value: unknown) => expectAppState(value)),
  setPreference: (change) =>
    ipcRenderer
      .invoke(IPC_CHANNELS.preferencesSet, change)
      .then((value: unknown) => expectPreferences(value)),
  onAppEvent,
  openSettings: async (page) => {
    await ipcRenderer.invoke(IPC_CHANNELS.settingsOpen, page);
  },
  chooseFolder: () =>
    ipcRenderer
      .invoke(IPC_CHANNELS.folderDialog)
      .then((value: unknown) => expectStringOrNull(value)),
  chromeProfiles: () =>
    ipcRenderer.invoke(IPC_CHANNELS.chromeProfiles).then((value: unknown) => expectString(value)),
  chromeSites: (profile) =>
    ipcRenderer
      .invoke(IPC_CHANNELS.chromeSites, profile)
      .then((value: unknown) => expectString(value)),
  chromeImport: (workspace, profile, sites) =>
    ipcRenderer
      .invoke(IPC_CHANNELS.chromeImport, workspace, profile, sites)
      .then((value: unknown) => expectString(value)),
  browserImports: (workspace) =>
    ipcRenderer
      .invoke(IPC_CHANNELS.browserImports, workspace)
      .then((value: unknown) => expectString(value)),
  forgetBrowserImport: (workspace, site) =>
    ipcRenderer
      .invoke(IPC_CHANNELS.browserForgetImport, workspace, site)
      .then((value: unknown) => expectString(value)),
  clearBrowserData: async (workspace) => {
    await ipcRenderer.invoke(IPC_CHANNELS.browserClearWorkspace, workspace);
    return null;
  },
  openWorkspace: (path) =>
    ipcRenderer
      .invoke(IPC_CHANNELS.workspaceOpen, path)
      .then((value: unknown) => expectString(value)),
  removeWorkspace: (path) =>
    ipcRenderer
      .invoke(IPC_CHANNELS.workspaceRemove, path)
      .then((value: unknown) => expectBoolean(value)),
  createSession: (workspace, model, worktree) =>
    ipcRenderer
      .invoke(IPC_CHANNELS.sessionCreate, workspace, model, worktree)
      .then((value: unknown) => expectString(value)),
  createDraftSession: (workspace) =>
    ipcRenderer
      .invoke(IPC_CHANNELS.sessionCreateDraft, workspace)
      .then((value: unknown) => expectString(value)),
  discardDraftSession: async (id) => {
    await ipcRenderer.invoke(IPC_CHANNELS.sessionDiscardDraft, id);
  },
  resumeSession: (id) =>
    ipcRenderer
      .invoke(IPC_CHANNELS.sessionResume, id)
      .then((value: unknown) => expectString(value)),
  closeSession: (id) =>
    ipcRenderer.invoke(IPC_CHANNELS.sessionClose, id).then((value: unknown) => expectString(value)),
  prompt: (id, input) =>
    ipcRenderer
      .invoke(IPC_CHANNELS.sessionPrompt, id, input)
      .then((value: unknown) => expectString(value)),
  steer: (id, input) =>
    ipcRenderer
      .invoke(IPC_CHANNELS.sessionSteer, id, input)
      .then((value: unknown) => expectString(value)),
  followUp: (id, input) =>
    ipcRenderer
      .invoke(IPC_CHANNELS.sessionFollowUp, id, input)
      .then((value: unknown) => expectString(value)),
  abort: (id) =>
    ipcRenderer.invoke(IPC_CHANNELS.sessionAbort, id).then((value: unknown) => expectString(value)),
  promptPrediction: (id, turn, request, cancel) =>
    ipcRenderer
      .invoke(IPC_CHANNELS.promptPrediction, id, turn, request, cancel)
      .then((value: unknown) => expectString(value)),
  askSideChat: (session, panel, question) =>
    ipcRenderer
      .invoke(IPC_CHANNELS.sideChatAsk, session, panel, question)
      .then((value: unknown) => expectString(value)),
  controlSideChat: async (session, panel, close) => {
    await ipcRenderer.invoke(IPC_CHANNELS.sideChatControl, session, panel, close);
  },
  setPermissionMode: (id, mode) =>
    ipcRenderer
      .invoke(IPC_CHANNELS.sessionPermissionMode, id, mode)
      .then((value: unknown) => expectBoolean(value)),
  answerApproval: (answer) =>
    ipcRenderer
      .invoke(IPC_CHANNELS.approvalAnswer, answer)
      .then((value: unknown) => expectString(value)),
  compact: (id, instructions) =>
    ipcRenderer
      .invoke(IPC_CHANNELS.sessionCompact, id, instructions)
      .then((value: unknown) => expectString(value)),
  contextUsage: (id) =>
    ipcRenderer
      .invoke(IPC_CHANNELS.sessionContextUsage, id)
      .then((value: unknown) => expectString(value)),
  rewindPreview: (id, turnId) =>
    ipcRenderer
      .invoke(IPC_CHANNELS.sessionRewindPreview, id, turnId)
      .then((value: unknown) => expectString(value)),
  rewind: (id, request) =>
    ipcRenderer
      .invoke(IPC_CHANNELS.sessionRewind, id, request)
      .then((value: unknown) => expectString(value)),
  undoRewind: (id, restoreId) =>
    ipcRenderer
      .invoke(IPC_CHANNELS.sessionUndoRewind, id, restoreId)
      .then((value: unknown) => expectString(value)),
  sessionChanges: (id, path) =>
    ipcRenderer
      .invoke(IPC_CHANNELS.sessionChanges, id, path)
      .then((value: unknown) => expectString(value)),
  discardChange: (id, request) =>
    ipcRenderer
      .invoke(IPC_CHANNELS.sessionDiscardChange, id, request)
      .then((value: unknown) => expectString(value)),
  git: (id, request, opId) =>
    ipcRenderer
      .invoke(IPC_CHANNELS.gitRequest, id, request, opId)
      .then((value: unknown) => expectString(value)),
  cancelGit: (opId) =>
    ipcRenderer.invoke(IPC_CHANNELS.gitCancel, opId).then((value: unknown) => value === true),
  dictationStart: (request) =>
    ipcRenderer
      .invoke(IPC_CHANNELS.dictationStart, request)
      .then((value: unknown) => expectString(value)),
  dictationStop: async (sessionId, mode) => {
    await ipcRenderer.invoke(IPC_CHANNELS.dictationStop, sessionId, mode);
  },
  dictationCancel: async (sessionId) => {
    await ipcRenderer.invoke(IPC_CHANNELS.dictationCancel, sessionId);
  },
  dictationStatus: () =>
    ipcRenderer.invoke(IPC_CHANNELS.dictationStatus).then((value: unknown) => expectString(value)),
  speechDevices: () =>
    ipcRenderer.invoke(IPC_CHANNELS.speechDevices).then((value: unknown) => expectString(value)),
  speechModels: () =>
    ipcRenderer.invoke(IPC_CHANNELS.speechModels).then((value: unknown) => expectString(value)),
  speechModelAction: (modelId, action) =>
    ipcRenderer
      .invoke(IPC_CHANNELS.speechModelAction, modelId, action)
      .then((value: unknown) => expectString(value)),
  openMicrophoneSettings: async () => {
    await ipcRenderer.invoke(IPC_CHANNELS.openMicrophoneSettings);
  },
  focusDictationOwner: async () => {
    await ipcRenderer.invoke(IPC_CHANNELS.focusDictationOwner);
  },
  browser: (id, request) => ipcRenderer.invoke(IPC_CHANNELS.browserRequest, id, request),
  placeBrowser: (id, placement) =>
    ipcRenderer.invoke(IPC_CHANNELS.browserPlace, id, placement).then(() => undefined),
  switchBranch: (id, entryId) =>
    ipcRenderer
      .invoke(IPC_CHANNELS.sessionSwitchBranch, id, entryId)
      .then((value: unknown) => expectString(value)),
  forkSession: (id, beforeTurn) =>
    ipcRenderer
      .invoke(IPC_CHANNELS.sessionFork, id, beforeTurn)
      .then((value: unknown) => expectString(value)),
  editQueueItem: (id, itemId, text) =>
    ipcRenderer
      .invoke(IPC_CHANNELS.queueEdit, id, itemId, text)
      .then((value: unknown) => expectString(value)),
  deleteQueueItem: (id, itemId) =>
    ipcRenderer
      .invoke(IPC_CHANNELS.queueDelete, id, itemId)
      .then((value: unknown) => expectString(value)),
  previewOffice: (mime, data) =>
    ipcRenderer
      .invoke(IPC_CHANNELS.attachmentPreview, mime, data)
      .then((value: unknown) => expectString(value)),
  storeAttachment: (id, name, mimeType, data) =>
    ipcRenderer
      .invoke(IPC_CHANNELS.attachmentStore, id, name, mimeType, data)
      .then((value: unknown) => expectString(value)),
  markdownImage: (id, document, request) =>
    ipcRenderer
      .invoke(IPC_CHANNELS.markdownImage, id, document, request)
      .then((s: unknown) => expectString(s)),
  sessionAttachmentAction: (id, grant, action, name) =>
    ipcRenderer
      .invoke(IPC_CHANNELS.sessionAttachmentAction, id, grant, action, name)
      .then((s: unknown) => expectString(s)),
  replyMediaPreview: (id, source, kind, release) =>
    ipcRenderer
      .invoke(IPC_CHANNELS.replyMediaPreview, id, source, kind, release)
      .then((s: unknown) => expectString(s)),
  sessionImage: (id, blob, release) =>
    ipcRenderer
      .invoke(IPC_CHANNELS.sessionImage, id, blob, ...(release === undefined ? [] : [release]))
      .then((s: unknown) => expectString(s)),
  markdownImageSettings: (req) =>
    ipcRenderer
      .invoke(IPC_CHANNELS.markdownImageSettings, req)
      .then((s: unknown) => expectString(s)),
  watchProjectFiles: async (id, paths) => {
    await ipcRenderer.invoke(IPC_CHANNELS.projectFileWatch, id, paths);
  },
  projectFilePreview: (id, path, mode, token) =>
    ipcRenderer
      .invoke(IPC_CHANNELS.projectFilePreview, id, path, mode, token)
      .then((s: unknown) => expectString(s)),
  projectFiles: (id, operation) =>
    ipcRenderer
      .invoke(IPC_CHANNELS.projectFiles, id, operation)
      .then((value: unknown) => expectString(value)),
  projectFileAction: (id, path, action) =>
    ipcRenderer
      .invoke(IPC_CHANNELS.projectFileAction, id, path, action)
      .then((value: unknown) => expectString(value)),
  searchFiles: (searchId, root, query, limit) =>
    ipcRenderer
      .invoke(IPC_CHANNELS.filesSearch, searchId, root, query, limit)
      .then((value: unknown) => expectString(value)),
  cancelFileSearch: async (searchId) => {
    await ipcRenderer.invoke(IPC_CHANNELS.filesCancel, searchId);
  },
  permissionRules: (workspace) =>
    ipcRenderer
      .invoke(IPC_CHANNELS.permissionRules, workspace)
      .then((v: unknown) => expectString(v)),
  checkPermissionRule: (rule, behavior) =>
    ipcRenderer
      .invoke(IPC_CHANNELS.permissionCheck, rule, behavior)
      .then((v: unknown) => expectString(v)),
  updatePermissionRule: (change) =>
    ipcRenderer.invoke(IPC_CHANNELS.permissionUpdate, change).then((v: unknown) => expectString(v)),
  auditEvents: (query) =>
    ipcRenderer.invoke(IPC_CHANNELS.auditEvents, query).then((v: unknown) => expectString(v)),
  sandboxSettings: (workspace) =>
    ipcRenderer
      .invoke(IPC_CHANNELS.sandboxSettings, workspace)
      .then((v: unknown) => expectString(v)),
  setSandboxSettings: (workspace, change) =>
    ipcRenderer
      .invoke(IPC_CHANNELS.sandboxUpdate, workspace, change)
      .then((v: unknown) => expectString(v)),
  configDiagnostics: (workspace) =>
    ipcRenderer
      .invoke(IPC_CHANNELS.configDiagnostics, workspace)
      .then((v: unknown) => expectString(v)),
  prepareDiagnostics: (workspace) =>
    ipcRenderer
      .invoke(IPC_CHANNELS.diagnosticsPrepare, workspace)
      .then((v: unknown) => expectString(v)),
  exportDiagnostics: (id) =>
    ipcRenderer
      .invoke(IPC_CHANNELS.diagnosticsExport, id)
      .then((v: unknown) => expectStringOrNull(v)),
  detectProxy: () =>
    ipcRenderer.invoke(IPC_CHANNELS.proxyDetect).then((v: unknown) => expectStringOrNull(v)),
  // Passed as given: the main process checks the request (a malformed one is its TypeError).
  saveTableCsv: (rows) =>
    ipcRenderer.invoke(IPC_CHANNELS.tableSaveCsv, rows).then((v: unknown) => expectBoolean(v)),
  saveImage: (request) =>
    ipcRenderer.invoke(IPC_CHANNELS.imageSave, request).then((v: unknown) => expectBoolean(v)),
  providerSettings: () =>
    ipcRenderer.invoke(IPC_CHANNELS.providerSettings).then((v: unknown) => expectString(v)),
  saveProvider: (config, secret) =>
    ipcRenderer
      .invoke(IPC_CHANNELS.saveProvider, config, secret)
      .then((v: unknown) => expectString(v)),
  deleteProvider: (id) =>
    ipcRenderer
      .invoke(IPC_CHANNELS.deleteProvider, id)
      .then((v: unknown) => (v === null ? null : expectString(v))),
  setCatalogRefresh: (enabled) =>
    ipcRenderer
      .invoke(IPC_CHANNELS.setCatalogRefresh, enabled)
      .then((v: unknown) => expectString(v)),
  setModelPreferences: (preferences) =>
    ipcRenderer
      .invoke(IPC_CHANNELS.setModelPreferences, preferences)
      .then((v: unknown) => expectString(v)),
  startLogin: (provider) =>
    ipcRenderer.invoke(IPC_CHANNELS.startLogin, provider).then((v: unknown) => expectString(v)),
  answerLogin: (loginId, value) =>
    ipcRenderer.invoke(IPC_CHANNELS.answerLogin, loginId, value).then(() => undefined),
  logoutProvider: (provider) =>
    ipcRenderer
      .invoke(IPC_CHANNELS.logoutProvider, provider)
      .then((v: unknown) => (v === null ? null : expectString(v))),
  setProviderEnabled: (id, enabled) =>
    ipcRenderer
      .invoke(IPC_CHANNELS.setProviderEnabled, id, enabled)
      .then((v: unknown) => expectString(v)),
  testProvider: (id) =>
    ipcRenderer.invoke(IPC_CHANNELS.testProvider, id).then((v: unknown) => expectString(v)),
  discoverModels: (request, secret) =>
    ipcRenderer
      .invoke(IPC_CHANNELS.discoverModels, request, secret)
      .then((v: unknown) => expectString(v)),
  useProviderAccount: (provider, account) =>
    ipcRenderer
      .invoke(IPC_CHANNELS.useProviderAccount, provider, account)
      .then((v: unknown) => expectString(v)),
  removeProviderAccount: (provider, account) =>
    ipcRenderer
      .invoke(IPC_CHANNELS.removeProviderAccount, provider, account)
      .then((v: unknown) => (v === null ? null : expectString(v))),
  workspaceModels: (workspace) =>
    ipcRenderer
      .invoke(IPC_CHANNELS.workspaceModels, workspace)
      .then((v: unknown) => expectString(v)),
  sessionModels: (id) =>
    ipcRenderer.invoke(IPC_CHANNELS.sessionModels, id).then((v: unknown) => expectString(v)),
  previewModelSwitch: (id, provider, model) =>
    ipcRenderer
      .invoke(IPC_CHANNELS.previewModelSwitch, id, provider, model)
      .then((v: unknown) => expectString(v)),
  setSessionModel: (id, provider, model, effort) =>
    ipcRenderer
      .invoke(IPC_CHANNELS.setSessionModel, id, provider, model, effort)
      .then((v: unknown) => expectString(v)),
  setSessionEffort: (id, effort) =>
    ipcRenderer
      .invoke(IPC_CHANNELS.setSessionEffort, id, effort)
      .then((v: unknown) => expectString(v)),
  composerInfo: () =>
    ipcRenderer.invoke(IPC_CHANNELS.composerInfo).then((value: unknown) => expectString(value)),
  markSessionRead: async (id) => {
    await ipcRenderer.invoke(IPC_CHANNELS.sessionMarkRead, id);
  },
  renameSession: async (id, title) => {
    await ipcRenderer.invoke(IPC_CHANNELS.sessionRename, id, title);
  },
  setSessionPinned: async (id, pinned) => {
    await ipcRenderer.invoke(IPC_CHANNELS.sessionSetPinned, id, pinned);
  },
  setSessionArchived: (id, archived) =>
    ipcRenderer
      .invoke(IPC_CHANNELS.sessionSetArchived, id, archived)
      .then((value: unknown) => expectBoolean(value)),
  deleteSession: (id, title) =>
    ipcRenderer
      .invoke(IPC_CHANNELS.sessionDelete, id, title)
      .then((value: unknown) => expectBoolean(value)),
  bulkSessions: (op, ids) =>
    ipcRenderer.invoke(IPC_CHANNELS.sessionsBulk, op, ids).then((value: unknown) => {
      if (value === null) return null;
      if (
        typeof value === 'object' &&
        'done' in value &&
        'failed' in value &&
        typeof value.done === 'number' &&
        typeof value.failed === 'number'
      ) {
        return { done: value.done, failed: value.failed };
      }
      throw new TypeError('Unexpected bulk result');
    }),
  exportData: () =>
    ipcRenderer.invoke(IPC_CHANNELS.dataExport).then((value: unknown) => expectStringOrNull(value)),
  revealDataExport: () =>
    ipcRenderer
      .invoke(IPC_CHANNELS.dataExportReveal)
      .then((value: unknown) => expectBoolean(value)),
  transcriptWindow: (id, start, limit) =>
    ipcRenderer
      .invoke(IPC_CHANNELS.sessionTranscript, id, start, limit)
      .then((value: unknown) => expectString(value)),
  subagentTranscript: (parent, child, start, limit) =>
    ipcRenderer
      .invoke(IPC_CHANNELS.subagentTranscript, parent, child, start, limit)
      .then((value: unknown) => expectString(value)),
  stopSubagent: (parent, child) =>
    ipcRenderer
      .invoke(IPC_CHANNELS.subagentStop, parent, child)
      .then((value: unknown) => expectString(value)),
  stopTask: (taskId) =>
    ipcRenderer.invoke(IPC_CHANNELS.taskStop, taskId).then((value: unknown) => expectString(value)),
  readTaskOutput: (taskId, offset, length) =>
    ipcRenderer
      .invoke(IPC_CHANNELS.taskOutput, taskId, offset, length)
      .then((value: unknown) => expectString(value)),
  lspStatus: (workspace) =>
    ipcRenderer
      .invoke(IPC_CHANNELS.lspStatus, workspace)
      .then((value: unknown) => expectString(value)),
  lspRestart: (workspace, server) =>
    ipcRenderer
      .invoke(IPC_CHANNELS.lspRestart, workspace, server)
      .then((value: unknown) => expectString(value)),
  lspSetEnabled: (server, enabled) =>
    ipcRenderer
      .invoke(IPC_CHANNELS.lspSetEnabled, server, enabled)
      .then((value: unknown) => expectString(value)),
  mcpStatus: (workspace) =>
    ipcRenderer
      .invoke(IPC_CHANNELS.mcpStatus, workspace)
      .then((value: unknown) => expectString(value)),
  mcpReconnect: (workspace, name) =>
    ipcRenderer
      .invoke(IPC_CHANNELS.mcpReconnect, workspace, name)
      .then((value: unknown) => expectString(value)),
  mcpSetEnabled: (workspace, name, enabled) =>
    ipcRenderer
      .invoke(IPC_CHANNELS.mcpSetEnabled, workspace, name, enabled)
      .then((value: unknown) => expectString(value)),
  mcpLogin: (workspace, name) =>
    ipcRenderer
      .invoke(IPC_CHANNELS.mcpLogin, workspace, name)
      .then((value: unknown) => expectString(value)),
  mcpAddServer: (workspace, server) =>
    ipcRenderer
      .invoke(IPC_CHANNELS.mcpAddServer, workspace, server)
      .then((value: unknown) => expectString(value)),
  listAgents: (workspace) =>
    ipcRenderer
      .invoke(IPC_CHANNELS.agentsList, workspace)
      .then((value: unknown) => expectString(value)),
  listCommands: (workspace, cwd) =>
    ipcRenderer
      .invoke(IPC_CHANNELS.commandsList, workspace, cwd)
      .then((value: unknown) => expectString(value)),
  listSkills: (workspace) =>
    ipcRenderer
      .invoke(IPC_CHANNELS.skillsList, workspace)
      .then((value: unknown) => expectString(value)),
  listPackages: (workspace) =>
    ipcRenderer
      .invoke(IPC_CHANNELS.packagesList, workspace)
      .then((value: unknown) => expectString(value)),
  installPackage: (input) =>
    ipcRenderer
      .invoke(IPC_CHANNELS.packageInstall, input)
      .then((value: unknown) => expectString(value)),
  updatePackage: (id, workspace) =>
    ipcRenderer
      .invoke(IPC_CHANNELS.packageUpdate, id, workspace)
      .then((value: unknown) => expectString(value)),
  setPackageEnabled: (id, enabled, scope, workspace) =>
    ipcRenderer
      .invoke(IPC_CHANNELS.packageEnable, id, enabled, scope, workspace)
      .then((value: unknown) => expectString(value)),
  confirmPackage: (id, workspace) =>
    ipcRenderer
      .invoke(IPC_CHANNELS.packageConfirm, id, workspace)
      .then((value: unknown) => expectString(value)),
  uninstallPackage: (id, workspace) =>
    ipcRenderer
      .invoke(IPC_CHANNELS.packageUninstall, id, workspace)
      .then((value: unknown) => expectString(value)),
  marketQuery: (query) =>
    ipcRenderer
      .invoke(IPC_CHANNELS.marketQuery, query)
      .then((value: unknown) => expectString(value)),
  marketDetail: (name, workspace) =>
    ipcRenderer
      .invoke(IPC_CHANNELS.marketDetail, name, workspace)
      .then((value: unknown) => expectString(value)),
  marketRefresh: () =>
    ipcRenderer.invoke(IPC_CHANNELS.marketRefresh).then((value: unknown) => expectString(value)),
  marketInstall: (input) =>
    ipcRenderer
      .invoke(IPC_CHANNELS.marketInstall, input)
      .then((value: unknown) => expectString(value)),
  mediaAdmin: (request) =>
    ipcRenderer.invoke(IPC_CHANNELS.mediaAdmin, request).then((v: unknown) => expectString(v)),
  computerAdmin: (request) =>
    ipcRenderer.invoke(IPC_CHANNELS.computerAdmin, request).then((v: unknown) => expectString(v)),
  updateStatus: () =>
    ipcRenderer.invoke(IPC_CHANNELS.updateStatus).then((value: unknown) => expectString(value)),
  checkForUpdates: () =>
    ipcRenderer.invoke(IPC_CHANNELS.updateCheck).then((value: unknown) => expectString(value)),
  downloadUpdate: () =>
    ipcRenderer.invoke(IPC_CHANNELS.updateDownload).then((value: unknown) => expectString(value)),
  cancelUpdateDownload: () =>
    ipcRenderer.invoke(IPC_CHANNELS.updateCancel).then((value: unknown) => expectString(value)),
  installUpdate: () =>
    ipcRenderer.invoke(IPC_CHANNELS.updateInstall).then((value: unknown) => {
      if (!isUpdateInstallOutcome(value)) throw new TypeError('invalid install outcome');
      return value;
    }),
  aboutInfo: () =>
    ipcRenderer.invoke(IPC_CHANNELS.aboutInfo).then((value: unknown) => {
      if (!isAboutInfo(value)) throw new TypeError('invalid about info');
      return value;
    }),
  setOutputStyle: async (workspace, name) => {
    await ipcRenderer.invoke(IPC_CHANNELS.outputStyleSet, workspace, name);
  },
  goalRequest: (sessionId, request) =>
    ipcRenderer.invoke(IPC_CHANNELS.goalRequest, sessionId, request) as Promise<string>,
  automationRequest: (request) =>
    ipcRenderer
      .invoke(IPC_CHANNELS.automationRequest, request)
      .then((value: unknown) => expectString(value)),
  usageReport: (workspace) =>
    ipcRenderer
      .invoke(IPC_CHANNELS.usageReport, workspace)
      .then((value: unknown) => expectString(value)),
  sessionUsage: (sessionId) =>
    ipcRenderer
      .invoke(IPC_CHANNELS.sessionUsage, sessionId)
      .then((value: unknown) => expectString(value)),
  setModelPrice: async (provider, model, price) => {
    await ipcRenderer.invoke(IPC_CHANNELS.modelPriceSet, provider, model, price);
  },
  environmentResources: (t) =>
    ipcRenderer.invoke(IPC_CHANNELS.environmentResources, t).then((v: unknown) => expectString(v)),
  editEnvironmentResource: (t, edit) =>
    ipcRenderer
      .invoke(IPC_CHANNELS.editEnvironmentResource, t, edit)
      .then((v: unknown) => v === true),
  environmentResourceAction: (t, id, rev, action) =>
    ipcRenderer
      .invoke(IPC_CHANNELS.environmentResourceAction, t, id, rev, action)
      .then((v: unknown) => expectString(v)),
  environmentChoices: (w, s, p) =>
    ipcRenderer
      .invoke(IPC_CHANNELS.environmentChoices, w, s, p)
      .then((v: unknown) => expectString(v)),
  selectEnvironment: (w, s, c) =>
    ipcRenderer.invoke(IPC_CHANNELS.selectEnvironment, w, s, c).then((v: unknown) => v === true),
  confirmEnvironmentOperation: (a) =>
    ipcRenderer
      .invoke(IPC_CHANNELS.confirmEnvironmentOperation, a)
      .then((v: unknown) => expectString(v)),
  environmentCatalog: (workspace) =>
    ipcRenderer
      .invoke(IPC_CHANNELS.environmentCatalog, workspace)
      .then((v: unknown) => expectString(v)),
  detachedEnvironmentOwners: (...args: []) =>
    ipcRenderer
      .invoke(IPC_CHANNELS.detachedEnvironmentOwners, ...args)
      .then((v: unknown) => expectString(v)),
  editEnvironment: (workspace, change) =>
    ipcRenderer
      .invoke(IPC_CHANNELS.editEnvironment, workspace, change)
      .then((v: unknown) => v === true),
  webSearchSettings: () =>
    ipcRenderer
      .invoke(IPC_CHANNELS.webSearchSettings)
      .then((value: unknown) => expectString(value)),
  setWebSearchBackend: async (backend) => {
    await ipcRenderer.invoke(IPC_CHANNELS.webSearchBackendSet, backend);
  },
  setWebSearchKey: async (backend, key) => {
    await ipcRenderer.invoke(IPC_CHANNELS.webSearchKeySet, backend, key);
  },
  managedSettings: () =>
    ipcRenderer.invoke(IPC_CHANNELS.managedSettings).then((value: unknown) => expectString(value)),
  memoryView: (workspace) =>
    ipcRenderer
      .invoke(IPC_CHANNELS.memoryView, workspace)
      .then((value: unknown) => expectString(value)),
  memoryEdit: (workspace, edit) =>
    ipcRenderer
      .invoke(IPC_CHANNELS.memoryEdit, workspace, edit)
      .then((value: unknown) => expectString(value)),
  piInstructions: () =>
    ipcRenderer.invoke(IPC_CHANNELS.piInstructions).then((value: unknown) => expectString(value)),
  savePiInstructions: (content, base) =>
    ipcRenderer
      .invoke(IPC_CHANNELS.savePiInstructions, content, base)
      .then((value: unknown) => expectString(value)),
  revealMemory: async (workspace) => {
    await ipcRenderer.invoke(IPC_CHANNELS.memoryReveal, workspace);
  },
  revealSkill: async (workspace, name) => {
    await ipcRenderer.invoke(IPC_CHANNELS.skillReveal, workspace, name);
  },
  resendSnapshots: async () => {
    await ipcRenderer.invoke(IPC_CHANNELS.snapshotsResend);
  },
  projectTrust: (path) =>
    ipcRenderer.invoke(IPC_CHANNELS.trustGet, path).then((value: unknown) => expectString(value)),
  decideProjectTrust: (path, trusted, version) =>
    ipcRenderer
      .invoke(IPC_CHANNELS.trustDecide, path, trusted, version)
      .then((value: unknown) => expectString(value)),
  worktreeBranches: (workspace) =>
    ipcRenderer
      .invoke(IPC_CHANNELS.worktreeBranches, workspace)
      .then((value: unknown) => expectString(value)),
  ignoreWorktrees: (workspace) =>
    ipcRenderer
      .invoke(IPC_CHANNELS.worktreeIgnore, workspace)
      .then((value: unknown) => expectString(value)),
  removeSessionWorktree: (id) =>
    ipcRenderer
      .invoke(IPC_CHANNELS.worktreeRemove, id)
      .then((value: unknown) => expectBoolean(value)),
  keepSessionWorktree: async (id) => {
    await ipcRenderer.invoke(IPC_CHANNELS.worktreeKeep, id);
  },
  searchSessions: (query) =>
    ipcRenderer
      .invoke(IPC_CHANNELS.sessionSearch, query)
      .then((value: unknown) => expectString(value)),
  openSessionWindow: async (id) => {
    await ipcRenderer.invoke(IPC_CHANNELS.sessionOpenWindow, id);
  },
  takeLaunchTargets: () =>
    ipcRenderer
      .invoke(IPC_CHANNELS.launchTargets)
      .then((value: unknown) => expectShape(value, launchTargetsOf, 'launch targets')),
  // A file or folder dropped on the page: its path, for opening a dropped folder (T35).
  pathForFile: (file) =>
    webUtils.getPathForFile(file as Parameters<typeof webUtils.getPathForFile>[0]),
  notifyAttention: async (notice) => {
    await ipcRenderer.invoke(IPC_CHANNELS.attentionNotify, notice);
  },
  setAttentionCount: async (count) => {
    await ipcRenderer.invoke(IPC_CHANNELS.attentionCount, count);
  },
};

contextBridge.exposeInMainWorld('piarc', api);
