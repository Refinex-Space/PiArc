import { DatabaseIcon, GlobeIcon, LayersIcon, PlugGlyph, SearchIcon } from '../shell/icons.js';
import { RowMenu } from './ConnectionList.js';
import type { MenuItem } from '../shell/Menu.js';
import { Dialog } from '../shell/Dialog.js';
// The settings window can replace or clear credentials but never receives a password field.
import { Fragment, useCallback, useEffect, useId, useRef, useState } from 'react';
import { useApp, type AppContextValue } from '../app/app-context.js';
import { Button } from '../app/Button.js';
import { SettingsItem, SettingsRow } from './layout.js';
import { reason } from '../shell/errors.js';
import {
  record,
  resourceRows,
  RESOURCE_TYPES,
  isResourceType,
  sqlResource,
  type ResourceType,
  type ResourceSettings,
  type ResourceFields,
  type ResourceTarget,
  type ResourceRow,
  type ResourceEdit,
  type ResourceAction,
} from '../../shared/environment-resources.js';

const resourceIcons = {
  mysql: DatabaseIcon,
  oracle: DatabaseIcon,
  redis: LayersIcon,
  elasticsearch: SearchIcon,
  http: GlobeIcon,
  nacos: LayersIcon,
  custom: PlugGlyph,
};

function connectionStatus(row: ResourceRow, t: AppContextValue['t']) {
  if (row.kind === 'custom') return undefined;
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

export function EnvironmentResources({
  target,
  title,
  production,
  creating,
  onFinishCreate,
  allowPlain,
}: {
  readonly creating: boolean;
  readonly onFinishCreate: () => void;
  readonly production: boolean;
  readonly target: ResourceTarget;
  readonly title: string;
  readonly allowPlain: boolean;
}) {
  const { t, format } = useApp();
  const dialogId = useId();
  const [rows, setRows] = useState<ResourceRow[]>();
  const [editing, setEditing] = useState<ResourceRow>();
  const edit = creating ? 'new' : editing;
  function closeEditor() {
    onFinishCreate();
    setEditing(undefined);
  }
  const [history, setHistory] = useState<{ id: string; lines: string[] }>();
  const historyHeading = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    if (history) historyHeading.current?.focus({ preventScroll: true });
  }, [history]);
  const [busy, setBusy] = useState(false);
  const [search, setSearch] = useState('');
  const [error, setError] = useState('');
  const load = useCallback(async () => {
    setRows(resourceRows(await window.piarc.environmentResources(target)));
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
  async function run(job: () => Promise<unknown>, close = false) {
    setBusy(true);
    setError('');
    try {
      const ok = await job();
      await load();
      if (ok !== false) window.dispatchEvent(new Event('piarc-environment-change'));
      if (close && ok === true) {
        if (creating) setSearch('');
        closeEditor();
      }
    } catch (failure) {
      setError(reason(failure));
    } finally {
      setBusy(false);
    }
  }
  function action(row: ResourceRow, command: ResourceAction) {
    void run(() => window.piarc.environmentResourceAction(target, row.id, row.revision, command));
  }
  function save(e: ResourceEdit) {
    void run(
      () => window.piarc.editEnvironmentResource(target, e),
      e.op === 'create' || e.op === 'update',
    );
  }
  const query = search.trim().toLowerCase();
  const visible = rows?.filter((r) =>
    [r.fields.name, r.fields.alias, r.fields.description, t(`env.type.${r.kind}`)].some((v) =>
      v.toLowerCase().includes(query),
    ),
  );
  const problem = error && (
    <p role="alert" className="error-text">
      {t('settings.saveFailed', { reason: error })}
    </p>
  );
  return (
    <>
      <section
        className="environment-resource-list"
        aria-label={t('env.resource.heading', { name: title })}
      >
        {rows && (rows.length >= 5 || search.length > 0) && (
          <input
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
        {rows?.length === 0 && <p className="muted environment-empty">{t('env.resource.empty')}</p>}
        {!edit && problem}
        {!rows && !error && <p role="status">{t('env.loading')}</p>}
        {query && visible?.length === 0 && (
          <p role="status" className="muted">
            {t('env.resource.noMatch')}
          </p>
        )}
        {visible?.map((row) => {
          const token = !row.config.user && (row.kind === 'http' || row.kind === 'elasticsearch');
          const secretLabel = t(
            row.hasSecret
              ? token
                ? 'env.resource.replaceToken'
                : 'env.resource.replaceSecret'
              : token
                ? 'env.resource.setToken'
                : 'env.resource.setSecret',
          );
          const state = connectionStatus(row, t);
          const name = row.fields.name;
          const openEditor = () => {
            setError('');
            setEditing(row);
          };
          const items: MenuItem[] = [
            { id: 'edit', label: t('env.resource.edit'), run: openEditor },
          ];
          if (row.kind !== 'custom') {
            if (row.hasSecret) {
              items.push(
                {
                  id: 'replace',
                  label: secretLabel,
                  run: () => {
                    action(row, 'replace');
                  },
                },
                {
                  id: 'clear',
                  label: t(token ? 'env.resource.clearToken' : 'env.resource.clearSecret'),
                  run: () => {
                    action(row, 'clear');
                  },
                },
              );
            } else {
              items.push({
                id: 'check',
                label: t('env.resource.check'),
                disabled: true,
                hint: t('env.resource.unconfigured'),
                run: () => {
                  action(row, 'check');
                },
              });
            }
            items.push({
              id: 'history',
              label: t('env.result.history'),
              run: () => {
                void run(() => showHistory(row));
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
            if (production && row.config.allowWrites && row.fields.agentAccess && row.hasSecret)
              items.push({
                id: 'window',
                label: t(row.productionWindowOpen ? 'env.window.close' : 'env.window.open'),
                run: () => {
                  save({
                    op: 'productionWindow',
                    id: row.id,
                    revision: row.revision,
                    open: !row.productionWindowOpen,
                  });
                },
              });
          }
          items.push({
            id: 'delete',
            label: t('env.resource.removeNamed', { name }),
            danger: true,
            run: () => {
              save({ op: 'delete', id: row.id, revision: row.revision });
            },
          });
          const ResourceIcon = resourceIcons[row.kind];
          const detail = (
            <span className="environment-resource-meta">
              <span>
                {t(`env.type.${row.kind}`)}
                {row.fields.alias !== name && <> · {row.fields.alias}</>}
              </span>
              {state && (
                <span
                  className="environment-resource-state"
                  data-checked={row.lastCheck ?? undefined}
                  title={
                    row.lastCheck &&
                    row.lastCheck !== 'authenticated' &&
                    row.lastCheck !== 'reachable'
                      ? row.lastCheck
                      : undefined
                  }
                >
                  {state}
                </span>
              )}
              {!row.fields.agentAccess && <span>{t('env.resource.accessOff')}</span>}
              {!row.fields.enabled && <span>{t('env.disabled')}</span>}
              {row.checkedAt !== null && <span>{format.dateTime(row.checkedAt)}</span>}
            </span>
          );
          return (
            <Fragment key={row.id}>
              <SettingsItem
                lead={<ResourceIcon size={16} />}
                name={
                  <button
                    type="button"
                    className="environment-resource-name"
                    disabled={busy}
                    aria-label={t('env.resource.editNamed', { name })}
                    data-tooltip={t('env.resource.edit')}
                    onClick={openEditor}
                  >
                    {name}
                  </button>
                }
                detail={detail}
              >
                {row.kind !== 'custom' && (
                  <Button
                    size="small"
                    disabled={busy || (row.hasSecret && !row.fields.enabled)}
                    onClick={() => {
                      action(row, row.hasSecret ? 'check' : 'replace');
                    }}
                  >
                    {row.hasSecret ? t('env.resource.check') : secretLabel}
                  </Button>
                )}
                <RowMenu
                  label={t('env.resource.more', { name })}
                  testId={'resource-more-' + row.id}
                  disabled={busy}
                  items={items}
                />
              </SettingsItem>
              {history?.id === row.id && (
                <section className="environment-history" aria-label={t('env.result.history')}>
                  <div>
                    <h5 ref={historyHeading} tabIndex={-1}>
                      {t('env.result.history')}
                    </h5>
                    <Button
                      size="small"
                      onClick={(event) => {
                        event.currentTarget
                          .closest('section')
                          ?.previousElementSibling?.querySelector<HTMLElement>(
                            '[aria-haspopup="menu"]',
                          )
                          ?.focus();
                        setHistory(undefined);
                      }}
                    >
                      {t('env.close')}
                    </Button>
                  </div>
                  {history.lines.length ? (
                    <ul>
                      {history.lines.map((line) => (
                        <li key={line}>{line}</li>
                      ))}
                    </ul>
                  ) : (
                    <p className="muted">{t('env.result.noHistory')}</p>
                  )}
                </section>
              )}
            </Fragment>
          );
        })}
      </section>
      {edit && (
        <Dialog
          wide
          className="environment-dialog"
          labelledBy={dialogId}
          testId="environment-resource-editor"
          onCancel={() => {
            if (!busy) closeEditor();
          }}
        >
          <h2 id={dialogId} className="dialog-title">
            {t(edit === 'new' ? 'env.resource.add' : 'env.resource.edit')}
          </h2>
          {problem}
          <ResourceEditor
            key={edit === 'new' ? 'new' : edit.id}
            row={edit === 'new' ? undefined : edit}
            allowPlain={allowPlain}
            busy={busy}
            onCancel={closeEditor}
            save={save}
          />
        </Dialog>
      )}
    </>
  );
}

function ResourceEditor({
  row,
  busy,
  allowPlain,
  save,
  onCancel,
}: {
  readonly row: ResourceRow | undefined;
  readonly busy: boolean;
  readonly allowPlain: boolean;
  readonly save: (edit: ResourceEdit) => void;
  readonly onCancel: () => void;
}) {
  const { t } = useApp();
  const id = useId();
  const [fields, setFields] = useState<ResourceFields>(
    row?.fields ?? { name: '', alias: '', description: '', enabled: true, agentAccess: false },
  );
  const [kind, setKind] = useState<ResourceType>(row?.kind ?? 'mysql');
  function initialConfig(type: ResourceType): ResourceSettings {
    const ports = {
      mysql: 3306,
      oracle: 1521,
      redis: 6379,
      elasticsearch: 9200,
      http: 443,
      nacos: 8848,
      custom: 0,
    };
    return {
      host: '',
      port: ports[type],
      database: type === 'redis' ? '0' : type === 'http' ? '/' : '',
      user: type === 'redis' ? 'default' : '',
      developmentPlaintext: false,
    };
  }
  const [cfg, setCfg] = useState<ResourceSettings>(row?.config ?? initialConfig(kind));
  const [tableScope, setTableScope] = useState(
    (sqlResource(kind) ? cfg.tables : cfg.objects)?.join(', ') ?? '',
  );
  const caFile = useRef<HTMLInputElement>(null);
  const [readingCa, setReadingCa] = useState(false);
  const [caError, setCaError] = useState(false);
  async function importCa(file: File) {
    setReadingCa(true);
    try {
      const ca = file.size <= 65536 ? (await file.text()).trim() : '';
      if (
        !/^-----BEGIN CERTIFICATE-----\s+[A-Za-z0-9+/=\s]+\s+-----END CERTIFICATE-----$/u.test(ca)
      ) {
        setCaError(true);
        return;
      }
      setCaError(false);
      setCfg((current) => ({ ...current, ca }));
    } catch {
      setCaError(true);
    } finally {
      setReadingCa(false);
    }
  }
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        if (readingCa) return;
        const config = {
          ...cfg,
          [sqlResource(kind) ? 'tables' : 'objects']: tableScope
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean),
        };
        save(
          row
            ? { op: 'update', kind, id: row.id, revision: row.revision, fields, config }
            : { op: 'create', kind, fields, config },
        );
      }}
    >
      <fieldset className="environment-fields" disabled={busy || readingCa}>
        <SettingsRow label={t('env.resource.type')} htmlFor={id + 'type'}>
          <select
            className="input"
            id={id + 'type'}
            value={kind}
            disabled={row !== undefined}
            onChange={(e) => {
              const next = e.target.value;
              if (isResourceType(next)) {
                setKind(next);
                setCaError(false);
                setCfg(initialConfig(next));
                setTableScope('');
              }
            }}
          >
            {RESOURCE_TYPES.map((type) => (
              <option key={type} value={type}>
                {t(`env.type.${type}`)}
              </option>
            ))}
          </select>
        </SettingsRow>
        {(['name', 'alias', 'description'] as const).map((k) => (
          <SettingsRow key={k} label={t(`env.resource.${k}`)} htmlFor={id + k}>
            <input
              className="input"
              id={id + k}
              data-autofocus={k === 'name' ? true : undefined}
              value={fields[k]}
              required={k !== 'description'}
              maxLength={k === 'description' ? 2048 : k === 'alias' ? 64 : 96}
              onChange={(e) => {
                setFields({ ...fields, [k]: e.target.value });
              }}
            />
          </SettingsRow>
        ))}
        {kind !== 'custom' && (
          <>
            {(['host', 'port', 'database', 'user'] as const)
              .filter((k) => !(kind === 'elasticsearch' && k === 'database'))
              .map((k) => (
                <SettingsRow
                  key={k}
                  label={t(
                    k === 'database' && !sqlResource(kind)
                      ? kind === 'redis'
                        ? 'env.resource.dbIndex'
                        : kind === 'nacos'
                          ? 'env.resource.namespace'
                          : 'env.resource.probePath'
                      : k === 'database' && kind === 'oracle'
                        ? 'env.resource.service'
                        : k === 'user' && (kind === 'http' || kind === 'elasticsearch')
                          ? 'env.resource.optionalUser'
                          : `env.resource.${k}`,
                  )}
                  htmlFor={id + k}
                >
                  <input
                    className="input"
                    id={id + k}
                    type={k === 'port' ? 'number' : 'text'}
                    required={
                      !(k === 'user' && (kind === 'http' || kind === 'elasticsearch')) &&
                      !(k === 'database' && kind === 'nacos')
                    }
                    autoComplete="off"
                    spellCheck={false}
                    min={k === 'port' ? 1 : undefined}
                    max={k === 'port' ? 65535 : undefined}
                    value={cfg[k]}
                    onChange={(e) => {
                      setCfg({
                        ...cfg,
                        [k]: k === 'port' ? Number(e.target.value) : e.target.value,
                      });
                    }}
                  />
                </SettingsRow>
              ))}
            <details
              key={kind}
              className="environment-security"
              open={
                Boolean(row?.config.ca) ||
                row?.config.developmentPlaintext === true ||
                row?.lastCheck === 'TlsFailed'
              }
            >
              <summary>{t('env.resource.security')}</summary>
              <SettingsRow
                label={t('env.resource.ca')}
                htmlFor={id + 'ca'}
                description={t('env.resource.caHint')}
                descriptionId={id + 'ca-hint'}
                wide
              >
                <textarea
                  className="input"
                  id={id + 'ca'}
                  aria-describedby={id + 'ca-hint'}
                  value={cfg.ca ?? ''}
                  spellCheck={false}
                  maxLength={65536}
                  onChange={(e) => {
                    setCaError(false);
                    setCfg({ ...cfg, ca: e.target.value });
                  }}
                />
                <input
                  hidden
                  type="file"
                  accept=".pem,.crt,.cer"
                  ref={caFile}
                  onChange={(e) => {
                    const file = e.target.files?.[0];
                    e.target.value = '';
                    if (file) void importCa(file);
                  }}
                />
                <Button size="small" onClick={() => caFile.current?.click()}>
                  {t('env.resource.chooseCa')}
                </Button>
                {caError && (
                  <p role="alert" className="error-text">
                    {t('env.resource.caFileFailed')}
                  </p>
                )}
              </SettingsRow>
              {allowPlain && (
                <SettingsRow label={t('env.resource.allowPlain')} htmlFor={id + 'plain'}>
                  <input
                    type="checkbox"
                    className="preference-switch"
                    id={id + 'plain'}
                    checked={cfg.developmentPlaintext}
                    onChange={(e) => {
                      setCfg({ ...cfg, developmentPlaintext: e.target.checked });
                    }}
                  />
                </SettingsRow>
              )}
            </details>
          </>
        )}
        <SettingsRow label={t('env.enabled')} htmlFor={id + 'enabled'}>
          <input
            type="checkbox"
            className="preference-switch"
            id={id + 'enabled'}
            checked={fields.enabled}
            onChange={(e) => {
              setFields({ ...fields, enabled: e.target.checked });
            }}
          />
        </SettingsRow>
        {kind !== 'custom' && (
          <>
            <SettingsRow
              label={t(sqlResource(kind) ? 'env.resource.tables' : 'env.resource.objects')}
              htmlFor={id + 'tables'}
              description={t(
                sqlResource(kind)
                  ? 'env.resource.tablesHint'
                  : kind === 'http'
                    ? 'env.scope.http'
                    : kind === 'nacos'
                      ? 'env.scope.nacos'
                      : kind === 'redis'
                        ? 'env.scope.redis'
                        : 'env.scope.elasticsearch',
              )}
              wide
            >
              <input
                className="input"
                id={id + 'tables'}
                value={tableScope}
                maxLength={8192}
                onChange={(e) => {
                  setTableScope(e.target.value);
                }}
              />
            </SettingsRow>
            <SettingsRow label={t('env.resource.writes')} htmlFor={id + 'writes'}>
              <input
                className="preference-switch"
                type="checkbox"
                id={id + 'writes'}
                checked={cfg.allowWrites ?? false}
                onChange={(e) => {
                  setCfg({ ...cfg, allowWrites: e.target.checked });
                }}
              />
            </SettingsRow>
          </>
        )}
        <SettingsRow label={t('env.resource.access')} htmlFor={id + 'agent'}>
          <input
            type="checkbox"
            className="preference-switch"
            id={id + 'agent'}
            checked={fields.agentAccess}
            onChange={(e) => {
              setFields({ ...fields, agentAccess: e.target.checked });
            }}
          />
        </SettingsRow>
      </fieldset>
      <div className="environment-actions">
        <Button disabled={busy} onClick={onCancel}>
          {t('env.cancel')}
        </Button>
        <Button type="submit" variant="primary" disabled={busy || readingCa}>
          {t('env.save')}
        </Button>
      </div>
    </form>
  );
}
