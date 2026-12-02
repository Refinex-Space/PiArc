// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from 'vitest';
import { coreMentions } from './session-draft.js';

afterEach(() => vi.unstubAllGlobals());

it('retains local app matches when the file search fails', async () => {
  const id = 'a'.repeat(64);
  vi.stubGlobal('piarc', {
    searchFiles: vi.fn().mockRejectedValue(new Error('file index unavailable')),
    computerAdmin: vi
      .fn()
      .mockResolvedValue(JSON.stringify([{ id, name: 'Calculator', running: true }])),
  });
  expect(await coreMentions('/fixture', 12, [], true).search('Calc')).toEqual([
    { kind: 'application', id, label: 'Calculator' },
  ]);
});

it('never queries the app catalog when disabled or outside a workspace', async () => {
  const catalog = vi.fn();
  vi.stubGlobal('piarc', {
    searchFiles: vi.fn().mockResolvedValue('{"results":[]}'),
    computerAdmin: catalog,
  });
  expect(await coreMentions('/fixture', 12).search('App')).toEqual([]);
  expect(await coreMentions(undefined, 12, [], true).search('App')).toEqual([]);
  expect(catalog).not.toHaveBeenCalled();
});
