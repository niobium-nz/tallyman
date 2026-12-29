// Resolve one passed staging deployment without changing the sealed build identity.
import { gateError } from './private-files.mjs';

const check = (value, code) => { if (!value) gateError(code); };
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const digest = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const version = value => typeof value === 'string' && /^[A-Za-z0-9-]{8,128}$/.test(value);
const exact = (value, keys) => object(value) && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));

function parse(raw) {
  check(typeof raw === 'string' && Buffer.byteLength(raw) <= 65536, 'fixture_release_record_invalid');
  try { const value = JSON.parse(raw); check(object(value), 'fixture_release_record_invalid'); return value; }
  catch { gateError('fixture_release_record_invalid'); }
}
function passed(record, release, bytesDigest, requireBytes = false) {
  check(record.schemaVersion === 1 && record.environment === 'staging' && record.state === 'passed' && record.scansPaused === true &&
    record.commit === release.commit && record.runId === release.runId && record.runAttempt === release.runAttempt &&
    record.artifactDigest === release.artifactDigest && version(record.deployedVersion), 'fixture_release_not_passed');
  check((!requireBytes && !Object.hasOwn(record, 'bytesDigest')) || record.bytesDigest === bytesDigest, 'fixture_release_bytes_mismatch');
}

/** The caller verifies the sealed artifact. Historical originals may predate bytesDigest. */
export async function resolveFixtureRelease({ operator, release, bytesDigest }) {
  check(object(release) && typeof release.commit === 'string' && /^[a-f0-9]{40}$/.test(release.commit) &&
    typeof release.runId === 'string' && /^\d{1,30}$/.test(release.runId) &&
    typeof release.runAttempt === 'string' && /^\d{1,10}$/.test(release.runAttempt) &&
    digest(release.artifactDigest) && digest(bytesDigest) && version(release.versionId), 'invalid_fixture_release');
  const originalId = `release-${release.runId}-${release.runAttempt}-staging`;
  const originals = await operator.query("SELECT id,details_json FROM audit_events WHERE id=? AND event_type='release_record' AND subject_id='release'", [originalId]);
  check(originals.length === 1 && originals[0].id === originalId, 'fixture_release_record_missing');
  const originalRaw = originals[0].details_json, original = parse(originalRaw);
  passed(original, release, bytesDigest);
  check(!Object.hasOwn(original, 'restoration'), 'fixture_release_original_is_restoration');
  if (original.deployedVersion === release.versionId) {
    return { recordId: originalId, recordRaw: originalRaw, record: original, originalId, originalRaw, original };
  }
  const records = await operator.query(`SELECT id,details_json FROM audit_events WHERE event_type='release_record' AND subject_id='release'
    AND json_extract(details_json,'$.deployedVersion')=?
    AND json_extract(details_json,'$.restoration.originalReleaseId')=? LIMIT 2`, [release.versionId, originalId]);
  check(records.length === 1, 'fixture_restoration_record_missing_or_ambiguous');
  const recordId = records[0].id, recordRaw = records[0].details_json, record = parse(recordRaw);
  passed(record, release, bytesDigest, true);
  const restoration = record.restoration;
  check(record.deployedVersion === release.versionId && exact(restoration, ['id', 'originalReleaseId', 'originalReleaseRecord']) &&
    typeof restoration.id === 'string' && /^[a-z0-9][a-z0-9-]{0,31}$/.test(restoration.id) &&
    restoration.originalReleaseId === originalId && restoration.originalReleaseRecord === originalRaw &&
    recordId === `${originalId}-restore-${restoration.id}`, 'fixture_restoration_record_invalid');
  return { recordId, recordRaw, record, originalId, originalRaw, original };
}
