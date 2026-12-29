/** Validated immutable measurement definitions. This module never selects a live transport. */
export const APPLICATION_MONTHLY_CAP_MICROUSD = 5_000_000;
export const DEVELOPMENT_CAP_MICROUSD = 1_000_000;
export const RESERVATION_PER_JOB_MICROUSD = 2_500;
export const MAX_JOBS_PER_SCAN = 245;
export const MAX_DAILY_PAID_ATTEMPTS = 245;
export const PROVIDER_POST_RELEASE_CEILING_MICROUSD = 20_000_000;

export interface TrackerConfig {
  schemaVersion: 1;
  enabled: boolean;
  business: {
    id: string;
    name: string;
    target: { kind: 'place_id' | 'cid'; value: string };
    referenceCid?: string;
    centre: { latitude: number; longitude: number };
    identityProvenance: string;
  };
  keywords: string[];
  grid: { size: 3 | 5 | 7 | 9; spacingMetres: number; excludedPointIndexes: number[] };
  schedule: { timeZone: 'Pacific/Auckland'; weekday: 'Wednesday'; localTime: '12:00'; lateStartWindowHours: 24 };
  search: {
    provider: 'dataforseo-live'; languageCode: string; device: 'desktop'; os: 'windows';
    zoom: number; depth: 100; scoredDepth: 20; searchThisArea: true; searchPlaces: false; scoringVersion: 1;
  };
  limits: {
    maxJobsPerScan: number; monthlyBudgetMicrousd: number; developmentPhaseBudgetMicrousd: number;
    reservationPerJobMicrousd: 2500; maxProviderResponseBytes: number; providerTimeoutSeconds: number;
    automaticPaidAttemptsPerJob: 1;
  };
  retention: { resultMonths: 13; rawProviderResponses: false };
}
export interface GridPoint {
  pointIndex: number; row: number; column: number; latitude: number; longitude: number;
}
export interface PreparedKeyword { id: string; term: string; seriesKey: string }
export interface PreparedConfig {
  id: string; revision: number; sourceCommit: string; createdAt: number; config: TrackerConfig;
  points: GridPoint[]; keywords: PreparedKeyword[]; expectedJobs: number;
}
export class ConfigValidationError extends Error {
  constructor(message: string) { super(message); this.name = 'ConfigValidationError'; }
}
function fail(message: string): never { throw new ConfigValidationError(message); }
function object(value: unknown, keys: readonly string[], label: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail(`${label} must be an object`);
  const result = value as Record<string, unknown>;
  for (const key of Object.keys(result)) if (!keys.includes(key)) fail(`Unknown ${label}.${key}`);
  return result;
}
function text(value: unknown, label: string, max = 100): string {
  if (typeof value !== 'string') fail(`${label} must be a string`);
  const normalized = value.normalize('NFC').replace(/\s+/gu, ' ').trim();
  if (!normalized || [...normalized].length > max || /[\u0000-\u001f\u007f]/u.test(normalized)) fail(`Invalid ${label}`);
  return normalized;
}
function number(value: unknown, label: string, min: number, max: number, integral = false): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max ||
      (integral && !Number.isSafeInteger(value))) fail(`Invalid ${label}`);
  return value;
}
function exact<T extends string | number | boolean>(value: unknown, expected: T, label: string): T {
  if (value !== expected) fail(`${label} must be ${String(expected)}`);
  return expected;
}
function cid(value: unknown, label: string): string {
  if (typeof value !== 'string' || !/^[1-9][0-9]{0,19}$/u.test(value) || BigInt(value) > 18_446_744_073_709_551_615n) {
    fail(`${label} must be a positive uint64 decimal string`);
  }
  return value;
}
/** Rejects unknown/unsupported options instead of silently changing measurement semantics. */
export function validateConfig(value: unknown): TrackerConfig {
  const root = object(value, ['schemaVersion', 'enabled', 'business', 'keywords', 'grid', 'schedule', 'search', 'limits', 'retention'], 'config');
  const business = object(root.business, ['id', 'name', 'target', 'referenceCid', 'centre', 'identityProvenance'], 'business');
  const target = object(business.target, ['kind', 'value'], 'business.target');
  const centre = object(business.centre, ['latitude', 'longitude'], 'business.centre');
  const grid = object(root.grid, ['size', 'spacingMetres', 'excludedPointIndexes'], 'grid');
  const schedule = object(root.schedule, ['timeZone', 'weekday', 'localTime', 'lateStartWindowHours'], 'schedule');
  const search = object(root.search, ['provider', 'languageCode', 'device', 'os', 'zoom', 'depth', 'scoredDepth', 'searchThisArea', 'searchPlaces', 'scoringVersion'], 'search');
  const limits = object(root.limits, ['maxJobsPerScan', 'monthlyBudgetMicrousd', 'developmentPhaseBudgetMicrousd', 'reservationPerJobMicrousd', 'maxProviderResponseBytes', 'providerTimeoutSeconds', 'automaticPaidAttemptsPerJob'], 'limits');
  const retention = object(root.retention, ['resultMonths', 'rawProviderResponses'], 'retention');
  const id = text(business.id, 'business.id', 80);
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/u.test(id)) fail('business.id must be an application slug');
  if (target.kind !== 'place_id' && target.kind !== 'cid') fail('Unsupported target kind');
  const identity = target.kind === 'cid' ? cid(target.value, 'target.value') : text(target.value, 'target.value', 200);
  if (target.kind === 'place_id' && !/^[A-Za-z0-9_-]{8,200}$/u.test(identity)) fail('Invalid Place ID');
  if (!Array.isArray(root.keywords) || root.keywords.length < 1 || root.keywords.length > 10) fail('Expected 1-10 keywords');
  const keywords = root.keywords.map((keyword) => text(keyword, 'keyword'));
  if (new Set(keywords).size !== keywords.length) fail('Duplicate normalized keyword');
  if (![3, 5, 7, 9].includes(grid.size as number)) fail('Unsupported grid size');
  const size = grid.size as TrackerConfig['grid']['size'];
  if (!Array.isArray(grid.excludedPointIndexes)) fail('grid.excludedPointIndexes must be an array');
  const exclusions = grid.excludedPointIndexes.map((point) => number(point, 'excluded point', 0, size ** 2 - 1, true));
  if (new Set(exclusions).size !== exclusions.length || exclusions.length === size ** 2) fail('Invalid excluded point set');
  const maxJobs = number(limits.maxJobsPerScan, 'maxJobsPerScan', 1, MAX_JOBS_PER_SCAN, true);
  const expectedJobs = (size ** 2 - exclusions.length) * keywords.length;
  if (expectedJobs > maxJobs) fail('Planned jobs exceed the configured scan ceiling');
  if (typeof root.enabled !== 'boolean') fail('enabled must be boolean');
  const language = text(search.languageCode, 'languageCode', 12);
  if (!/^[a-z]{2,3}(?:-[A-Za-z]{2,4})?$/u.test(language)) fail('Invalid languageCode');
  const parsed: TrackerConfig = {
    schemaVersion: exact(root.schemaVersion, 1, 'schemaVersion'), enabled: root.enabled,
    business: {
      id, name: text(business.name, 'business.name', 200), target: { kind: target.kind, value: identity },
      centre: { latitude: number(centre.latitude, 'latitude', -85, 85), longitude: number(centre.longitude, 'longitude', -180, 180) },
      identityProvenance: text(business.identityProvenance, 'identityProvenance', 1000),
    },
    keywords,
    grid: { size, spacingMetres: number(grid.spacingMetres, 'spacingMetres', 100, 2000, true), excludedPointIndexes: exclusions.sort((a, b) => a - b) },
    schedule: { timeZone: exact(schedule.timeZone, 'Pacific/Auckland', 'timeZone'), weekday: exact(schedule.weekday, 'Wednesday', 'weekday'), localTime: exact(schedule.localTime, '12:00', 'localTime'), lateStartWindowHours: exact(schedule.lateStartWindowHours, 24, 'lateStartWindowHours') },
    search: {
      provider: exact(search.provider, 'dataforseo-live', 'provider'), languageCode: language,
      device: exact(search.device, 'desktop', 'device'), os: exact(search.os, 'windows', 'os'),
      zoom: number(search.zoom, 'zoom', 3, 21, true), depth: exact(search.depth, 100, 'depth'),
      scoredDepth: exact(search.scoredDepth, 20, 'scoredDepth'), searchThisArea: exact(search.searchThisArea, true, 'searchThisArea'),
      searchPlaces: exact(search.searchPlaces, false, 'searchPlaces'), scoringVersion: exact(search.scoringVersion, 1, 'scoringVersion'),
    },
    limits: {
      maxJobsPerScan: maxJobs, monthlyBudgetMicrousd: number(limits.monthlyBudgetMicrousd, 'monthlyBudgetMicrousd', 0, APPLICATION_MONTHLY_CAP_MICROUSD, true),
      developmentPhaseBudgetMicrousd: number(limits.developmentPhaseBudgetMicrousd, 'developmentPhaseBudgetMicrousd', 0, DEVELOPMENT_CAP_MICROUSD, true),
      reservationPerJobMicrousd: exact(limits.reservationPerJobMicrousd, 2500, 'reservationPerJobMicrousd'),
      maxProviderResponseBytes: number(limits.maxProviderResponseBytes, 'maxProviderResponseBytes', 1024, 1_048_576, true),
      providerTimeoutSeconds: number(limits.providerTimeoutSeconds, 'providerTimeoutSeconds', 1, 20, true),
      automaticPaidAttemptsPerJob: exact(limits.automaticPaidAttemptsPerJob, 1, 'automaticPaidAttemptsPerJob'),
    },
    retention: { resultMonths: exact(retention.resultMonths, 13, 'resultMonths'), rawProviderResponses: exact(retention.rawProviderResponses, false, 'rawProviderResponses') },
  };
  if (business.referenceCid !== undefined) parsed.business.referenceCid = cid(business.referenceCid, 'referenceCid');
  return parsed;
}

const EARTH_RADIUS_METRES = 6_371_008.8;
const radians = (degrees: number): number => degrees * Math.PI / 180;
const degrees = (radiansValue: number): number => radiansValue * 180 / Math.PI;
/** Great-circle destination for the north/east offset; row 0 is north, column 0 west. */
export function generateGrid(config: TrackerConfig): GridPoint[] {
  const points: GridPoint[] = [];
  const { size, spacingMetres, excludedPointIndexes } = config.grid;
  const middle = (size - 1) / 2;
  const lat = radians(config.business.centre.latitude);
  const lng = radians(config.business.centre.longitude);
  const excluded = new Set(excludedPointIndexes);
  for (let row = 0; row < size; row += 1) for (let column = 0; column < size; column += 1) {
    const pointIndex = row * size + column;
    if (excluded.has(pointIndex)) continue;
    const north = (middle - row) * spacingMetres;
    const east = (column - middle) * spacingMetres;
    const distance = Math.hypot(north, east) / EARTH_RADIUS_METRES;
    const bearing = Math.atan2(east, north);
    const destinationLat = Math.asin(Math.sin(lat) * Math.cos(distance) + Math.cos(lat) * Math.sin(distance) * Math.cos(bearing));
    const destinationLng = lng + Math.atan2(Math.sin(bearing) * Math.sin(distance) * Math.cos(lat), Math.cos(distance) - Math.sin(lat) * Math.sin(destinationLat));
    const latitude = Number(degrees(destinationLat).toFixed(7));
    const longitude = Number((((degrees(destinationLng) + 540) % 360) - 180).toFixed(7));
    if (Math.abs(latitude) > 85) fail('Grid extends beyond the supported latitude range');
    points.push({ pointIndex, row, column, latitude, longitude });
  }
  return points;
}
/** Standard SHA-256 through WebCrypto; only identifies canonical settings. */
async function sha256(value: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}
export async function prepareConfig(value: unknown, metadata: { id: string; revision: number; sourceCommit: string; createdAt: number }): Promise<PreparedConfig> {
  const config = validateConfig(value);
  if (!/^[A-Za-z0-9_-]{1,100}$/u.test(metadata.id)) fail('Invalid config ID');
  number(metadata.revision, 'revision', 1, Number.MAX_SAFE_INTEGER, true);
  number(metadata.createdAt, 'createdAt', 0, Number.MAX_SAFE_INTEGER, true);
  if (!/^[a-f0-9]{7,64}$/u.test(metadata.sourceCommit)) fail('sourceCommit must be a Git commit ID');
  const points = generateGrid(config);
  const keywords = await Promise.all(config.keywords.map(async (term, index) => ({
    id: `${metadata.id}:keyword:${index}`, term,
    seriesKey: await sha256(JSON.stringify({
      version: 1, target: config.business.target, keyword: term, points,
      search: config.search, parserVersion: 1, schedule: config.schedule,
    })),
  })));
  return { ...metadata, config, points, keywords, expectedJobs: points.length * keywords.length };
}
