import { useCallback, useEffect, useState } from 'react';
import type { ComputerAdmin } from '../../shared/computer.js';
import { Button } from '../app/Button.js';
import { useApp } from '../app/app-context.js';
import { ReloadIcon } from '../shell/icons.js';
import { reason } from '../shell/errors.js';
import { SettingsSection, SettingsRow } from './layout.js';

interface State {
  enabled: boolean;
  available: boolean;
  cursor: boolean;
  connected: boolean;
  ax: boolean | null;
  capture: boolean | null;
  ordinary: boolean | null;
}
function stateOf(text: string): State {
  const v: unknown = JSON.parse(text);
  if (
    typeof v !== 'object' ||
    v === null ||
    !('enabled' in v) ||
    typeof v.enabled !== 'boolean' ||
    !('available' in v) ||
    typeof v.available !== 'boolean' ||
    !('cursor' in v) ||
    typeof v.cursor !== 'boolean' ||
    !('state' in v)
  )
    throw new TypeError('invalid computer state');
  const runtime = 'runtime' in v ? v.runtime : null;
  const p =
    runtime && typeof runtime === 'object' && 'permissions' in runtime ? runtime.permissions : null;
  const fields: Record<string, unknown> =
    p && typeof p === 'object' ? (p as Record<string, unknown>) : {};
  return {
    enabled: v.enabled,
    available: v.available,
    cursor: v.cursor,
    connected: v.state === 'connected',
    ax: typeof fields.accessibility === 'boolean' ? fields.accessibility : null,
    capture: typeof fields.screenRecording === 'boolean' ? fields.screenRecording : null,
    ordinary: typeof fields.ordinaryDesktop === 'boolean' ? fields.ordinaryDesktop : null,
  };
}

export function ComputerPage() {
  const { t, platform } = useApp();
  const [state, setState] = useState<State | null>(null);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState('');
  const run = useCallback(async (request: ComputerAdmin) => {
    setBusy(true);
    setFailure('');
    try {
      setState(stateOf(await window.piarc.computerAdmin(request)));
    } catch (e) {
      setFailure(reason(e));
      if (request.op !== 'status')
        setState(stateOf(await window.piarc.computerAdmin({ op: 'status' })));
    } finally {
      setBusy(false);
    }
  }, []);
  useEffect(() => {
    void run({ op: 'status' });
  }, [run]);
  return (
    <>
      <SettingsSection title={t('settings.computer')}>
        <SettingsRow label={t('computer.enable')} description={t('computer.enableHint')}>
          <input
            type="checkbox"
            className="preference-switch"
            aria-label={t('computer.enable')}
            checked={state?.enabled ?? false}
            disabled={busy || !state?.available}
            onChange={(e) => void run({ op: e.target.checked ? 'enable' : 'disable' })}
          />
        </SettingsRow>
        <SettingsRow label={t('computer.background')} description={t('computer.backgroundHint')} />
        <SettingsRow label={t('computer.emergency')}>
          {platform === 'darwin' ? '⌘⌥⇧F12' : 'Ctrl+Alt+Shift+F12'}
        </SettingsRow>
        <SettingsRow label={t('computer.cursor')}>
          <input
            type="checkbox"
            className="preference-switch"
            aria-label={t('computer.cursor')}
            checked={state?.cursor ?? true}
            disabled={!state?.enabled || busy}
            onChange={(e) => void run({ op: 'cursor', enabled: e.target.checked })}
          />
        </SettingsRow>
      </SettingsSection>
      <SettingsSection
        title={t('computer.runtime')}
        aside={
          <Button
            variant="ghost"
            size="small"
            disabled={busy}
            onClick={() => void run({ op: 'status' })}
          >
            <ReloadIcon />
            {t('computer.refresh')}
          </Button>
        }
      >
        <SettingsRow
          label={t('computer.connection')}
          description={t(
            !state?.available
              ? 'computer.unavailable'
              : state.connected
                ? 'computer.connected'
                : 'computer.disconnected',
          )}
        >
          <Button
            disabled={!state?.enabled || busy}
            onClick={() => void run({ op: state?.connected ? 'stop' : 'connect' })}
          >
            {t(state?.connected ? 'computer.stop' : 'computer.connect')}
          </Button>
        </SettingsRow>
        {platform === 'darwin' ? (
          <>
            <SettingsRow label={t('computer.ax')}>
              {t(
                state?.ax == null
                  ? 'computer.unchecked'
                  : state.ax
                    ? 'computer.granted'
                    : 'computer.denied',
              )}
            </SettingsRow>
            <SettingsRow label={t('computer.screen')}>
              {t(
                state?.capture == null
                  ? 'computer.unchecked'
                  : state.capture
                    ? 'computer.granted'
                    : 'computer.denied',
              )}
            </SettingsRow>
          </>
        ) : (
          <SettingsRow label={t('computer.ordinary')}>
            {t(
              state?.ordinary == null
                ? 'computer.unchecked'
                : state.ordinary
                  ? 'computer.granted'
                  : 'computer.denied',
            )}
          </SettingsRow>
        )}
      </SettingsSection>
      {failure && <p role="alert">{failure}</p>}
    </>
  );
}
