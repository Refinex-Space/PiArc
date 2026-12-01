import { IconButton } from '../app/IconButton.js';
import { TrashIcon } from '../shell/icons.js';
import { Dialog } from '../shell/Dialog.js';
// The settings window can replace or clear credentials but never receives a password field.
import { useCallback, useEffect, useId, useState } from 'react';
import { useApp } from '../app/app-context.js';
import { Button } from '../app/Button.js';
import { SettingsItem, SettingsSection, SettingsRow } from './layout.js';
import { reason } from '../shell/errors.js';
import {
  resourceRows,
  type MysqlSettings,
  type ResourceFields,
  type ResourceTarget,
  type ResourceRow,
  type ResourceEdit,
  type ResourceAction,
} from '../../shared/environment-resources.js';

export function EnvironmentResources({
  target,
  title,
  allowPlain,
  onClose,
}: {
  readonly target: ResourceTarget;
  readonly title: string;
  readonly onClose: () => void;
  readonly allowPlain: boolean;
}) {
  const { t, format } = useApp();
  const dialogId = useId();
  const [rows, setRows] = useState<ResourceRow[]>();
  const [edit, setEdit] = useState<'new' | ResourceRow>();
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
  async function run(job: () => Promise<unknown>, close = false) {
    setBusy(true);
    setError('');
    try {
      const ok = await job();
      await load();
      if (ok !== false) window.dispatchEvent(new Event('piarc-environment-change'));
      if (close && ok === true) setEdit(undefined);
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
    void run(() => window.piarc.editEnvironmentResource(target, e), true);
  }
  return (
    <Dialog
      wide
      className="environment-dialog"
      labelledBy={dialogId}
      focusKey={edit === undefined ? 'list' : edit === 'new' ? 'new' : edit.id}
      testId="environment-resources-dialog"
      onCancel={() => {
        if (!busy) {
          if (edit) setEdit(undefined);
          else onClose();
        }
      }}
    >
      <h2 className="dialog-title" id={dialogId}>
        {edit
          ? t(edit === 'new' ? 'env.resource.add' : 'env.resource.edit')
          : t('env.resource.heading', { name: title })}
      </h2>
      {error && (
        <p role="alert" className="error-text">
          {t('settings.saveFailed', { reason: error })}
        </p>
      )}
      {!edit && (
        <>
          <div className="environment-resource-list">
            <SettingsSection
              title={t('env.resource.list')}
              aside={
                <Button
                  size="small"
                  data-autofocus
                  onClick={() => {
                    setEdit('new');
                  }}
                >
                  {t('env.resource.add')}
                </Button>
              }
            >
              {rows && rows.length > 0 && (
                <input
                  type="search"
                  className="input"
                  aria-label={t('env.resource.search')}
                  placeholder={t('env.resource.search')}
                  value={search}
                  onChange={(e) => {
                    setSearch(e.target.value);
                  }}
                />
              )}
              {!rows && !error && <p role="status">{t('env.loading')}</p>}
              {rows?.length === 0 && <p className="muted">{t('env.resource.empty')}</p>}
              {rows
                ?.filter((r) =>
                  [r.fields.name, r.fields.alias, r.fields.description].some((s) =>
                    s.toLowerCase().includes(search.toLowerCase()),
                  ),
                )
                .map((row) => {
                  const state = !row.hasSecret
                    ? t('env.resource.unconfigured')
                    : row.lastCheck === null
                      ? t('env.resource.unchecked')
                      : row.lastCheck === 'authenticated'
                        ? t('env.resource.authenticated')
                        : t('env.resource.failed', { code: row.lastCheck });
                  return (
                    <SettingsItem
                      key={row.id}
                      name={row.fields.name}
                      detail={[
                        'MySQL',
                        row.fields.alias,
                        state,
                        row.checkedAt === null ? undefined : format.dateTime(row.checkedAt),
                      ]
                        .filter(Boolean)
                        .join(' · ')}
                    >
                      <Button
                        size="small"
                        disabled={busy}
                        onClick={() => {
                          setEdit(row);
                        }}
                      >
                        {t('env.resource.edit')}
                      </Button>
                      <Button
                        size="small"
                        disabled={busy}
                        onClick={() => {
                          action(row, 'replace');
                        }}
                      >
                        {t(row.hasSecret ? 'env.resource.replaceSecret' : 'env.resource.setSecret')}
                      </Button>
                      <Button
                        size="small"
                        disabled={busy || !row.hasSecret || !row.fields.enabled}
                        onClick={() => {
                          action(row, 'check');
                        }}
                      >
                        {t('env.resource.check')}
                      </Button>
                      {row.hasSecret && (
                        <Button
                          size="small"
                          disabled={busy}
                          onClick={() => {
                            action(row, 'clear');
                          }}
                        >
                          {t('env.resource.clearSecret')}
                        </Button>
                      )}
                      <IconButton
                        size="sm"
                        className="settings-remove"
                        label={t('env.resource.removeNamed', { name: row.fields.name })}
                        disabled={busy}
                        onClick={() => {
                          save({ op: 'delete', id: row.id, revision: row.revision });
                        }}
                      >
                        <TrashIcon />
                      </IconButton>
                    </SettingsItem>
                  );
                })}
            </SettingsSection>
          </div>
          <div className="environment-actions">
            <Button onClick={onClose}>{t('env.close')}</Button>
          </div>
        </>
      )}
      {edit && (
        <ResourceEditor
          key={edit === 'new' ? 'new' : edit.id}
          row={edit === 'new' ? undefined : edit}
          allowPlain={allowPlain}
          busy={busy}
          onCancel={() => {
            setEdit(undefined);
          }}
          save={save}
        />
      )}
    </Dialog>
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
  const [cfg, setCfg] = useState<MysqlSettings>(
    row?.config ?? { host: '', port: 3306, database: '', user: '', developmentPlaintext: false },
  );
  const [tableScope, setTableScope] = useState(cfg.tables?.join(', ') ?? '');
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        const config = {
          ...cfg,
          tables: tableScope
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean),
        };
        save(
          row
            ? { op: 'update', id: row.id, revision: row.revision, fields, config }
            : { op: 'create', fields, config },
        );
      }}
    >
      <fieldset className="environment-fields" disabled={busy}>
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
        {(['host', 'port', 'database', 'user'] as const).map((k) => (
          <SettingsRow key={k} label={t(`env.resource.${k}`)} htmlFor={id + k}>
            <input
              className="input"
              id={id + k}
              type={k === 'port' ? 'number' : 'text'}
              required
              autoComplete="off"
              spellCheck={false}
              min={k === 'port' ? 1 : undefined}
              max={k === 'port' ? 65535 : undefined}
              value={cfg[k]}
              onChange={(e) => {
                setCfg({ ...cfg, [k]: k === 'port' ? Number(e.target.value) : e.target.value });
              }}
            />
          </SettingsRow>
        ))}
        <SettingsRow label={t('env.resource.ca')} htmlFor={id + 'ca'} wide>
          <textarea
            className="input"
            id={id + 'ca'}
            value={cfg.ca ?? ''}
            spellCheck={false}
            maxLength={65536}
            onChange={(e) => {
              const ca = e.target.value;
              setCfg({ ...cfg, ca });
            }}
          />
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
        <SettingsRow
          label={t('env.resource.tables')}
          htmlFor={id + 'tables'}
          description={t('env.resource.tablesHint')}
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
        <Button type="submit" variant="primary" disabled={busy}>
          {t('env.save')}
        </Button>
      </div>
    </form>
  );
}
