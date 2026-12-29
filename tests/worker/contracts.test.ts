import { describe, expect, it } from 'vitest';
import { validateContract } from '../../src/shared/validation';
import { summarize } from '../../src/shared/scoring';
import type { GridPoint } from '../../src/shared/contracts';
const base = { pointIndex: 0, row: 0, column: 0, latitude: 0, longitude: 0 };
describe('derived result contracts', () => {
  it('rejects treating a missing result as position 21', () => {
    expect(validateContract('GridPoint', { ...base, state: 'unknown', outcome: null, rank: null, rankScore: 21, observedAt: null })).toBe(false);
  });
  it('excludes unknown observations from scores and includes genuine not-found', () => {
    const points: GridPoint[] = [
      { ...base, state: 'succeeded', outcome: 'ranked', rank: 3, rankScore: 3, observedAt: '2026-12-01T00:00:00Z' },
      { ...base, pointIndex: 1, state: 'succeeded', outcome: 'not_found', rank: null, rankScore: 21, observedAt: '2026-12-01T00:00:00Z' },
      { ...base, pointIndex: 2, state: 'unknown', outcome: null, rank: null, rankScore: null, observedAt: null },
    ];
    expect(points.every(point => validateContract('GridPoint', point))).toBe(true);
    expect(summarize(points)).toEqual({ expectedCount: 3, measuredCount: 2, complete: false, meanRankScore: 12, top3Rate: 0.5, top10Rate: 0.5 });
  });
});
