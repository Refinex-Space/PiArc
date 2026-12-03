import { useId, useRef, useState, type Ref } from 'react';
import type { ModelRef } from '@piarc/protocol';
import { useT } from '../app/app-context.js';
import { ChevronDownIcon, ProviderMark, SearchIcon } from './icons.js';
import { EffortSlider } from './EffortSlider.js';
import { useOverlayRect } from '../app/overlays.js';
import { choiceName, MenuPopup, useMenu } from './Menu.js';
import {
  keyOf,
  modelChoiceItems,
  type Catalog,
  type Effort,
  type ModelChoice,
} from './model-catalog.js';

interface Props {
  readonly catalog: Catalog | undefined;
  readonly current: ModelChoice | undefined;
  readonly selected: ModelRef | null | undefined;
  readonly effort: Effort | null | undefined;
  readonly disabled: boolean;
  readonly modelButton: Ref<HTMLButtonElement>;
  readonly effortButton?: Ref<HTMLButtonElement>;
  readonly onOpen?: () => void;
  /** New sessions can follow the workspace default without explicitly selecting a model. */
  readonly onDefault?: () => void;
  readonly onModel: (model: ModelChoice) => void;
  readonly onEffort: (level: Effort) => boolean | Promise<boolean>;
}

export function ComposerModelPicker({
  catalog,
  current,
  selected,
  effort: requestedEffort,
  disabled,
  modelButton,
  effortButton,
  onOpen,
  onDefault,
  onModel,
  onEffort,
}: Props) {
  const t = useT();
  const anchor = useRef<HTMLDivElement>(null);
  const models = useMenu();
  const effortPanel = useRef<HTMLDivElement>(null);
  const effortPanelId = useId();
  const [effortOpen, setEffortOpen] = useState(false);
  useOverlayRect(effortPanel, effortOpen);
  const modelLabel =
    current?.name ?? selected?.id ?? t(onDefault ? 'workbench.modelAuto' : 'models.label');
  const efforts = current?.efforts ?? [];
  const effort =
    requestedEffort && efforts.includes(requestedEffort)
      ? requestedEffort
      : efforts.length === 1
        ? efforts[0]
        : undefined;
  const effortLabel = effort ? t(`models.effort.${effort}`) : t('models.effort');
  const showEffort = !onDefault || efforts.length > 1;
  const openModels = () => {
    if (!anchor.current || disabled) return;
    effortPanel.current?.hidePopover();
    onOpen?.();
    models.openAbove(anchor.current, true);
  };
  return (
    <div className="composer-model-picker" ref={anchor}>
      <button
        type="button"
        ref={modelButton}
        className="choice-button composer-model"
        data-testid={onDefault ? 'home-model' : 'session-model'}
        disabled={disabled}
        title={current ? keyOf(current) : selected ? keyOf(selected) : modelLabel}
        aria-label={choiceName(modelLabel, t('models.label'))}
        aria-haspopup="dialog"
        aria-expanded={!!models.open}
        onClick={openModels}
      >
        {current && (
          <ProviderMark
            provider={{ id: current.provider, name: catalog?.providerNames?.[current.provider] }}
          />
        )}
        <span className="truncate">{modelLabel}</span>
        {!showEffort && <ChevronDownIcon size={12} />}
      </button>
      {showEffort && (
        <button
          type="button"
          ref={effortButton}
          className="choice-button composer-effort"
          data-testid={onDefault ? 'home-effort' : 'session-effort'}
          data-top-tier={efforts.length > 1 && efforts.at(-1) === effort ? '' : undefined}
          disabled={disabled || !efforts.length}
          aria-label={choiceName(effortLabel, t('models.effort'))}
          aria-haspopup="dialog"
          aria-expanded={effortOpen}
          popoverTarget={effortPanelId}
        >
          <span className="truncate">{effortLabel}</span>
          <ChevronDownIcon size={12} />
        </button>
      )}
      {models.open && (
        <MenuPopup
          testId="model-menu"
          label={t('models.label')}
          filterLabel={t('models.search')}
          filterIcon={<SearchIcon size={16} />}
          emptyLabel={t('models.noMatches')}
          at={models.open}
          onClose={models.close}
          items={[
            ...(onDefault
              ? [
                  {
                    id: 'auto-model',
                    label: t('models.default'),
                    selected: !selected,
                    run: onDefault,
                  },
                ]
              : []),
            ...modelChoiceItems(
              catalog,
              (model) => !!selected && keyOf(model) === keyOf(selected),
              onModel,
            ),
            ...(showEffort && efforts.length
              ? [
                  {
                    id: 'effort',
                    label: t('models.effort'),
                    ...(effort ? { valueLabel: effortLabel } : {}),
                    dividerBefore: true,
                    opensDialog: true,
                    run: () => {
                      if (anchor.current)
                        effortPanel.current?.showPopover({ source: anchor.current });
                    },
                  },
                ]
              : []),
            {
              id: 'manage-models',
              label: t('models.manage'),
              dividerBefore: true,
              run: () => {
                void window.piarc.openSettings('providers');
              },
            },
          ]}
        />
      )}
      {showEffort && current && (
        <div
          ref={effortPanel}
          id={effortPanelId}
          className="effort-popover"
          role="dialog"
          aria-label={t('models.effort')}
          popover="auto"
          onToggle={(event) => {
            setEffortOpen(event.newState === 'open');
          }}
        >
          {effortOpen && (
            <EffortSlider
              key={keyOf(current)}
              levels={efforts}
              effort={effort}
              model={modelLabel}
              disabled={disabled}
              onModel={openModels}
              onChoose={onEffort}
            />
          )}
        </div>
      )}
    </div>
  );
}
