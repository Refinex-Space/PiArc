// A window has one preload listener per route. Cards, sidebar and list share this subscription.
import { useSyncExternalStore } from 'react';
import { request } from './api.js';
let revision = 0,
  unread = 0,
  generation = 0;
const listeners = new Set<() => void>();
let transition = Promise.resolve();
function publish() {
  for (const listener of listeners) listener();
}
function invalidate() {
  const seq = ++revision;
  publish();
  void request({ action: 'unread' })
    .then((n) => {
      if (seq === revision && typeof n === 'number' && n !== unread) {
        unread = n;
        publish();
      }
    })
    .catch((failure: unknown) => {
      console.error('[automations] unread count', failure);
    });
}
function subscribe(fn: () => void) {
  listeners.add(fn);
  if (listeners.size === 1 && typeof window.piarc.automationRequest === 'function') {
    const current = ++generation;
    transition = transition
      .then(async () => {
        if (current !== generation) return;
        await window.piarc.subscribeEvents('core/automations', invalidate);
        if (current === generation) invalidate();
      })
      .catch((failure: unknown) => {
        console.error('[automations] events', failure);
      });
  }
  return () => {
    listeners.delete(fn);
    if (!listeners.size && typeof window.piarc.automationRequest === 'function') {
      generation++;
      transition = transition
        .then(() => window.piarc.unsubscribeEvents('core/automations'))
        .catch((failure: unknown) => {
          console.error('[automations] unsubscribe', failure);
        });
    }
  };
}
export function useAutomationRevision() {
  return useSyncExternalStore(subscribe, () => revision);
}
export function useAutomationUnread() {
  return useSyncExternalStore(subscribe, () => unread);
}
