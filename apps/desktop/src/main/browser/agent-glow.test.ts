// The glow on the shield over a driven page (B2.5.1).
import { describe, expect, it } from 'vitest';

import { COLORS } from '../../shared/design-tokens.js';
import { glowStyle, rgbOf } from './agent-glow.js';

describe('the agent glow', () => {
  it('draws in the agent-running color and animates only transform and opacity', () => {
    const css = glowStyle();
    expect(css).toContain(`rgba(${rgbOf(COLORS.light['agentStatus.running'])}, .95)`);
    const frames = css
      .split('@keyframes ')
      .slice(1)
      .map((block) => block.split('\n')[0] ?? '');
    expect(frames).toHaveLength(3);
    for (const line of frames) {
      const properties = [...line.matchAll(/\{ ([\w-]+):/gu)].map((m) => m[1]);
      expect(properties.length).toBeGreaterThan(0);
      for (const property of properties) expect(['transform', 'opacity']).toContain(property);
    }
    expect(css).toContain('prefers-reduced-motion: reduce');
  });

  it('reads only #rrggbb colors', () => {
    expect(rgbOf('#3b5bdb')).toBe('59, 91, 219');
    expect(() => rgbOf('blue')).toThrow(/rrggbb/);
  });
});
