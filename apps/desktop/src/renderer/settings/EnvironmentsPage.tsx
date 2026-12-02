import { MenuPopup, useMenu } from '../shell/Menu.js';
import { baseName } from '../shell/ui.js';
import { ComputerIcon, GearIcon, LayersIcon, PlusIcon } from '../shell/icons.js';
import { Dialog } from '../shell/Dialog.js';
import { EnvironmentResources } from './EnvironmentResources.js';
// Environment metadata stays in Core. Keying the catalog by workspace discards unfinished
// forms and outstanding loads when the user changes projects.
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import {
  ENVIRONMENT_KINDS,
  parseCatalog,
  parseDetached,
  type CatalogSnapshot,
  type DetachedOwner,
  type EnvironmentEdit,
  type EnvironmentOwner,
  type EnvironmentFields,
  type EnvironmentRow,
} from '../../shared/environments.js';
import { useApp } from '../app/app-context.js';
import { Button } from '../app/Button.js';
import { reason } from '../shell/errors.js';
import { parseWorkspaces } from './AgentsPage.js';
import { WorkspaceOptions } from './WorkspaceOptions.js';
import { PageHeadActions } from './page-head.js';
import { ScopePicker } from './ScopePicker.js';
import { SettingsItem, SettingsRow, SettingsSection } from './layout.js';

const empty: EnvironmentFields = {
  name: '',
  kind: 'development',
  description: '',
  enabled: true,
  isDefault: false,
  position: 0,
};

export function EnvironmentsPage() {
  const { t } = useApp();
  const [known, setKnown] = useState<readonly string[]>();
  const [path, setPath] = useState('');
  const [error, setError] = useState('');
  const load = useCallback(async (prefer?: string) => {
    const known = parseWorkspaces(await window.piarc.configDiagnostics(null));
    setKnown(known.workspaces);
    setPath(
      (p) =>
        [prefer, p, known.workspace, ...known.workspaces].find(
          (s): s is string => typeof s === 'string' && known.workspaces.includes(s),
        ) ?? '',
    );
  }, []);
  useEffect(() => {
    void load().catch((err: unknown) => {
      setError(reason(err));
    });
  }, [load]);
  async function open() {
    const path = await window.piarc.chooseFolder();
    if (path) {
      await window.piarc.openWorkspace(path);
      await load(path);
    }
  }
  return (
    <>
      {error && (
        <p role="alert" className="error-text">
          {t('settings.saveFailed', { reason: error })}
        </p>
      )}
      {known && known.length > 0 && (
        <PageHeadActions>
          <ScopePicker>
            <select
              aria-label={t('env.workspace')}
              value={path}
              onChange={(e) => {
                setPath(e.target.value);
              }}
            >
              <WorkspaceOptions workspaces={known} />
            </select>
          </ScopePicker>
        </PageHeadActions>
      )}
      {known === undefined ? (
        <p role="status">{t('env.loading')}</p>
      ) : path ? (
        <Catalog key={path} path={path} />
      ) : (
        <SettingsSection title={t('env.workspace')}>
          <SettingsRow label={t('env.noWorkspace')}>
            <Button
              onClick={() =>
                void open().catch((e: unknown) => {
                  setError(reason(e));
                })
              }
            >
              {t('env.openWorkspace')}
            </Button>
          </SettingsRow>
        </SettingsSection>
      )}
    </>
  );
}

function Catalog({ path }: { readonly path: string }) {
  const { t } = useApp();
  const [snapshot, setSnapshot] = useState<CatalogSnapshot>();
  const [draft, setDraft] = useState<EnvironmentRow | 'new'>();
  const [selected, setSelected] = useState<string>();
  const manage = useMenu();
  const manageButton = useRef<HTMLButtonElement>(null);
  const addButton = useRef<HTMLButtonElement>(null);
  const restore = useRef<HTMLButtonElement | null>(null);
  useEffect(() => {
    if (!draft && restore.current) {
      (restore.current.isConnected ? restore.current : addButton.current)?.focus({
        preventScroll: true,
      });
      restore.current = null;
    }
  }, [draft]);
  const uid = useId();
  const [detached, setDetached] = useState<DetachedOwner[]>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const load = useCallback(async () => {
    const next = parseCatalog(await window.piarc.environmentCatalog(path));
    setSnapshot(next);
    return next;
  }, [path]);
  useEffect(() => {
    void load().catch((e: unknown) => {
      setError(reason(e));
    });
  }, [load]);
  const catalog = snapshot?.catalog;
  const owner = catalog?.status === 'ready' ? catalog.owner : null;
  const envs = catalog?.status === 'ready' ? catalog.environments : [];
  const current =
    envs.find((row) => row.id === selected) ?? envs.find((row) => row.isDefault) ?? envs[0];
  const tabStrip = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const strip = tabStrip.current;
    const tab = strip?.querySelector<HTMLElement>('[aria-selected="true"]');
    if (!strip || !tab) return;
    const area = strip.getBoundingClientRect(),
      item = tab.getBoundingClientRect();
    if (item.right > area.right) strip.scrollLeft += item.right - area.right;
    else if (item.left < area.left) strip.scrollLeft -= area.left - item.left;
  }, [current?.id]);
  async function apply(edit: EnvironmentEdit) {
    if (!snapshot || busy) return;
    setBusy(true);
    setError('');
    try {
      const ok = await window.piarc.editEnvironment(path, {
        fingerprint: snapshot.fingerprint,
        owner: catalog?.status === 'ready' ? catalog.owner : null,
        edit,
      });
      const next = await load();
      if (ok) {
        if (edit.op === 'create' && next.catalog.status === 'ready')
          setSelected(
            next.catalog.environments.find(
              (row) => !envs.some((old) => old.id === row.id) && row.name === edit.fields.name,
            )?.id,
          );
        window.dispatchEvent(new Event('piarc-environment-change'));
        setDraft(undefined);
        setDetached(undefined);
      }
    } catch (e) {
      setError(reason(e));
      await load().catch((readError: unknown) => {
        setError(reason(readError));
      });
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="environment-catalog" data-testid="environments-settings">
      {error && !draft && (
        <p role="alert" className="error-text">
          {t('settings.saveFailed', { reason: error })}
        </p>
      )}
      {!catalog && !error && <p role="status">{t('env.loading')}</p>}
      {catalog?.status === 'unknownWorkspace' && <p role="status">{t('env.noWorkspace')}</p>}
      {catalog?.status === 'detached' && <p role="status">{t('env.detached')}</p>}
      {catalog?.status === 'ready' && (
        <>
          <div className="environment-nav">
            <div
              ref={tabStrip}
              role={envs.length ? 'tablist' : undefined}
              aria-label={envs.length ? t('env.list') : undefined}
              className="environment-tabs"
            >
              {envs.map((row, i) => {
                const Icon =
                  row.kind === 'development' || row.kind === 'local' ? ComputerIcon : LayersIcon;
                return (
                  <button
                    key={row.id}
                    id={uid + row.id}
                    role="tab"
                    type="button"
                    aria-selected={current?.id === row.id}
                    aria-controls={uid + 'panel'}
                    tabIndex={current?.id === row.id ? 0 : -1}
                    title={row.name}
                    onClick={() => {
                      setSelected(row.id);
                    }}
                    onKeyDown={(e) => {
                      const dest =
                        e.key === 'Home'
                          ? 0
                          : e.key === 'End'
                            ? envs.length - 1
                            : e.key === 'ArrowRight'
                              ? (i + 1) % envs.length
                              : e.key === 'ArrowLeft'
                                ? (i + envs.length - 1) % envs.length
                                : undefined;
                      if (dest === undefined) return;
                      const next = envs[dest];
                      if (next) {
                        e.preventDefault();
                        setSelected(next.id);
                        e.currentTarget.ownerDocument.getElementById(uid + next.id)?.focus();
                      }
                    }}
                  >
                    <Icon size={16} />
                    <span>{row.name}</span>
                  </button>
                );
              })}
            </div>
            <div className="environment-nav-actions">
              {current && (
                <Button
                  size="small"
                  variant="ghost"
                  ref={manageButton}
                  aria-label={t('env.group.more', { name: current.name })}
                  aria-haspopup="menu"
                  aria-expanded={manage.open !== null}
                  disabled={busy}
                  onClick={(e) => {
                    manage.openBelowEnd(e.currentTarget);
                  }}
                >
                  <GearIcon size={16} />
                  <span>{t('env.manage')}</span>
                </Button>
              )}
              {current && manage.open && (
                <MenuPopup
                  at={manage.open}
                  onClose={manage.close}
                  label={t('env.group.more', { name: current.name })}
                  items={[
                    {
                      id: 'edit',
                      label: t('env.edit'),
                      run: () => {
                        restore.current = manageButton.current;
                        setDraft(current);
                      },
                    },
                    {
                      id: 'delete',
                      label: t('env.removeNamed', { name: current.name }),
                      danger: true,
                      run: () =>
                        void apply({ op: 'delete', id: current.id, revision: current.revision }),
                    },
                  ]}
                />
              )}
              <Button
                size="small"
                variant="ghost"
                ref={addButton}
                disabled={busy}
                onClick={() => {
                  restore.current = addButton.current;
                  setDraft('new');
                }}
              >
                <PlusIcon size={16} />
                {t('env.create')}
              </Button>
            </div>
          </div>
          {current && owner && snapshot ? (
            <div role="tabpanel" id={uid + 'panel'} aria-labelledby={uid + current.id}>
              <EnvironmentGroup
                key={current.id + ':' + String(current.revision)}
                row={current}
                path={path}
                fingerprint={snapshot.fingerprint}
                owner={owner}
              />
            </div>
          ) : (
            <p className="muted environment-empty">{t('env.empty')}</p>
          )}
        </>
      )}
      {snapshot && catalog?.status !== 'unknownWorkspace' && (
        <details
          className="environment-association"
          key={catalog?.status}
          open={catalog?.status === 'detached'}
        >
          <summary>
            <strong>{t('env.association')}</strong>
            <span>{baseName(path)}</span>
            <span className="association-manage">{t('env.manageLink')}</span>
          </summary>
          <SettingsRow label={t('env.restoreHint')}>
            <Button
              size="small"
              disabled={busy}
              onClick={() => {
                void window.piarc
                  .detachedEnvironmentOwners()
                  .then((raw) => {
                    setDetached(parseDetached(raw));
                  })
                  .catch((e: unknown) => {
                    setError(reason(e));
                  });
              }}
            >
              {t('env.findDetached')}
            </Button>
          </SettingsRow>
          {detached?.length === 0 && (
            <p role="status" className="muted">
              {t('env.noDetached')}
            </p>
          )}
          {detached?.map(({ path: source, owner }) => (
            <SettingsItem key={owner.id} name={source} detail={owner.id}>
              <Button
                size="small"
                disabled={busy || (catalog?.status === 'ready' && catalog.owner !== null)}
                onClick={() => void apply({ op: 'reassociate', source: owner })}
              >
                {t('env.reassociate')}
              </Button>
            </SettingsItem>
          ))}
        </details>
      )}
      {draft && (
        <Editor
          key={draft === 'new' ? 'new' : draft.id}
          row={draft === 'new' ? undefined : draft}
          busy={busy}
          error={error}
          onSave={(edit) => void apply(edit)}
          onCancel={() => {
            setDraft(undefined);
          }}
        />
      )}
    </div>
  );
}

function EnvironmentGroup({
  row,
  path,
  fingerprint,
  owner,
}: {
  readonly row: EnvironmentRow;
  readonly path: string;
  readonly fingerprint: string;
  readonly owner: EnvironmentOwner;
}) {
  const target = useMemo(
    () => ({
      workspace: path,
      fingerprint,
      owner,
      environment: row.id,
      environmentRevision: row.revision,
    }),
    [path, fingerprint, owner, row.id, row.revision],
  );
  return <EnvironmentResources target={target} environment={row} />;
}

function Editor({
  row,
  busy,
  error,
  onSave,
  onCancel,
}: {
  readonly row: EnvironmentRow | undefined;
  readonly busy: boolean;
  readonly error: string;
  readonly onSave: (edit: EnvironmentEdit) => void;
  readonly onCancel: () => void;
}) {
  const { t } = useApp();
  const id = useId();
  const [f, set] = useState<EnvironmentFields>(
    row
      ? {
          name: row.name,
          description: row.description,
          kind: row.kind,
          enabled: row.enabled,
          isDefault: row.isDefault,
          position: row.position,
        }
      : empty,
  );
  const canDefault = f.enabled && (f.kind === 'local' || f.kind === 'development');
  return (
    <Dialog
      wide
      className="environment-dialog"
      labelledBy={id + 'title'}
      testId="environment-editor"
      onCancel={() => {
        if (!busy) onCancel();
      }}
    >
      <h2 className="dialog-title" id={id + 'title'}>
        {t(row ? 'env.edit' : 'env.create')}
      </h2>
      {error && (
        <p role="alert" className="error-text">
          {t('settings.saveFailed', { reason: error })}
        </p>
      )}
      <form
        onSubmit={(e) => {
          e.preventDefault();
          const fields = { ...f, name: f.name.trim(), isDefault: canDefault && f.isDefault };
          onSave(
            row
              ? { op: 'update', id: row.id, revision: row.revision, fields }
              : { op: 'create', fields },
          );
        }}
      >
        <fieldset disabled={busy} className="environment-fields environment-metadata">
          <SettingsRow label={t('env.name')} htmlFor={id + 'name'}>
            <input
              className="input"
              id={id + 'name'}
              data-autofocus
              required
              maxLength={96}
              value={f.name}
              onChange={(e) => {
                set({ ...f, name: e.target.value });
              }}
            />
          </SettingsRow>
          <SettingsRow label={t('env.kind')} htmlFor={id + 'kind'}>
            <select
              className="input preference-select-ghost"
              id={id + 'kind'}
              value={f.kind}
              onChange={(e) => {
                const kind = ENVIRONMENT_KINDS.find((k) => k === e.target.value);
                if (kind) set({ ...f, kind });
              }}
            >
              {ENVIRONMENT_KINDS.map((k) => (
                <option key={k} value={k}>
                  {t(`env.kind.${k}`)}
                </option>
              ))}
            </select>
          </SettingsRow>
          <SettingsRow label={t('env.description')} htmlFor={id + 'desc'} wide>
            <textarea
              rows={3}
              className="input"
              id={id + 'desc'}
              maxLength={2048}
              value={f.description}
              onChange={(e) => {
                set({ ...f, description: e.target.value });
              }}
            />
          </SettingsRow>
          <SettingsRow label={t('env.order')} htmlFor={id + 'pos'}>
            <input
              className="input"
              id={id + 'pos'}
              type="number"
              step={1}
              min={-2147483648}
              max={2147483647}
              value={f.position}
              onChange={(e) => {
                set({ ...f, position: e.target.valueAsNumber || 0 });
              }}
            />
          </SettingsRow>
          <SettingsRow label={t('env.enabled')} htmlFor={id + 'enabled'}>
            <input
              type="checkbox"
              className="preference-switch"
              id={id + 'enabled'}
              checked={f.enabled}
              onChange={(e) => {
                set({ ...f, enabled: e.target.checked });
              }}
            />
          </SettingsRow>
          <SettingsRow label={t('env.default')} htmlFor={id + 'default'}>
            <input
              type="checkbox"
              className="preference-switch"
              id={id + 'default'}
              disabled={!canDefault}
              checked={canDefault && f.isDefault}
              onChange={(e) => {
                set({ ...f, isDefault: e.target.checked });
              }}
            />
          </SettingsRow>
        </fieldset>
        <div className="environment-actions">
          <Button disabled={busy} onClick={onCancel}>
            {t('env.cancel')}
          </Button>
          <Button type="submit" variant="primary" disabled={busy || !f.name.trim()}>
            {t('env.save')}
          </Button>
        </div>
      </form>
    </Dialog>
  );
}
