// Code intelligence (ADR-0148): the language servers of a workspace, their state, version and
// project roots, how to install a missing one, restart and turn each on or off. Core owns the
// servers and the user-level `lsp` setting; state changes arrive on `core/lsp`.
import type { LspServerState, LspServerStatus, LspWorkspaceStatus } from '@piarc/protocol';
import { useCallback, useEffect, useId, useState } from 'react';

import { useApp } from '../app/app-context.js';
import { Button } from '../app/Button.js';
import { reason } from '../shell/errors.js';
import { CopyIconButton } from '../transcript/rows/parts.js';
import { SettingsInfo, SettingsSection } from './layout.js';
import { PageHeadActions } from './page-head.js';
import { ScopePicker } from './ScopePicker.js';
import { WorkspaceOptions } from './WorkspaceOptions.js';

const STATES: readonly LspServerState[] = [
  'idle',
  'starting',
  'indexing',
  'ready',
  'failed',
  'missing',
  'disabled',
  'untrusted',
];

/** States that need the user: shown as a badge next to the name. */
const FLAGGED = new Set<LspServerState>(['failed', 'missing', 'untrusted']);

/** The status dot (shared with the MCP list's visual states). */
const DOT: Record<LspServerState, string> = {
  ready: 'is-connected',
  idle: 'is-idle',
  starting: 'is-connecting',
  indexing: 'is-connecting',
  missing: 'is-needsAuth',
  untrusted: 'is-untrusted',
  failed: 'is-failed',
  disabled: 'is-disabled',
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined;
}

function strings(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((v: unknown): v is string => typeof v === 'string')
    : [];
}

function parseServer(value: unknown): LspServerStatus | undefined {
  if (!isRecord(value) || typeof value.id !== 'string' || typeof value.name !== 'string') {
    return undefined;
  }
  const state = STATES.find((s) => s === value.state);
  if (state === undefined) return undefined;
  const detail = text(value.detail);
  const version = text(value.version);
  const install = text(value.install);
  const program = text(value.program);
  return {
    id: value.id,
    name: value.name,
    languages: strings(value.languages),
    state,
    roots: strings(value.roots),
    ...(detail === undefined ? {} : { detail }),
    ...(version === undefined ? {} : { version }),
    ...(install === undefined ? {} : { install }),
    ...(program === undefined ? {} : { program }),
    ...(value.custom === true ? { custom: true } : {}),
  };
}

/** A `LspWorkspaceStatus`, or undefined when it is malformed. */
export function parseLspStatus(value: unknown): LspWorkspaceStatus | undefined {
  if (!isRecord(value) || typeof value.workspace !== 'string' || !Array.isArray(value.servers)) {
    return undefined;
  }
  const servers = value.servers.map(parseServer);
  if (servers.some((s) => s === undefined)) return undefined;
  return {
    workspace: value.workspace,
    enabled: value.enabled !== false,
    trusted: value.trusted === true,
    servers: servers.filter((s): s is LspServerStatus => s !== undefined),
    issues: strings(value.issues),
  };
}

function parseWorkspaces(raw: string): { workspace: string | null; workspaces: string[] } {
  const value: unknown = JSON.parse(raw);
  if (!isRecord(value)) return { workspace: null, workspaces: [] };
  return { workspace: text(value.workspace) ?? null, workspaces: strings(value.workspaces) };
}

/** Comparable spellings of a path (Windows paths differ in case and separators). */
function samePath(a: string, b: string): boolean {
  const norm = (p: string) => p.replaceAll('\\', '/').replace(/\/+$/u, '').toLowerCase();
  return norm(a) === norm(b);
}

function ServerRow({
  server,
  busy,
  onRestart,
  onEnabled,
}: {
  readonly server: LspServerStatus;
  readonly busy: boolean;
  readonly onRestart: () => void;
  readonly onEnabled: (enabled: boolean) => void;
}) {
  const { t } = useApp();
  const flagged = FLAGGED.has(server.state);
  const state = (
    <span
      className={flagged ? `settings-badge mcp-state ${DOT[server.state]}` : 'mcp-state'}
      data-testid="lsp-state"
    >
      {t(`lsp.state.${server.state}`)}
    </span>
  );
  const roots = server.roots ?? [];
  const restartable = ['ready', 'indexing', 'starting', 'failed'].includes(server.state);
  const meta = [
    server.languages.join(', '),
    flagged ? null : state,
    server.version ?? null,
    roots.length > 0 ? t('lsp.projects', { count: roots.length }) : null,
    server.custom === true ? t('lsp.custom') : null,
  ].filter((part) => part !== null && part !== '');
  return (
    <li
      className="mcp-server"
      data-testid="lsp-server"
      data-id={server.id}
      data-state={server.state}
    >
      <span className={`mcp-dot ${DOT[server.state]}`} aria-hidden="true" />
      <div className="mcp-server-text">
        <div className="mcp-server-name">
          <span>{server.name}</span>
          {flagged ? state : null}
        </div>
        <div className="mcp-server-meta" data-tooltip={roots.join('\n') || undefined}>
          {meta.flatMap((part, i) => (i === 0 ? [part] : [' · ', part]))}
        </div>
        {server.install === undefined ? null : (
          <div className="lsp-install" data-testid="lsp-install">
            <code className="mono-text">{server.install}</code>
            <CopyIconButton label={t('lsp.copyInstall')} text={() => server.install ?? ''} />
          </div>
        )}
        {server.detail === undefined || server.install !== undefined ? null : (
          <p
            className={server.state === 'failed' ? 'mcp-error' : 'mcp-server-meta'}
            data-testid="lsp-detail"
            data-tooltip={server.detail}
          >
            {server.detail}
          </p>
        )}
      </div>
      <div className="mcp-server-actions">
        {restartable ? (
          <Button
            variant="ghost"
            size="small"
            data-testid="lsp-restart"
            disabled={busy}
            onClick={onRestart}
          >
            {t('lsp.restart')}
          </Button>
        ) : null}
        <input
          type="checkbox"
          className="preference-switch"
          checked={server.state !== 'disabled'}
          disabled={busy}
          aria-label={t('lsp.enabledNamed', { name: server.name })}
          data-testid="lsp-enabled"
          onChange={(e) => {
            onEnabled(e.currentTarget.checked);
          }}
        />
      </div>
    </li>
  );
}

export function LspPage() {
  const { t } = useApp();
  const selectId = useId();
  const switchId = useId();
  const [workspaces, setWorkspaces] = useState<string[]>([]);
  const [chosen, setChosen] = useState<string | null>(null);
  const [status, setStatus] = useState<LspWorkspaceStatus | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => {
    window.piarc
      .configDiagnostics(null)
      .then((raw) => {
        const known = parseWorkspaces(raw);
        setWorkspaces(known.workspaces);
        setChosen((current) => current ?? known.workspace);
      })
      .catch((e: unknown) => {
        setError(reason(e));
      });
  }, []);
  const load = useCallback(() => {
    if (chosen === null) return;
    window.piarc
      .lspStatus(chosen)
      .then((raw) => {
        setError('');
        setStatus(parseLspStatus(JSON.parse(raw)));
      })
      .catch((e: unknown) => {
        setError(t('lsp.failed', { reason: reason(e) }));
      });
  }, [chosen, t]);
  useEffect(() => {
    setStatus(undefined);
    load();
  }, [load]);
  useEffect(() => {
    if (chosen === null) return;
    const route = 'core/lsp';
    window.piarc
      .subscribeEvents(route, (batch) => {
        try {
          const parsed: unknown = JSON.parse(new TextDecoder().decode(batch.payload));
          if (!Array.isArray(parsed)) return;
          const latest = parsed
            .map(parseLspStatus)
            .filter(
              (s): s is LspWorkspaceStatus => s !== undefined && samePath(s.workspace, chosen),
            )
            .at(-1);
          if (latest !== undefined) setStatus(latest);
        } catch {
          // A malformed batch changes nothing; the next load corrects the view.
        }
      })
      .catch((e: unknown) => {
        setError(reason(e));
      });
    return () => {
      void window.piarc.unsubscribeEvents(route);
    };
  }, [chosen]);
  const act = (run: () => Promise<string>) => {
    setBusy(true);
    run()
      .then(
        () => {
          setError('');
          load();
        },
        (e: unknown) => {
          setError(t('lsp.failed', { reason: reason(e) }));
        },
      )
      .finally(() => {
        setBusy(false);
      });
  };
  return (
    <div className="settings-detail-page lsp-page" data-testid="lsp-page">
      <PageHeadActions>
        <SettingsInfo text={t('lsp.hint')} />
      </PageHeadActions>
      {chosen === null ? (
        <p className="muted">{t('lsp.noWorkspace')}</p>
      ) : (
        <PageHeadActions>
          <ScopePicker>
            <select
              id={selectId}
              aria-label={t('permissions.workspace')}
              className="settings-scope-select"
              value={chosen}
              data-testid="lsp-workspace"
              onChange={(e) => {
                setChosen(e.currentTarget.value);
              }}
            >
              <WorkspaceOptions workspaces={workspaces} />
            </select>
          </ScopePicker>
        </PageHeadActions>
      )}
      {error === '' ? null : (
        <p className="error-text" role="alert">
          {error}
        </p>
      )}
      {status === undefined ? (
        chosen === null || error !== '' ? null : (
          <p className="muted">{t('lsp.loading')}</p>
        )
      ) : (
        <>
          <SettingsSection title={t('lsp.servers')} testId="lsp-servers-section">
            <div className="lsp-master">
              <label htmlFor={switchId}>{t('lsp.enabled')}</label>
              <input
                id={switchId}
                type="checkbox"
                className="preference-switch"
                checked={status.enabled}
                disabled={busy}
                data-testid="lsp-master"
                onChange={(e) => {
                  const on = e.currentTarget.checked;
                  act(() => window.piarc.lspSetEnabled(null, on));
                }}
              />
            </div>
            <ul className="mcp-servers" data-testid="lsp-servers">
              {status.servers.length === 0 ? (
                <li className="mcp-empty muted" data-testid="lsp-empty">
                  {t('lsp.empty')}
                </li>
              ) : (
                status.servers.map((server) => (
                  <ServerRow
                    key={server.id}
                    server={server}
                    busy={busy || !status.enabled}
                    onRestart={() => {
                      act(() => window.piarc.lspRestart(chosen ?? '', server.id));
                    }}
                    onEnabled={(enabled) => {
                      act(() => window.piarc.lspSetEnabled(server.id, enabled));
                    }}
                  />
                ))
              )}
            </ul>
          </SettingsSection>
          {status.issues === undefined || status.issues.length === 0 ? null : (
            <SettingsSection title={t('lsp.issues')} testId="lsp-issues">
              <ul className="mcp-notes">
                {status.issues.map((issue) => (
                  <li key={issue}>{issue}</li>
                ))}
              </ul>
            </SettingsSection>
          )}
        </>
      )}
    </div>
  );
}
