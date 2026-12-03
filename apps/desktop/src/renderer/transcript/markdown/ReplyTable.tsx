import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { tableText } from '../../../shared/table-text.js';
import { useT } from '../../app/app-context.js';
import { IconButton } from '../../app/IconButton.js';
import { CheckGlyph, DownloadGlyph, TableIcon } from '../../shell/icons.js';
import { reason } from '../../shell/errors.js';
import { spanText } from '../copy.js';
import { COPIED_MS, CopyIconButton } from '../rows/parts.js';
import type { Block } from './ir.js';

export function ReplyTable({
  block,
  children,
}: {
  readonly block: Extract<Block, { kind: 'table' }>;
  readonly children: ReactNode;
}) {
  const t = useT();
  const id = useId();
  const pending = useRef(false);
  const [status, setStatus] = useState<'idle' | 'saving' | 'saved'>('idle');
  const [error, setError] = useState<string>();
  useEffect(() => {
    if (status !== 'saved') return;
    const timer = window.setTimeout(() => { setStatus('idle'); }, COPIED_MS);
    return () => { window.clearTimeout(timer); };
  }, [status]);
  const cells = () => [block.header, ...block.rows].map((row) => row.map(spanText));
  const save = async () => {
    if (pending.current) return;
    pending.current = true;
    setError(undefined);
    setStatus('saving');
    try {
      const saved = await window.piarc.saveTableCsv(cells());
      setStatus(saved ? 'saved' : 'idle');
    } catch (cause) {
      setError(t('data.export.failed', { reason: reason(cause) }));
      setStatus('idle');
    } finally {
      pending.current = false;
    }
  };
  return (
    <figure className="md-table-card" aria-labelledby={id}>
      <figcaption className="md-table-summary">
        <span className="md-table-mark">
          <TableIcon />
        </span>
        <span id={id}>
          {t('markdown.tableDimensions', { rows: block.rows.length, columns: block.header.length })}
        </span>
        <span className="md-table-actions">
          <CopyIconButton label={t('markdown.copyTable')} text={() => tableText(cells(), '\t')} />
          <IconButton
            size="xs"
            label={t(status === 'saved' ? 'markdown.tableSaved' : 'markdown.exportTable')}
            aria-busy={status === 'saving' || undefined}
            disabled={status === 'saving'}
            onClick={() => {
              void save();
            }}
          >
            {status === 'saved' ? <CheckGlyph /> : <DownloadGlyph />}
          </IconButton>
        </span>
      </figcaption>
      <div className="md-table-wrap" role="group" aria-labelledby={id} tabIndex={0}>
        {children}
      </div>
      {error && (
        <div className="md-table-error error-text" role="alert">
          {error}
        </div>
      )}
    </figure>
  );
}
