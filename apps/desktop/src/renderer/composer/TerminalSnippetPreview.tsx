// The composer owns the snapshot. The native popover provides light dismissal and
// stays in the top layer while CSS anchors it to the exact chip the person activated.
import { useId, useLayoutEffect, useRef } from 'react';
import { createPortal } from 'react-dom';

import { IconButton } from '../app/IconButton.js';
import { useT } from '../app/app-context.js';
import { useOverlayRect } from '../app/overlays.js';
import { CloseIcon, FolderIcon, TerminalGlyph } from '../shell/icons.js';
import { revealBidi } from '../transcript/reveal.js';
import { CopyIconButton } from '../transcript/rows/parts.js';
import type { SnippetData } from './schema.js';

export function TerminalSnippetPreview({
  chip,
  data,
  offsets,
  onClose,
}: {
  readonly chip: HTMLElement;
  readonly data: SnippetData;
  readonly offsets: NonNullable<SnippetData['terminal']>;
  readonly onClose: () => void;
}) {
  const t = useT();
  const id = useId();
  const popup = useRef<HTMLDivElement>(null);
  const anchor = '--terminal-snippet-' + CSS.escape(id);
  useOverlayRect(popup);

  useLayoutEffect(() => {
    const surface = popup.current;
    const trigger = chip.querySelector<HTMLButtonElement>('.terminal-snippet-open');
    if (!trigger || !surface) return;
    chip.style.anchorName = anchor;
    trigger.setAttribute('aria-controls', id);
    trigger.setAttribute('aria-expanded', 'true');
    surface.showPopover({ source: trigger });
    surface.querySelector<HTMLElement>('pre[tabindex]')?.focus({ preventScroll: true });
    return () => {
      chip.style.removeProperty('anchor-name');
      trigger.removeAttribute('aria-controls');
      trigger.removeAttribute('aria-expanded');
      surface.hidePopover();
    };
  }, [anchor, chip, id]);

  const directory = revealBidi(data.text.slice(0, offsets.directoryTo));
  const status = data.text
    .slice(offsets.directoryTo, offsets.commandFrom)
    .trim()
    .split('\n')
    .join(' · ');
  const command = data.text.slice(
    offsets.commandFrom,
    Math.max(offsets.commandFrom, offsets.outputFrom - 1),
  );
  const output = data.text.slice(offsets.outputFrom);
  return createPortal(
    <div
      ref={popup}
      id={id}
      popover="auto"
      role="dialog"
      aria-labelledby={id + '-title'}
      style={{ positionAnchor: anchor }}
      className="terminal-snippet-preview"
      data-testid="snippet-preview"
      onToggle={(event) => {
        if (event.newState === 'closed' && !event.currentTarget.matches(':popover-open')) onClose();
      }}
    >
      <div className="terminal-snippet-heading">
        <TerminalGlyph />
        <span id={id + '-title'}>{offsets.outputFrom === 0 ? data.label : data.source}</span>
        {status && <span className="terminal-snippet-status">{status}</span>}
        <CopyIconButton label={t('menu.edit.copy')} text={() => data.text} />
        <IconButton
          size="xs"
          label={t('terminal.closeDialog')}
          onClick={() => popup.current?.hidePopover()}
        >
          <CloseIcon />
        </IconButton>
      </div>
      <pre tabIndex={0} aria-labelledby={id + '-title'} className="terminal-snippet-log">
        {command && (
          <span className="terminal-snippet-command">
            <span aria-hidden="true">$ </span>
            {revealBidi(command)}
            {output && '\n'}
          </span>
        )}
        {revealBidi(output)}
      </pre>
      {directory && (
        <div className="terminal-snippet-meta">
          <FolderIcon />
          <span title={directory}>
            <bdi>{directory}</bdi>
          </span>
        </div>
      )}
    </div>,
    chip.ownerDocument.body,
  );
}
