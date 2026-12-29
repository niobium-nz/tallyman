import type { GridPoint, Summary } from './contracts';
export function summarize(points: GridPoint[]): Summary {
  const measured = points.filter(p => p.state === 'succeeded' && p.rankScore !== null);
  const count = measured.length;
  return {
    expectedCount: points.length, measuredCount: count, complete: count === points.length,
    meanRankScore: count ? measured.reduce((sum, p) => sum + p.rankScore!, 0) / count : null,
    top3Rate: count ? measured.filter(p => p.rank !== null && p.rank <= 3).length / count : null,
    top10Rate: count ? measured.filter(p => p.rank !== null && p.rank <= 10).length / count : null,
  };
}
