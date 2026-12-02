import { useState, useRef, useId } from 'react';
import { useApp } from '../app/app-context.js';
import { Button } from '../app/Button.js';
import { SettingsRow } from './layout.js';
import { ResourceMark } from './ResourceMark.js';
import {
  RESOURCE_TYPES,
  isResourceType,
  sqlResource,
  type ResourceRow,
  type ResourceEdit,
  type ResourceType,
  type ResourceSettings,
  type ResourceFields,
} from '../../shared/environment-resources.js';

export function ResourceEditor({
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
        const config = cfg;
        save(
          row
            ? { op: 'update', kind, id: row.id, revision: row.revision, fields, config }
            : { op: 'create', kind, fields, config },
        );
      }}
    >
      <fieldset
        className="environment-fields resource-connection-fields"
        data-kind={kind}
        disabled={busy || readingCa}
      >
        <div className="resource-editor-type">
          {kind !== 'custom' && <ResourceMark kind={kind} />}
          <SettingsRow
            wide={kind === 'custom'}
            label={
              <>
                {t('env.resource.type')}
                {kind === 'custom' && <ResourceMark kind={kind} />}
              </>
            }
            htmlFor={id + 'type'}
          >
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
        </div>
        {(['name', 'alias', 'description'] as const).map((k) => (
          <SettingsRow
            key={k}
            label={t(`env.resource.${k}`)}
            htmlFor={id + k}
            wide={kind === 'custom'}
            description={
              kind === 'custom' && k === 'description' ? t('env.resource.purposeHint') : undefined
            }
            descriptionId={id + k + '-hint'}
          >
            {kind === 'custom' && k === 'description' ? (
              <textarea
                id={id + k}
                className="input"
                rows={2}
                maxLength={2048}
                aria-describedby={id + k + '-hint'}
                value={fields.description}
                onChange={(e) => {
                  setFields({ ...fields, description: e.target.value });
                }}
              />
            ) : (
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
            )}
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
      </fieldset>
      <div className="environment-actions">
        <Button disabled={busy} onClick={onCancel}>
          {t('env.cancel')}
        </Button>
        <Button type="submit" variant="primary" disabled={busy || readingCa}>
          {t('env.reviewSave')}
        </Button>
      </div>
    </form>
  );
}

export function ResourceAccessEditor({
  row,
  busy,
  save,
  onCancel,
}: {
  readonly row: ResourceRow;
  readonly busy: boolean;
  readonly save: (e: ResourceEdit) => void;
  readonly onCancel: () => void;
}) {
  const { t } = useApp();
  const id = useId();
  const kind = row.kind;
  const canGrant = kind === 'custom' || row.hasSecret;
  const [fields, setFields] = useState(row.fields);
  const [cfg, setCfg] = useState(row.config);
  const [tableScope, setTableScope] = useState(
    (sqlResource(kind) ? cfg.tables : cfg.objects)?.join(', ') ?? '',
  );
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        const config =
          kind === 'custom'
            ? cfg
            : {
                ...cfg,
                allowWrites: fields.agentAccess && (cfg.allowWrites ?? false),
                [sqlResource(kind) ? 'tables' : 'objects']: tableScope
                  .split(/[,，]/u)
                  .map((v) => v.trim())
                  .filter(Boolean),
              };
        save({ op: 'update', id: row.id, revision: row.revision, kind, fields, config });
      }}
    >
      <fieldset className="environment-fields" disabled={busy}>
        <SettingsRow
          description={t(canGrant ? 'env.agentHint' : 'env.needCredential')}
          label={t('env.resource.access')}
          htmlFor={id + 'agent'}
        >
          <input
            type="checkbox"
            className="preference-switch"
            id={id + 'agent'}
            disabled={!canGrant && !fields.agentAccess}
            checked={fields.agentAccess}
            onChange={(e) => {
              setFields({ ...fields, agentAccess: e.target.checked });
            }}
          />
        </SettingsRow>
        {kind !== 'custom' && fields.agentAccess && (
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
      </fieldset>
      <div className="environment-actions">
        <Button disabled={busy} onClick={onCancel}>
          {t('env.cancel')}
        </Button>
        <Button type="submit" disabled={busy} variant="primary">
          {t('env.reviewSave')}
        </Button>
      </div>
    </form>
  );
}
