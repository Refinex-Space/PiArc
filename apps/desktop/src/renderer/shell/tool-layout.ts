// Split geometry is independent of React: a tool keeps its identity when a split moves or folds.
export type Axis = 'x' | 'y';
export type Edge = 'left' | 'right' | 'above' | 'below' | 'center';
export const CONVERSATION = '@conversation';
export const WORKBENCH = '@workbench';
interface Group {
  readonly tabs: readonly string[];
  readonly active: string;
}
export type Tree = string | Group | Split;
interface Split {
  readonly key: number;
  readonly axis: Axis;
  readonly ratio: number;
  readonly first: Tree;
  readonly second: Tree;
}
export interface TileLayout {
  readonly tree?: Tree | undefined;
}
export interface Rect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}
export interface Boundary {
  readonly name: string;
  readonly key: number;
  readonly axis: Axis;
  readonly rect: Rect;
  readonly origin: number;
  readonly extent: number;
  readonly value: number;
  readonly min: number;
  readonly max: number;
}

const MIN_WIDTH = 250;
const MIN_HEIGHT = 110;
const MAIN_MIN = 320;
const LINE = 1;

function isSplit(tree: Tree): tree is Split {
  return typeof tree !== 'string' && 'axis' in tree;
}
function highestKey(tree: Tree): number {
  return isSplit(tree) ? Math.max(tree.key, highestKey(tree.first), highestKey(tree.second)) : 0;
}
export function leafIds(tree: Tree | undefined): string[] {
  if (tree === undefined) return [];
  if (isSplit(tree)) return [...leafIds(tree.first), ...leafIds(tree.second)];
  return typeof tree === 'string' ? [tree] : [...tree.tabs];
}

export function groupTabs(tree: Tree | undefined, id: string): readonly string[] {
  if (tree === undefined) return [];
  if (isSplit(tree)) {
    const first = groupTabs(tree.first, id);
    return first.length ? first : groupTabs(tree.second, id);
  }
  if (typeof tree === 'string') return tree === id ? [id] : [];
  return tree.tabs.includes(id) ? tree.tabs : [];
}

export function visibleTree(tree: Tree | undefined, keep: ReadonlySet<string>): Tree | undefined {
  if (tree === undefined || typeof tree === 'string')
    return tree !== undefined && keep.has(tree) ? tree : undefined;
  if (!isSplit(tree)) {
    const tabs = tree.tabs.filter((id) => keep.has(id));
    if (tabs.length === tree.tabs.length) return tree;
    const last = tabs.at(-1);
    if (!last || tabs.length === 1) return last;
    const active = keep.has(tree.active)
      ? tree.active
      : (tree.tabs.slice(tree.tabs.indexOf(tree.active) + 1).find((id) => keep.has(id)) ?? last);
    return { tabs, active };
  }
  const first = visibleTree(tree.first, keep);
  const second = visibleTree(tree.second, keep);
  if (first === undefined) return second;
  if (second === undefined) return first;
  return first === tree.first && second === tree.second ? tree : { ...tree, first, second };
}
function replace(tree: Tree, id: string, map: (leaf: string | Group) => Tree): Tree {
  if (!isSplit(tree))
    return (typeof tree === 'string' ? tree === id : tree.tabs.includes(id)) ? map(tree) : tree;
  const first = replace(tree.first, id, map);
  const second = replace(tree.second, id, map);
  return first === tree.first && second === tree.second ? tree : { ...tree, first, second };
}
export function activateTool(layout: TileLayout, id: string): TileLayout {
  if (!layout.tree) return layout;
  const tree = replace(layout.tree, id, (leaf) =>
    typeof leaf === 'string' || leaf.active === id ? leaf : { ...leaf, active: id },
  );
  return tree === layout.tree ? layout : { tree };
}

function besideConversation(tree: Tree, ratio: number): Split {
  return { key: highestKey(tree) + 1, axis: 'x', ratio, first: CONVERSATION, second: tree };
}
function join(group: string | Group, id: string): Group {
  return { tabs: [...(typeof group === 'string' ? [group] : group.tabs), id], active: id };
}
export function withOpenTools(
  layout: TileLayout,
  ids: readonly string[],
  target?: string,
): TileLayout {
  const known = leafIds(layout.tree);
  const added = ids.filter((id) => !known.includes(id));
  if (!added.length) return layout;
  let tree = visibleTree(layout.tree, new Set([CONVERSATION, ...ids]));
  let anchor =
    target && ids.includes(target) && known.includes(target)
      ? target
      : known.find((id) => ids.includes(id));
  for (const id of added) {
    tree =
      tree && anchor
        ? replace(tree, anchor, (leaf) => join(leaf, id))
        : besideConversation(id, ['files', 'changes', 'preview'].includes(id) ? 0.4 : 2 / 3);
    anchor = id;
  }
  return { tree };
}

export function moveTile(tree: Tree, from: string, to: string, edge: Edge): Tree {
  const ids = new Set(leafIds(tree));
  if (from === to || !ids.has(from) || from === CONVERSATION || (to !== WORKBENCH && !ids.has(to)))
    return tree;
  if (
    edge === 'center' &&
    (to === WORKBENCH || to === CONVERSATION || groupTabs(tree, to).includes(from))
  )
    return tree;
  ids.delete(from);
  const rest = visibleTree(tree, ids);
  if (rest === undefined) return tree;
  const split = (other: Tree): Split => {
    const before = edge === 'left' || edge === 'above';
    return {
      key: highestKey(tree) + 1,
      axis: edge === 'left' || edge === 'right' ? 'x' : 'y',
      ratio: to === WORKBENCH ? (before ? 0.32 : 0.68) : 0.5,
      first: before ? from : other,
      second: before ? other : from,
    };
  };
  return to === WORKBENCH
    ? split(rest)
    : replace(rest, to, (leaf) => (edge === 'center' ? join(leaf, from) : split(leaf)));
}

export type Arrangement = 'columns' | 'rows' | 'grid';
/** Tile the conversation and the existing groups. A group's tabs and active tool travel together. */
export function arrangeTiles(tree: Tree, arrangement: Arrangement): Tree {
  const leaves: Tree[] = [];
  const collect = (node: Tree): void => {
    if (isSplit(node)) {
      collect(node.first);
      collect(node.second);
    } else leaves.push(node);
  };
  collect(tree);
  const main = leaves.indexOf(CONVERSATION);
  if (main > 0) {
    leaves.splice(main, 1);
    leaves.unshift(CONVERSATION);
  }
  let key = highestKey(tree) + 1;
  const build = (nodes: Tree[], axis: Axis): Tree => {
    const [first] = nodes;
    if (!first) throw new Error('Empty panel arrangement');
    if (nodes.length === 1) return first;
    const middle = Math.ceil(nodes.length / 2);
    return {
      key: key++,
      axis,
      ratio: middle / nodes.length,
      first: build(nodes.slice(0, middle), axis),
      second: build(nodes.slice(middle), axis),
    };
  };
  if (arrangement !== 'grid') return build(leaves, arrangement === 'rows' ? 'y' : 'x');
  // Keep the conversation full height in a three-pane grid. Columns share the width;
  // short columns come first and each column shares its own height evenly.
  const columnCount = Math.ceil(Math.sqrt(leaves.length)),
    columns: Tree[] = [];
  let start = 0;
  for (let i = 0; i < columnCount; i++) {
    const count = Math.floor((leaves.length - start) / (columnCount - i));
    columns.push(build(leaves.slice(start, start + count), 'y'));
    start += count;
  }
  return build(columns, 'x');
}

function reweight(tree: Tree, key: number, ratio: number): Tree {
  if (!isSplit(tree)) return tree;
  if (tree.key === key) return { ...tree, ratio };
  const first = reweight(tree.first, key, ratio);
  const second = reweight(tree.second, key, ratio);
  return first === tree.first && second === tree.second ? tree : { ...tree, first, second };
}
export function resizeTiles(layout: TileLayout, boundary: Boundary, position: number): TileLayout {
  const value = Math.max(boundary.min, Math.min(boundary.max, position));
  const ratio = value / Math.max(1, boundary.extent);
  return layout.tree ? { ...layout, tree: reweight(layout.tree, boundary.key, ratio) } : layout;
}

function minimum(tree: Tree, axis: Axis): number {
  if (!isSplit(tree))
    return axis === 'x' ? (tree === CONVERSATION ? MAIN_MIN : MIN_WIDTH) : MIN_HEIGHT;
  const a = minimum(tree.first, axis),
    b = minimum(tree.second, axis);
  return axis === tree.axis ? a + b + LINE : Math.max(a, b);
}

export function tileGeometry(
  layout: TileLayout,
  docked: readonly string[],
  width: number,
  height: number,
  focused: string | undefined,
  maximized?: string,
) {
  const full: Rect = { x: 0, y: 0, width, height };
  const panes = new Map<string, Rect>();
  const boundaries: Boundary[] = [];
  const tree = visibleTree(layout.tree, new Set([CONVERSATION, ...docked]));
  const compact = tree !== undefined && (width < minimum(tree, 'x') || height < minimum(tree, 'y'));
  const single = width < MAIN_MIN + MIN_WIDTH + LINE;
  const active = focused && docked.includes(focused) ? focused : docked.at(-1);
  let main: Rect | undefined = full;
  if (tree === undefined) return { main, panes, boundaries, compact, single, active };
  if (maximized && docked.includes(maximized)) {
    main = undefined;
    panes.set(maximized, full);
  } else if (single) {
    // An empty focus is the explicit "Conversation" selection in the compact pane switcher.
    if (active && focused !== '') {
      main = undefined;
      panes.set(active, full);
    }
  } else {
    const split = (
      rect: Rect,
      axis: Axis,
      ratio: number,
      minFirst: number,
      minSecond: number,
      key: Boundary['key'],
      name: string,
    ): [Rect, Rect] => {
      const horizontal = axis === 'x';
      const extent = (horizontal ? rect.width : rect.height) - LINE;
      const min = Math.min(extent, minFirst);
      const max = Math.max(min, extent - minSecond);
      const value = Math.round(Math.max(min, Math.min(max, extent * ratio)));
      const first = horizontal ? { ...rect, width: value } : { ...rect, height: value };
      const second = horizontal
        ? { ...rect, x: rect.x + value + LINE, width: extent - value }
        : { ...rect, y: rect.y + value + LINE, height: extent - value };
      const line = horizontal
        ? { ...rect, x: rect.x + value, width: LINE }
        : { ...rect, y: rect.y + value, height: LINE };
      boundaries.push({
        axis,
        key,
        name,
        rect: line,
        origin: horizontal ? rect.x : rect.y,
        extent,
        min,
        max,
        value,
      });
      return [first, second];
    };
    const place = (node: Tree, rect: Rect, path: string) => {
      if (!isSplit(node)) {
        if (node === CONVERSATION) main = rect;
        else panes.set(typeof node === 'string' ? node : node.active, rect);
        return;
      }
      const [a, b] = split(
        rect,
        node.axis,
        node.ratio,
        minimum(node.first, node.axis),
        minimum(node.second, node.axis),
        node.key,
        node.first === CONVERSATION ? 'main' : path,
      );
      place(node.first, a, path + '-a');
      place(node.second, b, node.first === CONVERSATION ? 'tools' : path + '-b');
    };
    if (compact && active) {
      // Fold additional splits without allowing a temporary divider to resize another branch.
      const compactTree = besideConversation(
        active,
        isSplit(tree) && tree.axis === 'x' ? tree.ratio : 0.55,
      );
      place(compactTree, full, 'main');
      if (isSplit(tree) && tree.axis === 'x' && boundaries[0])
        boundaries[0] = { ...boundaries[0], key: tree.key };
      else boundaries.length = 0;
    } else place(tree, full, 'workbench');
  }
  return { main, panes, boundaries, compact, single, active };
}

export function dropEdge(rect: Rect, x: number, y: number): Edge {
  const horizontal = (x - rect.x) / Math.max(1, rect.width);
  const vertical = (y - rect.y) / Math.max(1, rect.height);
  if (Math.min(horizontal, 1 - horizontal, vertical, 1 - vertical) > 0.25) return 'center';
  if (Math.min(horizontal, 1 - horizontal) < Math.min(vertical, 1 - vertical))
    return horizontal < 0.5 ? 'left' : 'right';
  return vertical < 0.5 ? 'above' : 'below';
}

/** Only recover bounded, well-formed layouts from this window's session storage. */
export function readTileLayout(json: string | null): TileLayout {
  if (!json || json.length > 16384) return {};
  try {
    const data: unknown = JSON.parse(json);
    const keys = new Set<number>(),
      ids = new Set<string>();
    const ratio = (v: unknown): v is number =>
      typeof v === 'number' && Number.isFinite(v) && v > 0 && v < 1;
    const valid = (v: unknown, depth: number): v is Tree => {
      if (depth > 24) return false;
      if (typeof v === 'string') {
        if (!v || ids.has(v)) return false;
        ids.add(v);
        return true;
      }
      if (v && typeof v === 'object' && 'tabs' in v) {
        return (
          !('axis' in v) &&
          Array.isArray(v.tabs) &&
          v.tabs.length >= 2 &&
          v.tabs.length <= 32 &&
          'active' in v &&
          v.tabs.includes(v.active) &&
          v.tabs.every(
            (tab: unknown) =>
              typeof tab === 'string' && tab !== CONVERSATION && valid(tab, depth + 1),
          )
        );
      }
      if (
        !v ||
        typeof v !== 'object' ||
        !('axis' in v) ||
        !('ratio' in v) ||
        !('key' in v) ||
        !('first' in v) ||
        !('second' in v) ||
        (v.axis !== 'x' && v.axis !== 'y') ||
        !ratio(v.ratio) ||
        typeof v.key !== 'number' ||
        !Number.isSafeInteger(v.key) ||
        keys.has(v.key)
      )
        return false;
      keys.add(v.key);
      return valid(v.first, depth + 1) && valid(v.second, depth + 1);
    };
    if (!data || typeof data !== 'object' || !('tree' in data) || !valid(data.tree, 0)) return {};
    if (ids.has(CONVERSATION)) return { tree: data.tree };
    const first = leafIds(data.tree)[0] ?? '';
    const columns = (tree: Tree): number =>
      !isSplit(tree)
        ? 1
        : tree.axis === 'x'
          ? columns(tree.first) + columns(tree.second)
          : Math.max(columns(tree.first), columns(tree.second));
    const weight = ['files', 'changes', 'preview'].includes(first) ? 1.5 : 0.5;
    const share =
      'mainRatio' in data && ratio(data.mainRatio)
        ? data.mainRatio
        : 1 / (1 + columns(data.tree) * weight);
    return { tree: besideConversation(data.tree, share) };
  } catch {
    return {};
  }
}
