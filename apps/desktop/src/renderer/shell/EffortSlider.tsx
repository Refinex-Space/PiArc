import { useEffect, useEffectEvent, useRef, useState, type CSSProperties } from 'react';
import { useT } from '../app/app-context.js';
import { ChevronRightIcon } from './icons.js';
import type { Effort } from './model-catalog.js';

export function EffortSlider({
  levels,
  effort,
  model,
  disabled,
  onModel,
  onChoose,
}: {
  readonly levels: readonly Effort[];
  readonly effort: Effort | undefined;
  readonly model: string;
  readonly disabled: boolean;
  readonly onModel: () => void;
  readonly onChoose: (level: Effort) => boolean | Promise<boolean>;
}) {
  const t = useT();
  const revision = useRef(0);
  const input = useRef<HTMLInputElement>(null);
  const modelButton = useRef<HTMLButtonElement>(null);
  const [preview, setPreview] = useState<Effort>();
  const current = preview ?? (effort && levels.includes(effort) ? effort : undefined);
  const index = current ? levels.indexOf(current) : 0;
  const last = Math.max(0, levels.length - 1);
  const label = current ? t(`models.effort.${current}`) : t('models.priority');
  // Native change fires once on pointer release, and after each keyboard adjustment.
  const commit = useEffectEvent((index: number) => {
    const level = levels[index];
    if (disabled || !level) return;
    const version = revision.current;
    void Promise.resolve(onChoose(level)).then((ok) => {
      if (!ok && revision.current === version) setPreview(undefined);
    });
  });
  useEffect(() => {
    const slider = input.current;
    if (!slider) return;
    const change = () => {
      commit(slider.valueAsNumber);
    };
    slider.addEventListener('change', change);
    return () => {
      slider.removeEventListener('change', change);
    };
  }, []);
  useEffect(() => {
    (last > 0 ? input.current : modelButton.current)?.focus({ preventScroll: true });
  }, [last]);
  return (
    <>
      <button
        type="button"
        ref={modelButton}
        className="effort-model-link"
        disabled={disabled}
        aria-haspopup="dialog"
        aria-description={t('models.search')}
        onClick={onModel}
      >
        <strong>{label}</strong>
        <span>
          <span className="truncate">{model}</span>
          <ChevronRightIcon size={12} />
        </span>
      </button>
      <div
        className="effort-scale"
        style={{ '--effort-position': last ? index / last : 0 } as CSSProperties}
      >
        <div className="effort-track" aria-hidden="true">
          <span className="effort-fill" />
          <div className="effort-stops">
            {levels.map((level, i) => (
              <i key={level} data-filled={i <= index || undefined} />
            ))}
          </div>
        </div>
        <input
          ref={input}
          type="range"
          min={0}
          max={last}
          step={1}
          value={index}
          disabled={disabled || last === 0}
          aria-label={t('models.effort')}
          aria-valuetext={label}
          onInput={(event) => {
            revision.current++;
            setPreview(levels[event.currentTarget.valueAsNumber]);
          }}
          onPointerCancel={() => {
            setPreview(undefined);
          }}
        />
      </div>
    </>
  );
}
