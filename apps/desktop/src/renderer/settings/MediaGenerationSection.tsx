import { useEffect, useId, useState } from 'react';
import { useT } from '../app/app-context.js';
import { Button } from '../app/Button.js';
import { SettingsRow, SettingsSection } from './layout.js';
import { reason } from '../shell/errors.js';

export function MediaGenerationSection() {
  const t = useT(),
    id = useId();
  const [credits, setCredits] = useState('0'),
    [key, setKey] = useState(''),
    [saved, setSaved] = useState(false);
  const [committed, setCommitted] = useState(0);
  const [busy, setBusy] = useState(false),
    [error, setError] = useState('');
  const apply = (raw: string) => {
    const v: unknown = JSON.parse(raw);
    if (
      !v ||
      typeof v !== 'object' ||
      !('dailyCredits' in v) ||
      typeof v.dailyCredits !== 'number' ||
      !('hasKey' in v)
    )
      throw new TypeError('Invalid generation settings');
    setCommitted(
      'committedCredits' in v && typeof v.committedCredits === 'number' ? v.committedCredits : 0,
    );
    setSaved(v.hasKey === true);
    setCredits(String(v.dailyCredits));
  };
  useEffect(() => {
    let active = true;
    void window.piarc
      .mediaAdmin({ op: 'settings' })
      .then((raw) => {
        if (active) apply(raw);
      })
      .catch((e: unknown) => {
        if (active) setError(reason(e));
      });
    return () => {
      active = false;
    };
  }, []);
  return (
    <SettingsSection title={t('media.title')} testId="media-settings">
      <form
        onSubmit={(e) => {
          e.preventDefault();
          setBusy(true);
          setError('');
          void window.piarc
            .mediaAdmin({
              op: 'configure',
              dailyCredits: Number(credits),
              ...(key.trim() ? { key: key.trim() } : {}),
            })
            .then((raw) => {
              apply(raw);
              setKey('');
            })
            .catch((e: unknown) => {
              setError(reason(e));
            })
            .finally(() => {
              setBusy(false);
            });
        }}
      >
        <SettingsRow
          label={t('media.key')}
          htmlFor={id + '-key'}
          description={t('media.disclosure')}
        >
          <input
            className="input"
            id={id + '-key'}
            type="password"
            autoComplete="off"
            placeholder={saved ? t('webSearch.key.saved') : undefined}
            value={key}
            onChange={(e) => {
              setKey(e.currentTarget.value);
            }}
          />
        </SettingsRow>
        <SettingsRow
          label={t('media.budget')}
          htmlFor={id + '-limit'}
          description={t('media.budgetHelp', { value: committed })}
        >
          <input
            className="input"
            required
            type="number"
            id={id + '-limit'}
            min={0}
            max={100000}
            step={1}
            value={credits}
            onChange={(e) => {
              setCredits(e.currentTarget.value);
            }}
          />
          <Button type="submit" size="small" loading={busy}>
            {t('media.saveSettings')}
          </Button>
        </SettingsRow>
        {error && <p role="alert">{error}</p>}
      </form>
    </SettingsSection>
  );
}
