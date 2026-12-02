import {
  ChevronRightIcon,
  LockIcon,
  UnlockIcon,
  SearchIcon,
  PencilIcon,
  PlusIcon,
  FetchIcon,
} from '../shell/icons.js';
import { RowMenu } from './ConnectionList.js';
import type { MenuItem } from '../shell/Menu.js';
import { Dialog } from '../shell/Dialog.js';
import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { useApp, type AppContextValue } from '../app/app-context.js';
import { Button } from '../app/Button.js';
import { IconButton } from '../app/IconButton.js';
import { reason } from '../shell/errors.js';
import {
  record,
  resourceRows,
  sqlResource,
  type ResourceTarget,
  type ResourceRow,
  type ResourceEdit,
  type ResourceAction,
} from '../../shared/environment-resources.js';
import type { EnvironmentRow } from '../../shared/environments.js';
import { ResourceMark } from './ResourceMark.js';
import { ResourceEditor, ResourceAccessEditor } from './ResourceEditors.js';

function connectionStatus(row: ResourceRow, t: AppContextValue['t']) {
  if (row.kind === 'custom') return t('env.noConnection');
  if (!row.hasSecret) return t('env.resource.unconfigured');
  const { host, port } = row.config;
  switch (row.lastCheck) {
    case null:
      return t('env.resource.unchecked');
    case 'authenticated':
      return t('env.resource.authenticated');
    case 'reachable':
      return t('env.resource.reachable');
    case 'NetworkUnreachable':
      return t('env.resource.unreachable', { host, port: String(port) });
    case 'ConnectionTimeout':
      return t('env.resource.timeout', { host, port: String(port) });
    case 'TlsFailed':
      return t('env.resource.tlsFailed');
    case 'AuthFailed':
      return t('env.resource.authFailed');
    default:
      return t('env.resource.failed', { code: row.lastCheck });
  }
}

type Section = 'connection' | 'scope' | 'history';
export function EnvironmentResources({
  target,
  environment,
}: {
  readonly target: ResourceTarget;
  readonly environment: EnvironmentRow;
}) {
  const { t, format } = useApp();
  const title = environment.name;
  const production = environment.kind === 'production';
  const allowPlain = ['local', 'development', 'test'].includes(environment.kind);
  const dialogId = useId();
  const [rows, setRows] = useState<ResourceRow[]>();
  const [edit, setEdit] = useState<'new' | { row: ResourceRow; access: boolean }>();
  const [expanded, setExpanded] = useState<string | null>();
  const selected = expanded === undefined ? rows?.[0]?.id : expanded;
  const [section, setSection] = useState<Section>('connection');
  const [searching, setSearching] = useState(false);
  const [history, setHistory] = useState<{ id: string; lines: string[] }>();
  const addButton = useRef<HTMLButtonElement>(null);
  const opener = useRef<HTMLElement | null>(null);
  const [checking, setChecking] = useState<string>();
  useEffect(() => {
    if (!edit && opener.current) {
      (opener.current.isConnected ? opener.current : addButton.current)?.focus({
        preventScroll: true,
      });
      opener.current = null;
    }
  }, [edit]);
  const [busy, setBusy] = useState(false);
  const [search, setSearch] = useState('');
  const [error, setError] = useState('');
  const load = useCallback(async () => {
    const next = resourceRows(await window.piarc.environmentResources(target));
    setRows(next);
    return next;
  }, [target]);
  useEffect(() => {
    void load().catch((e: unknown) => {
      setError(reason(e));
    });
  }, [load]);
  useEffect(() => {
    const delays = rows?.flatMap((r) => (r.expiresInMs === undefined ? [] : [r.expiresInMs]));
    if (!delays?.length) return;
    const timer = setTimeout(
      () => {
        void load().catch((err: unknown) => {
          setError(reason(err));
        });
      },
      Math.max(1, Math.min(...delays) + 1),
    );
    return () => {
      clearTimeout(timer);
    };
  }, [rows, load]);
  async function showHistory(row: ResourceRow) {
    const raw: unknown = JSON.parse(
      await window.piarc.environmentResourceAction(target, row.id, row.revision, 'history'),
    );
    if (!Array.isArray(raw)) throw new Error('Invalid operation journal');
    setHistory({
      id: row.id,
      lines: raw.map((item: unknown) => {
        if (
          !record(item) ||
          typeof item.time !== 'number' ||
          typeof item.operation !== 'string' ||
          typeof item.status !== 'string' ||
          typeof item.id !== 'string'
        )
          throw new Error('Invalid receipt');
        return [format.dateTime(item.time), item.operation, item.status, item.id].join(' · ');
      }),
    });
  }
  async function run(job: () => Promise<unknown>, after?: (next: ResourceRow[]) => void) {
    setBusy(true);
    setError('');
    try {
      const ok = await job();
      const next = await load();
      if (ok !== false) {
        window.dispatchEvent(new Event('piarc-environment-change'));
        after?.(next);
      }
    } catch (e) {
      setError(reason(e));
    } finally {
      setBusy(false);
      setChecking(undefined);
    }
  }
  function action(row: ResourceRow, cmd: ResourceAction) {
    if (cmd === 'check') setChecking(row.id);
    void run(() => window.piarc.environmentResourceAction(target, row.id, row.revision, cmd));
  }
  function save(change: ResourceEdit) {
    void run(
      () => window.piarc.editEnvironmentResource(target, change),
      (next) => {
        if (change.op === 'create') {
          setSearch('');
          setSearching(false);
          setExpanded(next.find((r) => r.fields.alias === change.fields.alias)?.id);
          setSection('connection');
        } else if (change.op === 'delete' && selected === change.id) {
          setExpanded(undefined);
          setSection('connection');
        }
        if (change.op === 'create' || change.op === 'update') setEdit(undefined);
      },
    );
  }
  function inspect(row: ResourceRow, part: Section) {
    setExpanded(row.id);
    setSection(part);
    if (part === 'history') {
      setHistory(undefined);
      void run(() => showHistory(row));
    }
  }
  function openEditor(row: ResourceRow, access: boolean, trigger?: HTMLElement) {
    opener.current =
      trigger ?? addButton.current?.ownerDocument.getElementById(dialogId + row.id) ?? null;
    setError('');
    setEdit({ row, access });
  }
  const query = search.trim().toLowerCase();
  const visible = rows?.filter((row) =>
    [row.fields.name, row.fields.alias, row.fields.description, t(`env.type.${row.kind}`)].some(
      (v) => v.toLowerCase().includes(query),
    ),
  );
  const problem = error && (
    <p role="alert" className="error-text">
      {t('settings.saveFailed', { reason: error })}
    </p>
  );
  const meta = [
    title,
    t(`env.kind.${environment.kind}`),
    environment.isDefault ? t('env.default') : null,
    environment.enabled ? null : t('env.disabled'),
    environment.description,
  ]
    .filter(Boolean)
    .join(' · ');
  return (
    <>
      <section
        className="environment-resource-list"
        aria-label={t('env.resource.heading', { name: title })}
      >
        <header className="resource-list-head">
          <div>
            <h3>
              {t('env.resourcesTitle')} {rows && <span>{format.number(rows.length)}</span>}
            </h3>
            <p>{meta}</p>
          </div>
          <div className="environment-nav-actions">
            {!!rows?.length && (
              <IconButton
                label={t('env.resource.search')}
                aria-expanded={searching}
                onClick={() => {
                  setSearching(!searching);
                  setSearch('');
                }}
              >
                <SearchIcon />
              </IconButton>
            )}
            <Button
              ref={addButton}
              variant="primary"
              size="small"
              disabled={busy}
              onClick={() => {
                opener.current = addButton.current;
                setError('');
                setEdit('new');
              }}
            >
              <PlusIcon />
              {t('env.resource.add')}
            </Button>
          </div>
        </header>
        {searching && (
          <input
            autoFocus
            type="search"
            className="input environment-resource-search"
            aria-label={t('env.resource.search')}
            placeholder={t('env.resource.search')}
            value={search}
            onChange={(e) => {
              setSearch(e.target.value);
            }}
          />
        )}
        {!edit && problem}
        {!rows && !error && <p role="status">{t('env.loading')}</p>}
        {rows?.length === 0 && <p className="environment-empty">{t('env.resource.empty')}</p>}
        {!!rows?.length && (
          <div className="resource-grid resource-column-titles" aria-hidden="true">
            <span>{t('env.resource.name')}</span>
            <span>{t('env.connectionStatus')}</span>
            <span>{t('env.agentColumn')}</span>
          </div>
        )}
        {query && visible?.length === 0 && <p role="status">{t('env.resource.noMatch')}</p>}
        {visible?.map((row) => {
          const { id, kind, config, fields } = row;
          const custom = kind === 'custom';
          const token = !config.user && (kind === 'http' || kind === 'elasticsearch');
          const secretLabel = t(
            row.hasSecret
              ? token
                ? 'env.resource.replaceToken'
                : 'env.resource.replaceSecret'
              : token
                ? 'env.resource.setToken'
                : 'env.resource.setSecret',
          );
          const failure =
            row.hasSecret &&
            row.lastCheck !== null &&
            !['authenticated', 'reachable'].includes(row.lastCheck);
          const status = custom
            ? t('env.noConnection')
            : !row.hasSecret && token
              ? t('env.needToken')
              : failure
                ? t('env.checkFailed')
                : connectionStatus(row, t);
          const scope = (sqlResource(kind) ? config.tables : config.objects) ?? [];
          const grant =
            !environment.enabled || !fields.enabled
              ? 'env.disabled'
              : !fields.agentAccess
                ? 'env.accessClosed'
                : !custom && !row.hasSecret
                  ? 'env.accessNeedsCredential'
                  : custom
                    ? 'env.referenceOnly'
                    : !scope.length
                      ? 'env.discoverOnly'
                      : config.allowWrites
                        ? 'env.reviewedWrites'
                        : 'env.readOnly';
          const active = id === selected;
          const items: MenuItem[] = [
            {
              id: 'edit',
              label: t('env.resource.edit'),
              run: () => {
                openEditor(row, false);
              },
            },
            {
              id: 'access',
              label: t('env.configureAccess'),
              run: () => {
                openEditor(row, true);
              },
            },
          ];
          if (!custom) {
            items.push({
              id: 'replace',
              label: secretLabel,
              run: () => {
                action(row, 'replace');
              },
            });
            if (row.hasSecret)
              items.push({
                id: 'clear',
                label: t(token ? 'env.resource.clearToken' : 'env.resource.clearSecret'),
                run: () => {
                  action(row, 'clear');
                },
              });
            else
              items.push({
                id: 'check',
                label: t('env.resource.check'),
                disabled: true,
                hint: status,
                run: () => {
                  action(row, 'check');
                },
              });
            items.push({
              id: 'history',
              label: t('env.result.history'),
              run: () => {
                inspect(row, 'history');
              },
            });
            if (row.localResult)
              items.push({
                id: 'result',
                label: t('env.result.view'),
                run: () => {
                  action(row, 'viewResult');
                },
              });
            if (production && config.allowWrites && fields.agentAccess && row.hasSecret)
              items.push({
                id: 'window',
                label: t(row.productionWindowOpen ? 'env.window.close' : 'env.window.open'),
                run: () => {
                  save({
                    op: 'productionWindow',
                    id,
                    revision: row.revision,
                    open: !row.productionWindowOpen,
                  });
                },
              });
          }
          items.push({
            id: 'delete',
            danger: true,
            label: t('env.resource.removeNamed', { name: fields.name }),
            run: () => {
              save({ op: 'delete', id, revision: row.revision });
            },
          });
          const addr = config.host.includes(':') ? '[' + config.host + ']' : config.host;
          const facts = [
            [t('env.endpoint'), addr + ':' + String(config.port)],
            ...(kind === 'elasticsearch'
              ? []
              : [
                  [
                    t(
                      kind === 'http'
                        ? 'env.resource.probePath'
                        : kind === 'redis'
                          ? 'env.resource.dbIndex'
                          : kind === 'nacos'
                            ? 'env.resource.namespace'
                            : kind === 'oracle'
                              ? 'env.resource.service'
                              : 'env.resource.database',
                    ),
                    config.database || '—',
                  ],
                ]),
            [t('env.resource.user'), config.user || (token ? t('env.resource.token') : '—')],
            [
              t('env.resource.security'),
              t(
                config.developmentPlaintext
                  ? 'env.resource.plain'
                  : config.ca
                    ? 'env.tlsPrivate'
                    : 'env.tlsDefault',
              ),
            ],
          ];
          return (
            <article key={id} className="environment-resource" data-testid={'resource-' + id}>
              <div className="resource-grid resource-summary">
                <button
                  type="button"
                  className="resource-name"
                  id={dialogId + id}
                  aria-expanded={active}
                  aria-controls={dialogId + 'details' + id}
                  disabled={busy}
                  onClick={() => {
                    setExpanded(active ? null : id);
                    setSection('connection');
                  }}
                >
                  <ResourceMark kind={kind} />
                  <span className="resource-identity">
                    <strong>{fields.name}</strong>
                    <small>
                      {t(`env.type.${kind}`)} · <code>{fields.alias}</code>
                    </small>
                  </span>
                  <ChevronRightIcon size={12} />
                </button>
                <span
                  className="resource-status"
                  data-state={
                    failure ? 'failed' : !row.hasSecret ? 'pending' : (row.lastCheck ?? 'unchecked')
                  }
                >
                  {checking === id ? t('env.checking') : status}
                </span>
                <button
                  type="button"
                  className="resource-grant"
                  disabled={busy}
                  aria-label={t('env.accessFor', { name: fields.name, state: t(grant) })}
                  onClick={(e) => {
                    openEditor(row, true, e.currentTarget);
                  }}
                >
                  {fields.agentAccess ? <UnlockIcon size={12} /> : <LockIcon size={12} />}{' '}
                  {t(grant)}
                </button>
                <RowMenu
                  label={t('env.resource.more', { name: fields.name })}
                  testId={'resource-more-' + id}
                  disabled={busy}
                  items={items}
                />
              </div>
              <div id={dialogId + 'details' + id} hidden={!active}>
                {active && (
                  <div className="resource-inspector">
                    <div
                      className="resource-sections"
                      role="group"
                      aria-label={t('env.resourceDetails')}
                    >
                      {(
                        ['connection', 'scope', ...(!custom ? ['history' as const] : [])] as const
                      ).map((part) => (
                        <button
                          type="button"
                          key={part}
                          aria-pressed={section === part}
                          disabled={busy}
                          onClick={() => {
                            inspect(row, part);
                          }}
                        >
                          {t(
                            part === 'connection'
                              ? 'env.connectionInfo'
                              : part === 'scope'
                                ? 'env.scopeTitle'
                                : 'env.result.history',
                          )}
                        </button>
                      ))}
                    </div>
                    {section === 'connection' ? (
                      <>
                        {fields.description && <p>{fields.description}</p>}
                        {!custom && (
                          <dl className="resource-facts">
                            {facts.map(([label, value]) => (
                              <div key={label}>
                                <dt>{label}</dt>
                                <dd>{value}</dd>
                              </div>
                            ))}
                          </dl>
                        )}
                        {failure && (
                          <p className="error-text">
                            {connectionStatus(row, t)} <code>{row.lastCheck}</code>
                          </p>
                        )}
                        <footer>
                          <small>
                            {row.checkedAt === null
                              ? custom
                                ? t('env.referenceOnly')
                                : status
                              : t('env.lastCheck', { time: format.dateTime(row.checkedAt) })}
                          </small>
                          <div className="environment-nav-actions">
                            <Button
                              variant="ghost"
                              size="small"
                              disabled={busy}
                              onClick={(e) => {
                                openEditor(row, false, e.currentTarget);
                              }}
                            >
                              <PencilIcon size={12} />
                              {t(custom ? 'env.resource.edit' : 'env.editConnection')}
                            </Button>
                            {!custom && (
                              <Button
                                size="small"
                                disabled={
                                  busy ||
                                  (row.hasSecret && (!environment.enabled || !fields.enabled))
                                }
                                onClick={() => {
                                  action(row, row.hasSecret ? 'check' : 'replace');
                                }}
                              >
                                {row.hasSecret ? <FetchIcon size={12} /> : <LockIcon size={12} />}{' '}
                                {row.hasSecret ? t('env.resource.check') : secretLabel}
                              </Button>
                            )}
                          </div>
                        </footer>
                      </>
                    ) : section === 'scope' ? (
                      <>
                        <p>
                          {t('env.agentColumn')} · {t(grant)}
                        </p>
                        {!custom && (
                          <p>
                            {t(sqlResource(kind) ? 'env.resource.tables' : 'env.resource.objects')}{' '}
                            · {scope.join(', ') || t('env.noObjects')}
                          </p>
                        )}
                        <footer>
                          <small>
                            {!custom &&
                              t(config.allowWrites ? 'env.reviewedWrites' : 'env.noWrites')}
                          </small>
                          <Button
                            size="small"
                            disabled={busy}
                            onClick={(e) => {
                              openEditor(row, true, e.currentTarget);
                            }}
                          >
                            {t('env.configureAccess')}
                          </Button>
                        </footer>
                      </>
                    ) : (
                      <div
                        className="resource-history"
                        role="region"
                        aria-label={t('env.result.history')}
                      >
                        {history?.id !== id ? (
                          <p role="status">{!error && t('env.loading')}</p>
                        ) : history.lines.length ? (
                          <ul>
                            {history.lines.map((line) => (
                              <li key={line}>{line}</li>
                            ))}
                          </ul>
                        ) : (
                          <p>{t('env.result.noHistory')}</p>
                        )}
                      </div>
                    )}
                  </div>
                )}
              </div>
            </article>
          );
        })}
      </section>
      {edit && (
        <Dialog
          wide
          className="environment-dialog"
          labelledBy={dialogId}
          testId={
            edit !== 'new' && edit.access
              ? 'environment-access-editor'
              : 'environment-resource-editor'
          }
          onCancel={() => {
            if (!busy) setEdit(undefined);
          }}
        >
          <h2 className="dialog-title" id={dialogId}>
            {t(
              edit === 'new'
                ? 'env.resource.add'
                : edit.access
                  ? 'env.agentColumn'
                  : 'env.resource.edit',
            )}
          </h2>
          <p className="resource-dialog-context">
            {edit === 'new' ? title : title + ' / ' + edit.row.fields.name}
          </p>
          {problem}
          {edit !== 'new' && edit.access ? (
            <ResourceAccessEditor
              row={edit.row}
              busy={busy}
              save={save}
              onCancel={() => {
                setEdit(undefined);
              }}
            />
          ) : (
            <ResourceEditor
              row={edit === 'new' ? undefined : edit.row}
              allowPlain={allowPlain}
              busy={busy}
              save={save}
              onCancel={() => {
                setEdit(undefined);
              }}
            />
          )}
        </Dialog>
      )}
    </>
  );
}
