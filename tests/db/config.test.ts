import { describe, expect, it } from 'vitest';
import { generateGrid, prepareConfig, validateConfig } from '../../src/db/config';
import { configFixture } from './fixtures';

const metadata = { id: 'config-one', revision: 1, sourceCommit: 'abcdef123456', createdAt: 1 };
const radians = (x: number): number => x * Math.PI / 180;
function haversine(a: { latitude: number; longitude: number }, b: { latitude: number; longitude: number }): number {
  const lat = radians(b.latitude - a.latitude);
  const lng = radians(b.longitude - a.longitude);
  const h = Math.sin(lat / 2) ** 2 + Math.cos(radians(a.latitude)) * Math.cos(radians(b.latitude)) * Math.sin(lng / 2) ** 2;
  return 2 * 6_371_008.8 * Math.atan2(Math.sqrt(h), Math.sqrt(1 - h));
}
describe('immutable measurement configuration', () => {
  it('precomputes 49 stable points and 245 jobs, with correct cardinal orientation and distances', async () => {
    const config = configFixture();
    const prepared = await prepareConfig(config, metadata);
    expect(prepared.points).toHaveLength(49);
    expect(prepared.expectedJobs).toBe(245);
    const centre = prepared.points[24]!;
    expect(centre).toMatchObject({ latitude: -36.9, longitude: 174.75, row: 3, column: 3, pointIndex: 24 });
    expect(prepared.points[3]!.latitude).toBeGreaterThan(centre.latitude);
    expect(prepared.points[21]!.longitude).toBeLessThan(centre.longitude);
    expect(haversine(centre, prepared.points[3]!)).toBeCloseTo(2250, 1);
    expect(haversine(centre, prepared.points[0]!)).toBeCloseTo(Math.hypot(2250, 2250), 1);
    expect(generateGrid(config)).toEqual(prepared.points);
  });
  it('wraps longitude at the date line and preserves the original point indices after exclusions', () => {
    const input = configFixture(); input.business.centre.longitude = 179.999;
    input.grid.excludedPointIndexes = [0, 24];
    const points = generateGrid(validateConfig(input));
    expect(points).toHaveLength(47);
    expect(points.some((point) => point.longitude < -179)).toBe(true);
    expect(points.some((point) => point.pointIndex === 24)).toBe(false);
    expect(points.at(-1)?.pointIndex).toBe(48);
  });
  it('preserves series for display changes and newly added keywords, but changes it for measurement settings', async () => {
    const input = configFixture(); input.keywords = ['fixture'];
    const first = await prepareConfig(input, metadata);
    input.business.name = 'New display name'; input.keywords.push('second');
    const second = await prepareConfig(input, { ...metadata, id: 'config-two', revision: 2 });
    expect(second.keywords[0]!.seriesKey).toBe(first.keywords[0]!.seriesKey);
    input.search.zoom = 18;
    const changed = await prepareConfig(input, { ...metadata, id: 'config-three', revision: 3 });
    expect(changed.keywords[0]!.seriesKey).not.toBe(first.keywords[0]!.seriesKey);
  });
  it('normalizes Unicode and whitespace while preserving keyword meaning and case', () => {
    const input = configFixture(); input.keywords = ['  Cafe\u0301   Dumplings  '];
    expect(validateConfig(input).keywords).toEqual(['Café Dumplings']);
  });
  it.each([
    ['unsafe numeric CID', (v: Record<string, any>) => { v.business.target = { kind: 'cid', value: 11400809443112171936 }; }],
    ['invalid latitude', (v: Record<string, any>) => { v.business.centre.latitude = 90; }],
    ['fractional grid spacing', (v: Record<string, any>) => { v.grid.spacingMetres = 750.5; }],
    ['unsupported even grid', (v: Record<string, any>) => { v.grid.size = 8; }],
    ['too many jobs', (v: Record<string, any>) => { v.grid.size = 9; }],
    ['unknown option', (v: Record<string, any>) => { v.search.customEndpoint = 'https://example.com'; }],
    ['duplicate normalized keyword', (v: Record<string, any>) => { v.keywords = ['fixture', ' fixture ']; }],
    ['duplicate excluded point', (v: Record<string, any>) => { v.grid.excludedPointIndexes = [1, 1]; }],
    ['monthly ceiling increase', (v: Record<string, any>) => { v.limits.monthlyBudgetMicrousd = 20_000_000; }],
    ['development ceiling increase', (v: Record<string, any>) => { v.limits.developmentPhaseBudgetMicrousd = 2_000_000; }],
    ['paid attempt increase', (v: Record<string, any>) => { v.limits.automaticPaidAttemptsPerJob = 2; }],
    ['hidden paid multiplier', (v: Record<string, any>) => { v.search.depth = 200; }],
  ])('rejects %s before import', (_label, change) => {
    const input = configFixture(); change(input); expect(() => validateConfig(input)).toThrow();
  });
});
