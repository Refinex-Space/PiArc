// The line tags of the `Edit` tool's line-anchor format are a contract with Core
// (`piarc_edit::tag`, ADR-0146): both sides run `tests/edit/tag-vectors.json`. Kept outside
// `src/tools/`, which may not read files.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import { tagOf } from '../tools/anchors.js';

const vectorsFile = fileURLToPath(new URL('../../../tests/edit/tag-vectors.json', import.meta.url));

function vectors(): { line: string; tag: string }[] {
  const parsed: unknown = JSON.parse(readFileSync(vectorsFile, 'utf8'));
  if (typeof parsed !== 'object' || parsed === null || !('vectors' in parsed)) {
    throw new Error('tag vectors: unexpected shape');
  }
  const list = parsed.vectors;
  if (!Array.isArray(list)) throw new Error('tag vectors: not a list');
  return list.map((entry: unknown) => {
    if (
      typeof entry !== 'object' ||
      entry === null ||
      !('line' in entry) ||
      !('tag' in entry) ||
      typeof entry.line !== 'string' ||
      typeof entry.tag !== 'string'
    ) {
      throw new Error('tag vectors: malformed entry');
    }
    return { line: entry.line, tag: entry.tag };
  });
}

describe('line tags', () => {
  it("are Core's for the shared vectors", () => {
    const all = vectors();
    expect(all.length).toBeGreaterThan(10);
    for (const { line, tag } of all) expect(tagOf(line), JSON.stringify(line)).toBe(tag);
  });
});
