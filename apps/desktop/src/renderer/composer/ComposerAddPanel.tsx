// The add menu owns button focus while the two typeahead lists keep focus in the editor.
import { useId, useLayoutEffect, useRef, type KeyboardEvent } from 'react';
import { useT } from '../app/app-context.js';
import { documentWindow, useSurfaceDocument } from '../app/surface-document.js';
import { CheckIcon } from '../shell/icons.js';
import type { MenuItem } from '../shell/Menu.js';
import { isImeComposing } from './ime-guard.js';

export type AddAction = Extract<MenuItem, { readonly run: () => void }> & {
  readonly origin?: { readonly label: string; readonly detail: string };
};
export interface AddSection {
  readonly id: string;
  readonly label: string;
  readonly actions: readonly AddAction[];
}

export function ComposerAddPanel({
  trigger,
  sections,
  onClose,
  id,
}: {
  readonly trigger: HTMLButtonElement;
  readonly sections: readonly AddSection[];
  readonly onClose: () => void;
  readonly id: string;
}) {
  const t = useT();
  const doc = useSurfaceDocument();
  const win = documentWindow(doc);
  const list = useRef<HTMLDivElement>(null);
  const headingPrefix = useId();

  useLayoutEffect(() => {
    const scroller = list.current;
    if (!scroller) return;
    scroller.querySelector<HTMLButtonElement>('button:enabled')?.focus({ preventScroll: true });
    const outside = (event: Event) => {
      if (
        event.target instanceof win.Node &&
        !scroller.contains(event.target) &&
        !trigger.contains(event.target)
      )
        onClose();
    };
    doc.addEventListener('pointerdown', outside, true);
    doc.addEventListener('focusin', outside);
    return () => {
      doc.removeEventListener('pointerdown', outside, true);
      doc.removeEventListener('focusin', outside);
    };
  }, [doc, onClose, trigger, win]);

  // Groups may arrive asynchronously while the menu is already open.
  useLayoutEffect(() => {
    const scroller = list.current;
    if (!scroller) return;
    if (doc.activeElement === doc.body)
      scroller.querySelector<HTMLButtonElement>('button:enabled')?.focus({ preventScroll: true });
  }, [doc, sections]);

  const close = () => {
    onClose();
    trigger.focus({ preventScroll: true });
  };
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (isImeComposing(event.nativeEvent)) return;
    if (event.key === 'Escape' || event.key === 'Tab') {
      if (event.key === 'Escape') event.preventDefault();
      event.stopPropagation();
      close();
      return;
    }
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
    event.preventDefault();
    event.stopPropagation();
    const buttons = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('button:enabled')];
    const index = buttons.findIndex((button) => button === doc.activeElement);
    const nextIndex =
      event.key === 'Home'
        ? 0
        : event.key === 'End'
          ? buttons.length - 1
          : (index + (event.key === 'ArrowUp' ? -1 : 1) + buttons.length) % buttons.length;
    const next = buttons[nextIndex];
    if (!next) return;
    next.focus({ preventScroll: true });
    const scroller = event.currentTarget;
    const bounds = scroller.getBoundingClientRect();
    const row = next.getBoundingClientRect();
    const head =
      next.parentElement?.querySelector('.composer-add-heading')?.getBoundingClientRect().height ??
      0;
    if (row.top < bounds.top + head) scroller.scrollTop += row.top - bounds.top - head;
    else if (row.bottom > bounds.bottom) scroller.scrollTop += row.bottom - bounds.bottom;
  };

  return (
    <div
      ref={list}
      id={id}
      role="menu"
      aria-label={t('composer.add')}
      className="composer-add-list interactive-list"
      data-tooltip-follow-scroll=""
      onKeyDown={onKeyDown}
    >
      {sections
        .filter((s) => s.actions.length > 0)
        .map((section) => (
          <div key={section.id} role="group" aria-labelledby={headingPrefix + section.id}>
            <div id={headingPrefix + section.id} className="composer-add-heading">
              {section.label}
            </div>
            {section.actions.map((action) => {
              const detailId = headingPrefix + section.id + '-' + action.id + '-detail';
              const originId = detailId + '-origin';
              const describedBy = [action.hint && detailId, action.origin && originId]
                .filter(Boolean)
                .join(' ');
              return (
                <button
                  type="button"
                  key={action.id}
                  tabIndex={-1}
                  role={action.selected === undefined ? 'menuitem' : 'menuitemradio'}
                  aria-checked={action.selected}
                  aria-label={
                    action.origin
                      ? [action.label, action.hint, action.origin.label].filter(Boolean).join(' ')
                      : action.label
                  }
                  aria-describedby={describedBy || undefined}
                  data-tooltip={action.origin?.detail}
                  className="composer-add-option"
                  data-testid={action.testId ?? 'menu-' + action.id}
                  disabled={action.disabled}
                  onPointerMove={(e) => {
                    if (e.pointerType === 'mouse' && (e.movementX || e.movementY))
                      e.currentTarget.focus({ preventScroll: true });
                  }}
                  onClick={() => {
                    close();
                    action.run();
                  }}
                >
                  {action.icon}
                  <span className="composer-add-name">{action.label}</span>
                  {' '}
                  {action.hint && (
                    <span className="composer-add-hint" id={detailId}>
                      {action.hint}
                    </span>
                  )}
                  {' '}
                  {action.origin && (
                    <>
                      <span className="composer-add-source" aria-hidden="true">
                        {action.origin.label}
                      </span>
                      <span id={originId} className="visually-hidden">
                        {action.origin.detail}
                      </span>
                    </>
                  )}
                  {action.selected && (
                    <span className="composer-add-check">
                      <CheckIcon />
                    </span>
                  )}
                </button>
              );
            })}
          </div>
        ))}
    </div>
  );
}
