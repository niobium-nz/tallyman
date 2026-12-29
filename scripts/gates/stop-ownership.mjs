// Run-specific cleanup authority. Generic incident pause remains a separate operator command.
import { isDeepStrictEqual as same } from 'node:util';
import { verifyInheritanceSource } from '../ops/worker-version.mjs';
import { gateError } from './private-files.mjs';

const check = (condition, code) => { if (!condition) gateError(code); };
const integer = value => Number.isSafeInteger(value) && value > 0;
const uuid = value => typeof value === 'string' && /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(value);
const inventory = bindings => [...bindings].filter(binding => binding.name !== 'SCANS_ENABLED').sort((a, b) => a.name.localeCompare(b.name));
const CRON = '*/15 * * * *';

export async function inspectStopOwnership({ api, operator, state, peer, activation, cohort, source, at, baseline }) {
  const profileId = `staging-fixture-profile-${activation.runId}-${activation.stage}`, activationId = `${cohort.approvalId}-activated`;
  const profiles = await operator.query("SELECT id,created_at,details_json FROM audit_events WHERE event_type='staging_fixture_profile' AND subject_id=?", [cohort.approvalId]);
  const activated = await operator.query("SELECT id,created_at,details_json FROM audit_events WHERE event_type='staging_fixture_activated' AND subject_id=?", [cohort.approvalId]);
  check(profiles.length <= 1 && activated.length <= 1, 'fixture_stop_ambiguous_association');
  const profileRaw = profiles[0]?.details_json ?? null, activationRaw = activated[0]?.details_json ?? null;
  let profile = null;
  if (profileRaw !== null) {
    profile = JSON.parse(profileRaw);
    const release = JSON.parse(source.releaseRecord);
    check(profiles[0].id === profileId && profile.schemaVersion === 1 && profile.operation === 'configure_staging_fixture_profile' &&
      profile.state === 'configured' && profile.environment === 'staging' && profile.runId === activation.runId && profile.stage === activation.stage &&
      profile.until === activation.until && profile.fixtureScenario === (activation.stage === 'pilot' ? 'near_limit' : 'oversized') &&
      profile.artifactDigest === activation.artifactDigest && profile.bytesDigest === activation.bytesDigest &&
      profile.commit === source.commit && profile.releaseRunId === release.runId && profile.releaseRunAttempt === release.runAttempt &&
      profile.beforeVersion === activation.sourceVersion && profile.journalId === profileId && same(profile.target, activation.target) &&
      same(profile.scanIds, cohort.scanIds) && profile.approvalId === cohort.approvalId && profile.quiescenceVerified === true &&
      profile.scansPaused === true && profile.workerHardOff === true && integer(profile.createdAt) && integer(profile.completedAt) &&
      profile.createdAt <= profile.completedAt && profile.completedAt === profiles[0].created_at && profile.completedAt <= at &&
      profile.completedAt < activation.until && uuid(profile.afterVersion), 'fixture_stop_profile_mismatch');
    if (activation.profile) {
      const { bindingsAfter, ...stored } = activation.profile;
      check(JSON.stringify(stored) === profileRaw && Array.isArray(bindingsAfter), 'fixture_stop_profile_mismatch');
      profile = activation.profile;
    } else {
      const version = await api.get(`${operator.worker}/versions/${profile.afterVersion}`);
      check(version?.id === profile.afterVersion && Array.isArray(version.resources?.bindings), 'fixture_stop_profile_version_unavailable');
      profile = { ...profile, bindingsAfter: version.resources.bindings };
    }
  }
  if (activationRaw !== null) {
    const value = JSON.parse(activationRaw), prepared = JSON.parse(source.preparedRecord);
    const expected = { schemaVersion: 1, runId: activation.runId, stage: activation.stage, sourceCommit: source.commit,
      artifactDigest: activation.artifactDigest, bytesDigest: activation.bytesDigest, preparedApprovalId: cohort.approvalId,
      scheduledAt: prepared.scheduledAt, activatedAt: activated[0].created_at, until: activation.until, scanIds: cohort.scanIds,
      configIds: cohort.configIds, businessIds: cohort.businessIds, jobs: prepared.jobs, reservedMicrousd: prepared.reservedMicrousd,
      phase: 'development', providerMode: 'fixture', ...(activation.claimReceipt ? { claimApprovalId: activation.claimReceipt.claimApprovalId } : {}) };
    check(profile && activated[0].id === activationId && integer(activated[0].created_at) && activated[0].created_at >= activation.createdAt &&
      activated[0].created_at < activation.until && activated[0].created_at <= at && same(value, expected), 'fixture_stop_activation_mismatch');
  }
  if (activation.state === 'activated') check(profile && activationRaw !== null && uuid(activation.activatedVersion) &&
    integer(activation.completedAt) && activation.completedAt >= activated[0].created_at && activation.completedAt <= at,
  'fixture_stop_activation_mismatch');
  const bindings = (await operator.bindings()).bindings, text = name => bindings.find(binding => binding.name === name && binding.type === 'plain_text')?.text;
  check(bindings.find(binding => binding.name === 'JOBS')?.type === 'queue' && bindings.find(binding => binding.name === 'JOBS').queue_name === state.queue.name &&
    !bindings.some(binding => binding.id === peer.database.id || binding.queue_name === peer.queue.name) &&
    text('ENVIRONMENT') === 'staging' && text('APPLICATION_VERSION') === source.commit && text('PROVIDER_MODE') === 'fixture' &&
    text('LOCAL_IDENTITY') === 'false' && ['true', 'false'].includes(text('SCANS_ENABLED')) &&
    !bindings.some(binding => binding.name.toUpperCase().startsWith('DATAFORSEO')) &&
    !bindings.some(binding => binding.name === 'RECOVERY_LOCK' && (binding.type !== 'plain_text' || !['', 'clear'].includes(binding.text))),
  'fixture_stop_worker_mismatch');
  const current = await verifyInheritanceSource(api, operator.worker, bindings);
  const response = await api.get(`${operator.worker}/schedules`), cron = response?.schedules ?? response;
  check(Array.isArray(cron) && (cron.length === 0 || (cron.length === 1 && cron[0]?.cron === CRON)), 'fixture_stop_unrelated_cron');
  const rows = await operator.query(`SELECT o.scans_paused,r.active,
    (SELECT COUNT(*) FROM businesses WHERE enabled<>0 AND id NOT IN(SELECT value FROM json_each(?))) AS other_enabled,
    (SELECT COUNT(*) FROM jobs WHERE state IN('pending','claimed','request_started') AND scan_id NOT IN(SELECT value FROM json_each(?))) AS other_jobs,
    (SELECT COUNT(*) FROM scans WHERE state IN('planned','running') AND id NOT IN(SELECT value FROM json_each(?))) AS other_scans,
    (SELECT COUNT(*) FROM businesses WHERE enabled<>0) AS enabled FROM operational_control o JOIN recovery_control r ON r.id=o.id WHERE o.id=1`,
  [JSON.stringify(cohort.businessIds), JSON.stringify(cohort.scanIds), JSON.stringify(cohort.scanIds)]);
  check(rows.length === 1 && [0, 1].includes(rows[0].scans_paused) && rows[0].active === 0 && rows[0].other_enabled === 0 &&
    rows[0].other_jobs === 0 && rows[0].other_scans === 0, 'fixture_stop_cohort_not_exclusive');
  if (profile) {
    check(text('FIXTURE_SCENARIO') === profile.fixtureScenario && text('STAGING_BENCHMARK_UNTIL') === String(profile.until) &&
      same(inventory(bindings), inventory(profile.bindingsAfter)), 'fixture_stop_profile_binding_drift');
  } else check(activation.state === 'intent' && activationRaw === null && cron.length === 0 && rows[0].scans_paused === 1 &&
    rows[0].enabled === 0 && text('SCANS_ENABLED') === 'false', 'fixture_stop_profile_ownership_unknown');
  if (baseline) check(text('SCANS_ENABLED') === 'false' && rows[0].scans_paused === 1 && profileRaw === baseline.profileRaw &&
    activationRaw === baseline.activationRaw && same(inventory(bindings), inventory(baseline.bindings)), 'fixture_stop_ownership_changed');
  else if (activation.state === 'activated') check(current.version === activation.activatedVersion, 'fixture_stop_active_version_changed');
  return { version: current.version, bindings, profileId, profileRaw, activationId, activationRaw, cron: cron.map(value => value.cron) };
}
