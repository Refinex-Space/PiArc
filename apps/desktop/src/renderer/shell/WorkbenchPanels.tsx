// Open tools belong to the selected session. Rearranging or expanding them is local to ToolTiles.
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { IconButton } from '../app/IconButton.js';
import { Keycaps } from '../app/Keycaps.js';
import { effectiveBindings } from '../../shared/keybindings.js';
import { useApp, useT } from '../app/app-context.js';
import { requestTerminalFocus } from '../terminal/panel-state.js';
import { usePreviewDot } from '../browser/attention.js';
import {
  ChangesIcon,
  GitBranchIcon,
  FolderIcon,
  PlusIcon,
  RailIcon,
  GlobeIcon,
  LayoutListIcon,
  SideChatIcon,
  SpinnerGlyph,
  TasksIcon,
  TerminalIcon,
} from './icons.js';
import { MenuPopup, useMenu, type MenuItem } from './Menu.js';
import {
  onPanelRequest,
  panelsFor,
  showPanel,
  usePanels,
  type PanelContext,
  type PanelSpec,
} from './registry.js';
import { ToolTiles } from './ToolTiles.js';
import './planned-panels.js';

interface Presentation {
  toolsOpen: boolean;
  setToolsOpen: (open: boolean) => void;
  toggleDetails: () => void;
  railOpen: boolean;
  setRailOpen: (open: boolean) => void;
  setCompact: (compact: boolean) => void;
  openIds: readonly string[];
  reportVisible: (ids: ReadonlySet<string>) => void;
  closePanel: (id: string) => void;
  guardClose: (id: string, guard: (proceed: () => void) => void) => () => void;
}

const PresentationContext = createContext<Presentation | null>(null);

export function usePanelPresentation(): Presentation {
  const value = useContext(PresentationContext);
  if (!value) throw new Error('Panel control outside WorkbenchPanels');
  return value;
}

function storageKey(session: string): string {
  return 'piarc.tools.open.' + session;
}

function restoreOpenIds(session: string | undefined): string[] {
  if (!session) return [];
  try {
    const value: unknown = JSON.parse(sessionStorage.getItem(storageKey(session)) ?? 'null');
    if (Array.isArray(value))
      return [
        ...new Set(value.filter((v): v is string => typeof v === 'string' && v !== 'side-chat')),
      ];
    return sessionStorage.getItem('piarc.terminal.open') === 'true' ? ['terminal'] : [];
  } catch {
    return [];
  }
}

function restoredVisibility(session: string | undefined, ids: readonly string[]): boolean {
  if (!session) return false;
  try {
    const saved = sessionStorage.getItem('piarc.tools.visible.' + session);
    return saved === null ? ids.length > 0 : saved === 'true';
  } catch {
    return ids.length > 0;
  }
}

interface PanelProps {
  readonly context: PanelContext;
  readonly children: ReactNode;
}

/**
 * `scope` is the selected session, or `home` for the new-session view: its draft session
 * (ADR-0099) appears while the view stays, so the view is not rebuilt when the draft opens.
 */
export function WorkbenchPanels(props: PanelProps & { readonly scope: string }) {
  return <SessionPanels key={props.scope} {...props} />;
}

function SessionPanels({ context, children }: PanelProps) {
  const registered = usePanels();
  const [ids, setIds] = useState(() => restoreOpenIds(context.sessionId));
  const [toolsOpen, setToolsOpen] = useState(() => restoredVisibility(context.sessionId, ids));
  const open = useRef(ids);
  const owner = useRef(context.sessionId);
  const origins = useRef(new Map<string, WeakRef<HTMLElement>>());
  const visibleIds = useRef<ReadonlySet<string>>(new Set());
  const reportVisible = useCallback((ids: ReadonlySet<string>) => {
    visibleIds.current = ids;
  }, []);
  const [compact, setCompactMode] = useState(false);
  // The new-session view keeps its layout: the rail opens on request once a draft exists.
  const [wideRail, setWideRail] = useState(context.sessionId !== undefined);
  const [overlayRail, setOverlayRail] = useState(false);
  const setCompact = useCallback((next: boolean) => {
    setCompactMode(next);
    setOverlayRail(false);
  }, []);
  const setRailOpen = compact ? setOverlayRail : setWideRail;
  const railOpen = compact ? overlayRail : wideRail;
  const toggleDetails = () => {
    if (context.toolsWaiting) return;
    if (context.sessionId) setRailOpen(!railOpen);
    else
      void context
        .prepare?.()
        .then((session) => {
          if (session) setRailOpen(true);
        })
        .catch((error: unknown) => {
          console.error('[tools] cannot prepare session details', error);
        });
  };
  const update = (next: string[]) => {
    open.current = next;
    setIds(next);
  };
  const guards = useRef(new Map<string, (proceed: () => void) => void>());
  const guardClose = useCallback((id: string, guard: (proceed: () => void) => void) => {
    guards.current.set(id, guard);
    return () => {
      guards.current.delete(id);
    };
  }, []);
  const closePanel = useCallback((id: string) => {
    const proceed = () => {
      if (!open.current.includes(id)) return;
      const closingTab = document.getElementById('workspace-tab-' + id);
      const neighbors = Array.from(
        closingTab?.parentElement?.querySelectorAll<HTMLElement>('[role="tab"]') ?? [],
      );
      const index = neighbors.findIndex((tab) => tab === closingTab);
      const nextId = (neighbors[index + 1] ?? neighbors[index - 1])?.id;
      update(open.current.filter((p) => p !== id));
      if (!open.current.length) setToolsOpen(false);
      const source = origins.current.get(id)?.deref();
      origins.current.delete(id);
      requestAnimationFrame(() => {
        const adjacent =
          (nextId ? document.getElementById(nextId) : null) ??
          document.querySelector<HTMLElement>(
            '.tool-tile-slot:not([hidden]) .workspace-tabs [aria-selected="true"]',
          );
        const fallback = document.querySelector<HTMLElement>('[data-testid="tool-panel"]');
        const target =
          adjacent ?? (source?.isConnected && source.getClientRects().length ? source : fallback);
        (target ?? document.querySelector<HTMLElement>('.composer-editor'))?.focus();
      });
    };
    const guard = guards.current.get(id);
    if (guard) guard(proceed);
    else proceed();
  }, []);
  // Within the new-session view the draft opens or goes: its own tools, none before it.
  useLayoutEffect(() => {
    if (owner.current === context.sessionId) return;
    owner.current = context.sessionId;
    const next = restoreOpenIds(context.sessionId);
    open.current = next;
    setIds(next);
  }, [context.sessionId]);
  useEffect(() => {
    if (!context.sessionId) return;
    try {
      const persistent = ids.filter((id) => id !== 'side-chat');
      if (persistent.length)
        sessionStorage.setItem(storageKey(context.sessionId), JSON.stringify(persistent));
      else sessionStorage.removeItem(storageKey(context.sessionId));
      sessionStorage.removeItem('piarc.terminal.open');
      sessionStorage.setItem('piarc.tools.visible.' + context.sessionId, String(toolsOpen));
    } catch {
      // Storage is a convenience; the window still owns its open tools.
    }
  }, [context.sessionId, ids, toolsOpen]);
  useLayoutEffect(
    () =>
      onPanelRequest((request) => {
        if (!context.sessionId) return;
        const spec = registered.find((p) => p.id === request.id);
        if (!spec) return;
        if (spec.area === 'rail') {
          setRailOpen(true);
          return;
        }
        const already = open.current.includes(spec.id);
        if (request.action === 'toggle' && already && visibleIds.current.has(spec.id)) {
          closePanel(spec.id);
          return;
        }
        setToolsOpen(true);
        if (request.opener) origins.current.set(spec.id, request.opener);
        if (spec.id === 'terminal') requestTerminalFocus(context.sessionId, !already);
        if (!already) update([...open.current, spec.id]);
      }),
    [context.sessionId, registered, closePanel, setRailOpen],
  );
  return (
    <PresentationContext.Provider
      value={{
        toolsOpen,
        setToolsOpen,
        reportVisible,
        toggleDetails,
        railOpen: compact ? overlayRail : wideRail,
        setRailOpen,
        setCompact,
        openIds: ids,
        closePanel,
        guardClose,
      }}
    >
      {children}
    </PresentationContext.Provider>
  );
}

/** The tools asked for on the new-session view while its draft session opens (ADR-0099). */
function preparingTools(context: PanelContext, all: readonly PanelSpec[]): readonly string[] {
  if (context.sessionId) return [];
  return (context.openingTools ?? []).filter((id) =>
    all.some((p) => p.id === id && p.area === 'tool'),
  );
}

/** A tool's tile while the new-session view's draft session opens. */
function PreparingTool() {
  const t = useT();
  return (
    <div className="tool-empty" role="status" data-testid="tool-preparing">
      <SpinnerGlyph />
      <p>{t('tools.preparing')}</p>
    </div>
  );
}

export function SessionTileWorkspace({ context, children }: PanelProps) {
  const t = useT();
  const { openIds, closePanel, setCompact, toolsOpen, setToolsOpen, reportVisible } =
    usePanelPresentation();
  const all = usePanels();
  const specs = panelsFor(all, 'tool', context);
  const preparing = preparingTools(context, all);
  const visible =
    preparing.length > 0 ? preparing : openIds.filter((id) => specs.some((p) => p.id === id));
  const primary = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const node = primary.current;
    if (!node) return;
    let compact: boolean | undefined;
    const measure = () => {
      if (!node.clientWidth) return;
      const next = node.clientWidth < 660;
      if (next !== compact) {
        compact = next;
        setCompact(next);
      }
    };
    measure();
    const resize = new ResizeObserver(measure);
    resize.observe(node);
    return () => {
      resize.disconnect();
    };
  }, [setCompact]);
  const specFor = (id: string) => specs.find((p) => p.id === id);
  const titleOf = (id: string) => (all.find((p) => p.id === id) ?? specFor(id))?.title;
  return (
    <ToolTiles
      sessionId={context.sessionId}
      openIds={visible}
      panelOpen={toolsOpen || preparing.length > 0}
      reportVisible={reportVisible}
      chooser={(inMenu) => <ToolChoices context={context} inMenu={inMenu} />}
      onHide={() => {
        setToolsOpen(false);
      }}
      titleOf={(id) => t(titleOf(id) ?? 'tiles.chat')}
      onClose={(id) => {
        if (preparing.includes(id)) context.cancelTool?.(id);
        else closePanel(id);
      }}
      renderPanel={(id) =>
        preparing.includes(id) ? (
          <PreparingTool />
        ) : (
          specFor(id)?.render(
            id === 'side-chat'
              ? {
                  ...context,
                  sideChat: {
                    close: () => {
                      closePanel(id);
                    },
                  },
                }
              : context,
          )
        )
      }
    >
      <div className="workspace-primary-frame" ref={primary}>
        {children}
      </div>
    </ToolTiles>
  );
}

export function SessionTools({ context }: { context: PanelContext }) {
  const t = useT();
  const { toolsOpen, setToolsOpen, railOpen, toggleDetails } = usePanelPresentation();
  const marked = usePreviewDot(context.sessionId);
  if (!context.sessionId && !context.openTool && !context.toolsWaiting) return null;
  return (
    <div className="session-tools" role="group" aria-label={t('panels.tools')}>
      <IconButton
        label={t('tiles.details')}
        data-testid="tool-rail"
        aria-pressed={railOpen}
        aria-controls={railOpen ? 'session-rail' : undefined}
        aria-disabled={context.toolsWaiting}
        data-tooltip={context.toolsWaiting ? t('tools.worktreeWaits') : t('tiles.details')}
        onClick={toggleDetails}
      >
        <LayoutListIcon />
      </IconButton>
      <IconButton
        label={t('tiles.panel')}
        data-testid="tool-panel"
        aria-expanded={toolsOpen}
        aria-controls="session-tool-workspace"
        data-attention={marked || undefined}
        onClick={() => {
          setToolsOpen(!toolsOpen);
        }}
      >
        <RailIcon />
        {marked && <span className="tool-dot" data-testid="tool-preview-dot" aria-hidden="true" />}
      </IconButton>
    </div>
  );
}

function ToolChoices({ context, inMenu }: { context: PanelContext; inMenu: boolean }) {
  const t = useT();
  const menu = useMenu();
  const { openIds } = usePanelPresentation();
  const { preferences, keyPlatform } = useApp();
  const bindings = effectiveBindings(preferences.keybindings);
  const items: MenuItem[] = [];
  const choices = [
    ['files', 'tiles.files', <FolderIcon />, bindings['files.toggle']],
    ['changes', 'panel.changes', <GitBranchIcon />, bindings['changes.toggle']],
    ['preview', 'tiles.preview', <GlobeIcon />, bindings['preview.toggle']],
    ['terminal', 'panel.terminal', <TerminalIcon />, bindings['terminal.toggle']],
    ['side-chat', 'sideChat.title', <SideChatIcon />, bindings['session.sideChat']],
    ['background-tasks', 'panel.backgroundTasks', <TasksIcon />, ''],
    ...(context.plan ? [['plan', 'panel.plan', <ChangesIcon />, ''] as const] : []),
  ] as const;
  for (const [id, label, icon, keys] of choices) {
    items.push({
      id,
      label: t(label),
      icon,
      testId: 'tool-' + id,
      selected: openIds.includes(id),
      disabled: context.toolsWaiting === true,
      ...(context.toolsWaiting ? { tooltip: t('tools.worktreeWaits') } : {}),
      ...(keys
        ? { shortcut: <Keycaps binding={keys} platform={keyPlatform} variant="shortcut" /> }
        : {}),
      run: () => {
        if (context.toolsWaiting) return;
        if (context.sessionId) showPanel(id);
        else context.openTool?.(id);
      },
    });
  }
  if (inMenu)
    return (
      <>
        <IconButton
          data-testid="tool-add"
          size="xs"
          label={t('tiles.add')}
          aria-haspopup="menu"
          aria-expanded={!!menu.open}
          onClick={(event) => {
            menu.openBelowEnd(event.currentTarget);
          }}
        >
          <PlusIcon />
        </IconButton>
        {menu.open && (
          <MenuPopup at={menu.open} items={items} label={t('panels.tools')} onClose={menu.close} />
        )}
      </>
    );
  return (
    <div className="tool-choices" aria-label={t('panels.tools')} role="group">
      {items.map((item) => (
        <button
          key={item.id}
          type="button"
          data-testid={item.testId}
          aria-pressed={item.selected}
          aria-disabled={item.disabled}
          data-tooltip={item.tooltip}
          onClick={item.run}
        >
          {item.icon}
          <span>{item.label}</span>
          {item.shortcut}
        </button>
      ))}
    </div>
  );
}
