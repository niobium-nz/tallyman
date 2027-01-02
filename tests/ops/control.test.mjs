import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync, readdirSync } from 'node:fs';
import { RemoteOperations, validateCheckpoint } from '../../scripts/ops/control.mjs';
import { retentionCutoffs, RETENTION_DELETE_JOBS, RETENTION_DELETE_SUMMARIES, RETENTION_DELETE_AUDIT } from '../../src/worker/retention.ts';

const NOW = Date.parse('2027-01-06T12:00:00Z') / 1000;
const manifest = { environment: 'production', workerName: 'tallyman-production', database: { id: '00000000-0000-4000-8000-000000000001' }, queue: { id: '00000000-0000-4000-8000-000000000002', name: 'tallyman-production-jobs' } };
const databases = [];
afterEach(() => { for (const db of databases.splice(0)) db.close(); });
function database(schema = 3) {
  const db = new DatabaseSync(':memory:'); databases.push(db);
  for (const name of readdirSync('migrations').filter(name => name.endsWith('.sql')).sort().slice(0, schema)) db.exec(readFileSync(`migrations/${name}`, 'utf8'));
  db.exec("INSERT INTO businesses VALUES('business','Fixture',1); INSERT INTO configs VALUES('config','business',1,'{}','abcdef123456',1); INSERT INTO keywords VALUES('keyword','config','fixture','series'); UPDATE spending_phases SET enabled=1 WHERE id='production'; UPDATE operational_control SET scans_paused=0; INSERT INTO monthly_budgets VALUES('2027-01',5000000,'fixture'); INSERT INTO audit_events VALUES('approved','release_approved','release-id',1,'{}');");
  const point = db.prepare("INSERT INTO grid_points VALUES('config',?,0,?,0,0)");
  for (let i = 0; i < 49; i++) point.run(i, i);
  addScan(db, 'old', NOW - 3600);
  db.prepare("INSERT INTO schedules VALUES('business','config','Pacific/Auckland','2027-01-06',?)").run(NOW - 3600);
  return db;
}
function addScan(db, id, at, slot = `manual:${id}`, count = 2) {
  db.prepare("INSERT INTO scans VALUES(?,'business','config',?,?,'2027-01','production',?,2500,?,'planned',?,?,NULL)").run(id, slot, at, count, count * 2500, at, at + 86400);
  for (let i = 0; i < count; i++) db.prepare("INSERT INTO jobs(id,scan_id,config_id,keyword_id,point_index) VALUES(?,?,'config','keyword',?)").run(`${id}:${i}`, id, i);
}
function started(db, id, at) { db.prepare("UPDATE jobs SET state='request_started',paid_attempts=1,started_at=?,claim_token='owner' WHERE id=?").run(at, id); }
class CloudflareFixture {
  constructor(current, restored = current) {
    this.db = current; this.restored = restored; this.restoreCalls = 0; this.failSwitch = false;
    this.versionCounter = 1; this.latestVersion = null; this.patchCalls = 0; this.versionReads = 0;
    this.schedules = [];
    this.queue = { queue_id: manifest.queue.id, queue_name: manifest.queue.name, settings: { delivery_paused: true } };
    this.settings = { bindings: [
      { name: 'DB', type: 'd1', id: manifest.database.id }, { name: 'ENVIRONMENT', type: 'plain_text', text: 'production' },
      { name: 'SCANS_ENABLED', type: 'plain_text', text: 'true' }, { name: 'DATAFORSEO_PASSWORD', type: 'secret_text', text: 'synthetic-private-marker' },
    ] };
  }
  async get(path) {
    if (path.endsWith('/versions?per_page=1')) { this.versionReads++; return { items: [{ id: this.latestVersion ?? this.version() }] }; }
    if (path.endsWith('/deployments?per_page=1')) return { deployments: [{ versions: [{ version_id: this.version(), percentage: 100 }] }] };
    if (path.endsWith(`/versions/${this.version()}`)) return { id: this.version(), resources: { bindings: structuredClone(this.settings.bindings) } };
    if (path.endsWith('/schedules')) return { schedules: structuredClone(this.schedules) };
    if (path.endsWith(`/queues/${manifest.queue.id}`)) return structuredClone(this.queue);
    assert.match(path, /\/settings$/); return structuredClone(this.settings);
  }
  execute({ sql, params = [] }) {
    if (sql.includes('CREATE TABLE recovery_control')) { this.db.exec(sql); return { success: true, results: [] }; }
    return { success: true, results: this.db.prepare(sql).all(...params) };
  }
  async write(method, path, body) {
    if (path.endsWith('/settings')) {
      assert.equal(method, 'PATCH'); this.patchCalls++; if (this.failSwitch) throw new Error('Synthetic settings failure');
      const next = JSON.parse(await body.get('settings').text());
      this.settings.bindings = next.bindings.map(binding => binding.type === 'inherit'
        ? structuredClone(this.settings.bindings.find(current => current.name === binding.name)) : binding);
      this.versionCounter++; this.afterPatch?.();
      return {};
    }
    assert.equal(method, 'POST'); assert.match(path, /\/query$/);
    if (!body.batch) return [this.execute(body)];
    this.db.exec('BEGIN IMMEDIATE');
    try { const result = body.batch.map(row => this.execute(row)); this.db.exec('COMMIT'); return result; }
    catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
  async request(method, path, body, query) {
    assert.equal(method, 'POST'); assert.match(path, /\/time_travel\/restore$/); assert.equal(body, undefined); assert.ok(query.timestamp);
    this.restoreCalls++; this.db = this.restored; return { result: {} };
  }
  text(name) { return this.settings.bindings.find(binding => binding.name === name)?.text; }
  version() { return `00000000-0000-4000-8000-${String(this.versionCounter).padStart(12, '0')}`; }
}
function fixture(current = database(), previous = current) {
  const api = new CloudflareFixture(current, previous);
  const operations = new RemoteOperations({ api, manifest, accountId: '0'.repeat(32), now: () => NOW });
  return { api, operations };
}

test('retention preview is one read, bounded and matches actual local maintenance candidates', async () => {
  const { api, operations } = fixture();
  const { detail, paidDay, audit } = retentionCutoffs(NOW);
  const first = detail - 100, second = detail - 10;
  addScan(api.db, 'candidate-a', first, 'manual:a', 24);
  addScan(api.db, 'candidate-b', second, 'manual:b', 3);
  addScan(api.db, 'boundary', detail, 'manual:boundary', 1);
  api.db.exec("UPDATE scans SET state='partial' WHERE id IN ('candidate-a','candidate-b','boundary'); UPDATE jobs SET state='cancelled',finished_at=1700000000 WHERE scan_id IN ('candidate-a','candidate-b','boundary');");
  api.db.prepare("UPDATE jobs SET state='unknown',paid_attempts=1,started_at=?,finished_at=? WHERE id='candidate-b:1'").run(second, second + 1);
  api.db.prepare("UPDATE jobs SET state='failed',paid_attempts=1,started_at=?,finished_at=? WHERE id='candidate-b:2'").run(paidDay + 1, paidDay + 2);
  api.db.exec("INSERT INTO scan_summaries SELECT id,'keyword',expected_jobs,0,0,0,0,1700000000 FROM scans WHERE id IN ('candidate-a','candidate-b','boundary');");
  const addAudit = api.db.prepare("INSERT INTO audit_events VALUES(?,'queue_delivery',?,?, '{}')");
  for (let i=0; i<101; i++) addAudit.run(`audit-${i}`, 'terminal', audit - 101 + i);
  addAudit.run('audit-boundary', 'terminal', audit);
  addAudit.run('audit-unknown', 'candidate-b:1', audit - 200);
  const addMarker = api.db.prepare("INSERT INTO audit_events VALUES(? , ? ,'fictional-epoch',?,'{}')");
  addMarker.run('epoch-claim-fixture', 'staging_gate_epoch_claim', audit - 200);
  addMarker.run('epoch-closed-fixture', 'staging_gate_epoch_closed', audit - 190);
  const countChanges = () => api.db.prepare('SELECT total_changes() AS n').get().n;
  const changes = countChanges(), write = api.write.bind(api);
  let reads = 0;
  api.write = async (method, path, body) => {
    reads++;
    assert.match(body.sql, /^WITH selected_jobs AS/);
    assert.ok(!/\b(?:DELETE|UPDATE|INSERT|REPLACE|DROP)\b/i.test(body.sql));
    return write(method, path, body);
  };
  const iso = s => new Date(s * 1000).toISOString();
  const result = await operations.retentionPreview();
  assert.deepEqual(result, { observedAt: iso(NOW), recoveryActive: false,
    jobsByScanDate: { count: 25, from: iso(first), to: iso(second) },
    summariesByScanDate: { count: 1, from: iso(first), to: iso(first) },
    auditByEventDate: { count: 100, from: iso(audit - 101), to: iso(audit - 2) } });
  assert.equal(reads, 1); assert.equal(countChanges(), changes); assert.equal(api.patchCalls, 0);
  assert.equal(api.db.prepare(RETENTION_DELETE_JOBS).run(detail, paidDay, detail).changes, result.jobsByScanDate.count);
  assert.equal(api.db.prepare(RETENTION_DELETE_SUMMARIES).run(detail).changes, result.summariesByScanDate.count);
  assert.equal(api.db.prepare(RETENTION_DELETE_AUDIT).run(audit).changes, result.auditByEventDate.count);
  assert.deepEqual(api.db.prepare("SELECT id FROM jobs WHERE scan_id IN ('candidate-b','boundary') ORDER BY id").all().map(row => row.id),
    ['boundary:0','candidate-b:1','candidate-b:2']);
  assert.deepEqual(api.db.prepare("SELECT id FROM audit_events WHERE id LIKE 'audit-%' ORDER BY id").all().map(row => row.id),
    ['audit-100','audit-boundary','audit-unknown']);
  assert.equal(api.db.prepare("SELECT COUNT(*) AS n FROM audit_events WHERE id LIKE 'epoch-%'").get().n, 2);
});
test('retention preview returns empty ranges during active recovery, and fails on missing or malformed observation', async () => {
  const { api, operations } = fixture();
  const { detail } = retentionCutoffs(NOW);
  addScan(api.db, 'candidate', detail - 1, 'manual:preview-candidate', 1);
  api.db.exec("UPDATE scans SET state='partial' WHERE id='candidate'; UPDATE jobs SET state='cancelled',finished_at=1700000000 WHERE scan_id='candidate'; UPDATE recovery_control SET active=1;");
  const summary = await operations.retentionPreview();
  assert.equal(summary.recoveryActive, true);
  for (const name of ['jobsByScanDate','summariesByScanDate','auditByEventDate']) assert.deepEqual(summary[name], { count: 0, from: null, to: null });
  operations.query = async () => [];
  await assert.rejects(operations.retentionPreview(), { code: 'retention_preview_unavailable' });
  operations.query = async () => [{ recovery_active: 0, jobs_count: 26, jobs_from: detail - 2, jobs_to: detail - 1 }];
  await assert.rejects(operations.retentionPreview(), { code: 'retention_preview_invalid' });
});
test('a recent-only ledger skips job cleanup but still previews and cleans expired ephemeral audit', async () => {
  const { api, operations } = fixture();
  const { detail, paidDay, audit } = retentionCutoffs(NOW);
  addScan(api.db, 'at-cutoff', detail, 'manual:at-cutoff', 2);
  api.db.exec("UPDATE scans SET state='partial'; UPDATE jobs SET state='cancelled';");
  api.db.prepare("INSERT INTO audit_events VALUES('expired','queue_delivery','no-job',?,'{}')").run(audit - 1);
  const result = await operations.retentionPreview();
  assert.deepEqual(result.jobsByScanDate, { count: 0, from: null, to: null });
  assert.equal(result.auditByEventDate.count, 1);
  assert.equal(api.db.prepare(RETENTION_DELETE_JOBS).run(detail, paidDay, detail).changes, 0);
  assert.equal(api.db.prepare(RETENTION_DELETE_AUDIT).run(audit).changes, 1);
  assert.equal(api.db.prepare("SELECT COUNT(*) AS n FROM jobs").get().n, 4);
});
test('shared retention date cutoff clamps to the end of the target calendar month', () => {
  assert.equal(retentionCutoffs(Date.parse('2027-03-31T12:05:00Z') / 1000).detail, Date.parse('2026-02-28T12:05:00Z') / 1000);
});

test('pause attempts the durable stop even if the Worker switch fails and never prints credentials', async () => {
  const { api, operations } = fixture(); api.failSwitch = true;
  await assert.rejects(operations.pause('owner_pause'), { code: 'pause_incomplete_keep_stopped' });
  assert.equal(api.db.prepare('SELECT scans_paused FROM operational_control').get().scans_paused, 1);
});
test('a newer undeployed upload blocks inherit PATCH but pause still attempts the D1 stop', async () => {
  const { api, operations } = fixture(); api.latestVersion = '00000000-0000-4000-8000-999999999999';
  await assert.rejects(operations.pause('owner_pause'), { code: 'pause_incomplete_keep_stopped' });
  assert.equal(api.patchCalls, 0); assert.equal(api.text('SCANS_ENABLED'), 'true');
  assert.equal(api.db.prepare('SELECT scans_paused FROM operational_control').get().scans_paused, 1);
});
test('an apparent no-op hard-off cannot confirm a divergent active version and still attempts D1 pause', async () => {
  const { api, operations } = fixture();
  api.settings.bindings.find(binding => binding.name === 'SCANS_ENABLED').text = 'false';
  api.latestVersion = '00000000-0000-4000-8000-999999999999';
  await assert.rejects(operations.pause('owner_pause'), { code: 'pause_incomplete_keep_stopped' });
  assert.equal(api.patchCalls, 0); assert.equal(api.versionReads, 1);
  assert.equal(api.db.prepare('SELECT scans_paused FROM operational_control').get().scans_paused, 1);
});
test('recovery lock refuses a divergent inheritance source before mutation', async () => {
  const { api, operations } = fixture(); await operations.pause('owner_pause'); const count = api.patchCalls;
  api.latestVersion = '00000000-0000-4000-8000-999999999999';
  await assert.rejects(operations.setRecoveryLock('incident'), { code: 'inheritance_latest_not_active' });
  assert.equal(api.patchCalls, count); assert.equal(api.text('RECOVERY_LOCK'), undefined);
});
test('post-PATCH unrelated binding drift is caught while D1 is still stopped', async () => {
  const { api, operations } = fixture();
  api.afterPatch = () => { api.settings.bindings.find(binding => binding.name === 'DATAFORSEO_PASSWORD').text = 'synthetic-changed'; };
  await assert.rejects(operations.pause('owner_pause'), { code: 'pause_incomplete_keep_stopped' });
  assert.equal(api.patchCalls, 1); assert.equal(api.text('SCANS_ENABLED'), 'false');
  assert.equal(api.db.prepare('SELECT scans_paused FROM operational_control').get().scans_paused, 1);
});
test('unchanged switches and recovery locks still verify active identity without PATCH', async () => {
  const { api, operations } = fixture(); await operations.hardSwitch(true);
  assert.equal(api.patchCalls, 0); assert.equal(api.versionReads, 1);
  await operations.pause('owner_pause'); await operations.setRecoveryLock('clear');
  const calls = api.patchCalls, reads = api.versionReads;
  await operations.hardSwitch(false); await operations.setRecoveryLock('clear');
  assert.equal(api.patchCalls, calls); assert.equal(api.versionReads, reads + 2);
  api.latestVersion = '00000000-0000-4000-8000-999999999999';
  await assert.rejects(operations.setRecoveryLock('clear'), { code: 'inheritance_latest_not_active' });
  assert.equal(api.patchCalls, calls);
});
test('resume requires an existing phase approval and preserves unrelated Worker bindings', async () => {
  const { api, operations } = fixture();
  await operations.pause('owner_pause');
  await assert.rejects(operations.resume({ phase: 'production', approvalId: 'invented', acknowledgeAlerts: true }), { code: 'resume_phase_or_release_not_approved' });
  await operations.resume({ phase: 'production', approvalId: 'release-id', acknowledgeAlerts: true });
  assert.equal(api.text('SCANS_ENABLED'), 'true'); assert.equal(api.text('DATAFORSEO_PASSWORD'), 'synthetic-private-marker');
  assert.equal(api.db.prepare('SELECT scans_paused FROM operational_control').get().scans_paused, 0);
});
test('absent, empty and clear locks permit reviewed resume and preparation; other bindings stay blocked', async () => {
  for (const value of [undefined, '', 'clear']) {
    const { api, operations } = fixture();
    if (value !== undefined) api.settings.bindings.push({ name: 'RECOVERY_LOCK', type: 'plain_text', text: value });
    await operations.pause('owner_pause');
    await operations.resume({ phase: 'production', approvalId: 'release-id', acknowledgeAlerts: true });
    assert.equal(api.text('SCANS_ENABLED'), 'true');
    const checkpoint = await operations.prepareRecovery();
    assert.equal(api.text('RECOVERY_LOCK'), `${checkpoint.payload.recoveryId}:${checkpoint.digest}`);
    await assert.rejects(operations.resume({ phase: 'production', approvalId: 'release-id', acknowledgeAlerts: true }), { code: 'recovery_lock_active' });
  }
  const { api, operations } = fixture();
  api.settings.bindings.push({ name: 'RECOVERY_LOCK', type: 'secret_text', text: '' });
  await assert.rejects(operations.resume({ phase: 'production', approvalId: 'release-id', acknowledgeAlerts: true }), { code: 'recovery_lock_unavailable' });
});
test('resume requires a valid reviewed CPU signal and rejects a concurrent new failure', async () => {
  const { api, operations } = fixture();
  await operations.pause('owner_pause');
  const signal = { version: 1, environment: manifest.environment, workerName: manifest.workerName,
    databaseId: manifest.database.id, queueId: manifest.queue.id, reviewedAt: null, approvalId: null,
    metric: { quality: 'measured', source: 'cloudflare_workers_logs', scope: 'worker', coverage: 'complete',
      value: 1, windowStart: Math.floor(NOW / 86400) * 86400, windowEnd: NOW, observedAt: NOW, reason: null } };
  api.db.prepare("INSERT INTO audit_events VALUES('cloudflare-usage-cpu-signal','usage_cpu_signal','usage',?,?)").run(NOW, JSON.stringify(signal));
  const args = { phase: 'production', approvalId: 'release-id', acknowledgeAlerts: true };
  await assert.rejects(operations.resume(args), { code: 'cpu_review_required' });
  assert.equal(api.text('SCANS_ENABLED'), 'false');
  const reviewed = { ...signal, reviewedAt: NOW, approvalId: 'cpu-review' };
  const replace = value => api.db.prepare("UPDATE audit_events SET details_json=? WHERE id='cloudflare-usage-cpu-signal'").run(value);
  replace(JSON.stringify(reviewed));
  await operations.resume(args);
  assert.equal(api.db.prepare('SELECT scans_paused FROM operational_control').get().scans_paused, 0);
  await operations.pause('owner_pause');
  const hardSwitch = operations.hardSwitch.bind(operations);
  operations.hardSwitch = async enabled => {
    await hardSwitch(enabled);
    if (enabled) replace(JSON.stringify({ ...signal, metric: { ...signal.metric, value: 2 } }));
  };
  await assert.rejects(operations.resume(args), { code: 'resume_not_confirmed_keep_stopped' });
  assert.equal(api.db.prepare('SELECT scans_paused FROM operational_control').get().scans_paused, 1);
  await operations.pause('owner_pause');
  replace('{}');
  await assert.rejects(operations.resume(args), { code: 'cpu_signal_invalid' });
  assert.equal(api.text('SCANS_ENABLED'), 'false');
});
test('restore keeps an external lock, reinstates accounting and slots, and never makes old paid work eligible', async () => {
  const current = database(); const prior = database(); addScan(current, 'lost', NOW - 1800);
  started(current, 'old:0', NOW - 400); started(current, 'lost:0', NOW - 300);
  const { api, operations } = fixture(current, prior);
  const checkpoint = await operations.prepareRecovery();
  assert.equal(checkpoint.payload.evidence.length, 2); assert.equal(api.text('SCANS_ENABLED'), 'false');
  assert.match(api.text('RECOVERY_LOCK'), /^[a-f0-9-]+:[a-f0-9]{64}$/);
  await assert.rejects(operations.restore(checkpoint, { timestamp: new Date((NOW - 1000) * 1000).toISOString(), checkpointRetained: false }), { code: 'durable_checkpoint_copy_required' });
  await operations.restore(checkpoint, { timestamp: new Date((NOW - 1000) * 1000).toISOString(), checkpointRetained: true, quiescenceVerified: true });
  assert.equal(api.restoreCalls, 1); assert.equal(api.db.prepare('SELECT active FROM recovery_control').get().active, 0);
  await assert.rejects(operations.resume({ phase: 'production', approvalId: 'release-id', acknowledgeAlerts: true }), { code: 'recovery_lock_active' });
  assert.equal((await operations.inspectRecovery(checkpoint)).foreignKeys.length, 0);
  await operations.applyRecoveryBarrier(checkpoint); await operations.applyRecoveryBarrier(checkpoint);
  assert.equal(api.db.prepare("SELECT amount_microusd FROM recovery_reservations WHERE kind='month'").get().amount_microusd, 5000);
  assert.equal(api.db.prepare('SELECT COUNT(*) AS n FROM recovery_evidence').get().n, 2);
  assert.equal(api.db.prepare("SELECT COUNT(*) AS n FROM jobs WHERE state='cancelled'").get().n, 2);
  assert.ok(api.db.prepare('SELECT next_due_at FROM schedules').get().next_due_at > NOW);
  await operations.completeRecovery(checkpoint, true);
  assert.equal(api.text('RECOVERY_LOCK'), 'clear'); assert.equal(api.text('SCANS_ENABLED'), 'false');
  assert.equal(api.db.prepare('SELECT scans_paused FROM operational_control').get().scans_paused, 1);
  assert.throws(() => addScan(api.db, 'reused', NOW + 1, 'manual:lost'), /recovery_barrier_active/);
  assert.throws(() => addScan(api.db, 'backfill', NOW - 10), /recovery_barrier_active/);
  addScan(api.db, 'future', NOW + 1);
  assert.throws(() => api.db.exec("DELETE FROM recovery_reservations"), /recovery_reservation_permanent/);
  const next = await operations.prepareRecovery();
  assert.equal(next.payload.totals.find(row => row.kind === 'month').reserved_microusd, 15000);
  assert.equal(next.payload.evidence.length, 2); assert.equal(next.payload.slots.length, 3);
});
test('restore requires reviewed quiescence, disabled Cron, paused owned Queue delivery and settled claims', async () => {
  const { api, operations } = fixture();
  const checkpoint = await operations.prepareRecovery();
  const options = { timestamp: new Date((NOW - 500) * 1000).toISOString(), checkpointRetained: true };
  await assert.rejects(operations.restore(checkpoint, options), { code: 'background_quiescence_review_required' });
  options.quiescenceVerified = true;
  api.schedules = [{ cron: '*/15 * * * *' }];
  await assert.rejects(operations.restore(checkpoint, options), { code: 'recovery_cron_must_be_disabled' });
  api.schedules = []; api.queue.settings.delivery_paused = false;
  await assert.rejects(operations.restore(checkpoint, options), { code: 'recovery_queue_delivery_must_be_paused' });
  api.queue.settings.delivery_paused = true; api.queue.queue_id = 'unowned-queue';
  await assert.rejects(operations.restore(checkpoint, options), { code: 'recovery_queue_delivery_must_be_paused' });
  api.queue.queue_id = manifest.queue.id;
  api.db.prepare("UPDATE jobs SET state='claimed',claim_token='prior-invocation',lease_until=? WHERE id='old:0'").run(NOW + 60);
  await assert.rejects(operations.restore(checkpoint, options), { code: 'inflight_requests_wait_before_restore' });
  assert.equal(api.restoreCalls, 0); assert.equal(api.text('SCANS_ENABLED'), 'false');
  assert.equal(api.db.prepare('SELECT scans_paused FROM operational_control').get().scans_paused, 1);
});
test('restore can reinstall migration 3 on a supported schema 2 snapshot while stopped', async () => {
  const { api, operations } = fixture(database(), database(2));
  const checkpoint = await operations.prepareRecovery();
  await operations.restore(checkpoint, { timestamp: new Date((NOW - 500) * 1000).toISOString(), checkpointRetained: true, quiescenceVerified: true });
  await operations.applyRecoveryBarrier(checkpoint);
  assert.equal(api.db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type='table' AND name='recovery_evidence'").get().n, 1);
  assert.equal(api.text('SCANS_ENABLED'), 'false');
});
test('in-flight requests, changed checkpoint scope and incomplete incident evidence keep recovery stopped', async () => {
  const { api, operations } = fixture(); started(api.db, 'old:0', NOW - 10);
  await assert.rejects(operations.prepareRecovery(), { code: 'inflight_requests_wait_before_checkpoint' });
  assert.equal(api.text('SCANS_ENABLED'), 'false');
  operations.now = () => NOW + 300;
  const checkpoint = await operations.prepareRecovery();
  const altered = structuredClone(checkpoint); altered.payload.developmentCap = 2000000;
  assert.throws(() => validateCheckpoint(altered, manifest), /invalid_checkpoint/);
  assert.throws(() => validateCheckpoint(checkpoint, { ...manifest, environment: 'staging' }), /checkpoint_scope_mismatch/);
  await assert.rejects(operations.completeRecovery(checkpoint, true), { code: 'recovery_barrier_not_verified' });
  assert.notEqual(api.text('RECOVERY_LOCK'), 'clear');
});
test('lost paid intents from today continue to enforce the 245 attempt limit after restore', () => {
  const db = database();
  const insert = db.prepare("INSERT INTO recovery_evidence VALUES('incident',?,'lost-scan','unknown',?,NULL,'reviewed_unknown')");
  for (let i = 0; i < 245; i++) insert.run(`lost-${i}`, NOW - 300);
  assert.throws(() => started(db, 'old:0', NOW), /daily_attempt_ceiling_exceeded/);
  assert.equal(db.prepare("SELECT paid_attempts FROM jobs WHERE id='old:0'").get().paid_attempts, 0);
});
test('duplicate preserved evidence is counted once alongside current jobs; earlier-day evidence does not consume today', () => {
  const db = database(); started(db, 'old:0', NOW - 500);
  const insert = db.prepare("INSERT INTO recovery_evidence VALUES(?,?,'lost-scan','unknown',?,NULL,'reviewed_unknown')");
  insert.run('incident', 'old:0', NOW - 500); insert.run('second-incident', 'old:0', NOW - 500);
  for (let i = 0; i < 243; i++) insert.run('incident', `lost-${i}`, NOW - 300);
  insert.run('incident', 'yesterday', NOW - 86400);
  started(db, 'old:1', NOW);
  addScan(db, 'more', NOW + 1);
  assert.throws(() => started(db, 'more:0', NOW + 1), /daily_attempt_ceiling_exceeded/);
  assert.throws(() => db.exec("UPDATE recovery_evidence SET started_at=1"), /recovery_evidence_immutable/);
  assert.throws(() => db.exec("UPDATE jobs SET started_at=1 WHERE id='old:0'"), /paid_intent_timestamp_immutable/);
});
