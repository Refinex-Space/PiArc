// A split describes geometry, not React ownership. Every tool stays keyed by session and id.
import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type PointerEvent,
  type ReactNode,
} from 'react';
import { useT } from '../app/app-context.js';
import { useOverlayRect } from '../app/overlays.js';
import { IconButton } from '../app/IconButton.js';
import { isImeComposing } from '../composer/ime-guard.js';
import { CloseIcon, PopoutIcon, GripIcon, ChevronDownIcon } from './icons.js';
import { ChoiceButton, MenuPopup, useMenu } from './Menu.js';
import { onPanelRequest } from './registry.js';
import { ToolHeaderProvider, ToolHeaderTarget } from './ToolHeaderSlot.js';
import { PanelLayoutPicker, type PlacementChoice } from './PanelLayoutPicker.js';
import { PopoutSurface, ToolWindowPin } from './PopoutSurface.js';
import {
  CONVERSATION,
  visibleTree,
  activateTool,
  arrangeTiles,
  groupTabs,
  WORKBENCH,
  dropEdge,
  moveTile,
  readTileLayout,
  resizeTiles,
  tileGeometry,
  withOpenTools,
  type Boundary,
  type Edge,
  type Rect,
  type TileLayout,
} from './tool-layout.js';

interface ToolTilesProps {
  readonly sessionId: string | undefined;
  readonly openIds: readonly string[];
  readonly panelOpen: boolean;
  readonly chooser: (inMenu: boolean) => ReactNode;
  readonly reportVisible: (ids: ReadonlySet<string>) => void;
  readonly onHide: () => void;
  readonly renderPanel: (id: string) => ReactNode;
  readonly titleOf: (id: string) => string;
  readonly onClose: (id: string) => void;
  readonly children: ReactNode;
}

const EDGES = ['left', 'right', 'above', 'below', 'center'] as const;
const storageKey = (scope: string) => `piarc.tool-layout.1.${scope}`;
function restore(scope: string): TileLayout {
  try {
    return readTileLayout(window.sessionStorage.getItem(storageKey(scope)));
  } catch {
    return {};
  }
}
interface Presentation {
  readonly scope: string;
  readonly ids: readonly string[];
  readonly layout: TileLayout;
  readonly detached: readonly string[];
  readonly focused: string | undefined;
  readonly maximized: string | undefined;
}
function initial(scope: string, ids: readonly string[], layout: TileLayout): Presentation {
  return {
    scope,
    ids,
    layout: withOpenTools(layout, ids),
    detached: [],
    focused: ids.at(-1),
    maximized: undefined,
  };
}
function sync(current: Presentation, ids: readonly string[]): Presentation {
  if (ids.length === current.ids.length && ids.every((id, i) => id === current.ids[i]))
    return current;
  const added = ids.filter((id) => !current.ids.includes(id)).at(-1);
  const focused =
    added ??
    (current.focused === '' || (current.focused && ids.includes(current.focused))
      ? current.focused
      : ids.at(-1));
  const layout = current.ids.some((id) => !ids.includes(id))
    ? { tree: visibleTree(current.layout.tree, new Set([CONVERSATION, ...ids])) }
    : current.layout;
  return {
    ...current,
    ids,
    layout: added ? activateTool(withOpenTools(layout, ids, current.focused), added) : layout,
    focused,
    detached: current.detached.filter((id) => ids.includes(id)),
    maximized:
      !added && current.maximized && ids.includes(current.maximized)
        ? current.maximized
        : undefined,
  };
}
function boundsStyle({ x, y, width, height }: Rect, inset = 0): CSSProperties {
  return { left: x, top: y + inset, width, height: Math.max(0, height - inset) };
}

function Divider({ boundary, adjust }: { boundary: Boundary; adjust: (value: number) => void }) {
  const t = useT();
  const drag = useRef<{ pointer: number; origin: number; value: number } | undefined>(undefined);
  const coord = (event: PointerEvent) => (boundary.axis === 'x' ? event.clientX : event.clientY);
  return (
    <div
      role="separator"
      className="tile-divider"
      data-axis={boundary.axis}
      tabIndex={0}
      data-testid={`tile-divider-${boundary.name}`}
      aria-orientation={boundary.axis === 'x' ? 'vertical' : 'horizontal'}
      aria-label={t('tiles.resize')}
      aria-valuemin={Math.round(boundary.min)}
      aria-valuemax={Math.round(boundary.max)}
      aria-valuenow={Math.round(boundary.value)}
      style={boundsStyle(boundary.rect)}
      onDoubleClick={() => {
        adjust(boundary.extent / 2);
      }}
      onPointerDown={(event) => {
        if (event.button !== 0) return;
        event.preventDefault();
        event.currentTarget.focus({ preventScroll: true });
        event.currentTarget.setPointerCapture(event.pointerId);
        drag.current = { pointer: event.pointerId, origin: coord(event), value: boundary.value };
      }}
      onPointerMove={(event) => {
        const start = drag.current;
        if (start?.pointer === event.pointerId) adjust(start.value + coord(event) - start.origin);
      }}
      onLostPointerCapture={() => {
        drag.current = undefined;
      }}
      onKeyDown={(event) => {
        if (isImeComposing(event.nativeEvent)) return;
        const dec = boundary.axis === 'x' ? 'ArrowLeft' : 'ArrowUp';
        const inc = boundary.axis === 'x' ? 'ArrowRight' : 'ArrowDown';
        let value: number;
        switch (event.key) {
          case dec:
            value = boundary.value - 16;
            break;
          case inc:
            value = boundary.value + 16;
            break;
          case 'Home':
            value = boundary.min;
            break;
          case 'End':
            value = boundary.max;
            break;
          default:
            return;
        }
        event.preventDefault();
        event.stopPropagation();
        adjust(value);
      }}
    />
  );
}
interface Target {
  readonly id: string;
  readonly edge: Edge;
}
function placed(state: Presentation, id: string, choice: PlacementChoice): Presentation {
  const tree = state.layout.tree;
  if (!tree) return state;
  if (choice === 'fill')
    return { ...state, focused: id, maximized: state.maximized === id ? undefined : id };
  return {
    ...state,
    focused: id,
    maximized: undefined,
    layout: {
      tree:
        choice === 'columns' || choice === 'rows' || choice === 'grid'
          ? arrangeTiles(tree, choice)
          : moveTile(tree, id, WORKBENCH, choice),
    },
  };
}
interface Drag {
  readonly source: string;
  readonly pointer: number;
  readonly x: number;
  readonly y: number;
  active: boolean;
  target?: Target | undefined;
}

export function ToolTiles({
  sessionId,
  openIds,
  renderPanel,
  panelOpen,
  chooser,
  reportVisible,
  onHide,
  titleOf,
  onClose,
  children,
}: ToolTilesProps) {
  const scope = sessionId ?? '';
  const remembered = useRef(new Map<string, TileLayout>());
  const [state, setState] = useState(() => initial(scope, openIds, restore(scope)));
  const current =
    state.scope === scope
      ? sync(state, openIds)
      : initial(scope, openIds, remembered.current.get(scope) ?? restore(scope));
  useLayoutEffect(
    () =>
      onPanelRequest((request) => {
        const target = request.id === 'conversation' ? '' : request.id;
        setState((old) =>
          target !== '' && !old.ids.includes(target)
            ? old
            : {
                ...old,
                layout: activateTool(old.layout, target),
                focused: target,
                maximized: target === old.maximized ? old.maximized : undefined,
              },
        );
      }),
    [],
  );
  if (current !== state) setState(current);
  useLayoutEffect(() => {
    remembered.current.set(scope, current.layout);
    if (!current.layout.tree) return;
    try {
      window.sessionStorage.setItem(storageKey(scope), JSON.stringify(current.layout));
    } catch {
      /* Retain the in-memory layout when the window cannot persist presentation state. */
    }
  }, [scope, current.layout]);
  const t = useT();
  const root = useRef<HTMLDivElement>(null);
  const [measured, setMeasured] = useState(false);
  const [size, setSize] = useState(() => ({
    width: window.innerWidth,
    height: window.innerHeight,
  }));
  useLayoutEffect(() => {
    const host = root.current;
    if (!host) return;
    const measure = () => {
      const width = host.clientWidth,
        height = host.clientHeight;
      if (width && height)
        setSize((old) => (old.width === width && old.height === height ? old : { width, height }));
    };
    measure();
    setMeasured(true);
    const observer = new ResizeObserver(measure);
    observer.observe(host);
    return () => {
      observer.disconnect();
    };
  }, []);
  const content = useMemo(
    () => new Map(openIds.map((id) => [id, renderPanel(id)])),
    [openIds, renderPanel],
  );
  const docked = useMemo(
    () => openIds.filter((id) => !current.detached.includes(id)),
    [openIds, current.detached],
  );
  const picker = '@picker';
  const chooseFirst = panelOpen && !docked.length;
  const shownIds = chooseFirst ? [picker] : panelOpen ? docked : [];
  const geo = tileGeometry(
    chooseFirst ? withOpenTools({}, [picker]) : current.layout,
    shownIds,
    size.width,
    size.height,
    current.focused,
    current.maximized,
  );
  useLayoutEffect(() => {
    reportVisible(new Set([...geo.panes.keys(), ...current.detached]));
  });
  const pickerRect = geo.panes.get(picker);
  const miniNav = geo.single && shownIds.length > 0 && !current.maximized;
  const select = (id: string) => {
    setState((old) => ({ ...old, focused: id, layout: activateTool(old.layout, id) }));
  };
  const focusTab = (id: string) =>
    requestAnimationFrame(() =>
      root.current
        ?.querySelector<HTMLElement>('[data-testid="workspace-tab-' + CSS.escape(id) + '"]')
        ?.focus({ preventScroll: true }),
    );
  const menuItems = shownIds.map((id) => ({
    id,
    label: id === picker ? t('tiles.panel') : titleOf(id),
    selected: geo.panes.has(id),
    run: () => {
      select(id);
    },
  }));
  const focusGrip = (id: string) =>
    requestAnimationFrame(() => {
      root.current
        ?.querySelector<HTMLElement>(`[data-testid="tile-move-${CSS.escape(id)}"]`)
        ?.focus({ preventScroll: true });
    });
  const move = (from: string, target: Target) => {
    setState((s) =>
      s.layout.tree
        ? {
            ...s,
            layout: { ...s.layout, tree: moveTile(s.layout.tree, from, target.id, target.edge) },
            focused: from,
          }
        : s,
    );
    focusGrip(from);
  };
  const drag = useRef<Drag | undefined>(undefined);
  const keySource = useRef<string | undefined>(undefined);
  const [drop, setDrop] = useState<Target>();
  const [dragging, setDragging] = useState(false);
  const [placement, setPlacement] = useState<{ id: string; choice: PlacementChoice }>();
  useOverlayRect(root, dragging || !!placement);
  const preview =
    placement && panelOpen ? placed(current, placement.id, placement.choice) : undefined;
  const nextGeometry = preview
    ? tileGeometry(
        preview.layout,
        docked,
        size.width,
        size.height,
        preview.focused,
        preview.maximized,
      )
    : undefined;
  const previews: Rect[] = [];
  if (placement && nextGeometry) {
    if (
      placement.choice === 'grid' ||
      placement.choice === 'columns' ||
      placement.choice === 'rows'
    ) {
      if (nextGeometry.main) previews.push(nextGeometry.main);
      previews.push(...nextGeometry.panes.values());
    } else {
      const rect = nextGeometry.panes.get(placement.id);
      if (rect) previews.push(rect);
    }
  }
  const groupCount = 1 + new Set(docked.map((id) => groupTabs(current.layout.tree, id)[0])).size;
  const suppressClick = useRef(false);
  const cancelDrag = () => {
    setDragging(false);
    drag.current = undefined;
    keySource.current = undefined;
    setDrop(undefined);
  };
  useEffect(() => {
    const escape = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && (drag.current || keySource.current) && !isImeComposing(event)) {
        event.preventDefault();
        event.stopPropagation();
        cancelDrag();
      }
    };
    window.addEventListener('keydown', escape, true);
    window.addEventListener('blur', cancelDrag);
    return () => {
      window.removeEventListener('keydown', escape, true);
      window.removeEventListener('blur', cancelDrag);
    };
  }, []);
  const pointTarget = (event: PointerEvent, source: string): Target | undefined => {
    const box = root.current?.getBoundingClientRect();
    if (!box) return;
    const x = event.clientX - box.left,
      y = event.clientY - box.top;
    if (
      x >= 0 &&
      x <= size.width &&
      y >= size.height - Math.min(48, size.height / 8) &&
      y <= size.height
    )
      return { id: WORKBENCH, edge: 'below' };
    for (const [id, rect] of geo.panes) {
      if (x >= rect.x && x <= rect.x + rect.width && y >= rect.y && y <= rect.y + rect.height) {
        const to =
          id === source
            ? groupTabs(current.layout.tree, id).find(
                (tab) => tab !== source && docked.includes(tab),
              )
            : id;
        if (to) return { id: to, edge: dropEdge(rect, x, y) };
      }
    }
    return;
  };
  const start = (event: PointerEvent<HTMLElement>, id: string) => {
    suppressClick.current = false;
    if (event.button !== 0 || geo.compact || current.maximized || current.detached.includes(id))
      return;
    const button =
      event.target instanceof Element
        ? event.target.closest<HTMLElement>(
            'button, input, select, textarea, [role="tab"], [role="menuitem"], [contenteditable="true"]',
          )
        : null;
    if (button && !button.hasAttribute('data-tile-grip') && button.getAttribute('role') !== 'tab')
      return;
    drag.current = {
      source: id,
      pointer: event.pointerId,
      x: event.clientX,
      y: event.clientY,
      active: false,
    };
    // Capture on the original target so a short click still reaches the handle button.
    (button ?? event.currentTarget).setPointerCapture(event.pointerId);
  };
  const update = (event: PointerEvent<HTMLElement>) => {
    const action = drag.current;
    if (action?.pointer !== event.pointerId || event.buttons === 0) return;
    if (!action.active && Math.hypot(event.clientX - action.x, event.clientY - action.y) < 16)
      return;
    if (!action.active) {
      action.active = true;
      setDragging(true);
      event.currentTarget.setPointerCapture(event.pointerId);
      suppressClick.current = true;
    }
    action.target = pointTarget(event, action.source);
    const next = action.target;
    setDrop((old) => (old?.id === next?.id && old?.edge === next?.edge ? old : next));
  };
  const finish = (event: PointerEvent) => {
    const action = drag.current;
    if (action?.pointer !== event.pointerId) return;
    if (action.active) {
      const outside =
        event.clientX < -16 ||
        event.clientX > window.innerWidth + 16 ||
        event.clientY < -16 ||
        event.clientY > window.innerHeight + 16;
      if (outside) {
        setState((s) => ({
          ...s,
          detached: [...new Set([...s.detached, action.source])],
          maximized: undefined,
        }));
      } else {
        const to = pointTarget(event, action.source);
        if (to) move(action.source, to);
      }
    }
    cancelDrag();
  };
  const previewKey = (id: string, event: React.KeyboardEvent<HTMLButtonElement>) => {
    if (isImeComposing(event.nativeEvent)) return;
    if (event.key === 'Enter' && keySource.current === id && drop) {
      event.preventDefault();
      move(id, drop);
      cancelDrag();
      return;
    }
    const edges: Record<string, Edge> = {
      ArrowLeft: 'left',
      ArrowRight: 'right',
      ArrowUp: 'above',
      ArrowDown: 'below',
    };
    const edge = edges[event.key];
    const origin = geo.panes.get(id);
    if (!edge || !origin) return;
    const horizontal = edge === 'left' || edge === 'right';
    const sign = edge === 'left' || edge === 'above' ? -1 : 1;
    let best: string | undefined;
    let minimum = Infinity;
    for (const [other, r] of geo.panes) {
      if (id === other) continue;
      const dx = r.x + r.width / 2 - origin.x - origin.width / 2;
      const dy = r.y + r.height / 2 - origin.y - origin.height / 2;
      const forward = (horizontal ? dx : dy) * sign;
      const distance = Math.hypot(dx, dy) + (forward <= 0 ? size.width + size.height : 0);
      if (distance < minimum) {
        best = other;
        minimum = distance;
      }
    }
    if (best === undefined) return;
    event.preventDefault();
    event.stopPropagation();
    keySource.current = id;
    setDrop({ id: best, edge });
  };
  const dropRect =
    drop?.id === WORKBENCH
      ? { x: 0, y: 0, ...size }
      : drop &&
        [...geo.panes].find(([id]) => groupTabs(current.layout.tree, id).includes(drop.id))?.[1];
  const selectMenu = (includeMain: boolean) => (
    <ChoiceButton
      label={t('tiles.switch')}
      valueLabel={
        geo.main && !geo.panes.size
          ? t('tiles.chat')
          : chooseFirst
            ? t('tiles.panel')
            : titleOf(geo.active ?? docked[0] ?? '')
      }
      testId="tile-switch"
      items={
        includeMain
          ? [
              {
                id: 'conversation',
                label: t('tiles.chat'),
                selected: geo.panes.size === 0,
                run: () => {
                  setState((s) => ({ ...s, focused: '' }));
                },
              },
              ...menuItems,
            ]
          : menuItems
      }
      above={false}
    >
      {geo.main && !geo.panes.size
        ? t('tiles.chat')
        : chooseFirst
          ? t('tiles.panel')
          : titleOf(geo.active ?? docked[0] ?? '')}
      <ChevronDownIcon />
    </ChoiceButton>
  );
  return (
    <div
      ref={root}
      id="session-tool-workspace"
      className="tool-tiles"
      data-testid="tool-tiles"
      data-has-tools={[...geo.panes.values()].some(
        (rect) => rect.y === 0 && rect.x + rect.width === size.width,
      )}
      data-compact={geo.compact}
      data-mini-nav={miniNav}
      onPointerMove={update}
      onPointerUp={finish}
      onPointerCancel={cancelDrag}
    >
      {miniNav && (
        <nav className="tile-mini-nav" aria-label={t('tiles.switch')}>
          {selectMenu(true)}
        </nav>
      )}
      <div
        className="tile-primary"
        data-testid="tile-primary"
        hidden={!geo.main}
        style={geo.main ? boundsStyle(geo.main, miniNav ? 32 : 0) : undefined}
      >
        {children}
      </div>
      {pickerRect && (
        <aside
          className="tool-tile-slot tool-chooser-pane"
          data-testid="tool-chooser"
          aria-label={t('tiles.panel')}
          style={boundsStyle(pickerRect, miniNav ? 32 : 0)}
        >
          <header className="tool-tile-header">
            <h2 className="tool-tile-title">{t('tiles.panel')}</h2>
            <IconButton size="xs" label={t('panels.close')} onClick={onHide}>
              <CloseIcon />
            </IconButton>
          </header>
          {chooser(false)}
        </aside>
      )}
      {measured &&
        openIds.map((id) => {
          const rect = geo.panes.get(id);
          const detached = current.detached.includes(id);
          const expanded = current.maximized === id;
          const customHeader = ['terminal', 'side-chat', 'files', 'changes', 'preview'].includes(
            id,
          );
          const tabs = groupTabs(current.layout.tree, id).filter((tab) => docked.includes(tab));
          const showPicker =
            geo.compact && !geo.single && !detached && !expanded && docked.length > 1;
          const dock = () => {
            setState((s) =>
              s.detached.includes(id)
                ? {
                    ...s,
                    detached: s.detached.filter((entry) => entry !== id),
                    focused: id,
                    layout: activateTool(s.layout, id),
                  }
                : s,
            );
          };
          return (
            <div
              className="tool-tile-slot"
              key={scope + '\u0000' + id}
              hidden={!rect}
              style={rect ? boundsStyle(rect, miniNav ? 32 : 0) : undefined}
              data-compact-caption={rect !== undefined && rect.width < 380}
              onFocusCapture={() => {
                if (rect && current.focused !== id) select(id);
              }}
              onPointerDownCapture={() => {
                if (rect && current.focused !== id) select(id);
              }}
              data-window-top={!miniNav && rect?.y === 0}
              data-top-left={!miniNav && rect?.x === 0 && rect.y === 0}
              data-overlay-edge={!miniNav && rect?.y === 0 && rect.x + rect.width === size.width}
            >
              <PopoutSurface
                sessionId={scope}
                panelId={id}
                title={titleOf(id)}
                detached={detached}
                onDock={dock}
              >
                <ToolHeaderProvider visible={detached || rect !== undefined}>
                  <section
                    className="tool-tile"
                    data-testid={`tile-${id}`}
                    aria-label={t('tiles.paneLabel', { title: titleOf(id) })}
                    data-tile-id={id}
                    data-maximized={expanded}
                    data-detached={detached}
                  >
                    {detached && <h1 className="visually-hidden">{titleOf(id)}</h1>}
                    <header
                      className="tool-tile-header"
                      data-testid={`tile-header-${id}`}
                      onPointerDown={(event) => {
                        start(event, id);
                      }}
                    >
                      {rect && !detached && (
                        <>
                          <div
                            role="tablist"
                            aria-label={t('panels.tools')}
                            className="workspace-tabs"
                          >
                            {tabs.map((tab) => (
                              <button
                                key={tab}
                                type="button"
                                role="tab"
                                tabIndex={tab === id ? 0 : -1}
                                aria-selected={tab === id}
                                aria-controls={'workspace-body-' + tab}
                                id={'workspace-tab-' + tab}
                                data-testid={'workspace-tab-' + tab}
                                data-tooltip={titleOf(tab)}
                                onPointerDown={(event) => {
                                  event.stopPropagation();
                                  start(event, tab);
                                }}
                                onClick={(event) => {
                                  if (suppressClick.current && event.detail > 0) return;
                                  select(tab);
                                  focusTab(tab);
                                }}
                                onKeyDown={(event) => {
                                  if (isImeComposing(event.nativeEvent)) return;
                                  const index = tabs.indexOf(tab);
                                  const next =
                                    event.key === 'ArrowLeft'
                                      ? tabs.at(index - 1)
                                      : event.key === 'ArrowRight'
                                        ? tabs[(index + 1) % tabs.length]
                                        : event.key === 'Home'
                                          ? tabs[0]
                                          : event.key === 'End'
                                            ? tabs.at(-1)
                                            : undefined;
                                  if (!next) return;
                                  event.preventDefault();
                                  event.stopPropagation();
                                  select(next);
                                  focusTab(next);
                                }}
                              >
                                {titleOf(tab)}
                              </button>
                            ))}
                          </div>
                          {chooser(true)}
                        </>
                      )}
                      {!detached && (
                        <MoveButton
                          id={id}
                          ids={docked}
                          siblings={tabs}
                          titleOf={titleOf}
                          suppressed={suppressClick}
                          onMove={(to) => {
                            move(id, to);
                          }}
                          onPreview={(event) => {
                            previewKey(id, event);
                          }}
                          onCancelPreview={() => {
                            // A pointer press on a tab moves focus away from the previous grip.
                            // Only a keyboard preview belongs to that grip's focus.
                            if (keySource.current) cancelDrag();
                          }}
                          disabled={expanded || docked.length < 2}
                        />
                      )}
                      {showPicker && selectMenu(false)}
                      {detached &&
                        (customHeader ? (
                          <ToolHeaderTarget />
                        ) : (
                          <h2 className="tool-tile-title">{titleOf(id)}</h2>
                        ))}
                      <div className="tool-tile-actions" data-popout-actions>
                        <ToolWindowPin />
                        {detached ? (
                          <IconButton
                            data-testid={`tile-popout-${id}`}
                            label={t('tiles.dock')}
                            onClick={dock}
                          >
                            <PopoutIcon />
                          </IconButton>
                        ) : (
                          rect && (
                            <PanelLayoutPicker
                              id={id}
                              groupCount={groupCount}
                              expanded={expanded}
                              onPreview={(choice) => { setPlacement((previous) =>
                                  choice
                                    ? { id, choice }
                                    : previous?.id === id
                                      ? undefined
                                      : previous,
                                ); }
                              }
                              onApply={(choice) => {
                                setState((old) => placed(old, id, choice));
                              }}
                              onPopout={
                                sessionId
                                  ? () => { setState((old) => ({
                                        ...old,
                                        detached: [...old.detached, id],
                                        maximized: undefined,
                                      })); }
                                  : undefined
                              }
                            />
                          )
                        )}
                        <IconButton
                          data-testid={`tile-close-${id}`}
                          label={t('panels.close')}
                          onClick={() => {
                            onClose(id);
                          }}
                        >
                          <CloseIcon />
                        </IconButton>
                      </div>
                    </header>
                    {customHeader && !detached && (
                      <div className="tool-context-header">
                        <ToolHeaderTarget />
                      </div>
                    )}
                    <div
                      role={detached ? undefined : 'tabpanel'}
                      aria-label={titleOf(id)}
                      id={'workspace-body-' + id}
                      className="tool-tile-body"
                      data-testid={`tile-body-${id}`}
                    >
                      {content.get(id)}
                    </div>
                  </section>
                </ToolHeaderProvider>
              </PopoutSurface>
            </div>
          );
        })}
      {geo.boundaries.length > 0 && (
        <div role="region" aria-label={t('tiles.resize')}>
          {geo.boundaries.map((b) => (
            <Divider
              key={b.key}
              boundary={b}
              adjust={(position) => {
                setState((s) => ({ ...s, layout: resizeTiles(s.layout, b, position) }));
              }}
            />
          ))}
        </div>
      )}
      {keySource.current && drop && (
        <div className="visually-hidden" role="status">
          {t(`tiles.${drop.edge}`, { panel: titleOf(drop.id) })}
        </div>
      )}
      {previews.map((rect, index) => (
        <div
          key={index}
          className="tile-drop-zone"
          data-testid="placement-preview"
          aria-hidden="true"
          style={boundsStyle(rect)}
        >
          <div />
        </div>
      ))}
      {drop && dropRect && (
        <div
          className="tile-drop-zone"
          data-testid="tile-drop-zone"
          data-edge={drop.edge}
          style={boundsStyle(dropRect)}
          aria-hidden="true"
        >
          <div />
        </div>
      )}
    </div>
  );
}

function MoveButton({
  id,
  ids,
  siblings,
  titleOf,
  suppressed,
  onPreview,
  onCancelPreview,
  onMove,
  disabled,
}: {
  readonly id: string;
  readonly ids: readonly string[];
  readonly siblings: readonly string[];
  readonly titleOf: (id: string) => string;
  readonly suppressed: { current: boolean };
  readonly onPreview: (event: React.KeyboardEvent<HTMLButtonElement>) => void;
  readonly onCancelPreview: () => void;
  readonly onMove: (target: Target) => void;
  readonly disabled: boolean;
}) {
  const menu = useMenu();
  const t = useT();
  return (
    <>
      <IconButton
        data-testid={`tile-move-${id}`}
        data-tile-grip=""
        aria-description={t('tiles.moveHint')}
        onKeyDown={onPreview}
        onBlur={onCancelPreview}
        label={t('tiles.move')}
        disabled={disabled}
        aria-expanded={menu.open !== null}
        aria-haspopup="menu"
        onClick={(event) => {
          if (suppressed.current && event.detail > 0) {
            suppressed.current = false;
            return;
          }
          const box = event.currentTarget.getBoundingClientRect();
          menu.openAt(box.left, box.bottom + 4);
        }}
      >
        <GripIcon />
      </IconButton>
      {menu.open && (
        <MenuPopup
          at={menu.open}
          onClose={menu.close}
          label={t('tiles.move')}
          items={[
            ...ids
              .filter((other) => id !== other)
              .flatMap((other) =>
                EDGES.filter((edge) => edge !== 'center' || !siblings.includes(other)).map(
                  (edge) => ({
                    id: `move-${other}-${edge}`,
                    label: t(`tiles.${edge}`, { panel: titleOf(other) }),
                    run: () => {
                      onMove({ id: other, edge });
                    },
                  }),
                ),
              ),
            {
              id: 'move-bottom',
              label: t('tiles.bottom'),
              run: () => {
                onMove({ id: WORKBENCH, edge: 'below' });
              },
            },
          ]}
        />
      )}
    </>
  );
}
