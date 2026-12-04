import { useEffect, useRef, useState, type RefObject } from 'react';
import { isWindowFocused } from '../app/window-focus.js';
import { isWindowVisible } from '../app/window-visibility.js';
import type { EditorView } from 'prosemirror-view';
import { emptyForPrediction, showPrediction } from './prediction.js';
import {
  predictionCounts as counts,
  recordPredictionCost,
  uncertainPredictionCost,
  recordPredictionSend,
} from './prediction-metrics.js';

export function usePrediction(
  viewRef: RefObject<EditorView | null>,
  session: string | undefined,
  turn: string | undefined,
  enabled: boolean,
  revision: string,
  hint: string,
  description: string,
) {
  const cancel = useRef<() => void>(() => undefined);
  const cohort = useRef<ReturnType<typeof recordPredictionCost>>(undefined);
  const accepted = useRef<string | undefined>(undefined);
  const undone = useRef<string | undefined>(undefined);
  const seen = useRef(turn);
  const current = useRef({ session, turn, enabled, revision });
  current.current = { session, turn, enabled, revision };
  const [announcement, announce] = useState('');
  useEffect(() => {
    const view = viewRef.current;
    if (!turn || seen.current === turn) return;
    seen.current = turn;
    if (!enabled || !session || !view) return;
    const visible = () =>
      !view.isDestroyed &&
      document.visibilityState === 'visible' &&
      document.hasFocus() &&
      isWindowFocused() &&
      isWindowVisible() &&
      !view.dom.closest('[inert],[aria-hidden="true"]') &&
      view.dom.getClientRects().length > 0;
    let active = true;
    let expiresAt = Date.now() + 4000;
    let paint = 0;
    const fits = () => {
      const node = view.dom.querySelector('.composer-prediction');
      if (!node) return false;
      const a = node.getBoundingClientRect(),
        b = view.dom.getBoundingClientRect();
      return (
        a.width > 0 &&
        a.bottom <= Math.min(b.bottom, window.innerHeight) &&
        a.right <= Math.min(b.right, window.innerWidth) &&
        a.left >= 0 &&
        a.top >= Math.max(0, b.top)
      );
    };
    const valid = () =>
      active &&
      Date.now() < expiresAt &&
      current.current.enabled &&
      current.current.session === session &&
      current.current.turn === turn &&
      current.current.revision === revision &&
      visible() &&
      !view.composing &&
      emptyForPrediction(view.state);
    if (!valid() || !navigator.onLine) return;
    counts.eligible++;
    const id = crypto.randomUUID();
    let waiting = true;
    let timer: ReturnType<typeof setTimeout>;
    const clear = () => {
      active = false;
      clearTimeout(timer);
      cancelAnimationFrame(paint);
      showPrediction(view, null);
      announce('');
    };
    const finish = (reason: 'cancelled' | 'expired') => {
      if (!active) return;
      clear();
      counts[reason]++;
      if (waiting) {
        uncertainPredictionCost();
        void window.piarc.promptPrediction(session, turn, id, true).catch(() => undefined);
      }
    };
    const stop = () => {
      finish('cancelled');
    };
    const expire = () => {
      finish('expired');
    };
    cancel.current = stop;
    const unwatch = window.piarc.onAppEvent((event) => {
      if (
        event.type === 'providersChanged' ||
        event.type === 'command' ||
        (event.type === 'focus' && !event.focused) ||
        (event.type === 'visibility' && !event.visible)
      )
        stop();
    });
    timer = setTimeout(expire, 4000);
    const resize = new ResizeObserver(() => {
      if (!waiting && active && !fits()) stop();
    });
    resize.observe(view.dom);
    window.addEventListener('blur', stop);
    window.addEventListener('offline', stop);
    document.addEventListener('visibilitychange', stop);
    const events = ['beforeinput', 'compositionstart', 'paste', 'drop', 'cut', 'blur'];
    for (const name of events) view.dom.addEventListener(name, stop, true);
    const start = performance.now();
    counts.coordinatorRequests++;
    void window.piarc
      .promptPrediction(session, turn, id, false)
      .then((raw) => {
        waiting = false;
        const receivedAt = performance.now();
        const data: unknown = JSON.parse(raw);
        if (
          data &&
          typeof data === 'object' &&
          'outcome' in data &&
          ['generated', 'filtered', 'providerError', 'expired'].includes(String(data.outcome))
        )
          counts.requested++;
        const group =
          data && typeof data === 'object' && 'accounting' in data && data.accounting
            ? recordPredictionCost(
                data.accounting,
                performance.now() - start,
                'phase' in data && data.phase === 'toolWork' ? 'toolWork' : 'conversation',
                'timing' in data ? data.timing : undefined,
              )
            : undefined;
        if (
          !group &&
          data &&
          typeof data === 'object' &&
          'outcome' in data &&
          ['generated', 'filtered', 'providerError'].includes(String(data.outcome))
        )
          uncertainPredictionCost();
        if (!valid()) return;
        if (
          !data ||
          typeof data !== 'object' ||
          !('text' in data) ||
          typeof data.text !== 'string' ||
          !data.text
        ) {
          if (data && typeof data === 'object' && 'outcome' in data && data.outcome === 'filtered')
            counts.filtered++;
          else counts.skipped++;
          clear();
          return;
        }
        const text = data.text;
        counts.generated++;
        clearTimeout(timer);
        expiresAt = Date.now() + 30_000;
        timer = setTimeout(expire, 30_000);
        let displayed = false;
        const markDisplayed = () => {
          if (displayed || !valid() || !fits()) return;
          displayed = true;
          counts.displayed++;
          if (group) {
            group.displayed++;
            group.paintMs += Math.round(performance.now() - receivedAt);
          }
          announce(description + ' ' + text);
        };
        showPrediction(view, {
          text,
          hint,
          valid: () => valid() && fits(),
          finish(kind) {
            markDisplayed();
            counts[kind]++;
            if (group) group[kind]++;
            if (kind === 'accepted') {
              cohort.current = group;
              accepted.current = text;
              undone.current = undefined;
            }
            clear();
          },
        });
        if (!fits()) {
          clear();
          return;
        }
        paint = requestAnimationFrame(() => {
          paint = requestAnimationFrame(markDisplayed);
        });
      })
      .catch(() => {
        if (active) {
          counts.skipped++;
          clear();
        }
      });
    return () => {
      stop();
      unwatch();
      resize.disconnect();
      for (const name of events) view.dom.removeEventListener(name, stop, true);
      window.removeEventListener('blur', stop);
      window.removeEventListener('offline', stop);
      document.removeEventListener('visibilitychange', stop);
    };
  }, [viewRef, session, turn, enabled, revision, hint, description]);
  return {
    announcement,
    invalidate() {
      cancel.current();
    },
    changed(blank: boolean, history: boolean) {
      cancel.current();
      if (blank && accepted.current) {
        if (history) {
          undone.current = accepted.current;
          counts.undone++;
        } else {
          counts.abandoned++;
          undone.current = undefined;
        }
        accepted.current = undefined;
      } else if (!blank && history && undone.current) {
        accepted.current = undone.current;
        undone.current = undefined;
        counts.redone++;
      } else if (!history) undone.current = undefined;
    },
    receipt(text: string) {
      const value = accepted.current;
      if (!value) return undefined;
      const group = cohort.current;
      let recorded = false;
      return () => {
        if (!recorded) {
          recorded = true;
          recordPredictionSend(value, text, group);
        }
      };
    },
    submitted() {
      accepted.current = undefined;
      undone.current = undefined;
    },
  };
}
