// A question indexes its position in the displayed timeline, even when its article is unmounted.
import { defaultRangeExtractor, useVirtualizer } from '@tanstack/react-virtual';
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';

import { useT } from '../app/app-context.js';
import { isImeComposing } from '../composer/ime-guard.js';
import type { SessionTranscript } from '../store/transcript.js';
import { blocksText } from './copy.js';
import {
  useParsedDoc,
  useTranscriptRow,
  useTranscriptServices,
  useTranscriptView,
} from './services.js';

interface OutlineEntry {
  id: string;
  rowIndex: number;
  question: string;
  replyId?: string;
}

function outlineEntries(ids: readonly string[], transcript: SessionTranscript): OutlineEntry[] {
  const entries: OutlineEntry[] = [];
  let current: OutlineEntry | undefined;
  for (const [rowIndex, id] of ids.entries()) {
    const row = transcript.row(id);
    const input =
      row?.kind === 'optimistic'
        ? row.input
        : row?.kind === 'item' && row.item.type === 'userMessage'
          ? row.item
          : undefined;
    if (input) {
      const question = input.text.trim() || (input.attachments?.[0]?.name ?? '');
      current = { id, rowIndex, question: excerpt(question) };
      entries.push(current);
    } else if (current && row?.kind === 'item' && row.item.type === 'agentMessage') {
      current.replyId = id;
    }
  }
  return entries;
}

const EXCERPT_CHARS = 360;

function excerpt(text: string) {
  const head = text.slice(0, EXCERPT_CHARS).replace(/\s+/gu, ' ').trim();
  return text.length > EXCERPT_CHARS ? head + '…' : head;
}

/** Only the preview under the pointer needs a plain-text rendering. Bound its input even
 * when the answer is a large document that has never been mounted in the feed. */
function ParsedExcerpt({ source }: { source: string }) {
  const key = 'outline:' + useId();
  const { markdown } = useTranscriptServices();
  const parsed = useParsedDoc(key);
  useEffect(() => {
    markdown.parseFinished(key, source);
    return () => {
      markdown.drop([key]);
    };
  }, [markdown, key, source]);
  return parsed ? excerpt(blocksText(parsed.blocks)) : excerpt(source);
}

function ReplyExcerpt({ id }: { id: string }) {
  const row = useTranscriptRow(id);
  if (row?.kind !== 'item' || row.item.type !== 'agentMessage' || !row.item.text) return null;
  const text = row.item.text;
  const source = text.length > EXCERPT_CHARS ? text.slice(0, EXCERPT_CHARS) + '…' : text;
  return (
    <span className="outline-reply">
      {row.item.status === 'inProgress' ? (
        excerpt(source)
      ) : (
        <ParsedExcerpt key={source} source={source} />
      )}
    </span>
  );
}

function currentEntry(entries: readonly OutlineEntry[], row: number) {
  let low = 0;
  let high = entries.length;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if ((entries[middle]?.rowIndex ?? Infinity) <= row) low = middle + 1;
    else high = middle;
  }
  return Math.max(0, low - 1);
}

const MARKER_HEIGHT = 14;
const HOVER_SCALE = [2.8, 2.1, 1.55, 1.2];

export function MessageOutline({
  ids,
  readingRow,
  jump,
}: {
  ids: readonly string[];
  readingRow: number;
  jump: (rowIndex: number) => void;
}) {
  const { transcript } = useTranscriptView();
  const entries = useMemo(() => outlineEntries(ids, transcript), [ids, transcript]);
  if (entries.length < 2) return null;
  return <OutlineRail entries={entries} current={currentEntry(entries, readingRow)} jump={jump} />;
}

function OutlineRail({
  entries,
  current,
  jump,
}: {
  entries: readonly OutlineEntry[];
  current: number;
  jump: (rowIndex: number) => void;
}) {
  const t = useT();
  const previewId = useId();
  const rail = useRef<HTMLDivElement>(null);
  const [hovered, setHovered] = useState<string>();
  const [focused, setFocused] = useState<string>();
  const [dismissed, setDismissed] = useState(false);
  const pendingFocus = useRef<string | undefined>(undefined);
  const focusIndex = useMemo(
    () => (focused === undefined ? -1 : entries.findIndex((e) => e.id === focused)),
    [entries, focused],
  );
  const getItemKey = useCallback((index: number) => entries[index]?.id ?? index, [entries]);
  const list = useVirtualizer({
    count: entries.length,
    getScrollElement: () => rail.current,
    estimateSize: () => MARKER_HEIGHT,
    getItemKey,
    overscan: 2,
    rangeExtractor: (range) => {
      const indexes = defaultRangeExtractor(range);
      // Preserve native keyboard focus while the pointer scrolls the rail elsewhere.
      const tabStop = focusIndex < 0 ? current : focusIndex;
      if (!indexes.includes(tabStop)) {
        if (tabStop < range.startIndex) indexes.unshift(tabStop);
        else indexes.push(tabStop);
      }
      return indexes;
    },
  });
  useLayoutEffect(() => {
    if (!focused) list.scrollToIndex(current, { align: 'auto' });
  }, [list, current, focused, entries]);

  const markers = list.getVirtualItems();
  const hot = markers.find((marker) => entries[marker.index]?.id === (hovered ?? focused));
  const preview = hot && !dismissed ? entries[hot.index] : undefined;
  const hasPreview = preview !== undefined;
  useEffect(() => {
    if (!hasPreview) return;
    const close = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !isImeComposing(event)) {
        setDismissed(true);
        if (rail.current?.contains(document.activeElement)) event.stopPropagation();
      }
    };
    document.addEventListener('keydown', close, true);
    return () => {
      document.removeEventListener('keydown', close, true);
    };
  }, [hasPreview]);

  function moveFocus(event: React.KeyboardEvent, index: number) {
    if (isImeComposing(event.nativeEvent)) return;
    let next: number;
    switch (event.key) {
      case 'ArrowUp':
        next = Math.max(0, index - 1);
        break;
      case 'ArrowDown':
        next = Math.min(entries.length - 1, index + 1);
        break;
      case 'Home':
        next = 0;
        break;
      case 'End':
        next = entries.length - 1;
        break;
      default:
        return;
    }
    event.preventDefault();
    const id = entries[next]?.id;
    if (id === undefined) return;
    setHovered(undefined);
    setDismissed(false);
    pendingFocus.current = id;
    setFocused(id);
    list.scrollToIndex(next, { align: 'auto' });
  }

  const title = (entry: OutlineEntry, index: number) =>
    entry.question || t('transcript.outline.message', { number: index + 1 });
  return (
    <nav
      className="message-outline"
      aria-label={t('transcript.outline')}
      onPointerLeave={() => {
        setHovered(undefined);
      }}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) setFocused(undefined);
      }}
    >
      <div className="outline-scroll" ref={rail}>
        <div className="outline-track" style={{ height: list.getTotalSize() }}>
          {markers.map((marker) => {
            const entry = entries[marker.index];
            if (!entry) return null;
            const distance = hot && !dismissed ? Math.abs(marker.index - hot.index) : Infinity;
            const scale = HOVER_SCALE[distance] ?? (marker.index === current ? 1.4 : 1);
            return (
              <button
                type="button"
                key={entry.id}
                data-marker={entry.id}
                className="outline-marker"
                aria-label={t('transcript.outline.jump', { text: title(entry, marker.index) })}
                aria-current={marker.index === current ? 'location' : undefined}
                aria-describedby={preview === entry ? previewId : undefined}
                data-preview={preview === entry || undefined}
                tabIndex={marker.index === (focusIndex < 0 ? current : focusIndex) ? 0 : -1}
                style={{ top: marker.start, height: marker.size }}
                ref={(button) => {
                  if (button && pendingFocus.current === entry.id) {
                    pendingFocus.current = undefined;
                    button.focus({ preventScroll: true });
                  }
                }}
                onPointerEnter={() => {
                  setHovered(entry.id);
                  setDismissed(false);
                }}
                onFocus={(event) => {
                  if (event.currentTarget.matches(':focus-visible')) {
                    setHovered(undefined);
                    setFocused(entry.id);
                    setDismissed(false);
                  }
                }}
                onKeyDown={(event) => {
                  moveFocus(event, marker.index);
                }}
                onClick={() => {
                  jump(entry.rowIndex);
                }}
              >
                <span aria-hidden="true" style={{ transform: `scaleX(${String(scale)})` }} />
              </button>
            );
          })}
        </div>
      </div>
      {preview && hot ? (
        <div className="outline-preview" role="tooltip" id={previewId}>
          <span className="outline-question">{title(preview, hot.index)}</span>
          {preview.replyId ? <ReplyExcerpt id={preview.replyId} /> : null}
        </div>
      ) : null}
    </nav>
  );
}
