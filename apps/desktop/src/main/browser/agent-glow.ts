// The glow around a page the agent is driving (design addendum B2.5.1): the shield over the page
// (an empty, script-less view, `service.ts`) draws a thin band of light that travels around the
// viewport's edge and a soft inner glow that breathes, so the user sees at a glance that PiArc
// is at the controls. Pure CSS on `about:blank`'s own elements: the shield runs no script and
// loads nothing; the page underneath keeps its size. Only transform and opacity animate.

import type { WebContents } from 'electron';

import { COLORS } from '../../shared/design-tokens.js';

/** `#rrggbb` as `r, g, b`. */
export function rgbOf(hex: string): string {
  const match = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/iu.exec(hex);
  if (match === null) throw new Error(`not a #rrggbb color: ${hex}`);
  return match
    .slice(1, 4)
    .map((part) => String(parseInt(part, 16)))
    .join(', ');
}

/** The shield's style sheet in the agent-running color. */
export function glowStyle(hex: string = COLORS.light['agentStatus.running']): string {
  const c = rgbOf(hex);
  return `
:root { color-scheme: light; }
html, body { margin: 0; height: 100%; background: transparent; overflow: hidden; }
html { animation: piarc-glow-in 420ms cubic-bezier(.2, .7, .2, 1) both; }
/* The traveling band: a turning conic gradient, masked to a 2 px ring at the edge. */
body {
  position: fixed; inset: 0; padding: 2px; box-sizing: border-box;
  -webkit-mask: linear-gradient(#000 0 0) content-box, linear-gradient(#000 0 0);
  -webkit-mask-composite: xor; mask-composite: exclude;
}
body::before {
  content: ''; position: absolute; left: 50%; top: 50%;
  width: 150vmax; height: 150vmax; margin: -75vmax 0 0 -75vmax;
  background: conic-gradient(from 0deg,
    rgba(${c}, .15) 0deg, rgba(${c}, .95) 50deg, rgba(${c}, .15) 120deg,
    rgba(${c}, .15) 180deg, rgba(${c}, .95) 230deg, rgba(${c}, .15) 300deg, rgba(${c}, .15) 360deg);
  animation: piarc-glow-turn 6s linear infinite; will-change: transform;
}
/* The breathing inner glow. */
html::after {
  content: ''; position: fixed; inset: 0; pointer-events: none;
  box-shadow: inset 0 0 0 1px rgba(${c}, .28), inset 0 0 24px 2px rgba(${c}, .24);
  animation: piarc-glow-breathe 2.8s ease-in-out infinite alternate; will-change: opacity;
}
@keyframes piarc-glow-in { from { opacity: 0; } to { opacity: 1; } }
@keyframes piarc-glow-turn { to { transform: rotate(1turn); } }
@keyframes piarc-glow-breathe { from { opacity: .5; } to { opacity: 1; } }
@media (prefers-reduced-motion: reduce) {
  html, body::before, html::after { animation: none; }
}
`;
}

/** Paints the glow into a fresh shield's page (about:blank, no script). */
export function paintGlow(contents: WebContents): void {
  contents.once('dom-ready', () => {
    if (contents.isDestroyed()) return;
    contents.insertCSS(glowStyle(), { cssOrigin: 'author' }).catch(() => {
      // The shield is going away; a plain shield still blocks input.
    });
  });
  contents.loadURL('about:blank').catch(() => {
    // As above.
  });
}
