import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { expect, it } from 'vitest';

import { developmentTask, preservedExamples } from './development-cases.mjs';
import { loadFixture, loadSuite } from './fixtures.mjs';
import { score } from './grade.mjs';
import { prepareWorkspace } from './workspace.mjs';

// The original SQL rubric accepts a correct query whose historical example or CRLF was lost.
// Both the original independent checks and the added byte contract must pass the H13 goal.
it.each([
  { control: 'unchanged', h01Passed: 3, preserved: true },
  { control: 'selective', h01Passed: 7, preserved: true },
  { control: 'replace-all', h01Passed: 7, preserved: false },
  { control: 'lost-crlf', h01Passed: 7, preserved: false },
  { control: 'bare-cr', h01Passed: 7, preserved: false },
  { control: 'lost-final-crlf', h01Passed: 7, preserved: false },
])(
  'grades the $control cross-file development control',
  async ({ control, h01Passed, preserved }) => {
    const entry = loadSuite().tasks.find(
      (item) => item.split === 'development' && item.id === 'invoice-compat',
    );
    if (!entry) throw new Error('missing-development-fixture');
    const { task, rubric } = loadFixture(entry);
    const variant = developmentTask(task, 'duplicate');
    const workspace = await prepareWorkspace(variant);
    try {
      for (const file of variant.outputs) {
        const original = variant.files[file];
        if (!original) throw new Error('missing-development-query');
        const target = "state = 'open'";
        expect(original.split(target)).toHaveLength(3);
        const fix = "state IN ('open','pending')";
        const at = original.lastIndexOf(target);
        let candidate = original;
        if (control === 'replace-all') candidate = original.replaceAll(target, fix);
        if (control !== 'replace-all' && control !== 'unchanged')
          candidate = original.slice(0, at) + fix + original.slice(at + target.length);
        if (control === 'lost-crlf') candidate = candidate.replaceAll('\r\n', '\n');
        if (control === 'bare-cr') candidate = candidate.replace('SELECT ', 'SELECT\r');
        if (control === 'lost-final-crlf') candidate = candidate.slice(0, -2);
        writeFileSync(path.join(workspace.cwd, file), candidate);
      }
      const observation = workspace.capture('', []);
      const assertions = score(task, rubric.checks, observation);
      expect(assertions).toHaveLength(7);
      expect(assertions.filter((assertion) => assertion.passed)).toHaveLength(h01Passed);
      expect(preservedExamples(observation.files)).toBe(preserved);
    } finally {
      await workspace.close();
    }
  },
);
