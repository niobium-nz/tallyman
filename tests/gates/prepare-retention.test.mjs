import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { writeFile, lstat } from 'node:fs/promises';
import { prepareRetention, argumentsFor } from '../../scripts/gates/prepare-retention.mjs';
import { setupRetention, NOW } from './retention-helpers.mjs';

const count = (f, table) => f.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n;
async function noResult(f) { await assert.rejects(f.privateJSON('result.json'), { code: 'ENOENT' }); }

test('imports actual-time synthetic retention exactly once, preserving both pauses, Queue and source version', async t => {
  const f = await setupRetention(t);
  f.remote.beforeBatch = async statements => {
    assert.equal((await f.privateJSON('intent.json')).state, 'intent');
    assert.equal(statements.length, 34); assert.equal(count(f, 'jobs'), 0);
  };
  const result = await prepareRetention(f.options);
  assert.deepEqual(result, await f.privateJSON('result.json'));
  assert.equal(result.operation, 'prepare_staging_retention'); assert.equal(result.state, 'prepared');
  assert.equal(result.createdAt, NOW); assert.equal(result.completedAt, NOW);
  assert.equal(result.expected.budgetMonth, f.options.budgetMonth); assert.equal(result.expected.reservedMicrousd, 125000);
  assert.equal(count(f, 'jobs'), 50); assert.equal(count(f, 'scans'), 5); assert.equal(count(f, 'scan_summaries'), 0);
  assert.equal(f.db.prepare("SELECT COUNT(*) AS n FROM jobs WHERE state='pending' AND paid_attempts=0 AND started_at IS NULL AND last_enqueued_at IS NULL").get().n, 50);
  assert.equal(f.db.prepare('SELECT scans_paused FROM operational_control').get().scans_paused, 1);
  assert.equal(f.remote.settings.bindings.find(b => b.name === 'SCANS_ENABLED').text, 'false');
  assert.equal(f.remote.version, f.request.release.versionId); assert.equal(f.remote.queue.settings.delivery_paused, true);
  assert.deepEqual(f.remote.events, ['batch']); assert.equal(f.remote.patches, 0); assert.equal(f.remote.cronWrites, 0);
  for (const name of ['intent.json', 'result.json']) assert.equal((await lstat(join(f.options.outputDir, name))).mode & 0o077, 0);
  await assert.rejects(prepareRetention(f.options)); assert.equal(f.remote.batches, 1);
});

for (const [name, change] of [
  ['missing quiescence review', f => { f.options.quiescenceVerified = false; }],
  ['missing headroom review', f => { f.options.headroomReviewed = false; }],
  ['changed historical month', f => { f.options.budgetMonth = '2000-01'; }],
  ['provider credentials', f => { f.options.env.DATAFORSEO_APIKEY_BASE64 = 'synthetic'; }],
  ['provider binding', f => { f.remote.settings.bindings.push({ name: 'DATAFORSEO_PASSWORD', type: 'secret_text' }); }],
  ['Queue delivery resumed', f => { f.remote.queue.settings.delivery_paused = false; }],
  ['Cron installed', f => { f.remote.cron = [{ cron: '*/15 * * * *' }]; }],
  ['Worker enabled', f => { f.remote.settings.bindings.find(b => b.name === 'SCANS_ENABLED').text = 'true'; }],
  ['D1 unpaused', f => { f.db.exec('UPDATE operational_control SET scans_paused=0'); }],
  ['recovery active', f => { f.db.exec('UPDATE recovery_control SET active=1'); }],
  ['advanced recovery barrier', f => { f.db.prepare('UPDATE recovery_control SET blocked_before=?').run(NOW - 86400); }],
  ['latest upload differs', f => { f.remote.latestVersion = '00000000-0000-4000-8000-000000000099'; }],
  ['invalid CPU signal', f => { f.db.prepare("INSERT INTO audit_events VALUES('cloudflare-usage-cpu-signal','usage_cpu_signal','usage',?,'{}')").run(NOW); }],
  ['source release failed', f => { f.db.exec("UPDATE audit_events SET details_json=json_set(details_json,'$.state','failed') WHERE event_type='release_record'"); }],
  ['stale headroom', async f => { f.headroom.capturedAt -= 3600001; await f.save(); }],
  ['changed artifact', async f => { await writeFile(join(f.artifactDir, 'build/workers/default/bundle/index.js'), 'synthetic tamper'); }],
]) test(`refuses ${name} without an import batch`, async t => {
  const f = await setupRetention(t); await change(f);
  await assert.rejects(prepareRetention(f.options)); assert.equal(f.remote.batches, 0); assert.equal(f.remote.patches, 0);
  assert.equal(count(f, 'jobs'), 0); await noResult(f);
});

test('observed tighter historical policy and recovery reservations cannot be replaced by default capacity', async t => {
  for (const kind of ['month', 'phase']) {
    const f = await setupRetention(t);
    f.db.prepare('INSERT INTO monthly_budgets VALUES(?,?,?)').run(f.options.budgetMonth, 125000, f.context.commit);
    f.db.prepare('INSERT INTO recovery_reservations(recovery_id,kind,group_key,amount_microusd,captured_at) VALUES(?,?,?,?,?)')
      .run('synthetic-recovery', kind, kind === 'month' ? f.options.budgetMonth : 'development', kind === 'month' ? 1 : 875001, NOW);
    await assert.rejects(prepareRetention(f.options)); assert.equal(f.remote.batches, 0);
    assert.equal(f.db.prepare('SELECT cap_microusd FROM monthly_budgets').get().cap_microusd, 125000);
  }
});

test('a passed restoration of the same sealed artifact can supply the paused import baseline', async t => {
  const f = await setupRetention(t), originalId = `release-${f.context.runId}-${f.context.runAttempt}-staging`;
  const id = 'before-retention', version = '00000000-0000-4000-8000-000000000009';
  const restored = { ...f.source, bytesDigest: f.release.bytesDigest, deployedVersion: version,
    restoration: { id, originalReleaseId: originalId, originalReleaseRecord: JSON.stringify(f.source) } };
  f.db.prepare("INSERT INTO audit_events VALUES(?,'release_record','release',?,?)")
    .run(`${originalId}-restore-${id}`, NOW - 1, JSON.stringify(restored));
  f.request.release.versionId = f.remote.version = version; await f.save();
  const result = await prepareRetention(f.options);
  assert.equal(result.request.release.versionId, version); assert.equal(result.artifactDigest, f.release.artifactDigest);
  assert.equal(f.remote.batches, 1); assert.equal(count(f, 'jobs'), 50);
});

for (const [name, change] of [
  ['source', f => f.db.exec("UPDATE audit_events SET details_json='{}' WHERE event_type='release_record'")],
  ['CPU', f => f.db.prepare("INSERT INTO audit_events VALUES('cloudflare-usage-cpu-signal','usage_cpu_signal','usage',?,'{}')").run(NOW)],
  ['budget', f => f.db.prepare('INSERT INTO monthly_budgets VALUES(?,?,?)').run(f.options.budgetMonth, 124999, f.context.commit)],
]) test(`atomic ${name} drift rolls back all fixture rows`, async t => {
  const f = await setupRetention(t); f.remote.beforeBatch = () => change(f);
  await assert.rejects(prepareRetention(f.options)); assert.equal(f.remote.batches, 1);
  assert.equal(count(f, 'jobs'), 0); assert.equal(count(f, 'scans'), 0); await noResult(f);
});

for (const mode of ['ambiguous', 'empty', 'short']) test(`${mode} batch response is not retried or treated as a completed import`, async t => {
  const f = await setupRetention(t);
  if (mode === 'ambiguous') f.remote.ambiguous = 'batch'; else f.remote.badBatch = mode;
  await assert.rejects(prepareRetention(f.options)); assert.equal(f.remote.batches, 1); assert.equal(count(f, 'jobs'), 50); await noResult(f);
  await assert.rejects(prepareRetention(f.options)); assert.equal(f.remote.batches, 1);
});

test('private intent remains reviewable and a month rollover before the batch refuses import', async t => {
  const f = await setupRetention(t), originalWrite = f.api.write;
  f.api.write = async (method, path, body) => {
    const value = await originalWrite(method, path, body);
    if (body?.sql?.startsWith('WITH holds') && f.remote.now === NOW) f.remote.now = Date.parse('2027-02-01T00:00:00Z') / 1000;
    return value;
  };
  await assert.rejects(prepareRetention(f.options)); assert.equal(f.remote.batches, 0); await noResult(f);
});

test('CLI requires explicit staging, reviewed headroom and historical budget month', () => {
  const good = ['prepare', '--apply', '--environment', 'staging', '--request', '/private/request.json', '--artifact-dir', '/private/artifact',
    '--headroom', '/private/headroom.json', '--budget-month', '2025-11', '--output-dir', '/private/import', '--quiescence-verified', '--headroom-reviewed'];
  assert.equal(argumentsFor(good)['--budget-month'], '2025-11');
  for (const bad of [good.filter(v => v !== '--apply'), [...good, '--apply'], [...good, '--reset'], good.map(v => v === 'staging' ? 'production' : v)])
    assert.throws(() => argumentsFor(bad));
});
