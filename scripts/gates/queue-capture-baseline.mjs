// Canonical immutable cohort digest. Delivery records may only append before reviewed quiescence.
import { createHash } from 'node:crypto';
function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value !== null && typeof value === 'object') return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])]));
  return value;
}
export function queueCaptureBaselineDigest(rows) {
  const selected = Object.fromEntries(['configs','keywords','points','scans','jobs','audit'].map(key => [key,
    (key === 'audit' ? rows.audit.filter(row => row.event_type !== 'queue_delivery') : rows[key])
      .map(canonical).sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)))]));
  return createHash('sha256').update(JSON.stringify(canonical(selected))).digest('hex');
}
