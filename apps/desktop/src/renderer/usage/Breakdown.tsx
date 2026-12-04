// A single category links the quantitative strip to its exact value in the legend.
import { useState, type CSSProperties, type ReactNode } from 'react';

import { useApp } from '../app/app-context.js';

export interface BreakdownRow {
  readonly id: string;
  readonly label: string;
  readonly color: string;
  readonly amount: number | null;
  readonly value: ReactNode;
  readonly note?: string;
  readonly tooltip?: string;
  readonly available?: boolean;
}

export function Breakdown({
  rows,
  total,
  label,
  testId,
}: {
  readonly rows: readonly BreakdownRow[];
  readonly total: number;
  readonly label: string;
  readonly testId: string;
}) {
  const { format } = useApp();
  const [hovered, setHovered] = useState<string>();
  const [focused, setFocused] = useState<string>();
  const active = hovered ?? focused;
  const highlight = (id: string) => active === id || undefined;
  return (
    <div className="breakdown" data-engaged={rows.some((r) => r.id === active) || undefined}>
      {total > 0 && (
        <div className="breakdown-track" aria-hidden="true">
          {rows.map(
            (row) =>
              row.amount !== null &&
              row.amount > 0 && (
                <span
                  key={row.id}
                  className="breakdown-segment"
                  data-segment={row.id}
                  data-active={highlight(row.id)}
                  data-available={row.available}
                  style={
                    {
                      '--segment-width': `${String((row.amount / total) * 100)}%`,
                      color: row.color,
                    } as CSSProperties
                  }
                  onPointerEnter={() => {
                    setHovered(row.id);
                  }}
                  onPointerLeave={() => {
                    setHovered(undefined);
                  }}
                />
              ),
          )}
        </div>
      )}
      <ul className="breakdown-rows" aria-label={label} data-testid={testId}>
        {rows.map((row) => {
          const fraction = total > 0 && row.amount !== null ? row.amount / total : undefined;
          return (
            <li
              key={row.id}
              className="breakdown-row"
              data-category={row.id}
              data-active={highlight(row.id)}
              data-available={row.available}
              tabIndex={0}
              onFocus={(event) => {
                if (event.currentTarget.matches(':focus-visible')) {
                  setHovered(undefined);
                  setFocused(row.id);
                }
              }}
              onBlur={() => {
                setFocused(undefined);
              }}
              onPointerEnter={() => {
                setHovered(row.id);
              }}
              onPointerLeave={() => {
                setHovered(undefined);
              }}
            >
              <span className="breakdown-dot" style={{ color: row.color }} aria-hidden="true" />
              <span className="breakdown-label" data-tooltip={row.tooltip}>
                {row.label}
              </span>
              <span className="breakdown-value">{row.value}</span>
              <span className="breakdown-percent">
                {fraction === undefined
                  ? ''
                  : format.number(
                      fraction,
                      fraction > 0 && fraction < 0.001
                        ? { style: 'percent', maximumSignificantDigits: 2 }
                        : { style: 'percent', maximumFractionDigits: 1 },
                    )}
              </span>
              {row.note && <span className="breakdown-note">{row.note}</span>}
            </li>
          );
        })}
      </ul>
    </div>
  );
}
