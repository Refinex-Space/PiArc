import { describe, expect, it } from 'vitest';

import { inputMention } from './input-mention.js';

describe('inputMention', () => {
  // The composer sends a chosen local app as { application, label, start, end }. The guard
  // did not know that variant, so the Agent Host rejected every prompt with an app chip:
  // "session/prompt: mentions[0] is not a mention of the text".
  it('keeps a local app chosen in the composer', () => {
    const app = {
      application: 'win:Microsoft.WindowsCalculator_8wekyb3d8bbwe!App',
      label: 'Windows 计算器',
      start: 0,
      end: 13,
    };
    expect(inputMention(app)).toEqual(app);
  });

  it('rejects an app mention without a stable id or label', () => {
    expect(
      inputMention({ application: '', label: 'Calculator', start: 0, end: 11 }),
    ).toBeUndefined();
    expect(inputMention({ application: 'calc', label: '', start: 0, end: 11 })).toBeUndefined();
    expect(inputMention({ application: 'calc', start: 0, end: 11 })).toBeUndefined();
  });

  it('still reads files, commands and resources', () => {
    expect(inputMention({ path: 'a.ts', start: 0, end: 5 })).toEqual({
      path: 'a.ts',
      start: 0,
      end: 5,
    });
    expect(inputMention({ resource: 'db', label: 'Orders', start: 1, end: 8 })).toEqual({
      resource: 'db',
      label: 'Orders',
      start: 1,
      end: 8,
    });
    expect(
      inputMention({ command: 'fix', commandKind: 'skill', source: 'user', start: 0, end: 4 }),
    ).toMatchObject({ command: 'fix', start: 0, end: 4 });
  });
});
