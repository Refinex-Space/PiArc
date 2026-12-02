// The solid-color editor for a custom accent (ADR-0130). A swatch denotes the same
// stored color in both themes; contrast correction happens when the accent is applied.
import { useEffect, useId, useRef, useState, type KeyboardEvent } from 'react';

import palette from '../../../../../design/tokens/palette.json' with { type: 'json' };
import { ACCENTS, ACCENT_SWATCHES } from '../../shared/design-tokens.js';
import { en } from '../../shared/i18n/en.js';
import { zhCN } from '../../shared/i18n/zh-CN.js';
import { isAccentColor } from '../../shared/preferences.js';
import { contrastRatio } from '../app/accent.js';
import { useApp } from '../app/app-context.js';
import { useOverlayRect } from '../app/overlays.js';
import { isImeComposing } from '../composer/ime-guard.js';
import { CheckIcon, SearchIcon, StyleIcon } from '../shell/icons.js';

const FAMILIES = [
  ['red', 'settings.palette.red'],
  ['orange', 'settings.accent.orange'],
  ['amber', 'settings.palette.amber'],
  ['yellow', 'settings.accent.yellow'],
  ['green', 'settings.accent.green'],
  ['indigo', 'settings.accent.blue'],
  ['purple', 'settings.accent.purple'],
  ['pink', 'settings.accent.pink'],
  ['slate', 'settings.palette.slate'],
] as const;

function ColorButton({
  color,
  name,
  selected,
  onChoose,
  tabIndex,
}: {
  color: string;
  name: string;
  selected: string;
  onChoose: (color: string) => void;
  tabIndex?: number;
}) {
  const checked = selected === color;
  return (
    <button
      type="button"
      className="palette-color"
      aria-label={name}
      title={name}
      aria-pressed={checked}
      data-color={color}
      tabIndex={tabIndex}
      style={{
        backgroundColor: color,
        color:
          checked &&
          contrastRatio(color, palette.base.white) > contrastRatio(color, palette.base.black)
            ? palette.base.white
            : palette.base.black,
      }}
      onClick={() => {
        onChoose(color);
      }}
    >
      {checked && <CheckIcon />}
    </button>
  );
}

function PaletteEditor({ color, onChoose }: { color: string; onChoose: (color: string) => void }) {
  const { t, format } = useApp();
  const [query, setQuery] = useState('');
  const [draft, setDraft] = useState<string>();
  const [focused, setFocused] = useState(color);
  const search = useRef<HTMLInputElement>(null);
  const native = useRef<HTMLInputElement>(null);
  const input = draft ?? color;
  const normalized = input.startsWith('#') ? input : '#' + input;
  const needle = query.trim().toLowerCase();
  const families = FAMILIES.filter(([key, label]) =>
    [key, en[label], zhCN[label]].some((name) => name.toLowerCase().includes(needle)),
  );
  const tabColor = families.some(([family]) => palette[family].light.includes(focused))
    ? focused
    : families[0] && palette[families[0][0]].light[0];

  useEffect(() => {
    search.current?.focus({ preventScroll: true });
  }, []);
  useEffect(() => {
    const picker = native.current;
    if (!picker) return;
    // Native "change" commits the final selection; "input" can fire for every drag sample.
    const commit = () => {
      onChoose(picker.value);
    };
    picker.addEventListener('change', commit);
    return () => {
      picker.removeEventListener('change', commit);
    };
  }, [onChoose]);

  function navigate(event: KeyboardEvent<HTMLDivElement>) {
    if (isImeComposing(event.nativeEvent)) return;
    const buttons = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('button'));
    const index = buttons.indexOf(event.target as HTMLButtonElement);
    if (index < 0) return;
    const columns = palette.red.light.length;
    const col = index % columns;
    let next: number;
    switch (event.key) {
      case 'ArrowLeft':
        next = col > 0 ? index - 1 : index;
        break;
      case 'ArrowRight':
        next = col < columns - 1 ? index + 1 : index;
        break;
      case 'ArrowUp':
        next = Math.max(col, index - columns);
        break;
      case 'ArrowDown':
        next = Math.min(buttons.length - columns + col, index + columns);
        break;
      case 'Home':
        next = event.ctrlKey ? 0 : index - col;
        break;
      case 'End':
        next = event.ctrlKey ? buttons.length - 1 : index - col + columns - 1;
        break;
      default:
        return;
    }
    event.preventDefault();
    buttons[next]?.focus();
  }

  return (
    <>
      <div className="palette-edit">
        <span className="palette-sample" style={{ backgroundColor: color }} aria-hidden="true" />
        <label className="palette-field">
          <input
            data-focus-proxy
            data-testid="accent-color-input"
            aria-label={t('settings.accent.hex')}
            spellCheck={false}
            maxLength={7}
            aria-invalid={!isAccentColor(normalized)}
            value={input}
            onBlur={() => {
              setDraft(undefined);
            }}
            onChange={(event) => {
              const value = event.currentTarget.value.trim();
              setDraft(value);
              const hex = value.startsWith('#') ? value : '#' + value;
              if (isAccentColor(hex)) onChoose(hex.toLowerCase());
            }}
          />
          <span aria-hidden="true">{t('settings.palette.hex')}</span>
        </label>
        <label className="palette-native" title={t('settings.palette.more')}>
          <StyleIcon />
          <span>{t('settings.palette.more')}</span>
          <input
            ref={native}
            type="color"
            defaultValue={color}
            aria-label={t('settings.palette.more')}
            onClick={(event) => {
              event.currentTarget.value = color;
            }}
          />
        </label>
      </div>
      <div className="palette-tools">
        <ColorButton
          color={palette.base.white}
          name={t('settings.palette.white')}
          selected={color}
          onChoose={onChoose}
        />
        <ColorButton
          color={palette.base.black}
          name={t('settings.palette.black')}
          selected={color}
          onChoose={onChoose}
        />
        <label className="palette-search">
          <SearchIcon />
          <input
            data-focus-proxy
            ref={search}
            type="search"
            aria-label={t('settings.palette.filter')}
            placeholder={t('settings.palette.filter')}
            value={query}
            onChange={(event) => {
              setQuery(event.currentTarget.value);
            }}
          />
        </label>
      </div>
      <div
        className="palette-shades"
        onKeyDown={navigate}
        onFocus={(event) => {
          const hex = (event.target as HTMLElement).dataset.color;
          if (hex) setFocused(hex);
        }}
      >
        {families.length > 0 ? (
          <>
            <div className="palette-scale" aria-hidden="true">
              <span />
              {palette.red.light.map((_, i) => (
                <span key={i}>{format.number(i + 1)}</span>
              ))}
            </div>
            {families.map(([family, label]) => (
              <div key={family} className="palette-family" role="group" aria-label={t(label)}>
                <span className="palette-family-name" aria-hidden="true">
                  {t(label)}
                </span>
                {palette[family].light.map((hex, i) => (
                  <ColorButton
                    key={hex}
                    color={hex}
                    name={t('settings.palette.shade', {
                      family: t(label),
                      step: format.number(i + 1),
                      hex: hex.toUpperCase(),
                    })}
                    selected={color}
                    tabIndex={hex === tabColor ? 0 : -1}
                    onChoose={onChoose}
                  />
                ))}
              </div>
            ))}
          </>
        ) : (
          <p className="palette-empty" role="status">
            {t('palette.none')}
          </p>
        )}
      </div>
      <div className="palette-presets" role="group" aria-label={t('settings.palette.presets')}>
        <span>{t('settings.palette.presets')}</span>
        {ACCENTS.map((accent) => (
          <ColorButton
            key={accent}
            color={ACCENT_SWATCHES[accent].light}
            name={t(
              accent === 'graphite' ? 'settings.accent.default' : `settings.accent.${accent}`,
            )}
            selected={color}
            onChoose={onChoose}
          />
        ))}
      </div>
    </>
  );
}

export function AccentPalette({
  color,
  disabled,
  onChoose,
}: {
  color: string;
  disabled: boolean;
  onChoose: (color: string) => void;
}) {
  const { t } = useApp();
  const id = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  useOverlayRect(panel, open);
  useEffect(() => {
    if (disabled && panel.current?.matches(':popover-open')) panel.current.hidePopover();
  }, [disabled]);
  return (
    <>
      <button
        ref={trigger}
        type="button"
        className="accent-picker"
        data-testid="accent-color-picker"
        disabled={disabled}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={t('settings.palette.open', { hex: color.toUpperCase() })}
        popoverTarget={id}
      >
        <span className="palette-sample" style={{ backgroundColor: color }} aria-hidden="true" />
        <span>{color.toUpperCase()}</span>
      </button>
      <div
        id={id}
        ref={panel}
        popover="auto"
        role="dialog"
        aria-label={t('settings.accent.pick')}
        className="accent-palette"
        onToggle={(event) => {
          setOpen(event.newState === 'open');
        }}
        onKeyDown={(event) => {
          if (event.key !== 'Escape' || isImeComposing(event.nativeEvent)) return;
          event.preventDefault();
          event.stopPropagation();
          event.currentTarget.hidePopover();
          trigger.current?.focus({ preventScroll: true });
        }}
      >
        {open && !disabled && <PaletteEditor color={color} onChoose={onChoose} />}
      </div>
    </>
  );
}
