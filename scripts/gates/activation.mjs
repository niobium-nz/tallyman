// Pure SQL builder. The caller verifies staging bindings, finite Worker expiry and current Free quota headroom.
import { isDeepStrictEqual } from 'node:util';
import { createHash } from 'node:crypto';
import { buildFixtureBatch } from './fixture.mjs';
import { validateRequest } from './prepare-fixtures.mjs';
import { gateError } from './private-files.mjs';
import { CPU_RECORD_ID, parseCpuSignal, sameUsageTarget, USAGE_MAX_BYTES } from '../../src/worker/usage.ts';

const DAY = 86400, WINDOW = 26 * 3600;
const check = (value, code) => { if (!value) gateError(code); };
const exact = (value, keys) => value !== null && typeof value === 'object' && !Array.isArray(value) &&
  Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
const timestamp = value => Number.isSafeInteger(value) && value > 0 && value <= 8_640_000_000_000 - WINDOW;
const identifier = value => typeof value === 'string' && /^[A-Za-z0-9-]{8,128}$/.test(value);
const digest = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);

// Include recovery offsets and all ledger groups, not just this cohort's month.
const budgetsWithinCaps = `NOT EXISTS(
  SELECT 1 FROM (
    SELECT budget_month AS group_key,reserved_microusd AS amount FROM scans
    UNION ALL SELECT group_key,amount_microusd FROM recovery_reservations WHERE kind='month'
  ) held LEFT JOIN monthly_budgets b ON b.month=held.group_key
  GROUP BY held.group_key HAVING b.month IS NULL OR b.cap_microusd>5000000 OR SUM(held.amount)>b.cap_microusd
) AND NOT EXISTS(
  SELECT 1 FROM (
    SELECT spend_phase AS group_key,reserved_microusd AS amount FROM scans
    UNION ALL SELECT group_key,amount_microusd FROM recovery_reservations WHERE kind='phase'
  ) held LEFT JOIN spending_phases p ON p.id=held.group_key
  GROUP BY held.group_key HAVING p.id IS NULL OR (p.cumulative_cap_microusd IS NOT NULL AND SUM(held.amount)>p.cumulative_cap_microusd)
)`;

/** Shared validation for pure claim preparation and activation builders. No database operations. */
export async function prepareFixtureControl({ prepared, now, until, cpuSnapshot, ...extra } = {}) {
  check(Object.keys(extra).length === 0 && exact(prepared, ['schemaVersion', 'operation', 'state', 'createdAt', 'request',
    'target', 'artifactDigest', 'bytesDigest', 'expected', 'scanIds', 'configIds', 'businessIds', 'approvalId',
    'completedAt', 'scansPaused', 'workerHardOff']), 'invalid_fixture_prepared');
  check(prepared.schemaVersion === 1 && prepared.operation === 'prepare_staging_fixtures' && prepared.state === 'prepared' &&
    prepared.scansPaused === true && prepared.workerHardOff === true, 'invalid_fixture_prepared');
  const request = validateRequest(prepared.request);
  check(timestamp(prepared.createdAt) && timestamp(prepared.completedAt) && prepared.completedAt >= prepared.createdAt &&
    timestamp(now) && prepared.completedAt <= now && request.scheduledAt <= now && now < request.scheduledAt + DAY &&
    timestamp(until) && until > now && until <= now + WINDOW && until <= request.scheduledAt + WINDOW, 'invalid_fixture_activation_time');
  check(exact(prepared.target, ['environment', 'workerName', 'databaseId', 'queueId']) &&
    prepared.target.environment === 'staging' && prepared.target.workerName === 'tallyman-staging' &&
    identifier(prepared.target.databaseId) && identifier(prepared.target.queueId) &&
    digest(prepared.artifactDigest) && prepared.artifactDigest === request.release.artifactDigest && digest(prepared.bytesDigest),
  'invalid_fixture_prepared_target');
  const batch = await buildFixtureBatch({ runId: request.runId, stage: request.stage, scheduledAt: request.scheduledAt,
    sourceCommit: request.release.commit, now: prepared.createdAt });
  for (const key of ['expected', 'scanIds', 'configIds', 'businessIds', 'approvalId']) {
    check(isDeepStrictEqual(prepared[key], batch[key]), 'fixture_prepared_identity_mismatch');
  }
  check(cpuSnapshot === null || (typeof cpuSnapshot === 'string' && cpuSnapshot.length <= USAGE_MAX_BYTES), 'invalid_fixture_cpu_snapshot');
  if (cpuSnapshot !== null) {
    let signal;
    try { signal = parseCpuSignal(JSON.parse(cpuSnapshot), now); }
    catch { gateError('invalid_fixture_cpu_snapshot'); }
    check(sameUsageTarget(signal, prepared.target) && signal.reviewedAt !== null, 'fixture_cpu_review_required');
  }
  return { prepared, request, batch, now, until, cpuSnapshot };
}

export function fixtureClaimJobIds(batch) {
  check(batch.expected.stage === 'oversized' && batch.expected.jobs === 100, 'fixture_claims_require_oversized');
  return batch.expected.scans.flatMap(scan => {
    const keywords = batch.statements.find(statement => statement.sql.startsWith('INSERT INTO keywords') && statement.params[0] === scan.configId);
    const points = batch.statements.find(statement => statement.sql.startsWith('INSERT INTO grid_points') && statement.params[0] === scan.configId);
    return JSON.parse(keywords.params[1]).flatMap(keyword => JSON.parse(points.params[1])
      .map(point => `${scan.scanId}:${keyword.id}:${point.pointIndex}`));
  }).sort().slice(0, 25);
}

/** Receipts are a narrow exception for the exact untouched claims made by the staging builder. */
export function validateFixtureClaimReceipt(receipt, context, { expired = true } = {}) {
  const { batch, request, prepared, now, until } = context;
  check(exact(receipt, ['schemaVersion', 'runId', 'stage', 'preparedApprovalId', 'claimApprovalId', 'claimedAt', 'leaseUntil', 'until', 'claims']) &&
    receipt.schemaVersion === 1 && receipt.runId === request.runId && receipt.stage === 'oversized' && request.stage === 'oversized' &&
    receipt.preparedApprovalId === batch.approvalId && receipt.claimApprovalId === `${batch.approvalId}-claims` &&
    timestamp(receipt.claimedAt) && receipt.claimedAt >= prepared.completedAt && receipt.claimedAt >= request.scheduledAt &&
    receipt.claimedAt <= now && receipt.leaseUntil === receipt.claimedAt + 60 && receipt.leaseUntil < request.scheduledAt + DAY &&
    timestamp(receipt.until) && receipt.until === until && receipt.leaseUntil < until &&
    (!expired || receipt.leaseUntil <= now) && Array.isArray(receipt.claims) && receipt.claims.length === 25,
  'invalid_fixture_claim_receipt');
  const wanted = fixtureClaimJobIds(batch), tokens = new Set();
  for (const [index, claim] of receipt.claims.entries()) {
    check(exact(claim, ['jobId', 'token', 'leaseUntil']) && claim.jobId === wanted[index] &&
      typeof claim.token === 'string' && /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(claim.token) &&
      !tokens.has(claim.token) && claim.leaseUntil === receipt.leaseUntil, 'invalid_fixture_claim_receipt');
    tokens.add(claim.token);
  }
  return receipt;
}

/** Shared job-state assertion for pending preparation and the exact 25-claim exception. */
export function fixtureJobGuard(batch, claimReceipt) {
  const claims = JSON.stringify(claimReceipt?.claims ?? []), scans = JSON.stringify(batch.scanIds);
  return { sql: `NOT EXISTS(SELECT 1 FROM jobs j LEFT JOIN json_each(?) c ON j.id=json_extract(c.value,'$.jobId')
    WHERE j.scan_id IN(SELECT value FROM json_each(?)) AND (
      (c.value IS NULL AND (j.state<>'pending' OR j.claim_token IS NOT NULL OR j.lease_until IS NOT NULL))
      OR (c.value IS NOT NULL AND (j.state<>'claimed' OR j.claim_token IS NOT json_extract(c.value,'$.token')
        OR j.lease_until IS NOT json_extract(c.value,'$.leaseUntil')))
      OR j.paid_attempts<>0 OR j.last_enqueued_at IS NOT NULL OR j.started_at IS NOT NULL OR j.finished_at IS NOT NULL
      OR j.outcome IS NOT NULL OR j.rank IS NOT NULL OR j.observed_at IS NOT NULL OR j.provider_task_id IS NOT NULL
      OR j.provider_cost_microusd IS NOT NULL OR j.error_code IS NOT NULL OR j.id<>j.scan_id||':'||j.keyword_id||':'||j.point_index))
    AND (SELECT COUNT(*) FROM json_each(?) c JOIN jobs j ON j.id=json_extract(c.value,'$.jobId')
      WHERE j.scan_id IN(SELECT value FROM json_each(?)))=?`,
  params: [claims, scans, claims, scans, claimReceipt ? 25 : 0] };
}

/** The same atomic control/cohort/budget guard backs both trusted staging transitions. */
function fixtureControlPredicate(context, { kind = 'activation', claimReceipt } = {}) {
  const { prepared, request, batch, now, until, cpuSnapshot } = context;
  check(kind === 'activation' || kind === 'claims', 'invalid_fixture_control_kind');
  if (claimReceipt !== undefined) validateFixtureClaimReceipt(claimReceipt, context, { expired: kind === 'activation' });
  check(kind !== 'claims' || claimReceipt !== undefined, 'invalid_fixture_claim_receipt');
  const existingClaims = kind === 'activation' ? claimReceipt : undefined;
  const jobs = fixtureJobGuard(batch, existingClaims);
  const claimAudit = existingClaims
    ? { sql: `EXISTS(SELECT 1 FROM audit_events WHERE id=? AND event_type='staging_fixture_claims_prepared'
        AND subject_id=? AND created_at=? AND details_json=?)
        AND (SELECT COUNT(*) FROM audit_events WHERE event_type='staging_fixture_claims_prepared' AND subject_id=?)=1`,
      params: [existingClaims.claimApprovalId, batch.approvalId, existingClaims.claimedAt, JSON.stringify(existingClaims), batch.approvalId] }
    : { sql: "NOT EXISTS(SELECT 1 FROM audit_events WHERE event_type='staging_fixture_claims_prepared' AND subject_id=?)", params: [batch.approvalId] };

  // Reuse the canonical preparation payload and config bytes rather than accepting values from an operator file.
  const preparedAudit = batch.statements[0].params.at(-1);
  const wanted = batch.expected.scans.map(scan => {
    const config = batch.statements.find(statement => statement.sql.startsWith('INSERT INTO configs') && statement.params[0] === scan.configId);
    const reservation = batch.statements.find(statement => statement.sql.startsWith('INSERT INTO scans') && statement.params[0] === scan.scanId);
    return { ...scan, configJson: config.params[3], scheduleSlot: reservation.params[3] };
  });
  const scanIds = JSON.stringify(batch.scanIds), businessIds = JSON.stringify(batch.businessIds);
  const approvalId = kind === 'claims' ? claimReceipt.claimApprovalId : `${batch.approvalId}-activated`;
  const details = JSON.stringify(kind === 'claims' ? claimReceipt : { schemaVersion: 1, runId: request.runId, stage: request.stage,
    sourceCommit: request.release.commit, artifactDigest: prepared.artifactDigest, bytesDigest: prepared.bytesDigest,
    preparedApprovalId: batch.approvalId, scheduledAt: request.scheduledAt, activatedAt: now, until,
    scanIds: batch.scanIds, configIds: batch.configIds, businessIds: batch.businessIds,
    jobs: batch.expected.jobs, reservedMicrousd: batch.expected.reservedMicrousd, phase: 'development', providerMode: 'fixture',
    ...(existingClaims ? { claimApprovalId: existingClaims.claimApprovalId } : {}) });
  const dayStart = Math.floor(now / DAY) * DAY;
  const predicate = `
      EXISTS(SELECT 1 FROM operational_control WHERE id=1 AND scans_paused=1)
      AND EXISTS(SELECT 1 FROM recovery_control WHERE id=1 AND active=0 AND blocked_before<?)
      AND EXISTS(SELECT 1 FROM spending_phases WHERE id='development' AND enabled=1 AND cumulative_cap_microusd BETWEEN 0 AND 1000000)
      AND EXISTS(SELECT 1 FROM spending_phases WHERE id='production' AND enabled=0)
      AND NOT EXISTS(SELECT 1 FROM schedules)
      AND EXISTS(SELECT 1 FROM audit_events WHERE id=? AND subject_id=? AND event_type='staging_fixture_prepared' AND created_at=? AND details_json=?)
      AND NOT EXISTS(SELECT 1 FROM audit_events WHERE id=? OR (event_type='staging_fixture_activated' AND subject_id=?))
      AND ${claimAudit.sql}
      AND (SELECT details_json FROM audit_events WHERE id=?) IS ?
      AND (SELECT COUNT(*) FROM businesses WHERE id IN(SELECT value FROM json_each(?)) AND enabled=0)=?
      AND NOT EXISTS(SELECT 1 FROM businesses WHERE enabled=1)
      AND (SELECT COUNT(*) FROM scans WHERE id IN(SELECT value FROM json_each(?)))=?
      AND NOT EXISTS(SELECT 1 FROM json_each(?) w
        LEFT JOIN scans s ON s.id=json_extract(w.value,'$.scanId')
        LEFT JOIN configs c ON c.id=s.config_id
        WHERE s.id IS NULL OR s.config_id IS NOT json_extract(w.value,'$.configId')
          OR s.business_id IS NOT json_extract(w.value,'$.businessId') OR s.state<>'planned' OR s.finished_at IS NOT NULL
          OR s.schedule_slot IS NOT json_extract(w.value,'$.scheduleSlot')
          OR s.spend_phase<>'development' OR s.budget_month<>? OR s.unit_reservation_microusd<>2500
          OR s.reserved_microusd<>json_extract(w.value,'$.reservedMicrousd') OR s.expected_jobs<>json_extract(w.value,'$.jobs')
          OR s.scheduled_at<>json_extract(w.value,'$.scheduledAt') OR s.deadline_at<>json_extract(w.value,'$.deadlineAt') OR s.created_at<>?
          OR c.business_id IS NOT s.business_id OR c.revision IS NOT 1 OR c.source_commit IS NOT ? OR c.created_at IS NOT ?
          OR c.config_json IS NOT json_extract(w.value,'$.configJson')
          OR (SELECT COUNT(*) FROM grid_points p WHERE p.config_id=s.config_id)<>json_extract(w.value,'$.points')
          OR (SELECT COUNT(*) FROM keywords k WHERE k.config_id=s.config_id)<>json_extract(w.value,'$.keywords')
          OR (SELECT COUNT(*) FROM jobs j WHERE j.scan_id=s.id)<>json_extract(w.value,'$.jobs'))
      AND ${jobs.sql}
      AND NOT EXISTS(SELECT 1 FROM jobs WHERE state IN('pending','claimed','request_started') AND scan_id NOT IN(SELECT value FROM json_each(?)))
      AND NOT EXISTS(SELECT 1 FROM recovery_evidence WHERE job_id IN(SELECT id FROM jobs WHERE scan_id IN(SELECT value FROM json_each(?))))
      AND NOT EXISTS(SELECT 1 FROM recovery_slots r JOIN scans s ON s.business_id=r.business_id AND s.schedule_slot=r.schedule_slot
        WHERE s.id IN(SELECT value FROM json_each(?)))
      AND ${budgetsWithinCaps}
      AND (SELECT COUNT(*) FROM (
        SELECT id FROM jobs WHERE paid_attempts=1 AND started_at>=? AND started_at<?
        UNION SELECT job_id FROM recovery_evidence WHERE started_at>=? AND started_at<?
      ))+?<=245
`;
  const params = [request.scheduledAt,
    batch.approvalId, batch.approvalId, prepared.createdAt, preparedAudit, approvalId, batch.approvalId, ...claimAudit.params,
    CPU_RECORD_ID, cpuSnapshot, businessIds, batch.expected.businessCount, scanIds, batch.expected.scanCount,
    JSON.stringify(wanted), batch.expected.budgetMonth, prepared.createdAt, request.release.commit, prepared.createdAt,
    ...jobs.params, scanIds, scanIds, scanIds, dayStart, dayStart + DAY, dayStart, dayStart + DAY, batch.expected.jobs];
  return {approvalId,details,predicate,params};
}

/** Existing atomic INSERT retains unchanged predicate, order and bind values. */
export function fixtureControlStatement(context, { kind = 'activation', claimReceipt } = {}) {
  const {approvalId,details,predicate,params}=fixtureControlPredicate(context,{kind,claimReceipt});
  return {approvalId,details,statement:{sql:`INSERT INTO audit_events(id,event_type,subject_id,created_at,details_json)
    VALUES(?,'${kind === 'claims' ? 'staging_fixture_claims_prepared' : 'staging_fixture_activated'}',?,?,CASE WHEN${predicate}      THEN ? ELSE 'fixture_activation_preconditions_failed' END)`,
    params:[approvalId,context.batch.approvalId,context.now,...params,details]}};
}
function exactOriginalRecord(prepared,originalReleaseRaw,recordDigest){
  const release=prepared.request.release;
  check(/^[1-9][0-9]{0,29}$(?![\s\S])/.test(release.runId)&&/^[1-9][0-9]{0,9}$(?![\s\S])/.test(release.runAttempt)&&
    typeof originalReleaseRaw==='string'&&Buffer.byteLength(originalReleaseRaw)<=65536&&
    typeof recordDigest==='string'&&/^[a-f0-9]{64}$(?![\s\S])/.test(recordDigest)&&
    createHash('sha256').update(originalReleaseRaw).digest('hex')===recordDigest,'pilot_resume_original_record');
  let r;try{r=JSON.parse(originalReleaseRaw);}catch{gateError('pilot_resume_original_record');}
  check(r&&typeof r==='object'&&!Array.isArray(r)&&JSON.stringify(r)===originalReleaseRaw&&
    r.schemaVersion===1&&r.environment==='staging'&&r.state==='passed'&&r.scansPaused===true&&
    r.commit===release.commit&&r.runId===release.runId&&r.runAttempt===release.runAttempt&&
    r.artifactDigest===release.artifactDigest&&r.deployedVersion===release.versionId&&
    !Object.hasOwn(r,'restoration')&&(!Object.hasOwn(r,'bytesDigest')||r.bytesDigest===prepared.bytesDigest)&&
    ['empty','grid','selectors'].includes(r.smokeCoverage),'pilot_resume_original_record');
  return `release-${release.runId}-${release.runAttempt}-staging`;
}

/** Fixed read-only D1 selector for future held pilot Queue-resume admission.
 * Not a phase authorization, no query executed. Original raw release record
 * and digest come from independently verified custody/epoch evidence.
 */
export async function buildPilotQueueResumeAdmission({prepared,now,until,cpuSnapshot,originalReleaseRaw,recordDigest,...extra}={}){
  check(Object.keys(extra).length===0,'pilot_resume_input_invalid');
  prepared=structuredClone(prepared);
  const context=await prepareFixtureControl({prepared,now,until,cpuSnapshot});
  const {batch,request}=context;
  check(request.stage==='pilot'&&batch.expected.jobs===245&&batch.expected.scanCount===1&&
    batch.expected.reservedMicrousd===612500,'pilot_resume_not_pilot');
  const releaseId=exactOriginalRecord(prepared,originalReleaseRaw,recordDigest);
  const {predicate,params}=fixtureControlPredicate(context);
  // The existing cardinality and job-state checks remain; additionally
  // require every canonical job ID and its exact dependent identity.
  const wanted=batch.expected.scans.flatMap(scan=>{
    const k=batch.statements.find(x=>x.sql.startsWith('INSERT INTO keywords')&&x.params[0]===scan.configId);
    const p=batch.statements.find(x=>x.sql.startsWith('INSERT INTO grid_points')&&x.params[0]===scan.configId);
    return JSON.parse(k.params[1]).flatMap(keyword=>JSON.parse(p.params[1]).map(point=>({
      id:`${scan.scanId}:${keyword.id}:${point.pointIndex}`,scanId:scan.scanId,configId:scan.configId,
      keywordId:keyword.id,pointIndex:point.pointIndex})));
  });
  check(wanted.length===245&&new Set(wanted.map(x=>x.id)).size===245,'pilot_resume_job_identity');
  const sql=`SELECT CASE WHEN${predicate}
      AND EXISTS(SELECT 1 FROM audit_events WHERE id=? AND event_type='release_record' AND subject_id='release' AND details_json=?)
      AND (SELECT COUNT(*) FROM audit_events WHERE event_type='staging_fixture_prepared' AND subject_id=?)=1
      AND ((? IS NULL AND NOT EXISTS(SELECT 1 FROM audit_events WHERE id=?))
        OR (? IS NOT NULL AND EXISTS(SELECT 1 FROM audit_events WHERE id=? AND event_type='usage_cpu_signal' AND subject_id='usage' AND details_json=?)))
      AND NOT EXISTS(SELECT 1 FROM json_each(?) w LEFT JOIN jobs j ON j.id=json_extract(w.value,'$.id')
        WHERE j.id IS NULL OR j.scan_id IS NOT json_extract(w.value,'$.scanId')
          OR j.config_id IS NOT json_extract(w.value,'$.configId')
          OR j.keyword_id IS NOT json_extract(w.value,'$.keywordId')
          OR j.point_index IS NOT json_extract(w.value,'$.pointIndex'))
      AND NOT EXISTS(SELECT 1 FROM jobs WHERE state='unknown')
      AND NOT EXISTS(SELECT 1 FROM scans WHERE state IN ('planned','running') AND id NOT IN(SELECT value FROM json_each(?)))
      AND NOT EXISTS(SELECT 1 FROM recovery_evidence)
      AND NOT EXISTS(SELECT 1 FROM recovery_reservations)
      AND NOT EXISTS(SELECT 1 FROM recovery_slots)
      THEN 1 ELSE 0 END AS admitted`;
  // D1's binding limit is 100; preserve tightly bounded single SELECT.
  const binds=[...params,releaseId,originalReleaseRaw,batch.approvalId,cpuSnapshot,CPU_RECORD_ID,cpuSnapshot,CPU_RECORD_ID,cpuSnapshot,JSON.stringify(wanted),JSON.stringify(batch.scanIds)];
  check(binds.length<=100,'pilot_resume_bind_limit');
  return Object.freeze({sql,params:Object.freeze(binds)});
}
export function verifyPilotQueueResumeAdmission(rows){
  check(Array.isArray(rows)&&rows.length===1&&exact(rows[0],['admitted'])&&rows[0].admitted===1,'pilot_resume_not_admitted');
  return true;
}

/** One atomic RemoteOperations.batch only. Never execute these statements separately or retry an ambiguous result. */
export async function buildFixtureActivation({ claimReceipt, ...input } = {}) {
  const context = await prepareFixtureControl(input);
  const { batch, now, until, cpuSnapshot } = context, businessIds = JSON.stringify(batch.businessIds);
  const { statement, approvalId, details } = fixtureControlStatement(context, { claimReceipt });
  const statements = [statement,
  { sql: 'UPDATE businesses SET enabled=1 WHERE id IN(SELECT value FROM json_each(?))', params: [businessIds] },
  { sql: `UPDATE operational_control SET scans_paused=CASE WHEN scans_paused=1
      AND EXISTS(SELECT 1 FROM recovery_control WHERE id=1 AND active=0)
      AND (SELECT details_json FROM audit_events WHERE id=?) IS ?
      AND EXISTS(SELECT 1 FROM audit_events WHERE id=? AND event_type='staging_fixture_activated' AND subject_id=? AND details_json=?)
      AND (SELECT COUNT(*) FROM businesses WHERE enabled=1)=?
      AND (SELECT COUNT(*) FROM businesses WHERE enabled=1 AND id IN(SELECT value FROM json_each(?)))=?
      THEN 0 ELSE 2 END,reason='staging_fixture_activation',updated_at=? WHERE id=1 RETURNING scans_paused`,
    params: [CPU_RECORD_ID, cpuSnapshot, approvalId, batch.approvalId, details, batch.expected.businessCount,
      businessIds, batch.expected.businessCount, now] }];
  return { statements, approvalId, expected: { ...batch.expected, businessesEnabled: true, scansPaused: false, activatedAt: now, until,
    ...(claimReceipt ? { jobState: 'pending_or_claimed', claimedJobs: 25, pendingJobs: 75 } : {}) } };
}
