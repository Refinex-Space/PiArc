import { describe, expect, it } from 'vitest';
import { canReuse, scopeSteps, STEPS } from './verify.mjs';

describe('verify --baseline', () => {
  it('reuses the last full pass only when docs/ alone changed since', () => {
    expect(canReuse([])).toBe(true);
    expect(canReuse(['docs/adr/README.md', 'docs/architecture/ARCHITECTURE.md'])).toBe(true);
    expect(canReuse(['docs/adr/README.md', 'crates/piarc-web/src/lib.rs'])).toBe(false);
    expect(canReuse(['AGENTS.md'])).toBe(false);
  });
});

describe('verify --scope', () => {
  it('runs every step for a full change', () => {
    expect(scopeSteps('full')).toBe(STEPS);
  });

  it('leaves out the Rust and L2 steps for a frontend change, keeping the rest in order', () => {
    expect(scopeSteps('frontend').map((step) => step.name)).toEqual([
      'Prettier --check',
      'tsc --build',
      'ESLint',
      'Core module + API snapshot',
      'Vitest',
      'design tokens',
      'i18n',
      'threat map (without L2)',
    ]);
  });

  it('refuses a scope it does not know', () => {
    expect(() => scopeSteps('docs')).toThrow(/unknown scope/);
  });
});
