import { useId, type CSSProperties } from 'react';

import { ACCENTS, ACCENT_SWATCHES, DEFAULT_ACCENT } from '../../shared/design-tokens.js';
import type { MessageId } from '../../shared/i18n/index.js';
import {
  isAccentColor,
  type AccentPreference,
  type PreferenceChange,
} from '../../shared/preferences.js';
import { useApp } from '../app/app-context.js';
import { AccentPalette } from './AccentPalette.js';
import { MenuPopup, useMenu } from '../shell/Menu.js';
import { ChevronDownIcon, StyleIcon } from '../shell/icons.js';
import { SettingsRow } from './layout.js';
import { ManagedBadge, useIsManaged } from './managed.js';

function Swatch({ light, dark }: { readonly light: string; readonly dark: string }) {
  return (
    <span
      className="accent-swatch"
      aria-hidden="true"
      style={{ '--swatch-light': light, '--swatch-dark': dark } as CSSProperties}
    />
  );
}

function swatchOf(accent: AccentPreference, color: string) {
  if (accent === 'custom') {
    return isAccentColor(color) ? <Swatch light={color} dark={color} /> : <StyleIcon />;
  }
  return <Swatch {...ACCENT_SWATCHES[accent]} />;
}

const LABELS: Readonly<Record<AccentPreference, MessageId>> = {
  graphite: 'settings.accent.default',
  blue: 'settings.accent.blue',
  green: 'settings.accent.green',
  yellow: 'settings.accent.yellow',
  pink: 'settings.accent.pink',
  orange: 'settings.accent.orange',
  purple: 'settings.accent.purple',
  custom: 'settings.accent.custom',
};

function labelOf(accent: AccentPreference): MessageId {
  return LABELS[accent];
}

export function AccentRow({ save }: { readonly save: (change: PreferenceChange) => void }) {
  const { t, preferences } = useApp();
  const { accent, accentColor } = preferences.appearance;
  const managed = useIsManaged('/appearance/accent');
  const managedColor = useIsManaged('/appearance/accentColor');
  const menu = useMenu();
  const labelId = useId();
  const hintId = useId();
  const choose = (next: AccentPreference) => {
    // The first custom color starts from the accent in use, so nothing jumps.
    if (next === 'custom' && !managedColor && !isAccentColor(accentColor)) {
      const from = accent === 'custom' ? DEFAULT_ACCENT : accent;
      save({ key: 'appearance.accentColor', value: ACCENT_SWATCHES[from].light });
    }
    save({ key: 'appearance.accent', value: next });
  };
  const options: readonly AccentPreference[] = [...ACCENTS, 'custom'];

  return (
    <SettingsRow
      testId="setting-accent"
      label={t('settings.accent')}
      labelId={labelId}
      description={t('settings.accent.hint')}
      descriptionId={hintId}
      badge={(managed || managedColor) && <ManagedBadge testId="managed-accent" />}
    >
      <div className="accent-control">
        {accent === 'custom' && (
          <AccentPalette
            color={isAccentColor(accentColor) ? accentColor : ACCENT_SWATCHES[DEFAULT_ACCENT].light}
            disabled={managedColor}
            onChoose={(value) => {
              if (!managedColor && isAccentColor(value) && value !== accentColor)
                save({ key: 'appearance.accentColor', value });
            }}
          />
        )}
        <button
          type="button"
          className="accent-trigger"
          disabled={managed}
          aria-haspopup="menu"
          aria-expanded={menu.open !== null}
          aria-labelledby={`${labelId} ${labelId}-value`}
          aria-describedby={hintId}
          data-testid="accent-select"
          data-accent={accent}
          onClick={(event) => {
            menu.openBelowEnd(event.currentTarget);
          }}
        >
          {swatchOf(accent, accentColor)}
          <span id={`${labelId}-value`}>{t(labelOf(accent))}</span>
          <ChevronDownIcon />
        </button>
        {menu.open !== null && (
          <MenuPopup
            at={menu.open}
            label={t('settings.accent')}
            onClose={menu.close}
            items={options.map((option) => ({
              id: option,
              testId: `accent-${option}`,
              label: t(labelOf(option)),
              icon: swatchOf(option, accentColor),
              selected: option === accent,
              run: () => {
                choose(option);
              },
            }))}
          />
        )}
      </div>
    </SettingsRow>
  );
}
