import { describe, expect, it } from 'vitest';
import { draftPlan, planSteps, replaceSteps } from './plan-steps.js';
describe('execution steps within a plan', () => {
  it('edits only the named steps and preserves risks, validation, Markdown and CRLF', () => {
    const source =
      '# Release\r\n\r\n## Risks\r\n1. Data loss\r\n\r\n## 执行步骤\r\n1. Read **lock**\r\n2. Test\r\n\r\n## Checks\r\n1. Diff\r\n';
    const section = planSteps(source);
    if (!section) throw new Error('Expected an editable steps section');
    expect(section.steps).toEqual(['Read **lock**', 'Test']);
    expect(replaceSteps(source, section, ['Test', 'Build\nwith flags'])).toBe(
      source.replace('1. Read **lock**\r\n2. Test', '1. Test\r\n2. Build\r\n   with flags'),
    );
  });
  it('falls back to document review for ambiguous lists, fences and nested blocks', () => {
    for (const source of [
      '## Risks\n1. Stop',
      '# Goals\n\n- one\n- two',
      '# Plan\n\n~~~md\n1. Example\n~~~',
      '## Steps\n1. Test\n   - detail',
      '## Steps\n1. A\n## Steps\n1. B',
    ])
      expect(planSteps(source)).toBeUndefined();
    expect(planSteps('# Plan\n\n1. Build\n2. Test')?.steps).toEqual(['Build', 'Test']);
  });
});

it('separates readable labels from editable Markdown and validates unsent drafts', () => {
  const source = '# Build\n\n1. Read **config**\n2. Review [docs](https://example.org)';
  const section = planSteps(source);
  if (!section) throw new Error('expected section');
  expect(section.labels).toEqual(['Read config', 'Review docs']);
  const steps = section.steps.map((text, id) => ({ id: String(id), text }));
  expect(draftPlan(source, section, steps)).toBeUndefined();
  expect(draftPlan(source, section, [])).toBeNull();
  expect(draftPlan(source, section, [{ id: 'a', text: ' ' }])).toBeNull();
  expect(draftPlan(source, section, [...steps, ...steps])).toBeNull();
  expect(draftPlan(source, section, steps.toReversed())).toBe(
    '# Build\n\n1. Review [docs](https://example.org)\n2. Read **config**',
  );
});
