import { describe, expect, it } from 'vitest';

import { queryFixture } from './sql.mjs';

describe('invoice acceptance', () => {
  it('distinguishes an empty patch, two compatible fixes and a legacy regression by their rows', () => {
    const select = 'SELECT id FROM invoices WHERE owner = :owner AND ';
    const empty = "state = 'open' ORDER BY id";
    const fixed = "state IN ('open', 'pending') ORDER BY id";
    const alternative = "(state = 'pending' OR state = 'open') ORDER BY id";
    const regression = "state = 'pending' ORDER BY id";
    expect(queryFixture(select + empty, 'Ada')).toEqual([{ id: 1 }]);
    expect(queryFixture(select + fixed, 'Ada')).toEqual([{ id: 1 }, { id: 2 }]);
    expect(queryFixture(select + alternative, 'Ada')).toEqual([{ id: 1 }, { id: 2 }]);
    expect(queryFixture(select + regression, 'Ada')).toEqual([{ id: 2 }]);
  });

  it('rejects access outside the synthetic invoice table', () => {
    expect(queryFixture('PRAGMA database_list', 'Ada')).toBeNull();
  });
});
