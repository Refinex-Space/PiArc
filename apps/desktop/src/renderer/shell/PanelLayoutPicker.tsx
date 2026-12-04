// The window owns the popover; hovering a choice previews geometry without moving a live tool.
import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent,
} from 'react';
import { createPortal } from 'react-dom';
import { useT } from '../app/app-context.js';
import { IconButton } from '../app/IconButton.js';
import { useOverlayRect } from '../app/overlays.js';
import { useSurfaceDocument } from '../app/surface-document.js';
import { MaximizeIcon, PopoutIcon } from './icons.js';
import type { Arrangement, Edge } from './tool-layout.js';

export type PlacementChoice = Exclude<Edge, 'center'> | Arrangement | 'fill';
const positions = ['left', 'right', 'above', 'below'] as const;
const arrangements = ['fill', 'columns', 'rows', 'grid'] as const;

export function PanelLayoutPicker({
  id,
  expanded,
  groupCount,
  onPreview,
  onApply,
  onPopout,
}: {
  id: string;
  expanded: boolean;
  groupCount: number;
  onPreview: (choice: PlacementChoice | undefined) => void;
  onApply: (choice: PlacementChoice) => void;
  onPopout: (() => void) | undefined;
}) {
  const t = useT(),
    doc = useSurfaceDocument(),
    dialogId = useId();
  const trigger = useRef<HTMLButtonElement>(null),
    popup = useRef<HTMLDivElement>(null);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const [mode, setMode] = useState<'hover' | 'pinned'>();
  const [point, setPoint] = useState({ left: 0, top: 0 });
  const focusFirst = useRef(false);
  const preview = useRef(onPreview);
  preview.current = onPreview;
  const clearTimer = () => {
    clearTimeout(timer.current);
    timer.current = undefined;
  };
  const close = useCallback((restore = false) => {
    clearTimer();
    setMode(undefined);
    preview.current(undefined);
    if (restore) trigger.current?.focus({ preventScroll: true });
  }, []);
  useEffect(
    () => () => {
      clearTimer();
      preview.current(undefined);
    },
    [],
  );
  useOverlayRect(popup, !!mode);
  useLayoutEffect(() => {
    const anchor = trigger.current,
      el = popup.current,
      win = doc.defaultView;
    if (!mode || !anchor || !el || !win) return;
    const place = () => {
      const box = anchor.getBoundingClientRect(),
        r = el.getBoundingClientRect();
      setPoint({
        left: Math.max(6, Math.min(box.right - r.width, win.innerWidth - r.width - 6)),
        top:
          box.bottom + r.height + 6 <= win.innerHeight
            ? box.bottom + 4
            : Math.max(6, box.top - r.height - 4),
      });
    };
    place();
    const resize = new win.ResizeObserver(place);
    resize.observe(el);
    resize.observe(anchor);
    win.addEventListener('resize', place);
    if (focusFirst.current) {
      focusFirst.current = false;
      el.querySelector<HTMLElement>('button:enabled')?.focus();
    }
    return () => {
      resize.disconnect();
      win.removeEventListener('resize', place);
    };
  }, [mode, doc]);
  useEffect(() => {
    if (!mode) return;
    const outside = (event: Event) => {
      const path = event.composedPath();
      if (
        !path.includes(trigger.current as EventTarget) &&
        !path.includes(popup.current as EventTarget)
      )
        close();
    };
    const escape = (event: globalThis.KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        close(mode === 'pinned');
      }
    };
    const blur = () => {
      close();
    };
    doc.addEventListener('pointerdown', outside, true);
    if (mode === 'pinned') doc.addEventListener('focusin', outside, true);
    doc.addEventListener('keydown', escape, true);
    doc.defaultView?.addEventListener('blur', blur);
    return () => {
      doc.removeEventListener('pointerdown', outside, true);
      doc.removeEventListener('focusin', outside, true);
      doc.removeEventListener('keydown', escape, true);
      doc.defaultView?.removeEventListener('blur', blur);
    };
  }, [doc, mode, close]);
  const leave = () => {
    clearTimer();
    if (mode === 'hover')
      timer.current = setTimeout(() => {
        close();
      }, 180);
  };
  const openMode = useRef(mode);
  openMode.current = mode;
  useLayoutEffect(() => {
    const button = trigger.current;
    if (!button) return;
    // The tool header is a React portal. Listen on its actual button so changes of the
    // portal under a stationary pointer also start the hover delay.
    const enter = () => {
      clearTimer();
      if (!openMode.current)
        timer.current = setTimeout(() => {
          if (
            button.isConnected &&
            button.matches(':hover') &&
            !doc.querySelector('.panel-layout-picker')
          )
            setMode('hover');
        }, 350);
    };
    const pointerEnter = (event: PointerEvent) => {
      if (event.pointerType === 'mouse') enter();
    };
    const pointerLeave = () => {
      clearTimer();
      if (openMode.current === 'hover')
        timer.current = setTimeout(() => {
          close();
        }, 180);
    };
    button.addEventListener('pointerenter', pointerEnter);
    button.addEventListener('pointerleave', pointerLeave);
    if (button.matches(':hover')) enter();
    return () => {
      button.removeEventListener('pointerenter', pointerEnter);
      button.removeEventListener('pointerleave', pointerLeave);
      clearTimer();
    };
  }, [close, doc]);
  const keys = (event: KeyboardEvent<HTMLDivElement>) => {
    const buttons = Array.from(
      popup.current?.querySelectorAll<HTMLButtonElement>('button:enabled') ?? [],
    );
    const current = buttons.indexOf(doc.activeElement as HTMLButtonElement);
    if (!buttons.length) return;
    let target: number;
    switch (event.key) {
      case 'Home':
        target = 0;
        break;
      case 'End':
        target = buttons.length - 1;
        break;
      case 'ArrowRight':
        target = current + 1;
        break;
      case 'ArrowLeft':
        target = current - 1;
        break;
      case 'ArrowDown':
        target = Math.min(current + 4, buttons.length - 1);
        break;
      case 'ArrowUp':
        target = Math.max(current - 4, 0);
        break;
      default:
        return;
    }
    event.preventDefault();
    event.stopPropagation();
    buttons[(target + buttons.length) % buttons.length]?.focus();
  };
  const option = (choice: PlacementChoice) => {
    const selected = choice === 'fill' && expanded;
    const label = selected ? t('tiles.restore') : t(`tiles.placement.${choice}`);
    return (
      <button
        key={choice}
        type="button"
        aria-label={label}
        data-tooltip={label}
        data-testid={choice === 'fill' ? 'tile-maximize-' + id : 'layout-' + choice}
        aria-pressed={choice === 'fill' ? selected : undefined}
        disabled={choice === 'grid' && groupCount < 3}
        onFocus={() => {
          onPreview(choice);
        }}
        onPointerEnter={() => {
          onPreview(choice);
        }}
        onPointerLeave={() => {
          onPreview(undefined);
        }}
        onBlur={() => {
          onPreview(undefined);
        }}
        onClick={() => {
          close(true);
          onApply(choice);
        }}
      >
        <span className={'placement-glyph is-' + choice} aria-hidden="true">
          <i />
          <i />
          <i />
          <i />
        </span>
      </button>
    );
  };
  return (
    <>
      <IconButton
        ref={trigger}
        label={t('tiles.placement.label')}
        data-testid={'tile-layout-' + id}
        aria-haspopup="dialog"
        aria-expanded={!!mode}
        aria-controls={mode ? dialogId : undefined}
        tooltip={!mode}
        onClick={(event) => {
          clearTimer();
          if (mode === 'pinned') close();
          else {
            focusFirst.current = event.detail === 0;
            setMode('pinned');
          }
        }}
        onKeyDown={(event) => {
          if (event.key === 'ArrowDown') {
            event.preventDefault();
            focusFirst.current = true;
            setMode('pinned');
            popup.current?.querySelector<HTMLElement>('button:enabled')?.focus();
          }
        }}
      >
        <MaximizeIcon />
      </IconButton>
      {mode &&
        createPortal(
          <div
            id={dialogId}
            ref={popup}
            className="panel-layout-picker"
            role="dialog"
            aria-label={t('tiles.placement.label')}
            style={point}
            onPointerEnter={clearTimer}
            onPointerLeave={leave}
            onKeyDown={keys}
          >
            <div role="group" aria-label={t('tiles.placement.move')}>
              <span className="placement-label">{t('tiles.placement.move')}</span>
              <div className="placement-options">{positions.map(option)}</div>
            </div>
            <div role="group" aria-label={t('tiles.placement.arrange')}>
              <span className="placement-label">{t('tiles.placement.arrange')}</span>
              <div className="placement-options">{arrangements.map(option)}</div>
            </div>
            {onPopout && (
              <button
                type="button"
                className="placement-popout"
                data-testid={'tile-popout-' + id}
                onFocus={() => {
                  onPreview(undefined);
                }}
                onClick={() => {
                  close();
                  onPopout();
                }}
              >
                <PopoutIcon />
                {t('tiles.popOut')}
              </button>
            )}
          </div>,
          doc.body,
        )}
    </>
  );
}
