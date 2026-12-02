import { describe, expect, it } from 'vitest';

import { loadFixture, loadSuite } from './fixtures.mjs';
import { prepareWorkspace } from './workspace.mjs';

describe('independent execution receipts', () => {
  it('executes the frozen wrapper in a temporary directory with spaces and non-ASCII characters', async () => {
    const entry = loadSuite().tasks.find((e) => e.id === 'reuse-wrapper');
    if (!entry) throw new Error('fixture-missing');
    const { task } = loadFixture(entry);
    const workspace = await prepareWorkspace(task);
    try {
      workspace.runCommand('build');
      expect(workspace.capture('').commands.build?.exit).toBe(0);
    } finally {
      await workspace.close();
    }
  });
});
