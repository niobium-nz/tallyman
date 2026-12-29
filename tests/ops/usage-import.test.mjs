import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync, readdirSync } from 'node:fs';
import { mkdtemp, writeFile, chmod, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { emptyManifest } from '../../scripts/infra/reconcile.mjs';
import { RemoteOperations } from '../../scripts/ops/control.mjs';
import { clearCpuSignal, importUsage, loadPrivateUsage, parseArguments } from '../../scripts/ops/usage-import.mjs';
import { CPU_RECORD_ID, USAGE_METRICS, USAGE_RECORD_ID } from '../../src/worker/usage.ts';
const NOW = Date.parse('2027-03-06T12:00:00Z') / 1000;
const databases = [];
afterEach(() => { for (const db of databases.splice(0)) db.close(); });
function observation(manifest, at = NOW, cpu = null) {
  const value = { version: 1, capturedAt: at, environment: manifest.environment, databaseId: manifest.database.id, workerName: manifest.workerName, queueId: manifest.queue.id,
    metrics: Object.fromEntries(Object.entries(USAGE_METRICS).map(([key, scope]) => [key, { quality: 'unknown', source: 'unavailable', scope, coverage: 'unknown', value: null, windowStart: null, windowEnd: null, observedAt: null, reason: 'not_collected' }])) };
  if (cpu !== null) value.metrics.cpuLimitTerminations = { quality: 'measured', source: 'cloudflare_workers_logs', scope: 'worker', coverage: 'complete',
    value: cpu, windowStart: Math.floor(at / 86400) * 86400, windowEnd: at, observedAt: at, reason: null };
  return value;
}
function fixture() {
  const manifest = emptyManifest('production'); manifest.ownership.workerCreated = true;
  manifest.database.id = 'synthetic-database'; manifest.queue.id = 'synthetic-queue';
  const db = new DatabaseSync(':memory:'); databases.push(db);
  for (const name of readdirSync('migrations').filter(name => name.endsWith('.sql')).sort()) db.exec(readFileSync(`migrations/${name}`, 'utf8'));
  db.exec('UPDATE operational_control SET scans_paused=0');
  const api = { writes: 0, beforeBatch: null, versionCounter: 1, settings: { bindings: [
    { name: 'DB', type: 'd1', id: manifest.database.id }, { name: 'ENVIRONMENT', type: 'plain_text', text: 'production' },
    { name: 'JOBS', type: 'queue', queue_name: manifest.queue.name }, { name: 'SCANS_ENABLED', type: 'plain_text', text: 'true' },
  ] }, version() { return `00000000-0000-4000-8000-${String(this.versionCounter).padStart(12, '0')}`; }, async get(path) {
    if (path.endsWith('/versions?per_page=1')) return { items: [{ id: this.version() }] };
    if (path.endsWith('/deployments?per_page=1')) return { deployments: [{ versions: [{ version_id: this.version(), percentage: 100 }] }] };
    if (path.endsWith(`/versions/${this.version()}`)) return { id: this.version(), resources: { bindings: structuredClone(this.settings.bindings) } };
    assert.ok(path.endsWith('/settings')); return structuredClone(this.settings);
  }, async write(method, path, body) {
    if (path.endsWith('/settings')) {
      assert.equal(method, 'PATCH'); this.writes++;
      this.settings.bindings = JSON.parse(await body.get('settings').text()).bindings.map(b => b.type === 'inherit' ? this.settings.bindings.find(old => old.name === b.name) : b);
      this.versionCounter++; return {};
    }
    assert.equal(method, 'POST'); assert.ok(path.endsWith('/query'));
    const execute = row => ({ success: true, results: db.prepare(row.sql).all(...(row.params ?? [])) });
    if (!body.batch) return [execute(body)];
    if (this.beforeBatch) { const hook = this.beforeBatch; this.beforeBatch = null; hook(); }
    db.exec('BEGIN IMMEDIATE');
    try { const result = body.batch.map(execute); db.exec('COMMIT'); return result; }
    catch (error) { db.exec('ROLLBACK'); throw error; }
  } };
  let clock = NOW;
  const operator = new RemoteOperations({ api, accountId: 'a'.repeat(32), manifest, now: () => clock });
  return { manifest, db, api, operator, setClock: value => { clock = value; } };
}
const paused = f => f.db.prepare('SELECT scans_paused FROM operational_control').get().scans_paused;
const signal = f => JSON.parse(f.db.prepare('SELECT details_json FROM audit_events WHERE id=?').get(CPU_RECORD_ID).details_json);

test('private import preserves current pause and stores a single latest record without raw output', async () => {
  const f = fixture(); const input = observation(f.manifest);
  assert.deepEqual(await importUsage(f.operator, input), { imported: true, collectionPaused: false, cpuReviewRequired: false });
  f.db.exec('UPDATE operational_control SET scans_paused=1');
  assert.equal((await importUsage(f.operator, input)).collectionPaused, true);
  assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM audit_events WHERE id=?').get(USAGE_RECORD_ID).n, 1);
  assert.equal(f.api.writes, 0);
});
test('positive CPU capture stops both controls and unknown/zero imports cannot clear it', async () => {
  const f = fixture(); await importUsage(f.operator, observation(f.manifest, NOW, 1));
  assert.equal(paused(f), 1); assert.equal(f.api.settings.bindings.find(b => b.name === 'SCANS_ENABLED').text, 'false');
  f.setClock(NOW + 1); await importUsage(f.operator, observation(f.manifest, NOW + 1));
  f.setClock(NOW + 2); await importUsage(f.operator, observation(f.manifest, NOW + 2, 0));
  assert.equal(signal(f).reviewedAt, null); assert.equal(signal(f).metric.value, 1);
});
test('explicit audited CPU review stays paused, suppresses the reviewed count and re-arms for new failures', async () => {
  const f = fixture(); await importUsage(f.operator, observation(f.manifest, NOW, 1));
  await assert.rejects(clearCpuSignal(f.operator, { reviewed: false, approvalId: 'review-1' }));
  assert.deepEqual(await clearCpuSignal(f.operator, { reviewed: true, approvalId: 'review-1' }), { cpuReviewed: true, collectionPaused: true });
  assert.equal(paused(f), 1); assert.equal(signal(f).approvalId, 'review-1');
  assert.equal(f.db.prepare("SELECT COUNT(*) AS n FROM audit_events WHERE event_type='usage_cpu_reviewed'").get().n, 1);
  f.setClock(NOW + 1); await importUsage(f.operator, observation(f.manifest, NOW + 1, 1)); assert.equal(signal(f).approvalId, 'review-1');
  f.setClock(NOW + 2); await importUsage(f.operator, observation(f.manifest, NOW + 2, 2)); assert.equal(signal(f).reviewedAt, null);
});
test('scope, ownership and recovery mismatches refuse import before writes', async () => {
  for (const alter of [
    (f, input) => { input.databaseId = 'other-database'; },
    (f, input) => { input.environment = 'staging'; input.workerName = 'tallyman-staging'; },
    f => { f.manifest.ownership.workerCreated = false; },
    f => { f.api.settings.bindings.find(b => b.name === 'DB').id = 'other-database'; },
    f => { f.api.settings.bindings.push({ name: 'RECOVERY_LOCK', type: 'plain_text', text: 'incident' }); },
    f => { f.db.exec('UPDATE recovery_control SET active=1'); },
  ]) {
    const f = fixture(), input = observation(f.manifest); alter(f, input);
    await assert.rejects(importUsage(f.operator, input)); assert.equal(f.api.writes, 0);
    assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM audit_events WHERE id=?').get(USAGE_RECORD_ID).n, 0);
  }
});
test('out-of-order and conflicting same-time observations cannot replace the latest capture', async () => {
  const f = fixture(); await importUsage(f.operator, observation(f.manifest));
  await assert.rejects(importUsage(f.operator, observation(f.manifest, NOW - 1)), { code: 'usage_capture_out_of_order' });
  await assert.rejects(importUsage(f.operator, observation(f.manifest, NOW, 1)), { code: 'usage_capture_out_of_order' });
});
test('a CAS conflict cannot leave a newly stored positive CPU signal running', async () => {
  const f = fixture();
  f.api.beforeBatch = () => f.db.prepare("INSERT INTO audit_events VALUES(?,'usage_observation','usage',?,?)")
    .run(USAGE_RECORD_ID, NOW, JSON.stringify(observation(f.manifest)));
  await assert.rejects(importUsage(f.operator, observation(f.manifest, NOW, 1)), { code: 'usage_concurrent_change_review_required' });
  assert.equal(paused(f), 1); assert.equal(f.api.settings.bindings.find(b => b.name === 'SCANS_ENABLED').text, 'false');
  assert.equal(signal(f).reviewedAt, null);
});
test('CLI requires explicit apply/review and restrictive private files outside the checkout', async () => {
  assert.throws(() => parseArguments(['import', '--environment', 'production', '--file', 'private.json']));
  assert.throws(() => parseArguments(['clear-cpu', '--apply', '--environment', 'production', '--approval-id', 'review']));
  const directory = await mkdtemp(join(tmpdir(), 'tallyman-usage-test-'));
  try {
    const file = join(directory, 'capture.json'); await writeFile(file, JSON.stringify({ synthetic: true }), { mode: 0o600 });
    assert.deepEqual(await loadPrivateUsage(file), { synthetic: true });
    await chmod(file, 0o644); await assert.rejects(loadPrivateUsage(file), { code: 'usage_private_file_invalid' });
    await assert.rejects(loadPrivateUsage('package.json'), { code: 'usage_private_file_required' });
  } finally { await rm(directory, { recursive: true, force: true }); }
});
