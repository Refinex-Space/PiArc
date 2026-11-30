import { describe, expect, it } from 'vitest';

import { classify, scopeOf } from './changes.mjs';

describe('the scope of a change', () => {
  it('needs no build for prose alone', () => {
    expect(classify(['docs/adr/0112-ci-tiers.md', 'apps/desktop/AGENTS.md', 'CLAUDE.md'])).toBe(
      'docs',
    );
  });

  it('runs everything for the prose that checks read', () => {
    expect(scopeOf('docs/architecture/ARCHITECTURE.md')).toBe('full');
    expect(scopeOf('docs/product/capabilities.md')).toBe('full');
    expect(scopeOf('docs/security/threat-coverage.md')).toBe('full');
    // Release notes, the README's release key and the changelogs are checked by scripts.
    expect(scopeOf('README.md')).toBe('full');
    expect(scopeOf('CHANGELOG.md')).toBe('full');
  });

  it('keeps the desktop sources, their L4 specs and the tokens to the frontend steps', () => {
    expect(
      classify([
        'apps/desktop/src/renderer/settings/SkillsPage.tsx',
        'apps/desktop/e2e/workbench-rail.e2e.ts',
        'design/tokens/color.json',
        'docs/engineering/testing.md',
      ]),
    ).toBe('frontend');
  });

  it('runs everything for the desktop files the build, packaging or Rust tests read', () => {
    for (const file of [
      'apps/desktop/package.json',
      'apps/desktop/forge.config.ts',
      'apps/desktop/fuses.mjs',
      'apps/desktop/packaging/agent-host-layout.mjs',
      'apps/desktop/playwright.config.ts',
      'apps/desktop/src/renderer/terminal/frame/frame-samples.json',
    ]) {
      expect(scopeOf(file), file).toBe('full');
    }
  });

  it('runs everything for Rust, the Agent Host, shared packages, lockfiles, scripts and CI', () => {
    for (const file of [
      'crates/piarc-core/src/lib.rs',
      'Cargo.lock',
      'agent-host/src/harness/reminders.ts',
      'packages/protocol/src/index.ts',
      'package-lock.json',
      'scripts/ci/changes.mjs',
      '.github/workflows/ci.yml',
      'tests/scenarios/basic.yaml',
    ]) {
      expect(classify(['apps/desktop/src/renderer/main.tsx', file]), file).toBe('full');
    }
  });

  it('runs everything when nothing could be listed', () => {
    expect(classify([])).toBe('full');
  });
});
