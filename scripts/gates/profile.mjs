// Configure only a bounded staging fixture profile. This never activates collection.
import { validateManifest } from '../infra/reconcile.mjs';
import { inspectDeployment } from '../release/deploy.mjs';
import { RemoteOperations } from '../ops/control.mjs';
import { verifyInheritanceSource } from '../ops/worker-version.mjs';
import { validateRequest } from './prepare-fixtures.mjs';
import { buildFixtureBatch } from './fixture.mjs';
import { resolveFixtureRelease } from './release-record.mjs';
import { gateError } from './private-files.mjs';

const check = (value, code) => { if (!value) gateError(code); };
const mutable = new Set(['FIXTURE_SCENARIO', 'STAGING_BENCHMARK_UNTIL']);
const integer = value => Number.isSafeInteger(value) && value > 0;
function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([key, item]) => [key, canonical(item)]));
  return value;
}
const same = (a, b) => JSON.stringify(canonical(a)) === JSON.stringify(canonical(b));
const inventory = bindings => bindings.filter(binding => !mutable.has(binding.name)).sort((a, b) => a.name.localeCompare(b.name));
const touched = `(j.state<>'pending' OR j.paid_attempts<>0 OR j.claim_token IS NOT NULL OR j.lease_until IS NOT NULL OR
  j.last_enqueued_at IS NOT NULL OR j.started_at IS NOT NULL OR j.finished_at IS NOT NULL OR j.outcome IS NOT NULL OR
  j.rank IS NOT NULL OR j.observed_at IS NOT NULL OR j.provider_task_id IS NOT NULL OR j.provider_cost_microusd IS NOT NULL OR j.error_code IS NOT NULL)`;

async function validatePrepared(prepared, state, peer, at, until) {
  validateManifest(state, 'staging', peer); validateManifest(peer, 'production', state);
  check(state.environment === 'staging' && peer.environment === 'production' && state.ownership.workerCreated && peer.ownership.workerCreated,
    'fixture_profile_staging_required');
  for (const target of [state, peer]) check(target.database.id && target.queue.id && target.domain.id &&
    target.access.applicationId && target.access.policyId && target.access.servicePolicyId && target.access.audience && target.access.issuer,
  'fixture_profile_incomplete_ownership');
  check(prepared?.schemaVersion === 1 && prepared.operation === 'prepare_staging_fixtures' && prepared.state === 'prepared' &&
    prepared.scansPaused === true && prepared.workerHardOff === true && integer(prepared.createdAt) &&
    integer(prepared.completedAt) && prepared.completedAt >= prepared.createdAt && prepared.completedAt <= at,
  'fixture_profile_invalid_preparation');
  const request = validateRequest(prepared.request);
  check(prepared.target?.environment === 'staging' && prepared.target.workerName === state.workerName &&
    prepared.target.databaseId === state.database.id && prepared.target.queueId === state.queue.id &&
    prepared.artifactDigest === request.release.artifactDigest && typeof prepared.bytesDigest === 'string' &&
    /^[a-f0-9]{64}$/.test(prepared.bytesDigest), 'fixture_profile_preparation_target_mismatch');
  check(integer(until) && until > at && until > request.scheduledAt && until <= at + 26 * 3600 &&
    until <= request.scheduledAt + 26 * 3600, 'fixture_profile_invalid_deadline');
  const batch = await buildFixtureBatch({ runId: request.runId, stage: request.stage, scheduledAt: request.scheduledAt,
    sourceCommit: request.release.commit, now: prepared.createdAt });
  check(same(batch.expected, prepared.expected) && same(batch.scanIds, prepared.scanIds) && same(batch.configIds, prepared.configIds) &&
    same(batch.businessIds, prepared.businessIds) && batch.approvalId === prepared.approvalId, 'fixture_profile_preparation_mismatch');
  return batch;
}

async function inspectWorker(context) {
  const { api, accountId, state, peer, prepared, ownerEmail, clientId, operator, at } = context;
  const deployed = await inspectDeployment(api, accountId, state, peer,
    { requireNoExternalStagingLogSinks: true, after: true, commit: prepared.request.release.commit, ownerEmail, clientId, nowMs: at * 1000 });
  const settings = await operator.bindings(), text = name => settings.bindings.find(binding => binding.name === name && binding.type === 'plain_text')?.text;
  check(!settings.bindings.some(binding => binding.name.toUpperCase().startsWith('DATAFORSEO')), 'fixture_profile_provider_binding');
  check(text('SCANS_ENABLED') === 'false' && text('ENVIRONMENT') === 'staging' && text('PROVIDER_MODE') === 'fixture' &&
    text('LOCAL_IDENTITY') === 'false' && text('APPLICATION_VERSION') === prepared.request.release.commit &&
    !settings.bindings.some(binding => binding.name === 'RECOVERY_LOCK' &&
      (binding.type !== 'plain_text' || !['', 'clear'].includes(binding.text))), 'fixture_profile_worker_not_paused');
  check(deployed.hardOff && settings.bindings.every(binding => typeof binding.type === 'string' &&
    (!mutable.has(binding.name) || (binding.type === 'plain_text' && typeof binding.text === 'string'))), 'fixture_profile_binding_inventory_invalid');
  return { version: deployed.version, bindings: settings.bindings };
}

async function inspectDatabase({ operator, prepared, batch, journalId }) {
  const ids = JSON.stringify(batch.scanIds);
  const controls = await operator.query(`SELECT o.scans_paused,r.active AS recovery_active,
    (SELECT enabled FROM spending_phases WHERE id='development') AS development_enabled,
    (SELECT enabled FROM spending_phases WHERE id='production') AS production_enabled,
    (SELECT COUNT(*) FROM schedules) AS schedules,(SELECT COUNT(*) FROM businesses WHERE enabled<>0) AS enabled_businesses,
    (SELECT COUNT(*) FROM jobs WHERE state IN ('pending','claimed','request_started')) AS unfinished,
    (SELECT COUNT(*) FROM audit_events WHERE id=?) AS profile_records
    FROM operational_control o JOIN recovery_control r ON r.id=o.id WHERE o.id=1`, [journalId]);
  check(controls.length === 1 && controls[0].scans_paused === 1 && controls[0].recovery_active === 0 &&
    controls[0].development_enabled === 1 && controls[0].production_enabled === 0 && controls[0].schedules === 0 &&
    controls[0].enabled_businesses === 0 && controls[0].unfinished === batch.expected.jobs && controls[0].profile_records === 0,
  'fixture_profile_database_not_quiescent');
  const scans = await operator.query(`SELECT s.*,b.enabled AS business_enabled,c.revision,c.source_commit,c.config_json,
    (SELECT COUNT(*) FROM jobs j WHERE j.scan_id=s.id) AS jobs,
    (SELECT COUNT(*) FROM jobs j WHERE j.scan_id=s.id AND ${touched}) AS touched_jobs
    FROM scans s JOIN businesses b ON b.id=s.business_id JOIN configs c ON c.id=s.config_id
    WHERE s.id IN (SELECT value FROM json_each(?))`, [ids]);
  check(scans.length === batch.expected.scanCount, 'fixture_profile_scan_count');
  for (const wanted of batch.expected.scans) {
    const scan = scans.find(row => row.id === wanted.scanId);
    const definition = batch.statements.find(statement => statement.sql.startsWith('INSERT INTO configs(') && statement.params[0] === wanted.configId);
    check(scan && scan.config_id === wanted.configId && scan.business_id === wanted.businessId && scan.business_enabled === 0 &&
      scan.state === 'planned' && scan.expected_jobs === wanted.jobs && scan.jobs === wanted.jobs && scan.touched_jobs === 0 &&
      scan.reserved_microusd === wanted.reservedMicrousd && scan.unit_reservation_microusd === 2500 &&
      scan.spend_phase === 'development' && scan.budget_month === batch.expected.budgetMonth &&
      scan.scheduled_at === wanted.scheduledAt && scan.deadline_at === wanted.deadlineAt && scan.finished_at === null &&
      scan.revision === 1 && scan.source_commit === prepared.request.release.commit &&
      same(JSON.parse(scan.config_json), JSON.parse(definition.params[3])), 'fixture_profile_prepared_jobs_changed');
  }
  const releaseRecord = await resolveFixtureRelease({ operator, release: prepared.request.release, bytesDigest: prepared.bytesDigest });
  const approvals = await operator.query("SELECT details_json FROM audit_events WHERE id=? AND subject_id=? AND event_type='staging_fixture_prepared'",
    [batch.approvalId, batch.approvalId]);
  const statement = batch.statements[0];
  check(approvals.length === 1 && same(JSON.parse(approvals[0].details_json), JSON.parse(statement.params.at(-1))), 'fixture_profile_preparation_audit_mismatch');
  return { releaseRecord, preparationRecord: approvals[0].details_json };
}

async function journalProfile({ operator, prepared, batch, journalId }, result, database) {
  const { bindingsAfter: _bindings, ...record } = result;
  const details = JSON.stringify(record), ids = JSON.stringify(batch.scanIds), release = database.releaseRecord;
  await operator.query(`INSERT INTO audit_events(id,event_type,subject_id,created_at,details_json)
    VALUES(?,'staging_fixture_profile',?,?,CASE WHEN
      EXISTS(SELECT 1 FROM operational_control WHERE id=1 AND scans_paused=1)
      AND EXISTS(SELECT 1 FROM recovery_control WHERE id=1 AND active=0)
      AND EXISTS(SELECT 1 FROM spending_phases WHERE id='development' AND enabled=1)
      AND EXISTS(SELECT 1 FROM spending_phases WHERE id='production' AND enabled=0)
      AND NOT EXISTS(SELECT 1 FROM schedules) AND NOT EXISTS(SELECT 1 FROM businesses WHERE enabled<>0)
      AND (SELECT COUNT(*) FROM jobs WHERE state IN ('pending','claimed','request_started'))=?
      AND (SELECT COUNT(*) FROM jobs j WHERE j.scan_id IN(SELECT value FROM json_each(?)) AND NOT ${touched})=?
      AND (SELECT COUNT(*) FROM scans WHERE id IN(SELECT value FROM json_each(?)) AND state='planned')=?
      AND EXISTS(SELECT 1 FROM audit_events WHERE id=? AND event_type='release_record' AND subject_id='release' AND details_json=?)
      AND EXISTS(SELECT 1 FROM audit_events WHERE id=? AND event_type='release_record' AND subject_id='release' AND details_json=?)
      AND EXISTS(SELECT 1 FROM audit_events WHERE id=? AND event_type='staging_fixture_prepared' AND details_json=?)
      THEN ? ELSE 'fixture_profile_guard_failed' END)`,
  [journalId, batch.approvalId, result.completedAt, batch.expected.jobs, ids, batch.expected.jobs, ids, batch.expected.scanCount,
    release.recordId, release.recordRaw, release.originalId, release.originalRaw, batch.approvalId, database.preparationRecord, details]);
  const readback = await operator.query("SELECT details_json FROM audit_events WHERE id=? AND event_type='staging_fixture_profile' AND subject_id=?",
    [journalId, batch.approvalId]);
  check(readback.length === 1 && readback[0].details_json === details, 'fixture_profile_journal_readback_failed');
}

/** Caller verifies sealed bytes and supplies exclusive private-file callbacks before invoking this module. */
export async function configureFixtureProfile({ api, accountId, state, peer, prepared, ownerEmail, clientId, until,
  quiescenceVerified, now = () => Math.floor(Date.now() / 1000), recordIntent, recordResult }) {
  check(quiescenceVerified === true, 'fixture_profile_quiescence_required');
  check(typeof now === 'function' && typeof recordIntent === 'function' && typeof recordResult === 'function', 'fixture_profile_private_records_required');
  const at = now(); check(integer(at), 'fixture_profile_invalid_clock');
  const batch = await validatePrepared(prepared, state, peer, at, until);
  const operator = new RemoteOperations({ api, accountId, manifest: state, now });
  const journalId = `staging-fixture-profile-${prepared.request.runId}-${prepared.request.stage}`;
  const context = { api, accountId, state, peer, prepared, ownerEmail, clientId, operator, at, batch, journalId };
  const before = await inspectWorker(context), database = await inspectDatabase(context);
  check(before.version === prepared.request.release.versionId, 'fixture_profile_source_version_mismatch');
  const scenario = prepared.request.stage === 'pilot' ? 'near_limit' : 'oversized';
  const intent = { schemaVersion: 1, operation: 'configure_staging_fixture_profile', state: 'intent', createdAt: at,
    environment: 'staging', runId: prepared.request.runId, stage: prepared.request.stage, until,
    fixtureScenario: scenario, artifactDigest: prepared.artifactDigest, bytesDigest: prepared.bytesDigest,
    commit: prepared.request.release.commit, releaseRunId: prepared.request.release.runId,
    releaseRunAttempt: prepared.request.release.runAttempt, beforeVersion: before.version, journalId,
    target: prepared.target, scanIds: batch.scanIds, approvalId: batch.approvalId, quiescenceVerified: true };
  await recordIntent(intent);
  check(same(before, await inspectWorker(context)) && same(database, await inspectDatabase(context)), 'fixture_profile_target_changed');
  const bindings = before.bindings.filter(binding => !mutable.has(binding.name)).map(binding => ({ name: binding.name, type: 'inherit' }));
  bindings.push({ name: 'FIXTURE_SCENARIO', type: 'plain_text', text: scenario },
    { name: 'STAGING_BENCHMARK_UNTIL', type: 'plain_text', text: String(until) });
  const form = new FormData(); form.set('settings', new Blob([JSON.stringify({ bindings })], { type: 'application/json' }));
  const inherited = await verifyInheritanceSource(api, operator.worker, before.bindings);
  check(inherited.version === before.version, 'fixture_profile_source_version_mismatch');
  // Exactly one PATCH; even an ambiguous transport response must never be retried here.
  await api.write('PATCH', `${operator.worker}/settings`, form);
  const after = await inspectWorker(context);
  const verified = await verifyInheritanceSource(api, operator.worker, after.bindings);
  check(verified.version === after.version, 'fixture_profile_version_drift');
  check(same(inventory(before.bindings), inventory(after.bindings)), 'fixture_profile_binding_drift');
  for (const [name, text] of [['FIXTURE_SCENARIO', scenario], ['STAGING_BENCHMARK_UNTIL', String(until)]]) {
    check(after.bindings.filter(binding => binding.name === name && binding.type === 'plain_text' && binding.text === text).length === 1,
      'fixture_profile_readback_mismatch');
  }
  check(same(database, await inspectDatabase(context)), 'fixture_profile_database_changed');
  const completedAt = now(); check(integer(completedAt) && completedAt >= at && completedAt < until, 'fixture_profile_deadline_elapsed');
  const result = { ...intent, state: 'configured', completedAt, afterVersion: after.version,
    bindingsAfter: after.bindings, scansPaused: true, workerHardOff: true };
  await journalProfile(context, result, database);
  await recordResult(result);
  return result;
}
