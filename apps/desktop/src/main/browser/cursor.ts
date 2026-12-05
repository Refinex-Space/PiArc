// The agent's cursor and action label on a page (design addendum B2.5.1): while a script acts,
// the user sees where it points and what it is doing. Drawn from an isolated world (the page's
// scripts share the DOM but not this code) into a closed shadow root with
// `pointer-events: none`, so it never takes a click and the page cannot read its text.
//
// A rounded pointer in the agent-running color glides to each point (longer moves take longer,
// with a slight lean into the motion), lands with a ripple, and carries the action's label. It
// fades out after a quiet spell and as soon as the run ends; a page that loads a new document
// gets it back where it was, without the entrance.

import type { WebContents } from 'electron';

import { COLORS } from '../../shared/design-tokens.js';

/** The isolated world the cursor is drawn from (any id but 0, the page's own world). */
const CURSOR_WORLD = 7301;
/** How long a cursor nobody moves stays on the page. */
const IDLE_MS = 6000;

/** The agent-running color (light value: it sits on arbitrary pages, outlined in white). */
const AGENT_COLOR = COLORS.light['agentStatus.running'];

interface CursorState {
  x: number;
  y: number;
  label: string;
  /** The run that drew it; `hideCursors` takes the cursors of one run away. */
  owner: string;
  visible: boolean;
}

const cursors = new Map<WebContents, CursorState>();

type Mode = 'move' | 'restore' | 'hide';

function cursorScript(state: CursorState, mode: Mode): string {
  const args = JSON.stringify({
    x: state.x,
    y: state.y,
    label: state.label,
    mode,
    color: AGENT_COLOR,
    idle: IDLE_MS,
  });
  return `(() => {
  const { x, y, label, mode, color, idle } = ${args};
  const KEY = '__piarcAgentCursor';
  const still = matchMedia('(prefers-reduced-motion: reduce)').matches;
  let s = globalThis[KEY];
  if (mode === 'hide') {
    if (s && s.host.isConnected) s.fade(still ? 0 : 220);
    return;
  }
  if (!s || !s.host.isConnected) {
    const host = document.createElement('piarc-agent-cursor');
    host.style.cssText = 'all:initial;position:fixed;inset:0;pointer-events:none;z-index:2147483647;contain:strict;opacity:0;';
    const root = host.attachShadow({ mode: 'closed' });
    const NS = 'http://www.w3.org/2000/svg';
    const ripple = document.createElement('div');
    ripple.style.cssText = 'position:absolute;left:0;top:0;width:36px;height:36px;margin:-18px 0 0 -18px;' +
      'border-radius:50%;border:2px solid ' + color + ';opacity:0;';
    const group = document.createElement('div');
    group.style.cssText = 'position:absolute;left:0;top:0;will-change:transform;';
    const svg = document.createElementNS(NS, 'svg');
    svg.setAttribute('width', '24');
    svg.setAttribute('height', '24');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.style.cssText = 'position:absolute;left:-5px;top:-4px;overflow:visible;' +
      'filter:drop-shadow(0 2px 3px rgba(15,23,42,.28)) drop-shadow(0 0 1px rgba(15,23,42,.35));' +
      'transform-origin:5px 4px;';
    const path = document.createElementNS(NS, 'path');
    path.setAttribute('d', 'M5.6 4.3 L19.5 10.1 C20.4 10.5 20.3 11.8 19.4 12.1 L13.6 13.9 L11.8 19.7 ' +
      'C11.5 20.6 10.2 20.7 9.8 19.8 L4.0 5.9 C3.6 4.9 4.6 3.9 5.6 4.3 Z');
    path.setAttribute('fill', color);
    path.setAttribute('stroke', '#fff');
    path.setAttribute('stroke-width', '1.6');
    path.setAttribute('stroke-linejoin', 'round');
    svg.append(path);
    const tag = document.createElement('div');
    tag.style.cssText = 'position:absolute;left:16px;top:18px;max-width:260px;padding:4px 10px;' +
      'border-radius:999px;background:rgba(17,24,39,.86);color:#fff;font:500 12px/16px system-ui,-apple-system,"Segoe UI",sans-serif;' +
      'letter-spacing:.01em;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;' +
      'box-shadow:0 0 0 1px rgba(255,255,255,.14),0 4px 12px rgba(15,23,42,.22);' +
      'backdrop-filter:blur(8px);opacity:0;transform-origin:0 0;';
    group.append(svg, tag);
    root.append(ripple, group);
    (document.documentElement || document.body).append(host);
    s = { host, group, svg, ripple, tag, x: null, y: null, label: '', timer: 0, shown: false };
    s.fade = (ms) => {
      clearTimeout(s.timer);
      s.shown = false;
      s.host.animate([{ opacity: getComputedStyle(s.host).opacity }, { opacity: 0 }],
        { duration: ms, easing: 'ease-out', fill: 'forwards' });
    };
    globalThis[KEY] = s;
  }
  const at = (px, py) => 'translate(' + px + 'px,' + py + 'px)';
  const entering = !s.shown || s.x === null;
  if (!s.shown) {
    s.host.animate([{ opacity: getComputedStyle(s.host).opacity }, { opacity: 1 }],
      { duration: still || mode === 'restore' ? 0 : 180, easing: 'ease-out', fill: 'forwards' });
    s.shown = true;
  }
  let travel = 0;
  if (mode === 'restore' || still) {
    s.group.animate([{ transform: at(x, y) }], { duration: 0, fill: 'forwards' });
  } else {
    const fromX = entering ? x - 26 : s.x;
    const fromY = entering ? y - 30 : s.y;
    const distance = Math.hypot(x - fromX, y - fromY);
    travel = entering ? 340 : Math.round(Math.min(560, Math.max(160, 160 + 110 * Math.log2(distance / 32 + 1))));
    if (distance > 0.5) {
      // Lean into the motion, up to 8 degrees, and straighten on arrival.
      const lean = Math.max(-8, Math.min(8, (x - fromX) / 24));
      s.group.animate([{ transform: at(fromX, fromY) }, { transform: at(x, y) }],
        { duration: travel, easing: 'cubic-bezier(.22,.61,.36,1)', fill: 'forwards' });
      s.svg.animate([{ transform: 'rotate(0deg)' }, { transform: 'rotate(' + lean + 'deg)', offset: .35 }, { transform: 'rotate(0deg)' }],
        { duration: travel, easing: 'ease-in-out' });
    } else {
      s.group.animate([{ transform: at(x, y) }], { duration: 0, fill: 'forwards' });
    }
    // Land: a press and a ring where it points.
    s.svg.animate([{ scale: 1 }, { scale: .86 }, { scale: 1 }], { duration: 260, delay: Math.max(0, travel - 40), easing: 'ease-out' });
    s.ripple.style.left = x + 'px';
    s.ripple.style.top = y + 'px';
    s.ripple.animate([{ opacity: .5, transform: 'scale(.35)' }, { opacity: 0, transform: 'scale(1.6)' }],
      { duration: 520, delay: Math.max(0, travel - 40), easing: 'cubic-bezier(.2,.7,.2,1)' });
  }
  if (label !== s.label) {
    s.tag.textContent = label;
    if (label) {
      s.tag.animate([{ opacity: 0, transform: 'translateY(-3px) scale(.96)' }, { opacity: 1, transform: 'none' }],
        { duration: still ? 0 : 200, delay: still ? 0 : Math.min(travel, 120), easing: 'ease-out', fill: 'forwards' });
    } else {
      s.tag.animate([{ opacity: 0 }], { duration: still ? 0 : 140, fill: 'forwards' });
    }
    s.label = label;
  }
  s.x = x;
  s.y = y;
  clearTimeout(s.timer);
  s.timer = setTimeout(() => s.fade(still ? 0 : 420), idle);
})();`;
}

function run(contents: WebContents, state: CursorState, mode: Mode): void {
  if (contents.isDestroyed()) return;
  contents
    .executeJavaScriptInIsolatedWorld(CURSOR_WORLD, [{ code: cursorScript(state, mode) }])
    .catch(() => {
      // The page is between documents: `dom-ready` draws it again.
    });
}

/**
 * Moves the agent's cursor in `contents` to `x`, `y` (CSS pixels) with `label`. `owner` is the
 * run that moves it: `hideCursors(owner)` takes it away when that run ends.
 */
export function showCursor(
  contents: WebContents,
  x: number,
  y: number,
  label: string | undefined,
  owner = '',
): void {
  if (contents.isDestroyed()) return;
  let state = cursors.get(contents);
  if (state === undefined) {
    const created: CursorState = { x, y, label: '', owner, visible: true };
    state = created;
    cursors.set(contents, created);
    // A new document drops the cursor: draw it again where it was while it is still shown.
    contents.on('dom-ready', () => {
      if (created.visible) run(contents, created, 'restore');
    });
    contents.once('destroyed', () => cursors.delete(contents));
  }
  state.x = x;
  state.y = y;
  state.label = label ?? '';
  state.owner = owner;
  state.visible = true;
  run(contents, state, 'move');
}

/** Takes away the cursors `owner` drew (its run ended or the user took over). */
export function hideCursors(owner: string): void {
  for (const [contents, state] of cursors) {
    if (state.owner !== owner || !state.visible) continue;
    state.visible = false;
    run(contents, state, 'hide');
  }
}
