import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync, readdirSync } from 'node:fs';
import { buildRetentionFixture } from '../../scripts/gates/retention-fixture.mjs';
import { validateRetentionRequest, validateRetentionPrepared, inspectRetentionJobs, retentionSourceCpuGuard, captureRetentionPreservation, verifyRetentionCleaned }
  from '../../scripts/gates/retention-state.mjs';
import { CPU_RECORD_ID } from '../../src/worker/usage.ts';

const NOW = Date.parse('2027-03-06T12:00:00Z') / 1000, COMMIT = 'a'.repeat(40), opened = [];
const target = { environment: 'staging', workerName: 'tallyman-staging', databaseId: 'database-staging', queueId: 'queue-staging' };
const request = () => ({ schemaVersion: 1, environment: 'staging', runId: 'retention-test',
  release: { commit: COMMIT, runId: '123', runAttempt: '1', artifactDigest: 'b'.repeat(64), versionId: '00000000-0000-4000-8000-000000000001' } });
const clone = value => JSON.parse(JSON.stringify(value));
function execute(db, statements) {
  db.exec('BEGIN IMMEDIATE');
  try { const result = statements.map(row => db.prepare(row.sql).all(...row.params)); db.exec('COMMIT'); return result; }
  catch (error) { db.exec('ROLLBACK'); throw error; }
}
async function setup() {
  const db = new DatabaseSync(':memory:'); opened.push(db); db.exec('PRAGMA foreign_keys=ON');
  for (const name of readdirSync('migrations').filter(name => name.endsWith('.sql')).sort()) db.exec(readFileSync(`migrations/${name}`, 'utf8'));
  const batch = await buildRetentionFixture({ runId: 'retention-test', sourceCommit: COMMIT, now: NOW });
  const prepared = { schemaVersion: 1, operation: 'prepare_staging_retention', state: 'prepared', createdAt: NOW, completedAt: NOW + 1,
    request: request(), target, artifactDigest: 'b'.repeat(64), bytesDigest: 'c'.repeat(64),
    ...Object.fromEntries(['expected', 'scanIds', 'configIds', 'businessIds', 'approvalId'].map(key => [key, batch[key]])),
    scansPaused: true, workerHardOff: true };
  execute(db, batch.statements);
  let queries = 0;
  const operator = { async query(sql, params) { queries++; return db.prepare(sql).all(...params); } };
  return { db, batch, prepared, operator, queries: () => queries,
    inspect: (phase = 'pending', now = NOW + 1000) => inspectRetentionJobs({ operator, prepared, batch, phase, now }) };
}
afterEach(() => { for (const db of opened.splice(0)) db.close(); });
function terminalize(f) {
  for (const [index, scanId] of f.batch.scanIds.entries()) {
    const finish = NOW + 10 + index;
    execute(f.db, [
      { sql: "UPDATE jobs SET state='cancelled',finished_at=?,error_code='scan_deadline' WHERE scan_id=? AND state='pending' AND paid_attempts=0", params: [finish, scanId] },
      { sql: "INSERT INTO audit_events VALUES(?,'scan_deadline',?,?,'{}')", params: [`deadline:${scanId}`, scanId, finish] },
      { sql: `INSERT INTO scan_summaries SELECT scan_id,keyword_id,COUNT(*),0,0,0,0,? FROM jobs WHERE scan_id=? GROUP BY scan_id,keyword_id`, params: [finish + 1, scanId] },
      { sql: "UPDATE scans SET state='cancelled',finished_at=? WHERE id=?", params: [finish + 1, scanId] },
    ]);
  }
}
function sourceFor(f, restored = false) {
  const originalId = 'release-123-1-staging';
  const original = { schemaVersion: 1, environment: 'staging', state: 'passed', scansPaused: true, commit: COMMIT,
    runId: '123', runAttempt: '1', artifactDigest: f.prepared.artifactDigest, deployedVersion: f.prepared.request.release.versionId };
  const originalRaw = JSON.stringify(original);
  let record = original, recordId = originalId;
  if (restored) {
    f.prepared.request.release.versionId = '00000000-0000-4000-8000-000000000002';
    recordId = `${originalId}-restore-test`;
    record = { ...original, deployedVersion: f.prepared.request.release.versionId, bytesDigest: f.prepared.bytesDigest,
      restoration: { id: 'test', originalReleaseId: originalId, originalReleaseRecord: originalRaw } };
  }
  const recordRaw = JSON.stringify(record);
  f.db.prepare("INSERT INTO audit_events VALUES(?,'release_record','release',? ,?)").run(originalId, NOW, originalRaw);
  if (restored) f.db.prepare("INSERT INTO audit_events VALUES(?,'release_record','release',? ,?)").run(recordId, NOW, recordRaw);
  return { recordId, recordRaw, record, originalId, originalRaw, original };
}
function cpu(reviewed = true) {
  return JSON.stringify({ version: 1, ...target, metric: { quality: 'measured', source: 'cloudflare_workers_logs', scope: 'worker',
    coverage: 'complete', value: 1, windowStart: Math.floor(NOW / 86400) * 86400, windowEnd: NOW, observedAt: NOW, reason: null },
  reviewedAt: reviewed ? NOW : null, approvalId: reviewed ? 'cpu-reviewed' : null });
}

test('closed request and receipt reconstruct only the canonical actual-time retention fixture', async () => {
  const f = await setup();
  assert.deepEqual(validateRetentionRequest(request()), request());
  assert.deepEqual(await validateRetentionPrepared(f.prepared, { now: NOW + 1 }), f.batch);
  const provisional = clone(f.prepared); provisional.completedAt = provisional.createdAt;
  assert.deepEqual(await validateRetentionPrepared(provisional, { now: NOW }), f.batch);
  for (const mutate of [value => { value.stage = 'retention'; }, value => { value.environment = 'production'; },
    value => { value.scheduledAt = NOW - 100000000; }, value => { value.release.token = 'secret'; },
    value => { value.release.runId = 123; }, value => { value.runId = 'INVALID'; }]) {
    const value = request(); mutate(value); assert.throws(() => validateRetentionRequest(value));
  }
  for (const mutate of [value => { value.completedAt = NOW + 100; }, value => { value.createdAt--; },
    value => { value.extra = true; }, value => { value.target.environment = 'production'; },
    value => { value.expected.jobs = 51; }, value => { value.scanIds.reverse(); }, value => { value.workerHardOff = false; },
    value => { value.artifactDigest = 'd'.repeat(64); }, value => { value.scansPaused = false; }]) {
    const value = clone(f.prepared); mutate(value); await assert.rejects(validateRetentionPrepared(value, { now: NOW + 1 }));
  }
});

test('pending inspection is one read, serializable, bounded and leaves all durable state untouched', async () => {
  const f = await setup(), before = f.db.prepare('SELECT total_changes() AS n').get().n;
  const state = await f.inspect();
  assert.equal(f.queries(), 1); assert.equal(state.phase, 'pending'); assert.equal(state.snapshot.jobs.length, 50);
  assert.equal(state.snapshot.scans.length, 5); assert.equal(state.snapshot.summaries.length, 0);
  assert.equal(state.journalRaw, JSON.stringify(f.batch.audit)); assert.deepEqual(clone(state), state);
  assert.deepEqual(execute(f.db, [state.guard]).map(rows => rows.map(row => ({ ...row }))), [[{ guarded: 1 }]]);
  assert.equal(f.db.prepare('SELECT total_changes() AS n').get().n, before);
  assert.ok(state.guard.params.length <= 100); assert.ok(Buffer.byteLength(state.guard.sql) < 100000);
});

test('terminal inspection requires the exact 50 ordinary deadline results and zero-measurement summaries', async () => {
  const f = await setup(); terminalize(f);
  const state = await f.inspect('terminal');
  assert.equal(state.snapshot.jobs.length, 50); assert.equal(state.snapshot.summaries.length, 50);
  assert.ok(state.snapshot.jobs.every(row => row.state === 'cancelled' && row.paid_attempts === 0 && row.finished_at >= NOW));
  assert.ok(state.snapshot.scans.every(row => row.state === 'cancelled' && row.finished_at >= NOW));
  execute(f.db, [state.guard]); await assert.rejects(f.inspect('pending'));
  f.db.prepare('DELETE FROM jobs WHERE id=?').run(f.batch.jobIds[0]);
  await assert.rejects(f.inspect('terminal'), /retention_state_mismatch/);
});

test('pending state refuses touched, published, mismatched and incompletely reconstructed jobs', async () => {
  for (const alter of [
    f => f.db.prepare("UPDATE jobs SET state='claimed',claim_token='claim',lease_until=? WHERE id=?").run(NOW + 60, f.batch.jobIds[0]),
    f => f.db.prepare('UPDATE jobs SET last_enqueued_at=? WHERE id=?').run(NOW, f.batch.jobIds[0]),
    f => f.db.prepare('UPDATE jobs SET provider_task_id=? WHERE id=?').run('unexpected', f.batch.jobIds[0]),
    f => f.db.prepare("INSERT INTO audit_events VALUES('publication','queue_publication',?,?,'{}')").run(f.batch.jobIds[0], NOW),
    f => f.db.prepare('DELETE FROM jobs WHERE id=?').run(f.batch.jobIds[0]),
    f => f.db.prepare("UPDATE audit_events SET details_json='{}' WHERE id=?").run(f.batch.approvalId),
    f => f.db.prepare('INSERT INTO scan_summaries SELECT scan_id,keyword_id,1,0,0,0,0,? FROM jobs LIMIT 1').run(NOW),
  ]) { const f = await setup(); alter(f); await assert.rejects(f.inspect()); }
});

test('terminal inspection refuses fabricated times, measured summaries, provider fields and missing deadline provenance', async () => {
  for (const alter of [
    f => f.db.prepare('UPDATE jobs SET finished_at=? WHERE id=?').run(NOW - 1, f.batch.jobIds[0]),
    f => f.db.prepare('UPDATE scans SET finished_at=? WHERE id=?').run(NOW + 1001, f.batch.scanIds[0]),
    f => f.db.prepare('UPDATE scan_summaries SET measured_count=1 WHERE scan_id=?').run(f.batch.scanIds[0]),
    f => f.db.prepare('UPDATE scan_summaries SET finalized_at=? WHERE scan_id=?').run(NOW - 1, f.batch.scanIds[0]),
    f => f.db.prepare("UPDATE jobs SET error_code='other' WHERE id=?").run(f.batch.jobIds[0]),
    f => f.db.prepare('UPDATE jobs SET provider_cost_microusd=0 WHERE id=?').run(f.batch.jobIds[0]),
    f => f.db.prepare('DELETE FROM audit_events WHERE id=?').run(`deadline:${f.batch.scanIds[0]}`),
    f => f.db.prepare('UPDATE scans SET state=\'partial\' WHERE id=?').run(f.batch.scanIds[0]),
  ]) { const f = await setup(); terminalize(f); alter(f); await assert.rejects(f.inspect('terminal')); }
});

test('both lifecycle states refuse unsafe controls, missing schema, unrelated work and recovery attribution', async () => {
  for (const phase of ['pending', 'terminal']) for (const alter of [
    f => f.db.exec('UPDATE operational_control SET scans_paused=0'),
    f => f.db.exec('UPDATE recovery_control SET active=1'),
    f => f.db.prepare('UPDATE recovery_control SET blocked_before=?').run(f.batch.expected.syntheticScheduledAt),
    f => f.db.exec("UPDATE spending_phases SET enabled=1 WHERE id='production'"),
    f => f.db.exec("UPDATE spending_phases SET enabled=0 WHERE id='development'"),
    f => f.db.exec('DROP TRIGGER freeze_paid_started_at'),
    f => f.db.exec("INSERT INTO businesses VALUES('unrelated','Unrelated',1)"),
    f => f.db.prepare("INSERT INTO schedules VALUES(?,?,'Pacific/Auckland','2027-03-10',?)").run(f.batch.businessIds[0], f.batch.configIds[0], NOW),
    f => f.db.prepare("INSERT INTO recovery_slots VALUES(?,?,'old')").run(f.batch.businessIds[0], 'retention:retention-test:1'),
    f => f.db.prepare("INSERT INTO recovery_evidence VALUES('old',?,?,'unknown',?,NULL,'unreviewed')").run(f.batch.jobIds[0], f.batch.scanIds[0], NOW),
  ]) { const f = await setup(); if (phase === 'terminal') terminalize(f); alter(f); await assert.rejects(f.inspect(phase)); }
});

test('all monthly and phase caps include immutable recovery holds, including unrelated ledger groups', async () => {
  for (const alter of [
    f => f.db.prepare('UPDATE monthly_budgets SET cap_microusd=124999 WHERE month=?').run(f.batch.expected.budgetMonth),
    f => f.db.prepare("INSERT INTO recovery_reservations VALUES('old','phase','development',875001,?)").run(NOW),
    f => f.db.prepare("INSERT INTO recovery_reservations VALUES('old','month',?,4875001,?)").run(f.batch.expected.budgetMonth, NOW),
    f => f.db.prepare("INSERT INTO recovery_reservations VALUES('old','month','2025-01',1,?)").run(NOW),
    f => { f.db.prepare("INSERT INTO monthly_budgets VALUES('2025-01',10,'prior')").run();
      f.db.prepare("INSERT INTO recovery_reservations VALUES('old','month','2025-01',11,?)").run(NOW); },
  ]) { const f = await setup(); alter(f); await assert.rejects(f.inspect(), /retention_budget_mismatch/); }
  const f = await setup();
  f.db.prepare('UPDATE monthly_budgets SET cap_microusd=125001').run();
  f.db.prepare("INSERT INTO recovery_reservations VALUES('old','month',?,1,?)").run(f.batch.expected.budgetMonth, NOW);
  f.db.prepare("INSERT INTO recovery_reservations VALUES('old','phase','development',875000,?)").run(NOW);
  await f.inspect();
});

test('unrelated unfinished scans or jobs cannot be hidden among retained accounting', async () => {
  for (const withJobs of [false, true]) {
    const f = await setup(), scan = f.batch.expected.scans[0];
    f.db.prepare(`INSERT INTO scans(id,business_id,config_id,schedule_slot,scheduled_at,budget_month,spend_phase,
      expected_jobs,unit_reservation_microusd,reserved_microusd,state,created_at,deadline_at)
      VALUES('unrelated-scan',?,?,'unrelated-slot',?,?,'development',1,2500,2500,'planned',?,?)`)
      .run(scan.businessId, scan.configId, NOW, f.batch.expected.budgetMonth, NOW, NOW + 86400);
    if (withJobs) f.db.prepare(`INSERT INTO jobs(id,scan_id,config_id,keyword_id,point_index)
      SELECT 'unrelated-job','unrelated-scan',config_id,keyword_id,point_index FROM jobs WHERE id=?`).run(f.batch.jobIds[0]);
    await assert.rejects(f.inspect(), /retention_unrelated_work/);
  }
});

test('atomic snapshot guard rolls a later journal back if any cohort, policy, hold or CPU readback changed', async () => {
  for (const alter of [
    f => f.db.prepare("UPDATE jobs SET state='cancelled',finished_at=?,error_code='scan_deadline' WHERE id=?").run(NOW, f.batch.jobIds[0]),
    f => f.db.exec("UPDATE operational_control SET reason='changed'"),
    f => f.db.exec('UPDATE recovery_control SET active=1'),
    f => f.db.exec('UPDATE monthly_budgets SET cap_microusd=4999999'),
    f => f.db.prepare("INSERT INTO recovery_reservations VALUES('new','phase','development',1,?)").run(NOW),
    f => f.db.prepare("INSERT INTO audit_events VALUES(?,'cpu','cpu',?,?)").run(CPU_RECORD_ID, NOW, cpu(false)),
  ]) {
    const f = await setup(), state = await f.inspect(); alter(f);
    assert.throws(() => execute(f.db, [{ sql: "INSERT INTO audit_events VALUES('next','retention_next','retention',?,'{}')", params: [NOW] }, state.guard]), /malformed JSON/);
    assert.equal(f.db.prepare("SELECT COUNT(*) AS n FROM audit_events WHERE id='next'").get().n, 0);
  }
});

test('CPU inspection accepts only absent or target-matched reviewed raw signals', async () => {
  for (const raw of [cpu(false), '{}', '{', JSON.stringify({ ...JSON.parse(cpu()), databaseId: 'different-database' })]) {
    const f = await setup(); f.db.prepare("INSERT INTO audit_events VALUES(?,'cpu','cpu',?,?)").run(CPU_RECORD_ID, NOW, raw === '{' ? JSON.stringify(raw) : raw);
    await assert.rejects(f.inspect(), /retention_cpu/);
  }
  const f = await setup(); f.db.prepare("INSERT INTO audit_events VALUES(?,'cpu','cpu',?,?)").run(CPU_RECORD_ID, NOW, cpu());
  const state = await f.inspect(); assert.equal(state.snapshot.cpuRaw, cpu()); execute(f.db, [state.guard]);
});

test('source guard supports original and one-hop restoration and fails atomically on source or CPU drift', async () => {
  for (const restored of [false, true]) {
    const f = await setup(), source = sourceFor(f, restored);
    const guard = retentionSourceCpuGuard({ source, cpuSnapshot: null, prepared: f.prepared, now: NOW + 1 });
    execute(f.db, [guard]);
    f.db.prepare("UPDATE audit_events SET details_json='{}' WHERE id=?").run(source.originalId);
    assert.throws(() => execute(f.db, [guard]), /malformed JSON/);
  }
  const f = await setup(), source = sourceFor(f);
  const guard = retentionSourceCpuGuard({ source, cpuSnapshot: null, prepared: f.prepared, now: NOW + 1 });
  f.db.prepare("INSERT INTO audit_events VALUES(?,'cpu','cpu',?,?)").run(CPU_RECORD_ID, NOW, cpu(false));
  assert.throws(() => execute(f.db, [guard]), /malformed JSON/);
  for (const mutate of [value => { value.originalRaw = '{}'; }, value => { value.recordId = 'unrelated'; },
    value => { value.record = { ...value.record, state: 'failed' }; }]) {
    const bad = clone(source); mutate(bad);
    assert.throws(() => retentionSourceCpuGuard({ source: bad, cpuSnapshot: null, prepared: f.prepared, now: NOW + 1 }));
  }
  assert.throws(() => retentionSourceCpuGuard({ source, cpuSnapshot: cpu(false), prepared: f.prepared, now: NOW + 1 }), /retention_cpu_review/);
});

test('source guard refuses duplicate restoration association and guards a reviewed CPU byte-for-byte', async () => {
  const f = await setup(), source = sourceFor(f, true), raw = cpu();
  f.db.prepare("INSERT INTO audit_events VALUES(?,'cpu','cpu',?,?)").run(CPU_RECORD_ID, NOW, raw);
  const guard = retentionSourceCpuGuard({ source, cpuSnapshot: raw, prepared: f.prepared, now: NOW + 1 }); execute(f.db, [guard]);
  f.db.prepare("INSERT INTO audit_events VALUES('duplicate','release_record','release',?,?)").run(NOW, source.recordRaw);
  assert.throws(() => execute(f.db, [guard]), /malformed JSON/);
});

function strictReader(f){
 return async(sql,params)=>{
  assert.match(sql,/^(SELECT|WITH) /);assert.doesNotMatch(sql,/\b(INSERT|DELETE|UPDATE|DROP|ALTER|REPLACE)\b/i);
  return {success:true,result:[{success:true,results:f.db.prepare(sql).all(...params)}]};
 };
}
async function cleanedFixture({prior=false}={}){
 const f=await setup(),source=sourceFor(f);terminalize(f);
 if(prior){
   const batch=await buildRetentionFixture({runId:'prior-fictional',sourceCommit:COMMIT,now:NOW+100});
   execute(f.db,batch.statements);
   const earlier={...f,batch};terminalize(earlier);
   const paidId=batch.expected.scans[0].scanId;
   f.db.prepare("UPDATE jobs SET paid_attempts=1,started_at=?,error_code='fictional' WHERE id=(SELECT id FROM jobs WHERE scan_id=? LIMIT 1)").run(NOW,paidId);
   f.db.prepare("INSERT INTO recovery_evidence VALUES('fictional-recovery','fictional-prior-job','fictional-scan','request_started',?,NULL,'reviewed_unknown')").run(NOW);
   f.db.prepare("INSERT INTO recovery_slots VALUES('fictional-prior-business','fictional-prior-slot','fictional-recovery')").run();
 }

 const terminalSnapshot=(await f.inspect('terminal')).snapshot,read=strictReader(f);
 // Actual pre-operations retained data includes prior paid/recovery evidence
 // outside the 50 unpaid retention jobs. Here use a fictional permanent
 // recovery slot and evidence row; no provider call or actual data.
 const preservationReceipt=await captureRetentionPreservation({read,prepared:f.prepared,batch:f.batch,terminalSnapshot,source,now:NOW+1000});
 const run=overrides=>verifyRetentionCleaned({read,prepared:f.prepared,batch:f.batch,terminalSnapshot,preservationReceipt,source,now:NOW+2000,...overrides});
 return {...f,source,terminalSnapshot,preservationReceipt,read,run};
}
function deleteCohort(f){
 const params=[JSON.stringify(f.batch.scanIds)];
 f.db.prepare('DELETE FROM jobs WHERE scan_id IN(SELECT value FROM json_each(?))').run(...params);
 f.db.prepare('DELETE FROM scan_summaries WHERE scan_id IN(SELECT value FROM json_each(?))').run(...params);
}
test('cleaned-state verifies exact 50 unpaid jobs and summaries gone and all five retained scans/125000 held, strict read-only',async()=>{
 const f=await cleanedFixture();deleteCohort(f);
 const changes=f.db.prepare('SELECT total_changes() AS n').get().n;
 const r=await f.run();assert.deepEqual(r,{state:'cleaned_verified',deletedCohortJobs:50,deletedCohortSummaries:50,retainedCohortScans:5,retainedReservationMicrousd:125000,quiescence:'not_evaluated',measurementGate:'not_evaluated'});
 assert.equal(f.db.prepare('SELECT total_changes() AS n').get().n,changes);
 assert.equal(f.db.prepare('SELECT SUM(reserved_microusd) n FROM scans').get().n,125000);
});
test('one remaining retention job or summary prevents cleanup acceptance',async()=>{
 for(const table of ['jobs','scan_summaries']){
  const f=await cleanedFixture();
  const other=table==='jobs'?'scan_summaries':'jobs';f.db.exec('DELETE FROM '+other);
  f.db.exec('DELETE FROM '+table+' WHERE rowid NOT IN (SELECT rowid FROM '+table+' LIMIT 1)');
  await assert.rejects(f.run(),{code:'retention_cleaned_rows_remain'});
 }
});
test('terminal retained snapshot cannot omit or fabricate expected canonical jobs, summaries or reservation',async()=>{
 const f=await cleanedFixture();deleteCohort(f);
 for(const change of [v=>v.jobs.pop(),v=>v.summaries.pop(),v=>v.scans[0].reserved_microusd=1,v=>v.jobs[0].paid_attempts=1]){
  const terminalSnapshot=clone(f.terminalSnapshot);change(terminalSnapshot);await assert.rejects(f.run({terminalSnapshot}));
 }
});
test('touched retained tombstones/ledger and source drift refuse exact cleaned assertion',async()=>{
 for(const alter of [
  f=>f.db.prepare("UPDATE scans SET finished_at=finished_at+1 WHERE id=?").run(f.batch.scanIds[0]),
  f=>f.db.prepare("UPDATE businesses SET name='fictional altered' WHERE id=?").run(f.batch.businessIds[0]),
  f=>f.db.prepare("UPDATE monthly_budgets SET cap_microusd=cap_microusd-1 WHERE month=?").run(f.batch.expected.budgetMonth),
  f=>f.db.prepare("UPDATE audit_events SET details_json='{}' WHERE id=?").run(f.source.originalId),
 ]){
  const f=await cleanedFixture();deleteCohort(f);alter(f);await assert.rejects(f.run());
 }
});
test('extra or recreated target row and new unrelated paid/recovery evidence are not ignored',async()=>{
 const f=await cleanedFixture();deleteCohort(f);
 const row=f.terminalSnapshot.summaries[0];f.db.prepare('INSERT INTO scan_summaries VALUES(?,?,?,?,?,?,?,?)').run(...Object.values(row));
 await assert.rejects(f.run(),{code:'retention_cleaned_rows_remain'});
 const g=await cleanedFixture();deleteCohort(g);
 g.db.prepare("INSERT INTO recovery_slots VALUES(?,?,'fictional')").run('unrelated-business','unrelated-slot');
 await assert.rejects(g.run(),{code:'retention_cleaned_preservation_changed'});
});
test('strict envelopes, missing/truncated result and changed repeat snapshots cannot be interpreted as zero',async()=>{
 const f=await cleanedFixture();deleteCohort(f);
 for(const envelope of [undefined,{success:false},{success:true,result:[{success:true}]},{success:true,result:[{success:true,results:[]}]},{success:true,result:[{success:true,results:[{snapshot:'{}'}]}]}]){
  await assert.rejects(f.run({read:async()=>envelope}));
 }
 let n=0;const read=async(sql,params)=>{const value=await f.read(sql,params);if(++n===4){const snapshot=JSON.parse(value.result[0].results[0].snapshot);snapshot.recoverySlotsCount=1;value.result[0].results[0].snapshot=JSON.stringify(snapshot);}return value;};
 await assert.rejects(f.run({read}));
});

test('original noncohort paid jobs, summaries and retained recovery evidence are preserved byte-exact',async()=>{
 for(const alter of [
  f=>f.db.prepare("UPDATE jobs SET error_code='changed' WHERE paid_attempts=1").run(),
  f=>f.db.prepare("UPDATE recovery_evidence SET review_state='reviewed_known'").run(),
  f=>f.db.prepare("DELETE FROM scan_summaries WHERE scan_id LIKE 'sr-prior-fictional-%'").run(),
 ]){
   const f=await cleanedFixture({prior:true});deleteCohort(f);assert.equal((await f.run()).state,'cleaned_verified');
   alter(f);await assert.rejects(f.run(),{code:'retention_cleaned_preservation_changed'});
 }
});
test('explicit truncated native envelope and unverified preservation-count mismatch refuse',async()=>{
 const f=await cleanedFixture();deleteCohort(f);
 await assert.rejects(f.run({read:async(sql,params)=>{const r=await f.read(sql,params);r.result[0].meta={truncated:true};return r;}}),{code:'retention_cleaned_read_unavailable'});
 const preservationReceipt=clone(f.preservationReceipt);preservationReceipt.preservation.priorJobsCount=1;await assert.rejects(f.run({preservationReceipt}),{code:'retention_cleaned_preservation_invalid'});
});
