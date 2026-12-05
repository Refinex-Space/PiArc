import { Fragment, useId, useRef, useState, type Ref } from 'react';
import { useApp } from '../app/app-context.js';
import type { MessageId } from '../../shared/i18n/index.js';
import { ProviderMark } from './icons.js';
import { Dialog } from './Dialog.js';
import { ComposerModelPicker } from './ComposerModelPicker.js';
import {
  keyOf,
  isEffort,
  parsePreview,
  type Catalog,
  type ModelChoice,
  type Effort,
  type SwitchPreview,
} from './model-catalog.js';

const HARNESS_VALUE_LABELS: Readonly<Record<string, MessageId>> = {
  replace: 'models.settings.editFormatReplace',
  anchored: 'models.settings.editFormatAnchored',
  patch: 'models.settings.editFormatPatch',
  default: 'models.settings.profileDefault',
  conservative: 'models.settings.profileConservative',
};

/** The label of a harness value a switch changes (ADR-0147). */
function harnessValueLabel(_dimension: string, value: string): MessageId {
  return HARNESS_VALUE_LABELS[value] ?? 'models.unknown';
}

export function ModelMenus({
  id,
  catalog,
  modelButton,
  effortButton,
  onChange,
  onError,
  running,
}: {
  id: string;
  catalog: Catalog | undefined;
  modelButton: Ref<HTMLButtonElement>;
  effortButton: Ref<HTMLButtonElement>;
  onChange: () => void;
  onError: (e: unknown) => void;
  running: boolean;
}) {
  const { t, locale } = useApp();
  const title = useId();
  const [chosen, setChosen] = useState<{ model: ModelChoice; preview: SwitchPreview }>();
  const [level, setLevel] = useState<Effort | ''>('');
  const [busy, setBusy] = useState(false);
  const nextRequest = useRef(0);
  // Core excludes concurrent session model changes. Keep rapid slider commits in input order.
  const effortWrite = useRef(Promise.resolve(true));
  const current = catalog?.models.find((m) => catalog.model && keyOf(m) === keyOf(catalog.model));
  const close = () => {
    nextRequest.current++;
    setChosen(undefined);
    setBusy(false);
  };
  const edit = async (model: ModelChoice) => {
    const seq = ++nextRequest.current;
    setBusy(true);
    try {
      const preview = parsePreview(
        await window.piarc.previewModelSwitch(id, model.provider, model.id),
      );
      if (seq !== nextRequest.current) return;
      setChosen({ model, preview });
      setLevel(
        catalog?.effort && model.efforts.includes(catalog.effort)
          ? catalog.effort
          : model.efforts.length === 1
            ? (model.efforts[0] ?? '')
            : '',
      );
    } catch (e) {
      if (seq === nextRequest.current) {
        close();
        onError(e);
      }
    } finally {
      if (seq === nextRequest.current) setBusy(false);
    }
  };
  const confirm = async () => {
    if (!chosen || !level || busy) return;
    setBusy(true);
    try {
      // A PreModelSwitch hook may ask a question in the session's approval ledger. Release
      // this modal's focus trap before waiting for the confirmed operation.
      setChosen(undefined);
      await window.piarc.setSessionModel(id, chosen.model.provider, chosen.model.id, level);
      onChange();
      close();
    } catch (e) {
      close();
      onError(e);
    }
  };
  return (
    <>
      <ComposerModelPicker
        catalog={catalog}
        current={current}
        selected={catalog?.model}
        effort={catalog?.effort}
        disabled={running || busy}
        modelButton={modelButton}
        effortButton={effortButton}
        onModel={(model) => {
          if (!current || keyOf(model) !== keyOf(current)) void edit(model);
        }}
        onEffort={(effort) => {
          effortWrite.current = effortWrite.current.then(async () => {
            try {
              await window.piarc.setSessionEffort(id, effort);
              onChange();
              return true;
            } catch (error) {
              onError(error);
              return false;
            }
          });
          return effortWrite.current;
        }}
      />
      {chosen && (
        <Dialog
          labelledBy={title}
          onCancel={() => {
            if (!busy) close();
          }}
          className="model-switch-dialog"
          testId="model-switch-dialog"
        >
          <div className="model-switch-heading">
            <span className="model-switch-mark">
              <ProviderMark
                size={20}
                provider={{
                  id: chosen.model.provider,
                  name: catalog?.providerNames?.[chosen.model.provider],
                }}
              />
            </span>
            <div>
              <h2 id={title} className="dialog-title">
                {t('models.switchTo', { model: chosen.model.name })}
              </h2>
              <small>{keyOf(chosen.model)}</small>
            </div>
          </div>
          <dl className="model-preview">
            <dt>{t('models.context')}</dt>
            <dd data-testid="model-context">
              {chosen.preview.contextTokens === null
                ? t('models.unknown')
                : t('models.tokens', { count: chosen.preview.contextTokens })}
            </dd>
            <dt>{t('models.cache')}</dt>
            <dd>{t(chosen.preview.cacheInvalidated ? 'models.invalidated' : 'models.kept')}</dd>
            <dt>{t('models.cost')}</dt>
            <dd data-testid="model-cache-cost">
              {chosen.preview.cacheWriteUsd === null
                ? t('models.unknown')
                : new Intl.NumberFormat(locale, {
                    style: 'currency',
                    currency: 'USD',
                    maximumSignificantDigits: 6,
                  }).format(chosen.preview.cacheWriteUsd)}
            </dd>
            <dt>{t('models.thinking')}</dt>
            <dd>{t(chosen.preview.dropsThinking ? 'models.dropped' : 'models.retained')}</dd>
            {chosen.preview.harnessChanges.map((change) => (
              <Fragment key={change.dimension}>
                <dt>
                  {t(
                    change.dimension === 'editFormat'
                      ? 'models.settings.editFormat'
                      : 'models.settings.profile',
                  )}
                </dt>
                <dd data-testid={`model-switch-${change.dimension}`}>
                  {t('models.changesTo', {
                    from: t(harnessValueLabel(change.dimension, change.from)),
                    to: t(harnessValueLabel(change.dimension, change.to)),
                  })}
                </dd>
              </Fragment>
            ))}
            {chosen.preview.imagesDescribed > 0 && (
              <>
                <dt>{t('models.images')}</dt>
                <dd data-testid="model-switch-images-described">
                  {t('models.imagesDescribed', { count: chosen.preview.imagesDescribed })}
                </dd>
              </>
            )}
            {chosen.preview.imagesOmitted && (
              <>
                <dt>{t('models.images')}</dt>
                <dd data-testid="model-switch-images">{t('models.imagesOmitted')}</dd>
              </>
            )}
            {chosen.preview.compactsFirst && (
              <>
                <dt>{t('models.compaction')}</dt>
                <dd data-testid="model-switch-compacts">{t('models.compactsFirst')}</dd>
              </>
            )}
          </dl>
          <label className="model-switch-level">
            {t('models.effort')}
            <select
              value={level}
              data-testid="model-switch-effort"
              onChange={(e) => {
                const v = e.currentTarget.value;
                if (isEffort(v)) setLevel(v);
              }}
            >
              {!level && <option value="">{t('models.priority')}</option>}
              {chosen.model.efforts.map((e) => (
                <option key={e} value={e}>
                  {t(`models.effort.${e}`)}
                </option>
              ))}
            </select>
          </label>
          <div className="dialog-actions">
            <button type="button" className="button button-ghost" disabled={busy} onClick={close}>
              {t('dialog.cancel')}
            </button>
            <button
              type="button"
              className="button button-primary"
              disabled={!level || busy || running}
              data-testid="model-switch-confirm"
              onClick={() => {
                void confirm();
              }}
            >
              {t('models.switch')}
            </button>
          </div>
        </Dialog>
      )}
    </>
  );
}
