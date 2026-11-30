// Insert disclosure buttons as virtual rows. Opening one puts the original rows back in the
// list, so even a long process remains virtualized and its controls keep their own state.
import { useCallback, useLayoutEffect, useMemo, useRef, useSyncExternalStore } from 'react';

import { useDetail } from './detail.js';
import { useTranscriptView } from './services.js';

export function useWorkDisclosures(
  source: readonly string[],
  scroller: HTMLElement | null,
  following: boolean,
  focus: { readonly rowId: string; readonly nonce: number } | undefined,
) {
  const { transcript, services } = useTranscriptView();
  const { expansion } = services;
  const detail = useDetail();
  const sections = useMemo(
    () => (detail === 'normal' ? [...transcript.completedSections().values()] : []),
    [source, transcript, detail],
  );
  const revision = useSyncExternalStore(expansion.watch, expansion.snapshot);

  useLayoutEffect(() => {
    if (!scroller || sections.length === 0) return;
    const stops: (() => void)[] = [];
    const waiting = sections.filter(
      (section) => expansion.choice(transcript.cacheKey(section.id)) === undefined,
    );
    if (!waiting.length) return;
    const markdown = services.markdown;
    let disposed = false;
    const apply = () => {
      if (disposed) return;
      for (const section of waiting) {
        const key = transcript.cacheKey(section.id);
        if (expansion.choice(key) !== undefined) continue;
        const live = section.answers.filter((answer) => {
          const row = transcript.row(answer);
          return row?.kind === 'item' && row.endedAt !== undefined;
        });
        if (
          live.length &&
          (!following || live.some((id) => !markdown.get(transcript.cacheKey(id))?.final))
        )
          continue;
        const selected = scroller.ownerDocument.getSelection();
        const reading = section.members.some((id) => {
          const frame = scroller.querySelector(`.transcript-row[data-row-id="${CSS.escape(id)}"]`);
          return (
            frame &&
            (frame.contains(scroller.ownerDocument.activeElement) ||
              (selected && !selected.isCollapsed && selected.containsNode(frame, true)))
          );
        });
        if (reading) continue;
        const opened = section.members.some((id) => {
          if (expansion.get(transcript.cacheKey(id), false)) return true;
          const row = transcript.row(id);
          return (
            row?.kind === 'group' &&
            row.members.some(
              (member) =>
                expansion.get(transcript.cacheKey(member), false) ||
                expansion.get(transcript.cacheKey('call:' + member), false),
            )
          );
        });
        expansion.set(key, opened);
      }
    };
    const answers = new Set(waiting.flatMap((section) => section.answers));
    for (const id of answers) {
      const row = transcript.row(id);
      const key = transcript.cacheKey(id);
      if (row?.kind === 'item' && row.endedAt !== undefined && !markdown.get(key)?.final) {
        stops.push(markdown.subscribe(key, apply));
      }
    }
    apply();
    scroller.ownerDocument.addEventListener('selectionchange', apply);
    scroller.addEventListener('focusout', applyAfterFocus);
    function applyAfterFocus() {
      queueMicrotask(apply);
    }
    return () => {
      disposed = true;
      for (const stop of stops) stop();
      scroller.ownerDocument.removeEventListener('selectionchange', apply);
      scroller.removeEventListener('focusout', applyAfterFocus);
    };
  }, [sections, revision, following, scroller, transcript, expansion, services]);

  const openFor = useCallback(
    (target: readonly string[]) => {
      const targets = new Set(target);
      if (detail !== 'normal') return;
      for (const section of transcript.completedSections().values()) {
        if (section.members.some((id) => targets.has(id)))
          expansion.set(transcript.cacheKey(section.id), true);
      }
    },
    [detail, expansion, transcript],
  );
  const located = useRef<undefined | number>(undefined);
  useLayoutEffect(() => {
    if (!focus || located.current === focus.nonce || !source.includes(focus.rowId)) return;
    located.current = focus.nonce;
    openFor([focus.rowId]);
  }, [focus, openFor, source]);

  const ids = useMemo(() => {
    if (!sections.length) return source;
    const headers = new Map<string, string>();
    const hidden = new Set<string>();
    sections.forEach((section) => {
      const open = expansion.choice(transcript.cacheKey(section.id));
      const first = section.members[0];
      if (first === undefined || open === undefined) return;
      headers.set(first, section.id);
      if (!open) for (const id of section.members) hidden.add(id);
    });
    const result: string[] = [];
    for (const id of source) {
      const header = headers.get(id);
      if (header !== undefined) result.push(header);
      if (!hidden.has(id)) result.push(id);
    }
    return result;
  }, [source, sections, revision, expansion, transcript]);
  return { ids, openFor };
}
