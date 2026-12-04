import { useId, useState, type ReactNode } from 'react';
import type { MediaAdmin, MediaModels, MediaRouting } from '../../shared/media-generation.js';
import { useT } from '../app/app-context.js';
import { Button } from '../app/Button.js';
import { reason } from '../shell/errors.js';
import { SettingsRow } from './layout.js';

type Connection = MediaRouting['connections'][number];
const sourceModes = ['auto', 'current', 'subscription', 'runway', 'mcp'] as const;

export function MediaRouteForm({
  routing,
  apply,
  children,
}: {
  routing: MediaRouting;
  apply: (s: string) => void;
  children: ReactNode;
}) {
  const t = useT();
  const id = useId();
  const [selected, setSelected] = useState(routing.selection);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const keys = routing.connections.filter(
    (s) => s.auth === 'gatewayApiKey' || s.auth === 'openaiApiKey',
  );
  const subscriptions = routing.connections.filter(
    (s) => s.auth === 'tokenSharing' || s.auth === 'legacyCodex',
  );
  const connection = keys.find((c) => selected === 'connection:' + c.connectionId);
  const save = async (cmd: Extract<MediaAdmin, { op: 'routing' }>) => {
    setBusy(true);
    setError('');
    try {
      apply(await window.piarc.mediaAdmin(cmd));
      setSelected(cmd.selection);
    } catch (e) {
      setError(reason(e));
      if (!cmd.provider) setSelected(routing.selection);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="media-route-settings" aria-busy={busy}>
      <SettingsRow label={t('media.route.source')} htmlFor={id} description={t('media.route.help')}>
        <select
          className="input"
          id={id}
          value={selected}
          disabled={busy}
          onChange={(e) => {
            const next = e.currentTarget.value;
            setSelected(next);
            if (
              !next.startsWith('connection:') ||
              keys.some(
                (c) =>
                  'connection:' + c.connectionId === next && c.models && c.status === 'supported',
              )
            )
              void save({ op: 'routing', selection: next });
          }}
        >
          {sourceModes.map((mode) => (
            <option key={mode} value={mode}>
              {t(`media.route.${mode}`)}
            </option>
          ))}
          {keys.map((c) => (
            <option key={c.connectionId} value={'connection:' + c.connectionId}>
              {c.provider}
            </option>
          ))}
        </select>
      </SettingsRow>
      {connection && (
        <ConnectionForm
          key={connection.connectionId}
          connection={connection}
          busy={busy}
          save={save}
        />
      )}
      {subscriptions.map((c) => (
        <SettingsRow
          key={c.connectionId}
          label={t(c.auth === 'tokenSharing' ? 'media.route.sharing' : 'media.route.legacy')}
          description={t(
            c.auth === 'tokenSharing' ? 'media.route.sharingReason' : 'media.route.legacyReason',
          )}
        />
      ))}
      {selected === 'subscription' && subscriptions.length === 0 && (
        <p className="settings-row-note">{t('media.route.noSubscription')}</p>
      )}
      {selected === 'mcp' && <p className="settings-row-note">{t('media.route.mcpHelp')}</p>}
      {(selected === 'runway' || selected === 'auto') && children}
      {error && <p role="alert">{error}</p>}
    </div>
  );
}

function ConnectionForm({
  connection: c,
  busy,
  save,
}: {
  connection: Connection;
  busy: boolean;
  save: (cmd: Extract<MediaAdmin, { op: 'routing' }>) => Promise<void>;
}) {
  const t = useT(),
    id = useId();
  const official = c.auth === 'openaiApiKey';
  const [models, setModels] = useState<MediaModels>(
    c.models ?? {
      image: official ? 'gpt-image-2' : '',
      editImage: official,
      video: '',
      speech: official ? 'gpt-4o-mini-tts' : '',
      firstFrame: false,
    },
  );
  const [endpoint, setEndpoint] = useState(c.endpoint ?? c.baseUrl ?? '');
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        void save({
          op: 'routing',
          selection: 'connection:' + c.connectionId,
          provider: c.provider,
          endpoint,
          models: {
            ...models,
            editImage: !!models.image && models.editImage,
            firstFrame: !!models.video && models.firstFrame,
          },
        });
      }}
    >
      <SettingsRow
        label={t('media.route.endpoint')}
        htmlFor={id + '-endpoint'}
        description={t('media.route.destination')}
      >
        <input
          className="input"
          required
          type="url"
          disabled={official}
          value={endpoint}
          id={id + '-endpoint'}
          onChange={(e) => {
            setEndpoint(e.currentTarget.value);
          }}
        />
      </SettingsRow>
      <SettingsRow label={t('media.route.imageModel')} htmlFor={id + '-image'}>
        <input
          className="input"
          id={id + '-image'}
          value={models.image}
          maxLength={160}
          onChange={(e) => {
            setModels({ ...models, image: e.currentTarget.value });
          }}
        />
        <label>
          <input
            type="checkbox"
            disabled={!models.image}
            checked={!!models.image && models.editImage}
            onChange={(e) => {
              setModels({ ...models, editImage: e.currentTarget.checked });
            }}
          />
          {t('media.route.edit')}
        </label>
      </SettingsRow>
      {!official && (
        <SettingsRow
          label={t('media.route.videoModel')}
          htmlFor={id + '-video'}
          description={t('media.route.videoContract')}
        >
          <input
            className="input"
            id={id + '-video'}
            value={models.video}
            maxLength={160}
            onChange={(e) => {
              setModels({ ...models, video: e.currentTarget.value });
            }}
          />
          <label>
            <input
              type="checkbox"
              disabled={!models.video}
              checked={!!models.video && models.firstFrame}
              onChange={(e) => {
                setModels({ ...models, firstFrame: e.currentTarget.checked });
              }}
            />
            {t('media.route.frame')}
          </label>
        </SettingsRow>
      )}
      <SettingsRow label={t('media.route.speechModel')} htmlFor={id + '-speech'}>
        <input
          className="input"
          id={id + '-speech'}
          value={models.speech ?? ''}
          maxLength={160}
          onChange={(e) => {
            setModels({ ...models, speech: e.currentTarget.value });
          }}
        />
      </SettingsRow>
      <SettingsRow label={t('media.route.billing')} description={t('media.route.fees')}>
        {c.models && (
          <Button
            size="small"
            disabled={busy}
            onClick={() => void save({ op: 'routing', selection: 'auto', provider: c.provider })}
          >
            {t('media.route.revoke')}
          </Button>
        )}
        <Button
          type="submit"
          size="small"
          loading={busy}
          disabled={!models.image && !models.video && !models.speech}
        >
          {t('media.route.use')}
        </Button>
      </SettingsRow>
      {Object.entries(c.lastOutcomes ?? {}).map(([tool, status]) => {
        const label =
          tool === 'GenerateImage'
            ? 'media.image'
            : tool === 'EditImage'
              ? 'media.route.edit'
              : tool === 'GenerateSpeech'
                ? 'media.speech'
                : 'media.video';
        const state =
          status === 'supported'
            ? 'media.route.verified'
            : status === 'unauthorized'
              ? 'media.auth'
              : status === 'temporarilyUnavailable'
                ? 'media.route.temporary'
                : status === 'unsupported'
                  ? 'media.route.unsupported'
                  : 'media.route.unknown';
        return <SettingsRow key={tool} label={t(label)} description={t(state)} />;
      })}
      {c.status === 'unauthorized' && (
        <p className="settings-row-note">{t('media.route.rebind')}</p>
      )}
    </form>
  );
}
