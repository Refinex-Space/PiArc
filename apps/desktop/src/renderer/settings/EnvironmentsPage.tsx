import { RowMenu } from './ConnectionList.js';
import { ChevronRightIcon, PlusIcon } from '../shell/icons.js';
import { Dialog } from '../shell/Dialog.js';
import { EnvironmentResources } from './EnvironmentResources.js';
// Environment metadata stays in Core. Keying the catalog by workspace discards unfinished
// forms and outstanding loads when the user changes projects.
import { useCallback, useEffect, useId, useMemo, useState } from 'react';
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
  const [detached, setDetached] = useState<DetachedOwner[]>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const load = useCallback(async () => {
    setSnapshot(parseCatalog(await window.piarc.environmentCatalog(path)));
  }, [path]);
  useEffect(() => {
    void load().catch((e: unknown) => {
      setError(reason(e));
    });
  }, [load]);
  const catalog = snapshot?.catalog;
  const owner = catalog?.status === 'ready' ? catalog.owner : null;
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
      await load();
      if (ok) {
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
        <SettingsSection
          title={t('env.list')}
          aside={
            <Button
              size="small"
              onClick={() => {
                setDraft('new');
              }}
            >
              <PlusIcon size={16} />
              {t('env.create')}
            </Button>
          }
        >
          {!catalog.environments.length && <p className="muted">{t('env.empty')}</p>}
          {snapshot &&
            owner &&
            catalog.environments.map((row) => (
              <EnvironmentGroup
                key={row.id}
                row={row}
                path={path}
                fingerprint={snapshot.fingerprint}
                owner={owner}
                busy={busy}
                onEdit={() => {
                  setDraft(row);
                }}
                onRemove={() => void apply({ op: 'delete', id: row.id, revision: row.revision })}
              />
            ))}
        </SettingsSection>
      )}
      {snapshot && catalog?.status !== 'unknownWorkspace' && (
        <SettingsSection title={t('env.association')}>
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
        </SettingsSection>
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
  busy,
  onEdit,
  onRemove,
}: {
  readonly row: EnvironmentRow;
  readonly path: string;
  readonly fingerprint: string;
  readonly owner: EnvironmentOwner;
  readonly busy: boolean;
  readonly onEdit: () => void;
  readonly onRemove: () => void;
}) {
  const { t } = useApp();
  const [expanded, setExpanded] = useState(false);
  const [creating, setCreating] = useState(false);
  const id = useId();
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
  const detail = [
    row.isDefault ? t('env.default') : undefined,
    !row.enabled ? t('env.disabled') : undefined,
    row.description,
  ]
    .filter(Boolean)
    .join(' · ');
  return (
    <section className="environment-group" aria-labelledby={id + '-name'}>
      <div className="settings-item environment-group-head">
        <h4>
          <button
            type="button"
            className="environment-disclosure"
            aria-expanded={expanded}
            aria-controls={id + '-resources'}
            aria-describedby={detail ? id + '-meta ' + id + '-detail' : id + '-meta'}
            onClick={() => {
              setExpanded((v) => !v);
            }}
          >
            <ChevronRightIcon size={16} />
            <span className="environment-group-name" id={id + '-name'}>
              {row.name}
            </span>
          </button>
          <span className="environment-group-kind" id={id + '-meta'}>
            {t(`env.kind.${row.kind}`)}
          </span>
          {detail && (
            <span className="environment-group-meta" id={id + '-detail'}>
              {detail}
            </span>
          )}
        </h4>
        <div className="settings-item-actions">
          {expanded && (
            <Button
              size="small"
              variant="ghost"
              disabled={busy}
              onClick={() => {
                setCreating(true);
              }}
            >
              <PlusIcon size={16} />
              {t('env.resource.add')}
            </Button>
          )}
          <RowMenu
            label={t('env.group.more', { name: row.name })}
            testId={'environment-more-' + row.id}
            disabled={busy}
            items={[
              { id: 'edit', label: t('env.edit'), run: onEdit },
              {
                id: 'delete',
                label: t('env.removeNamed', { name: row.name }),
                danger: true,
                run: onRemove,
              },
            ]}
          />
        </div>
      </div>
      <div id={id + '-resources'} hidden={!expanded}>
        {expanded && (
          <EnvironmentResources
            key={row.revision}
            target={target}
            title={row.name}
            creating={creating}
            onFinishCreate={() => {
              setCreating(false);
            }}
            production={row.kind === 'production'}
            allowPlain={['local', 'development', 'test'].includes(row.kind)}
          />
        )}
      </div>
    </section>
  );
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
