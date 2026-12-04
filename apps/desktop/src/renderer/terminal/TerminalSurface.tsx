import { documentWindow, useSurfaceDocument } from '../app/surface-document.js';
// One terminal on screen (T34): a `TerminalController` fitted to its box, attached to Core's
// terminal `terminalId`. Only the panel's visible tab mounts a surface, so a hidden tab or a
// closed panel pulls no frames; mounting again (another tab, a reload) starts with one full
// frame. Core's events wake the view (`output`) and fill the clipboard (OSC 52).
import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';

import {
  commandForEvent,
  displayKey,
  effectiveBindings,
  isGlobalCommand,
} from '../../shared/keybindings.js';
import { useApp } from '../app/app-context.js';
import { CommentAddIcon } from '../shell/icons.js';
import { TerminalController } from './controller.js';
import { onTerminalEvents } from './events.js';
import { readTheme } from './theme.js';
import type { ThemeColors } from './remote-renderable.js';

const QUERIES = [
  '(prefers-color-scheme: dark)',
  '(prefers-contrast: more)',
  '(forced-colors: active)',
  '(prefers-reduced-motion: reduce)',
] as const;

/** A counter that moves when one of the system's appearance settings changes. */
function useSystemAppearance(): string {
  return useSyncExternalStore(
    (listener) => {
      const lists = QUERIES.map((query) => window.matchMedia(query));
      for (const list of lists) list.addEventListener('change', listener);
      return () => {
        for (const list of lists) list.removeEventListener('change', listener);
      };
    },
    () => QUERIES.map((query) => String(window.matchMedia(query).matches)).join(','),
  );
}

const FALLBACK_THEME: ThemeColors = {
  background: { r: 248, g: 249, b: 250 },
  foreground: { r: 29, g: 32, b: 39 },
  cursor: { r: 63, g: 81, b: 181 },
  selection: { r: 221, g: 227, b: 253 },
  commandHover: { r: 239, g: 239, b: 239 },
  findMatch: { r: 255, g: 242, b: 201 },
  findCurrent: { r: 230, g: 160, b: 0 },
};

export interface SurfaceHandlers {
  /** The person Mod+clicked a link: show its address and ask before opening. */
  readonly openLink: (uri: string) => void;
  /** The paste could run commands by itself; resolve true to paste anyway. */
  readonly confirmPaste: (text: string) => Promise<boolean>;
  readonly copied: () => void;
}

export function TerminalSurface({
  terminalId,
  label,
  handlers,
  onController,
  attachCommand,
  focusNonce,
}: {
  readonly terminalId: number;
  /** Accessible name of the terminal. */
  readonly label: string;
  readonly handlers: SurfaceHandlers;
  /** The view, for the panel's find bar, copy and text view; null when it goes. */
  readonly onController: (controller: TerminalController | null) => void;
  /** A new value moves the focus into the terminal. */
  readonly focusNonce: number;
  readonly attachCommand: (seq: number, selected: boolean) => Promise<void>;
}) {
  const ownerDoc = useSurfaceDocument();
  const { keyPlatform, preferences, t } = useApp();
  const host = useRef<HTMLDivElement>(null);
  const controller = useRef<TerminalController | null>(null);
  const bindings = useRef(effectiveBindings(preferences.keybindings));
  bindings.current = effectiveBindings(preferences.keybindings);
  const latest = useRef(handlers);
  latest.current = handlers;
  const button = useRef<HTMLButtonElement>(null);
  const appearance = useSystemAppearance();
  const [action, setAction] = useState<{
    seq: number;
    first: number;
    last: number;
    selected: boolean;
  } | null>(null);
  const attach = useRef(attachCommand);
  attach.current = attachCommand;
  const shortcut = displayKey(bindings.current['terminal.attach'], keyPlatform);

  useEffect(() => {
    const element = host.current;
    if (element === null) return;
    const view = new TerminalController(element, window.piarc, {
      platform: keyPlatform,
      isGlobalKey: (event) => {
        const command = commandForEvent(event, bindings.current, keyPlatform);
        return command !== undefined && isGlobalCommand(command);
      },
      label,
      fit: true,
      contextKey: (event) => {
        const span = controller.current?.contextCommand;
        if (
          !span ||
          commandForEvent(event, bindings.current, keyPlatform, 'terminal') !== 'terminal.attach'
        )
          return false;
        if (!event.repeat)
          void attach.current(span.seq, controller.current?.hasSelection() === true);
        return true;
      },
      onCommandHover: (span, selected) => {
        setAction(span ? { seq: span.seq, first: span.first, last: span.last, selected } : null);
      },
      openLink: (uri) => {
        latest.current.openLink(uri);
      },
      confirmPaste: (text) => latest.current.confirmPaste(text),
      copied: () => {
        latest.current.copied();
      },
    });
    view.setTheme(readTheme(element, FALLBACK_THEME));
    view.attach(terminalId);
    controller.current = view;
    onController(view);
    globalThis.__piarcTerminalPanel = view.probe();
    const stop = onTerminalEvents(terminalId, (event) => {
      if (event.type === 'output') {
        view.wake();
      } else if (event.type === 'clipboard') {
        void documentWindow(ownerDoc)
          .navigator.clipboard.writeText(event.text)
          .catch(() => undefined);
      }
    });
    return () => {
      stop();
      onController(null);
      controller.current = null;
      globalThis.__piarcTerminalPanel = undefined;
      view.dispose();
    };
    // The view follows the label and handlers through refs; a new terminal is a new view.
  }, [terminalId, keyPlatform, ownerDoc]);

  // Appearance tokens are installed on the owning document, including a native popout.
  // Read after that change, even when a parent effect applies it after this component.
  useEffect(() => {
    const element = host.current;
    if (element === null) return;
    const sync = () => {
      controller.current?.setTheme(readTheme(element, FALLBACK_THEME));
      controller.current?.setReducedMotion(
        ownerDoc.documentElement.dataset.reduceMotion === 'true',
      );
    };
    const observer = new MutationObserver(sync);
    observer.observe(ownerDoc.documentElement, {
      attributes: true,
      attributeFilter: [
        'data-color-mode',
        'data-accent',
        'data-accent-color',
        'data-reduce-motion',
      ],
    });
    sync();
    return () => {
      observer.disconnect();
    };
  }, [appearance, ownerDoc, terminalId]);

  useEffect(() => {
    if (focusNonce > 0) controller.current?.focus();
  }, [focusNonce, ownerDoc]);

  useEffect(() => {
    controller.current?.setLabel(label);
  }, [label]);

  // Prefer the first free line at the right of the block. Measure in its own window so
  // localized labels, zoom, wrapped prompts and display scaling all use the painted grid.
  useLayoutEffect(() => {
    const view = controller.current;
    const control = button.current;
    if (!action || !view || !control) return;
    const element = host.current;
    if (!element) return;
    const win = documentWindow(element.ownerDocument);
    const place = () => {
      const { width, height } = view.cell;
      control.removeAttribute('data-in-gutter');
      const inset = parseFloat(win.getComputedStyle(control).right);
      const box = control.getBoundingClientRect();
      const reserved = Math.ceil((box.width + inset) / width);
      const from = Math.max(0, view.screen.cols - reserved);
      const gap = Math.min(
        inset,
        Math.max(0, (action.last - action.first + 1) * height - box.height),
      );
      const rows = Math.ceil((box.height + gap) / height);
      const free = (y: number) => {
        const cursor = view.screen.cursor;
        return (
          !(cursor.visible && cursor.inViewport && cursor.y === y && cursor.x >= from) &&
          view.screen
            .row(y)
            .slice(from)
            .every((cell) => !cell.text.trim() && cell.wide === 0 && cell.style === 0)
        );
      };
      const lastStart = action.last - rows + 1;
      let row = action.first;
      while (
        row <= lastStart &&
        !Array.from({ length: rows }, (_, i) => free(row + i)).every(Boolean)
      )
        row++;
      const compact = row > lastStart;
      control.toggleAttribute('data-in-gutter', compact);
      const top = (compact ? action.first : row) * height + gap;
      control.style.top =
        String(Math.max(0, Math.min(top, view.screen.rows * height - box.height))) + 'px';
    };
    place();
    const observer = new win.ResizeObserver(place);
    observer.observe(element);
    return () => {
      observer.disconnect();
    };
  }, [action, shortcut, t, preferences.appearance.density]);

  return (
    <div
      className="terminal-surface"
      role="group"
      aria-label={label}
      data-testid="terminal-surface"
      data-terminal={terminalId}
      onMouseLeave={() => controller.current?.hoverCommand(null)}
    >
      <div
        ref={host}
        className="terminal-host"
        onMouseDown={(event) => {
          if (event.button === 0 && (event.target as Element).tagName === 'CANVAS')
            controller.current?.activateCommand(event.clientY);
        }}
        onMouseUp={(event) => {
          if ((event.target as Element).tagName === 'CANVAS')
            controller.current?.hoverCommand(event.clientY);
        }}
        onMouseMove={(event) => {
          if ((event.target as Element).tagName === 'CANVAS')
            controller.current?.hoverCommand(event.buttons === 0 ? event.clientY : null);
        }}
      >
        {action && (
          <button
            ref={button}
            type="button"
            className="terminal-command-action"
            data-testid="terminal-command-action"
            aria-label={t(action.selected ? 'terminal.addSelection' : 'terminal.addToChat')}
            data-command={action.seq}
            title={[t(action.selected ? 'terminal.addSelection' : 'terminal.addToChat'), shortcut]
              .filter(Boolean)
              .join(' · ')}
            onClick={() => void attachCommand(action.seq, action.selected)}
          >
            <CommentAddIcon />
            <span>{t(action.selected ? 'terminal.addSelection' : 'terminal.addToChat')}</span>
            {shortcut && <kbd aria-hidden="true">{shortcut}</kbd>}
          </button>
        )}
      </div>
    </div>
  );
}
