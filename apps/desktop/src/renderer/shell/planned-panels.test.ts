// @vitest-environment happy-dom
import { expect, it, vi } from 'vitest';

const loaded = vi.hoisted(() => vi.fn());
vi.mock('../files/FilesPanel.js', () => {
  loaded();
  return { FilesPanel: () => null };
});
vi.mock('../browser/panels.js', () => ({}));

it('restoring a conversation can register the Files tile without loading its editor', async () => {
  await import('./planned-panels.js');
  expect(loaded).not.toHaveBeenCalled();
});
