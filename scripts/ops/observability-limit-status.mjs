// Optional account-level diagnostic only. No CLI, default capture, or admission.
import { CloudflareAPI } from '../infra/cloudflare.mjs';

const DAY = 86400000;
const exact = (v, keys) => v !== null && typeof v === 'object' && !Array.isArray(v) &&
  Object.keys(v).length === keys.length && keys.every(key => Object.hasOwn(v, key));
const time = v => Number.isSafeInteger(v) && v > 0 && v < 8640000000000000 - DAY;
const utc = v => typeof v === 'string' &&
  /^\d{4}-\d{2}-\d{2}T00:00:00(?:\.0{1,3})?Z$(?![\s\S])/.test(v);
const output = status => Object.freeze({ status, disposition: 'diagnostic_only', headroom: 'not_evaluated' });
const unavailable = () => output('unavailable');

function project(envelope, before, after) {
  if (!time(before) || !time(after) || after < before || after - before > 30000 ||
      Math.floor(before / DAY) !== Math.floor(after / DAY) ||
      !exact(envelope, ['success', 'errors', 'messages', 'result']) || envelope.success !== true ||
      !Array.isArray(envelope.errors) || envelope.errors.length !== 0 ||
      !Array.isArray(envelope.messages) || envelope.messages.length > 1 ||
      !envelope.messages.every(m => exact(m, ['message']) && m.message === 'Successful request')) return unavailable();
  const r = envelope.result;
  if (!exact(r, ['limit', 'plan', 'resets_at', 'sample_rate', 'status']) ||
      r.plan !== 'free' || !exact(r.limit, ['daily', 'unit']) ||
      !Number.isSafeInteger(r.limit.daily) || r.limit.daily <= 0 ||
      !['events', 'bytes'].includes(r.limit.unit) ||
      typeof r.sample_rate !== 'number' || !Number.isFinite(r.sample_rate) ||
      r.sample_rate < 0 || r.sample_rate > 1 || Object.is(r.sample_rate, -0)) return unavailable();
  if (r.status === 'normal' && r.sample_rate === 1 && r.resets_at === null) return output('normal');
  if (r.status === 'limited' && r.sample_rate === 0 && utc(r.resets_at) &&
      Date.parse(r.resets_at) === (Math.floor(after / DAY) + 1) * DAY) return output('limited');
  if (r.status === 'restricted' && r.sample_rate < 1 && r.resets_at === null) return output('restricted');
  return unavailable();
}

/** Reuse the caller's existing scoped CloudflareAPI; one fixed GET, no fallback.
 * Caller must independently verify the intended account and its authority
 * before invoking. No status implies any positive headroom or gate authority.
 */
export async function readObservabilityLimitStatus({ api, accountId, now = Date.now, ...extra } = {}) {
  try {
    if (Object.keys(extra).length || !(api instanceof CloudflareAPI) ||
        typeof accountId !== 'string' || !/^[a-f0-9]{32}$/i.test(accountId) || accountId.length !== 32 ||
        typeof now !== 'function') return unavailable();
    const before = now();
    if (!time(before)) return unavailable();
    const envelope = await api.request('GET', `/accounts/${accountId}/observability/usage/limit`);
    return project(envelope, before, now());
  } catch { return unavailable(); }
}
