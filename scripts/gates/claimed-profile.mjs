// Reuse only the profile recorded before the genuine unpaid claims were made.
import { isDeepStrictEqual as same } from 'node:util';
import { resolveFixtureRelease } from './release-record.mjs';
import { verifyInheritanceSource } from '../ops/worker-version.mjs';
import { gateError } from './private-files.mjs';

const check = (value, code) => { if (!value) gateError(code); };
const integer = value => Number.isSafeInteger(value) && value > 0;
const exact = (value, keys) => value && typeof value === 'object' && !Array.isArray(value) &&
  Object.keys(value).sort().join(',') === [...keys].sort().join(',');

/** The activation builder separately validates the exact claim receipt and natural expiry. */
export function validateClaimPreparation(value, prepared, until, now) {
  check(exact(value, ['schemaVersion', 'operation', 'state', 'createdAt', 'completedAt', 'prepared', 'profile',
    'claimReceipt', 'queueSnapshot', 'artifactDigest', 'bytesDigest', 'scansPaused', 'workerHardOff']) &&
    value.schemaVersion === 1 && value.operation === 'prepare_staging_claims' && value.state === 'claims_prepared' &&
    value.scansPaused === true && value.workerHardOff === true && same(value.prepared, prepared) &&
    value.artifactDigest === prepared.artifactDigest && value.bytesDigest === prepared.bytesDigest &&
    integer(value.createdAt) && integer(value.completedAt) && value.createdAt >= prepared.completedAt &&
    value.completedAt >= value.createdAt && value.completedAt <= now &&
    exact(value.queueSnapshot, ['stableConfig', 'currentPaused']) && value.queueSnapshot.currentPaused === true,
  'activation_claim_preparation_invalid');
  const profile = value.profile, receipt = value.claimReceipt;
  check(exact(profile, ['schemaVersion', 'operation', 'state', 'createdAt', 'environment', 'runId', 'stage', 'until',
    'fixtureScenario', 'artifactDigest', 'bytesDigest', 'commit', 'releaseRunId', 'releaseRunAttempt', 'beforeVersion',
    'journalId', 'target', 'scanIds', 'approvalId', 'quiescenceVerified', 'completedAt', 'afterVersion', 'bindingsAfter',
    'scansPaused', 'workerHardOff']) && profile.schemaVersion === 1 &&
    profile.operation === 'configure_staging_fixture_profile' && profile.state === 'configured' &&
    profile.environment === 'staging' && profile.runId === prepared.request.runId && profile.stage === 'oversized' &&
    profile.until === until && profile.fixtureScenario === 'oversized' &&
    profile.artifactDigest === prepared.artifactDigest && profile.bytesDigest === prepared.bytesDigest &&
    profile.commit === prepared.request.release.commit && profile.releaseRunId === prepared.request.release.runId &&
    profile.releaseRunAttempt === prepared.request.release.runAttempt && profile.beforeVersion === prepared.request.release.versionId &&
    profile.journalId === `staging-fixture-profile-${prepared.request.runId}-oversized` &&
    same(profile.target, prepared.target) && same(profile.scanIds, prepared.scanIds) && profile.approvalId === prepared.approvalId &&
    profile.quiescenceVerified === true && profile.scansPaused === true && profile.workerHardOff === true &&
    integer(profile.createdAt) && integer(profile.completedAt) && profile.createdAt >= value.createdAt &&
    profile.completedAt >= profile.createdAt && profile.completedAt <= receipt?.claimedAt && receipt.claimedAt <= value.completedAt &&
    typeof profile.afterVersion === 'string' && /^[a-f0-9-]{36}$/i.test(profile.afterVersion) && Array.isArray(profile.bindingsAfter),
  'activation_claim_profile_invalid');
  return value;
}

/** Read-only. A reused profile must retain its exact private and durable receipts. */
export async function verifyClaimProfile({ api, operator, prepared, claims }) {
  const profile = claims.profile;
  const release = await resolveFixtureRelease({ operator, release: prepared.request.release, bytesDigest: prepared.bytesDigest });
  const { bindingsAfter, ...record } = profile;
  const rows = await operator.query("SELECT details_json FROM audit_events WHERE id=? AND event_type='staging_fixture_profile' AND subject_id=?",
    [profile.journalId, prepared.approvalId]);
  check(rows.length === 1 && rows[0].details_json === JSON.stringify(record), 'activation_claim_profile_journal_mismatch');
  const marker = await operator.query("SELECT details_json FROM audit_events WHERE id=? AND event_type='staging_fixture_claims_prepared' AND subject_id=?",
    [claims.claimReceipt.claimApprovalId, prepared.approvalId]);
  check(marker.length === 1 && marker[0].details_json === JSON.stringify(claims.claimReceipt), 'activation_claim_marker_mismatch');
  const current = await operator.bindings();
  check(same([...current.bindings].sort((a, b) => a.name.localeCompare(b.name)),
    [...bindingsAfter].sort((a, b) => a.name.localeCompare(b.name))), 'activation_claim_profile_binding_drift');
  const source = await verifyInheritanceSource(api, operator.worker, current.bindings);
  check(source.version === profile.afterVersion, 'activation_claim_profile_version_drift');
  // Prepend this read-only assertion to the activation batch. External reads alone
  // cannot keep these durable source associations stable across later awaits.
  const guard = { sql: `SELECT CASE WHEN
      EXISTS(SELECT 1 FROM audit_events WHERE id=? AND event_type='staging_fixture_profile' AND subject_id=? AND details_json=?)
      AND EXISTS(SELECT 1 FROM audit_events WHERE id=? AND event_type='release_record' AND subject_id='release' AND details_json=?)
      AND EXISTS(SELECT 1 FROM audit_events WHERE id=? AND event_type='release_record' AND subject_id='release' AND details_json=?)
      THEN 1 ELSE json_extract('profile_guard_failed','$') END AS profileVerified`,
    params: [profile.journalId, prepared.approvalId, JSON.stringify(record),
      release.recordId, release.recordRaw, release.originalId, release.originalRaw] };
  return { profile, guard };
}
