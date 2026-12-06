// The settings pages: General (language, notifications, memory), Appearance (theme, accent,
// contrast, density, motion) and Keyboard Shortcuts (every registered command; changes take effect at
// once in every window and in the menu; conflicts are refused with a message).
import { PredictionStatistics } from './PredictionStatistics.js';
import { DataPage } from './DataPage.js';
import { useEffect, useId, useState, type ReactNode } from 'react';

import type { MessageId } from '../../shared/i18n/index.js';
import {
  COMMANDS,
  chordOfEvent,
  conflictFor,
  displayKey,
  effectiveBindings,
  formatKey,
  isAssignable,
  type CommandId,
} from '../../shared/keybindings.js';
import {
  CONTRASTS,
  DENSITY_PREFERENCES,
  TERMINAL_CURSORS,
  isTerminalProfileId,
  TRANSCRIPT_DETAILS,
  LANGUAGES,
  MOTIONS,
  THEMES,
  type PreferenceChange,
} from '../../shared/preferences.js';
import { SegmentedControl } from '../app/SegmentedControl.js';
import { useApp } from '../app/app-context.js';
import { reason } from '../shell/errors.js';
import { AboutPage } from './AboutPage.js';
import { ConfigDiagnosticsPage } from './ConfigDiagnosticsPage.js';
import { PermissionsPage } from './PermissionsPage.js';
import { SandboxPage } from './SandboxPage.js';
import { ProxyPage } from './ProxyPage.js';
import { VoicePage } from './VoicePage.js';
import { EnvironmentsPage } from './EnvironmentsPage.js';
import { GitPage } from './GitPage.js';
import { ComputerPage } from './ComputerPage.js';
import { BrowserPage } from './BrowserPage.js';
import { ProvidersPage } from './ProvidersPage.js';
import { ManagedBadge, useIsManaged } from './managed.js';
import { registerSettingsPage } from './registry.js';
import { AgentsPage } from './AgentsPage.js';
import { McpPage } from './McpPage.js';
import { LspPage } from './LspPage.js';
import { MarkdownPage } from './MarkdownPage.js';
import { MemoryPage } from './MemoryPage.js';
import { InstructionsPage } from './InstructionsPage.js';
import { SkillsPage } from './SkillsPage.js';
import { UsagePage } from '../usage/UsagePage.js';
import { Keycaps } from '../app/Keycaps.js';
import { isImeComposing } from '../composer/ime-guard.js';
import { Button } from '../app/Button.js';
import { SettingsRow, SettingsSection } from './layout.js';
import { AccentRow } from './AccentRow.js';

function useSave(): { save: (change: PreferenceChange) => void; error: string | undefined } {
  const { t } = useApp();
  const [error, setError] = useState<string | undefined>(undefined);
  return {
    error,
    save: (change) => {
      setError(undefined);
      window.piarc.setPreference(change).catch((failure: unknown) => {
        setError(
          t('settings.saveFailed', {
            reason: reason(failure),
          }),
        );
      });
    },
  };
}

function Choice<T extends string>({
  label,
  hint,
  name,
  pointer,
  options,
  value,
  labelOf,
  iconOf,
  menu,
  onChange,
}: {
  readonly label: MessageId;
  readonly hint?: MessageId;
  readonly name: string;
  readonly pointer: string;
  readonly options: readonly T[];
  readonly value: T;
  readonly labelOf: (option: T) => MessageId;
  readonly iconOf?: (option: T) => ReactNode;
  readonly menu?: boolean;
  readonly onChange: (value: T) => void;
}) {
  const { t } = useApp();
  const id = useId();
  const hintId = hint ? id + '-hint' : undefined;
  const managed = useIsManaged(pointer);
  return (
    <div className="preference-row" data-testid={`setting-${name}`}>
      <div className="preference-copy">
        <span id={id}>
          {t(label)}
          {managed && <ManagedBadge testId={`managed-${name}`} />}
        </span>
        {hint && <p id={hintId}>{t(hint)}</p>}
      </div>
      {menu ? (
        <select
          className="input preference-select-ghost"
          value={value}
          disabled={managed}
          aria-labelledby={id}
          aria-describedby={hintId}
          onChange={(event) => {
            const next = options.find((option) => option === event.currentTarget.value);
            if (next !== undefined) onChange(next);
          }}
        >
          {options.map((option) => (
            <option key={option} value={option}>
              {t(labelOf(option))}
            </option>
          ))}
        </select>
      ) : (
        <SegmentedControl
          options={options}
          value={value}
          onChange={onChange}
          disabled={managed}
          name={name}
          testIdPrefix={name}
          aria-labelledby={id}
          labelOf={(option) => t(labelOf(option))}
          {...(hintId && { 'aria-describedby': hintId })}
          {...(iconOf && { iconOf })}
        />
      )}
    </div>
  );
}

function GeneralPage() {
  const { t, preferences, notificationsSupported } = useApp();
  const [notificationInfo, setNotificationInfo] = useState<boolean | string>(
    notificationsSupported,
  );
  // The workbench can stay open while OS notification availability changes. Read only the
  // capability when visiting this page; live preferences still come from AppProvider.
  useEffect(() => {
    let active = true;
    window.piarc.getAppState().then(
      (snapshot) => {
        if (active) setNotificationInfo(snapshot.notificationsSupported);
      },
      (failure: unknown) => {
        if (active) setNotificationInfo(reason(failure));
      },
    );
    return () => {
      active = false;
    };
  }, []);
  const { save, error } = useSave();
  const languageId = useId();
  const readBothId = useId();
  const readBothLabel = useId();
  const notifyId = useId();
  const notificationLabel = useId();
  const notificationDescription = useId();
  const predictionId = useId();
  const routeId = useId();
  const managedRoute = useIsManaged('/promptPredictionModel');
  const predictionHint = useId();
  const managedPrediction = useIsManaged('/promptPredictions');
  const managedLanguage = useIsManaged('/language');
  const managedNotifications = useIsManaged('/notifications/enabled');
  const managedReadBoth = useIsManaged('/memory/readBoth');
  const keepAwakeId = useId();
  const keepAwakeHint = useId();
  const managedKeepAwake = useIsManaged('/power/keepAwake');
  return (
    <>
      <SettingsSection title={t('settings.general.basics')}>
        <SettingsRow
          label={t('settings.language')}
          htmlFor={languageId}
          badge={managedLanguage && <ManagedBadge testId="managed-language" />}
        >
          <select
            id={languageId}
            className="input preference-language"
            value={preferences.language}
            disabled={managedLanguage}
            data-testid="setting-language"
            onChange={(event) => {
              const value = LANGUAGES.find((l) => l === event.currentTarget.value);
              if (value !== undefined) save({ key: 'language', value });
            }}
          >
            {LANGUAGES.map((language) => (
              <option key={language} value={language}>
                {t(`settings.language.${language}`)}
              </option>
            ))}
          </select>
        </SettingsRow>
        <SettingsRow
          label={t('settings.predictions')}
          description={t('settings.predictions.hint')}
          descriptionId={predictionHint}
          htmlFor={predictionId}
          badge={managedPrediction && <ManagedBadge />}
        >
          <input
            type="checkbox"
            className="preference-switch"
            id={predictionId}
            data-testid="setting-predictions"
            aria-describedby={predictionHint}
            checked={preferences.promptPredictions}
            disabled={managedPrediction}
            onChange={(e) => {
              save({ key: 'promptPredictions', value: e.currentTarget.checked });
            }}
          />
        </SettingsRow>
        {preferences.promptPredictions && (
          <SettingsRow
            label={t('settings.predictions.model')}
            htmlFor={routeId}
            badge={managedRoute && <ManagedBadge />}
          >
            <select
              className="input"
              id={routeId}
              value={preferences.promptPredictionModel}
              disabled={managedRoute}
              onChange={(e) => {
                const value = e.currentTarget.value;
                if (value === 'auto' || value === 'session' || value === 'auxiliary')
                  save({ key: 'promptPredictionModel', value });
              }}
            >
              {(['auto', 'session', 'auxiliary'] as const).map((route) => (
                <option key={route} value={route}>
                  {t(`settings.predictions.model.${route}`)}
                </option>
              ))}
            </select>
          </SettingsRow>
        )}
        <PredictionStatistics />
        <SettingsRow
          label={t('settings.memory')}
          description={t('settings.memory.readBoth')}
          descriptionId={readBothLabel}
          htmlFor={readBothId}
          badge={managedReadBoth && <ManagedBadge testId="managed-read-both" />}
        >
          <input
            id={readBothId}
            type="checkbox"
            className="preference-switch"
            checked={preferences.memory.readBoth}
            disabled={managedReadBoth}
            aria-labelledby={readBothLabel}
            data-testid="setting-memory-read-both"
            onChange={(event) => {
              save({ key: 'memory.readBoth', value: event.currentTarget.checked });
            }}
          />
        </SettingsRow>
      </SettingsSection>
      <SettingsSection title={t('settings.notifications')}>
        <SettingsRow
          label={t('settings.notifications.background')}
          description={t('settings.notifications.enabled')}
          descriptionId={notificationLabel}
          htmlFor={notifyId}
          badge={managedNotifications && <ManagedBadge testId="managed-notifications" />}
        >
          <input
            id={notifyId}
            type="checkbox"
            className="preference-switch"
            checked={preferences.notifications.enabled}
            disabled={managedNotifications}
            aria-describedby={`${notificationLabel} ${notificationDescription}`}
            data-testid="setting-notifications"
            onChange={(event) => {
              save({ key: 'notifications.enabled', value: event.currentTarget.checked });
            }}
          />
        </SettingsRow>
        <SettingsRow
          label={t(
            notificationInfo === true
              ? 'settings.notifications.approvals'
              : 'settings.notifications.unavailable',
          )}
          description={
            typeof notificationInfo === 'string'
              ? notificationInfo
              : t(
                  notificationInfo
                    ? 'settings.notifications.actions'
                    : 'settings.notifications.unsupported',
                )
          }
          descriptionId={notificationDescription}
          descriptionTestId="setting-notifications-note"
        />
      </SettingsSection>
      <SettingsSection title={t('settings.power')}>
        <SettingsRow
          label={t('settings.power.keepAwake')}
          description={t('settings.power.keepAwakeHint')}
          descriptionId={keepAwakeHint}
          htmlFor={keepAwakeId}
          badge={managedKeepAwake && <ManagedBadge testId="managed-keep-awake" />}
        >
          <input
            id={keepAwakeId}
            type="checkbox"
            className="preference-switch"
            checked={preferences.power.keepAwake}
            disabled={managedKeepAwake}
            aria-describedby={keepAwakeHint}
            data-testid="setting-keep-awake"
            onChange={(event) => {
              save({ key: 'power.keepAwake', value: event.currentTarget.checked });
            }}
          />
        </SettingsRow>
      </SettingsSection>
      {error !== undefined && (
        <p className="error-text" role="alert">
          {error}
        </p>
      )}
    </>
  );
}

/** The colour mode as three pictures of the app (system shows both halves). */
function ThemeCards({
  value,
  onChange,
}: {
  readonly value: (typeof THEMES)[number];
  readonly onChange: (theme: (typeof THEMES)[number]) => void;
}) {
  const { t } = useApp();
  const name = useId();
  const labelId = useId();
  const hintId = useId();
  const managed = useIsManaged('/appearance/theme');
  return (
    <SettingsRow
      testId="setting-theme"
      label={t('settings.theme.title')}
      labelId={labelId}
      description={t('settings.theme.hint')}
      descriptionId={hintId}
      badge={managed && <ManagedBadge testId="managed-theme" />}
    >
      <div
        className="theme-cards"
        role="radiogroup"
        aria-labelledby={labelId}
        aria-describedby={hintId}
      >
        {THEMES.map((theme) => (
          <label key={theme} className="theme-card">
            <input
              type="radio"
              className="theme-card-input"
              name={name}
              value={theme}
              checked={value === theme}
              disabled={managed}
              data-testid={`theme-${theme}`}
              onChange={() => {
                onChange(theme);
              }}
            />
            <span className="theme-shot" aria-hidden="true">
              {theme !== 'dark' && <span className="theme-shot-pane is-light" />}
              {theme !== 'light' && (
                <span
                  className={`theme-shot-pane is-dark${theme === 'system' ? ' is-half' : ''}`}
                />
              )}
            </span>
            <span className="theme-card-name">{t(`settings.theme.${theme}`)}</span>
          </label>
        ))}
      </div>
    </SettingsRow>
  );
}

function TerminalPage() {
  const {
    t,
    preferences: { terminal },
  } = useApp();
  const { save, error } = useSave();
  const [profiles, setProfiles] =
    useState<Awaited<ReturnType<typeof window.piarc.terminalProfiles>>>();
  const [loadError, setLoadError] = useState<string>();
  const managed = useIsManaged('/terminal/defaultProfile');
  const id = useId();
  useEffect(() => {
    let live = true;
    window.piarc.terminalProfiles().then(
      (items) => {
        if (live) setProfiles(items);
      },
      (e: unknown) => {
        if (live) setLoadError(reason(e));
      },
    );
    return () => {
      live = false;
    };
  }, []);
  const missing =
    profiles &&
    terminal.defaultProfile !== 'system' &&
    !profiles.some((p) => p.id === terminal.defaultProfile);
  return (
    <SettingsSection title={t('terminal.settings.new')}>
      <SettingsRow
        label={t('terminal.settings.profile')}
        htmlFor={id}
        testId="setting-terminal-profile"
        badge={managed && <ManagedBadge />}
        description={missing ? t('terminal.profileMissing') : undefined}
      >
        <select
          id={id}
          className="input preference-select-ghost"
          disabled={managed || !profiles}
          value={terminal.defaultProfile}
          onChange={(e) => {
            const value = e.currentTarget.value;
            if (value === 'system' || isTerminalProfileId(value))
              save({ key: 'terminal.defaultProfile', value });
          }}
        >
          <option value="system">{t('terminal.systemDefault')}</option>
          {missing && (
            <option disabled value={terminal.defaultProfile}>
              {terminal.defaultProfile}
            </option>
          )}
          {profiles?.map((p) => (
            <option key={p.id} value={p.id}>
              {p.label}
            </option>
          ))}
        </select>
      </SettingsRow>
      <Choice
        name="terminal-cursor"
        label="terminal.settings.cursor"
        hint="terminal.cursorHint"
        pointer="/terminal/cursorStyle"
        options={TERMINAL_CURSORS}
        value={terminal.cursorStyle}
        labelOf={(v) => `terminal.cursor.${v}`}
        onChange={(value) => {
          save({ key: 'terminal.cursorStyle', value });
        }}
      />
      {(loadError ?? error) && (
        <p className="error-text" role="alert">
          {loadError ?? error}
        </p>
      )}
    </SettingsSection>
  );
}

function AppearancePage() {
  const { t, preferences } = useApp();
  const { save, error } = useSave();
  const { appearance } = preferences;
  return (
    <>
      <SettingsSection title={t('settings.appearance.look')}>
        <ThemeCards
          value={appearance.theme}
          onChange={(value) => {
            save({ key: 'appearance.theme', value });
          }}
        />
        <AccentRow save={save} />
        <Choice
          label="settings.contrast"
          name="contrast"
          pointer="/appearance/contrast"
          hint="settings.contrast.hint"
          options={CONTRASTS}
          value={appearance.contrast}
          labelOf={(o) => `settings.contrast.${o}`}
          onChange={(value) => {
            save({ key: 'appearance.contrast', value });
          }}
        />
        <Choice
          label="settings.density"
          name="density"
          pointer="/appearance/density"
          hint="settings.density.hint"
          options={DENSITY_PREFERENCES}
          value={appearance.density}
          labelOf={(o) => `settings.density.${o}`}
          onChange={(value) => {
            save({ key: 'appearance.density', value });
          }}
        />
        <Choice
          label="settings.conversationView"
          name="conversationView"
          pointer="/appearance/conversationView"
          hint="settings.conversationView.hint"
          options={TRANSCRIPT_DETAILS}
          value={appearance.conversationView}
          labelOf={(view) => `transcript.view.${view}`}
          onChange={(value) => {
            save({ key: 'appearance.conversationView', value });
          }}
        />
      </SettingsSection>
      <SettingsSection title={t('settings.appearance.motion')}>
        <Choice
          label="settings.reduceMotion"
          name="reduceMotion"
          pointer="/appearance/reduceMotion"
          hint="settings.reduceMotion.hint"
          options={MOTIONS}
          value={appearance.reduceMotion}
          labelOf={(o) => `settings.reduceMotion.${o}`}
          onChange={(value) => {
            save({ key: 'appearance.reduceMotion', value });
          }}
        />
      </SettingsSection>
      {error !== undefined && (
        <p className="error-text" role="alert">
          {error}
        </p>
      )}
    </>
  );
}

function ShortcutsPage() {
  const { t, preferences, keyPlatform } = useApp();
  const { save, error } = useSave();
  const bindings = effectiveBindings(preferences.keybindings);
  const [recording, setRecording] = useState<CommandId | undefined>(undefined);
  const [problem, setProblem] = useState<{ command: CommandId; text: string } | undefined>(
    undefined,
  );
  const modifiers = keyPlatform === 'mac' ? '⌘, ⌃, ⌥' : 'Ctrl, Alt';
  const record = (command: CommandId, event: React.KeyboardEvent<HTMLButtonElement>) => {
    if (isImeComposing(event.nativeEvent)) {
      return;
    }
    if (event.key === 'Tab' && !event.metaKey && !event.ctrlKey && !event.altKey) {
      setRecording(undefined);
      setProblem(undefined);
      return;
    }
    if (event.key === 'Escape' && !event.metaKey && !event.ctrlKey && !event.altKey) {
      event.stopPropagation();
      setProblem(undefined);
      event.preventDefault();
      setRecording(undefined);
      return;
    }
    const chord = chordOfEvent(event.nativeEvent, keyPlatform);
    if (chord === undefined) {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    if (!isAssignable(chord)) {
      setProblem({ command, text: t('settings.shortcuts.invalid', { modifiers }) });
      return;
    }
    const key = formatKey(chord);
    const clash = conflictFor(key, command, bindings, keyPlatform);
    if (clash !== undefined) {
      const spec = COMMANDS.find((c) => c.id === clash);
      setProblem({
        command,
        text: t('settings.shortcuts.conflict', {
          key: displayKey(key, keyPlatform),
          command: spec === undefined ? clash : t(spec.label),
        }),
      });
      return;
    }
    setProblem(undefined);
    setRecording(undefined);
    save({ key: 'keybinding', command, value: key });
  };
  return (
    <div className="shortcut-preferences">
      <table className="shortcut-table shortcut-editor">
        <thead>
          <tr>
            <th scope="col">{t('settings.shortcuts.command')}</th>
            <th scope="col">{t('settings.shortcuts.key')}</th>
          </tr>
        </thead>
        <tbody>
          {COMMANDS.map((command) => {
            const binding = bindings[command.id];
            const overridden = preferences.keybindings[command.id] !== undefined;
            const isRecording = recording === command.id;
            const message = problem?.command === command.id ? problem.text : undefined;
            const nameId = 'shortcut-label-' + command.id;
            const valueId = 'shortcut-value-' + command.id;
            const errorId = 'shortcut-error-' + command.id;
            return (
              <tr key={command.id} data-testid={`shortcut-${command.id}`}>
                <th scope="row">
                  <span id={nameId}>{t(command.label)}</span>
                  {message && (
                    <p
                      id={errorId}
                      className="error-text small"
                      role="alert"
                      data-testid="shortcut-problem"
                    >
                      {message}
                    </p>
                  )}
                </th>
                <td>
                  <div className="shortcut-actions">
                    {overridden && (
                      <Button
                        variant="ghost"
                        size="small"
                        data-testid={`shortcut-reset-${command.id}`}
                        onClick={() => {
                          save({ key: 'keybinding', command: command.id, value: null });
                        }}
                      >
                        {t('settings.shortcuts.reset')}
                      </Button>
                    )}
                    <button
                      type="button"
                      className="shortcut-recorder"
                      aria-pressed={isRecording}
                      aria-label={[
                        isRecording
                          ? t('settings.shortcuts.recording')
                          : displayKey(binding, keyPlatform) || t('settings.shortcuts.unbound'),
                        t('settings.shortcuts.change', { command: t(command.label) }),
                      ].join(' · ')}
                      aria-describedby={message ? valueId + ' ' + errorId : valueId}
                      data-testid={`shortcut-key-${command.id}`}
                      title={t('settings.shortcuts.change', { command: t(command.label) })}
                      onClick={() => {
                        setProblem(undefined);
                        setRecording(command.id);
                      }}
                      onBlur={() => {
                        if (isRecording) {
                          setRecording(undefined);
                          setProblem(undefined);
                        }
                      }}
                      onKeyDown={(event) => {
                        if (isRecording) record(command.id, event);
                      }}
                    >
                      {!isRecording && (
                        <svg
                          className="shortcut-edit-mark"
                          width="14"
                          height="14"
                          viewBox="0 0 16 16"
                          fill="none"
                          stroke="currentColor"
                          strokeWidth="1.4"
                          strokeLinejoin="round"
                          aria-hidden="true"
                        >
                          <path d="m10.9 2.2 2.9 2.9-7.7 7.7-3.8.9.9-3.8z M9.5 3.6l2.9 2.9" />
                        </svg>
                      )}
                      <span id={valueId}>
                        {isRecording ? (
                          t('settings.shortcuts.recording')
                        ) : binding ? (
                          <Keycaps variant="shortcut" binding={binding} platform={keyPlatform} />
                        ) : (
                          t('settings.shortcuts.unbound')
                        )}
                      </span>
                    </button>
                  </div>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
      {error !== undefined && (
        <p className="error-text" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}

/** Registers T18's pages; later tasks register theirs the same way. */
export function registerBuiltInSettingsPages(): void {
  registerSettingsPage({
    id: 'markdown',
    group: 'app',
    description: 'settings.description.markdown',
    title: 'files.images.markdown',
    order: 12,
    component: MarkdownPage,
  });
  registerSettingsPage({
    id: 'general',
    group: 'app',
    description: 'settings.description.general',
    title: 'settings.general',
    order: 0,
    component: GeneralPage,
  });
  registerSettingsPage({
    id: 'appearance',
    group: 'app',
    description: 'settings.description.appearance',
    title: 'settings.appearance',
    order: 10,
    component: AppearancePage,
  });
  registerSettingsPage({
    id: 'providers',
    group: 'models',
    description: 'settings.description.providers',
    title: 'settings.providers',
    order: 20,
    component: ProvidersPage,
  });
  registerSettingsPage({
    id: 'permissions',
    group: 'security',
    description: 'settings.description.permissions',
    scoped: true,
    title: 'settings.permissions',
    order: 30,
    component: PermissionsPage,
  });
  registerSettingsPage({
    id: 'sandbox',
    group: 'security',
    description: 'settings.description.sandbox',
    scoped: true,
    title: 'settings.sandbox',
    order: 35,
    component: SandboxPage,
  });
  registerSettingsPage({
    id: 'voice',
    group: 'app',
    description: 'settings.description.voice',
    title: 'settings.voice',
    // Right after General (voice dictation addendum V-8.1).
    order: 2,
    component: VoicePage,
  });
  registerSettingsPage({
    id: 'proxy',
    group: 'security',
    description: 'settings.description.proxy',
    title: 'settings.proxy',
    order: 37,
    component: ProxyPage,
  });
  registerSettingsPage({
    id: 'environments',
    group: 'tools',
    description: 'env.subtitle',
    title: 'env.title',
    scoped: true,
    order: 41,
    component: EnvironmentsPage,
  });
  registerSettingsPage({
    id: 'git',
    group: 'tools',
    description: 'settings.description.git',
    title: 'settings.git',
    order: 38,
    component: GitPage,
  });
  registerSettingsPage({
    id: 'terminal',
    group: 'tools',
    description: 'terminal.settings.description',
    title: 'panel.terminal',
    order: 40,
    component: TerminalPage,
  });
  registerSettingsPage({
    id: 'computer',
    group: 'tools',
    description: 'settings.description.computer',
    title: 'settings.computer',
    order: 39,
    component: ComputerPage,
  });
  registerSettingsPage({
    id: 'browser',
    group: 'tools',
    description: 'settings.description.browser',
    title: 'settings.browser',
    order: 39,
    component: BrowserPage,
  });
  registerSettingsPage({
    id: 'agents',
    group: 'agents',
    description: 'settings.description.agents',
    scoped: true,
    title: 'settings.agents',
    order: 40,
    component: AgentsPage,
  });
  registerSettingsPage({
    id: 'skills',
    group: 'agents',
    description: 'settings.description.skills',
    scoped: true,
    title: 'settings.skills',
    order: 45,
    component: SkillsPage,
  });
  registerSettingsPage({
    id: 'instructions',
    group: 'agents',
    description: 'settings.description.instructions',
    title: 'settings.instructions',
    order: 46,
    component: InstructionsPage,
  });
  registerSettingsPage({
    id: 'memory',
    group: 'agents',
    description: 'settings.description.memory',
    scoped: true,
    title: 'settings.autoMemory',
    order: 47,
    component: MemoryPage,
  });
  registerSettingsPage({
    id: 'mcp',
    group: 'agents',
    description: 'settings.description.mcp',
    scoped: true,
    title: 'settings.mcp',
    order: 50,
    component: McpPage,
  });
  registerSettingsPage({
    id: 'lsp',
    group: 'agents',
    description: 'settings.description.lsp',
    scoped: true,
    title: 'settings.lsp',
    order: 52,
    component: LspPage,
  });
  registerSettingsPage({
    id: 'usage',
    group: 'models',
    description: 'settings.description.usage',
    title: 'settings.usage',
    order: 25,
    component: UsagePage,
  });
  registerSettingsPage({
    id: 'data',
    group: 'data',
    description: 'settings.description.data',
    title: 'settings.data',
    order: 70,
    component: DataPage,
  });
  registerSettingsPage({
    id: 'diagnostics',
    group: 'support',
    description: 'settings.description.diagnostics',
    scoped: true,
    title: 'settings.configDiagnostics',
    order: 80,
    component: ConfigDiagnosticsPage,
  });
  registerSettingsPage({
    id: 'about',
    group: 'support',
    description: 'settings.description.about',
    title: 'settings.about',
    order: 90,
    component: AboutPage,
  });
  registerSettingsPage({
    id: 'shortcuts',
    group: 'app',
    description: 'settings.description.shortcuts',
    title: 'settings.shortcuts',
    order: 90,
    component: ShortcutsPage,
  });
}
