import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { readFile, writeFile, rename, lstat, mkdir, chmod, symlink } from 'node:fs/promises';
import { armLossProbe, buildLossProbeArm, argumentsFor } from '../../scripts/gates/loss-probe.mjs';
import { loadRepairContext, resumeFixtureDelivery } from '../../scripts/gates/resume.mjs';
import { inspectRepairReady } from '../../scripts/gates/repair-state.mjs';
import { prepareClaims } from '../../scripts/gates/prepare-claims.mjs';
import { startFixtures } from '../../scripts/gates/start.mjs';
import { setupClaims } from './claim-helpers.mjs';
import { SqliteD1 } from '../db/sqlite-d1.ts';
import { expiredClaimRecoveryStatements } from '../../src/db/claim-recovery.ts';
import { dispatchPending } from '../../src/worker/dispatcher.ts';
import { LOST_HINT_ARM_EVENT } from '../../src/db/lost-hint.ts';
import { QUOTAS } from '../../scripts/gates/contract.mjs';

async function setup(t) {
  const f = await setupClaims(t), claims = await prepareClaims(f.options);
  const claimsDir = join(f.privateDir, 'claims-prepared'); await rename(f.options.outputDir, claimsDir);
  f.options.claimsFile = join(claimsDir, 'result.json');
  f.remote.now = claims.claimReceipt.leaseUntil + 1; f.remote.repair = true;
  await startFixtures(f.options);
  const activation = await f.privateJSON('result.json'), activationFile = join(f.options.outputDir, 'result.json');
  const d1 = Object.create(SqliteD1.prototype); d1.sqlite = f.db;
  const publications = [], repository = { db: d1.asD1() };
  const dispatch = () => dispatchPending(repository, { SCANS_ENABLED: 'true', JOBS: {
    async sendBatch(messages) { publications.push(structuredClone(messages)); },
  } }, f.remote.now);
  f.remote.now += 60;
  await d1.batch(expiredClaimRecoveryStatements(f.remote.now).map(({ sql, params }) => d1.prepare(sql).bind(...params)));
  assert.equal(await dispatch(), 25);
  const underlying = f.options.api, outputDir = join(f.privateDir, 'loss-probe');
  const read = name => readFile(join(outputDir, name), 'utf8').then(JSON.parse);
  f.remote.armBatches = 0; f.remote.queueWrites = 0;
  const api = { ...underlying, async write(method, path, body) {
    if (body?.batch?.some(statement => statement.sql.startsWith('INSERT INTO audit_events') && statement.params?.[1] === LOST_HINT_ARM_EVENT)) {
      assert.equal(method, 'POST'); assert.equal(f.remote.queue.settings.delivery_paused, true);
      assert.equal((await read('intent.json')).state, 'intent');
      f.remote.armBatches++; await f.remote.beforeArm?.();
      f.db.exec('BEGIN IMMEDIATE'); let results;
      try { results = body.batch.map(statement => ({ success: true, results: f.db.prepare(statement.sql).all(...statement.params) })); f.db.exec('COMMIT'); }
      catch (error) { f.db.exec('ROLLBACK'); throw error; }
      await f.remote.afterArm?.();
      if (f.remote.ambiguousArm) throw new Error('PRIVATE synthetic accepted write lost');
      if (f.remote.badArmResult) results.at(-1).results = [];
      return results;
    }
    if (method === 'PATCH' && path.endsWith(`/queues/${f.state.queue.id}`)) {
      assert.deepEqual(body, { settings: { delivery_paused: false } });
      f.remote.queueWrites++; f.remote.queue.settings.delivery_paused = false; return {};
    }
    if (body?.batch?.some(statement => statement.sql.includes("'staging_fixture_queue_resume_intent'"))) {
      f.db.exec('BEGIN IMMEDIATE'); let results;
      try { results = body.batch.map(statement => ({ success: true, results: f.db.prepare(statement.sql).all(...statement.params) })); f.db.exec('COMMIT'); }
      catch (error) { f.db.exec('ROLLBACK'); throw error; }
      return results;
    }
    return underlying.write(method, path, body);
  } };
  const options = { ...f.options, activationFile, outputDir, api };
  const context = () => loadRepairContext(options);
  const inspect = async () => { const c = await context(); return inspectRepairReady({ ...c, now: f.remote.now }); };
  const refreshHeadroom = async () => {
    f.headroom.capturedAt = f.remote.now * 1000;
    for (const quota of f.headroom.quotas) {
      quota.observedAt = quota.windowEnd = f.remote.now * 1000;
      if (QUOTAS[quota.id].daily) quota.windowStart = Math.floor(f.remote.now / 86400) * 86400000;
    }
    await writeFile(options.headroomFile, JSON.stringify(f.headroom), { mode: 0o600 });
  };
  return { ...f, claims, activation, repository, dispatch, publications, options, read, context, inspect, refreshHeadroom };
}
function durableState(db) {
  return JSON.stringify(['jobs', 'scans', 'businesses', 'configs', 'schedules', 'operational_control', 'recovery_control',
    'monthly_budgets', 'spending_phases', 'recovery_reservations', 'recovery_evidence', 'recovery_slots']
    .map(table => [table, db.prepare(`SELECT * FROM ${table} ORDER BY 1`).all()]));
}
const armRows = f => f.db.prepare('SELECT * FROM audit_events WHERE event_type=?').all(LOST_HINT_ARM_EVENT);
async function noResult(f) { await assert.rejects(f.read('result.json'), { code: 'ENOENT' }); }

test('actual claims, activation, repair and publication arm exactly one unchanged unpaid job privately', async t => {
  const f = await setup(t), before = durableState(f.db), bindings = structuredClone(f.remote.settings);
  const counts = [f.remote.patches, f.remote.cronWrites];
  const receipt = await armLossProbe(f.options), [row] = armRows(f);
  assert.deepEqual(receipt, await f.read('result.json')); assert.equal(receipt.state, 'armed');
  assert.equal(receipt.arm.jobId, f.claims.claimReceipt.claims.map(item => item.jobId).sort()[0]);
  assert.equal(receipt.arm.publicationId, f.db.prepare("SELECT id FROM audit_events WHERE subject_id=? AND event_type='queue_publication'").get(receipt.arm.jobId).id);
  assert.equal(row.id, receipt.armId); assert.equal(row.subject_id, f.prepared.approvalId);
  assert.equal(row.created_at, f.remote.now); assert.equal(row.details_json, JSON.stringify(receipt.arm));
  assert.equal(receipt.arm.until, Math.min(...f.prepared.expected.scans.map(scan => scan.deadlineAt)));
  assert.equal(receipt.arm.until - receipt.arm.armedAt > 7200, true);
  assert.deepEqual(receipt.prepared, f.prepared); assert.deepEqual(receipt.claims, f.claims); assert.deepEqual(receipt.activation, f.activation);
  assert.equal(receipt.source.record.deployedVersion, f.activation.sourceVersion);
  assert.equal(receipt.measurementGate, 'not_evaluated'); assert.equal(receipt.queueDeliveryPaused, true);
  assert.deepEqual(receipt.proof.lossProbe, { armId: row.id, arm: receipt.arm });
  assert.equal(f.remote.armBatches, 1); assert.equal(f.remote.queueWrites, 0);
  assert.equal(durableState(f.db), before); assert.deepEqual(f.remote.settings, bindings);
  assert.deepEqual([f.remote.patches, f.remote.cronWrites], counts);
  for (const name of ['intent.json', 'result.json']) assert.equal((await lstat(join(f.options.outputDir, name))).mode & 0o777, 0o600);
  assert.equal((await lstat(f.options.outputDir)).mode & 0o777, 0o700);
});
test('the guarded arm remains part of canonical resume proof and permits the one subsequent Queue resume', async t => {
  const f = await setup(t), receipt = await armLossProbe(f.options);
  const result = await resumeFixtureDelivery({ ...f.options, outputDir: join(f.privateDir, 'resume') });
  assert.equal(result.state, 'resumed'); assert.deepEqual(result.proof.lossProbe, { armId: receipt.armId, arm: receipt.arm });
  assert.equal(f.remote.queueWrites, 1); assert.equal(armRows(f).length, 1);
});
for (const [name, change] of [
  ['owner review absent', f => { f.options.headroomReviewed = false; }],
  ['provider credentials', f => { f.options.env.DATAFORSEO_APIKEY_BASE64 = 'synthetic-forbidden'; }],
  ['Queue delivering', f => { f.remote.queue.settings.delivery_paused = false; }],
  ['foreign Queue producer', f => { f.remote.queue.producers[0].script = 'other'; }],
  ['consumer settings drift', f => { f.remote.consumers[0].settings.batch_size = 2; }],
  ['version drift', f => { f.remote.version = '00000000-0000-4000-8000-000000000099'; }],
  ['latest upload drift', f => { f.remote.latestVersion = '00000000-0000-4000-8000-000000000099'; }],
  ['fixture profile drift', f => { f.remote.settings.bindings.find(item => item.name === 'FIXTURE_SCENARIO').text = 'ranked'; }],
  ['recovery lock', f => { f.remote.settings.bindings.push({ name: 'RECOVERY_LOCK', type: 'plain_text', text: 'incident' }); }],
  ['unexpected Cron', f => { f.remote.cron.push({ cron: '45 * * * *' }); }],
  ['D1 paused', f => { f.db.exec('UPDATE operational_control SET scans_paused=1'); }],
  ['recovery active', f => { f.db.exec('UPDATE recovery_control SET active=1'); }],
  ['development disabled', f => { f.db.exec("UPDATE spending_phases SET enabled=0 WHERE id='development'"); }],
  ['production enabled', f => { f.db.exec("UPDATE spending_phases SET enabled=1 WHERE id='production'"); }],
  ['tighter cap', f => { f.db.exec('UPDATE monthly_budgets SET cap_microusd=249999'); }],
  ['unknown CPU', f => { f.db.prepare("INSERT INTO audit_events VALUES('cloudflare-usage-cpu-signal','usage_cpu_signal','usage',?,'{}')").run(f.remote.now); }],
  ['unrelated enabled business', f => { f.db.exec("INSERT INTO businesses VALUES('unrelated','Unrelated',1)"); }],
  ['missing recovery proof', f => { f.db.exec("DELETE FROM audit_events WHERE id=(SELECT id FROM audit_events WHERE event_type='claim_recovered' LIMIT 1)"); }],
  ['unresolved publication', f => { f.db.exec("UPDATE audit_events SET details_json=json_set(details_json,'$.status','intent') WHERE event_type='queue_publication'"); }],
  ['missing release', f => { f.db.exec("DELETE FROM audit_events WHERE event_type='release_record'"); }],
  ['missing profile', f => { f.db.exec("DELETE FROM audit_events WHERE event_type='staging_fixture_profile'"); }],
  ['missing activation', f => { f.db.exec("DELETE FROM audit_events WHERE event_type='staging_fixture_activated'"); }],
  ['stale headroom', async f => { f.headroom.capturedAt -= 3600001; await writeFile(f.options.headroomFile, JSON.stringify(f.headroom)); }],
  ['tampered sealed bytes', f => writeFile(join(f.artifactDir, 'build/workers/default/bundle/index.js'), 'changed')],
  ['closed activation receipt changed', async f => { f.activation.extra = true; await writeFile(f.options.activationFile, JSON.stringify(f.activation)); }],
]) test(`refuses ${name} before arming`, async t => {
  const f = await setup(t); await change(f);
  await assert.rejects(armLossProbe(f.options)); assert.equal(f.remote.armBatches, 0);
  assert.equal(f.remote.queueWrites, 0); assert.equal(armRows(f).length, 0); await noResult(f);
});

test('arming requires strictly more than two hours before the earlier real scan deadline', async t => {
  const f = await setup(t);
  f.remote.now = Math.min(...f.prepared.expected.scans.map(scan => scan.deadlineAt)) - 7200;
  await f.refreshHeadroom();
  await assert.rejects(armLossProbe(f.options), { code: 'resume_insufficient_remaining_time' });
  assert.equal(f.remote.armBatches, 0);
});
test('only an original single publication can be selected, never a later republication', async t => {
  const f = await setup(t);
  for (let index = 0; index < 4; index++) { f.remote.now += 900; assert.equal(await f.dispatch(), 25); }
  await f.refreshHeadroom();
  await assert.rejects(armLossProbe(f.options), { code: 'loss_probe_original_publication_required' });
  assert.equal(f.remote.armBatches, 0);
});
test('later first publications for other cohort jobs remain valid without claiming exact Queue contents', async t => {
  const f = await setup(t); f.remote.now += 900; assert.equal(await f.dispatch(), 25);
  const receipt = await armLossProbe(f.options);
  assert.equal(receipt.proof.publishedJobs, 50); assert.equal(receipt.proof.queueContents, 'unknown');
  assert.equal(f.remote.queueWrites, 0);
});
test('one successful arm cannot be repeated even with a fresh private output directory', async t => {
  const f = await setup(t), receipt = await armLossProbe(f.options);
  await assert.rejects(armLossProbe({ ...f.options, outputDir: join(f.privateDir, 'repeat') }),
    { code: 'loss_probe_already_attempted_or_resumed' });
  assert.equal(f.remote.armBatches, 1); assert.equal(armRows(f)[0].details_json, JSON.stringify(receipt.arm));
});
test('a prior resume intent blocks arming even if Queue delivery is again paused and jobs did not advance', async t => {
  const f = await setup(t);
  await resumeFixtureDelivery({ ...f.options, outputDir: join(f.privateDir, 'resume') });
  f.remote.queue.settings.delivery_paused = true;
  await assert.rejects(armLossProbe(f.options), { code: 'loss_probe_already_attempted_or_resumed' });
  assert.equal(f.remote.armBatches, 0);
});
for (const [name, change] of [
  ['control', f => f.db.exec('UPDATE operational_control SET scans_paused=1')],
  ['budget', f => f.db.exec('UPDATE monthly_budgets SET cap_microusd=4000000')],
  ['recovery', f => f.db.exec('UPDATE recovery_control SET active=1')],
  ['CPU', f => f.db.prepare("INSERT INTO audit_events VALUES('cloudflare-usage-cpu-signal','usage_cpu_signal','usage',?,'{}')").run(f.remote.now)],
  ['source', f => f.db.exec("UPDATE audit_events SET details_json=json_set(details_json,'$.state','failed') WHERE event_type='release_record'")],
  ['publication', f => f.db.exec("UPDATE audit_events SET details_json=json_set(details_json,'$.status','intent') WHERE event_type='queue_publication'")],
  ['resume intent', f => f.db.prepare("INSERT INTO audit_events VALUES(?,'staging_fixture_queue_resume_intent',?,?,'{}')").run(`${f.prepared.approvalId}-queue-resume`, f.prepared.approvalId, f.remote.now)],
]) test(`${name} race at the atomic arm transaction rolls back the approval`, async t => {
  const f = await setup(t); f.remote.beforeArm = () => change(f);
  await assert.rejects(armLossProbe(f.options)); assert.equal(f.remote.armBatches, 1);
  assert.equal(armRows(f).length, 0); assert.equal(f.remote.queueWrites, 0); await noResult(f);
});
for (const name of ['accepted response lost', 'malformed response']) test(`${name} is never retried or rearmed`, async t => {
  const f = await setup(t), before = durableState(f.db);
  if (name === 'accepted response lost') f.remote.ambiguousArm = true; else f.remote.badArmResult = true;
  await assert.rejects(armLossProbe(f.options)); assert.equal(f.remote.armBatches, 1);
  assert.equal(armRows(f).length, 1); assert.equal((await f.read('intent.json')).state, 'intent'); await noResult(f);
  await assert.rejects(armLossProbe({ ...f.options, outputDir: join(f.privateDir, 'retry') }),
    { code: 'loss_probe_already_attempted_or_resumed' });
  assert.equal(f.remote.armBatches, 1); assert.equal(durableState(f.db), before);
});
for (const [name, change] of [
  ['version', f => { f.remote.version = '00000000-0000-4000-8000-000000000099'; }],
  ['Queue', f => { f.remote.queue.settings.delivery_paused = false; }],
  ['CPU', f => f.db.prepare("INSERT INTO audit_events VALUES('cloudflare-usage-cpu-signal','usage_cpu_signal','usage',?,'{}')").run(f.remote.now)],
]) test(`${name} drift after the write cannot create a successful receipt or trigger cleanup mutations`, async t => {
  const f = await setup(t), patches = f.remote.patches, cronWrites = f.remote.cronWrites;
  f.remote.afterArm = () => change(f);
  await assert.rejects(armLossProbe(f.options)); assert.equal(f.remote.armBatches, 1); assert.equal(armRows(f).length, 1);
  assert.equal(f.remote.queueWrites, 0); assert.equal(f.remote.patches, patches); assert.equal(f.remote.cronWrites, cronWrites); await noResult(f);
});

test('private directory modes, symlinks and existing intent files block the mutation', async t => {
  const f = await setup(t), output = f.options.outputDir;
  await mkdir(output, { mode: 0o700 }); await chmod(output, 0o755);
  await assert.rejects(armLossProbe(f.options), { code: 'private_output_directory_required' });
  await chmod(output, 0o700); await writeFile(join(output, 'intent.json'), '{}', { mode: 0o600 });
  await assert.rejects(armLossProbe(f.options), { code: 'loss_probe_output_exists' });
  const linked = join(f.privateDir, 'linked-output'); await symlink(output, linked, 'dir');
  await assert.rejects(armLossProbe({ ...f.options, outputDir: linked }), { code: 'private_output_directory_required' });
  assert.equal(f.remote.armBatches, 0);
});
test('exclusive result failure cannot erase the arm or permit another attempt', async t => {
  const f = await setup(t);
  f.remote.afterArm = () => writeFile(join(f.options.outputDir, 'result.json'), '{"existing":true}', { mode: 0o600, flag: 'wx' });
  await assert.rejects(armLossProbe(f.options), { code: 'EEXIST' });
  assert.deepEqual(await f.read('result.json'), { existing: true }); assert.equal(armRows(f).length, 1);
  await assert.rejects(armLossProbe({ ...f.options, outputDir: join(f.privateDir, 'retry') }),
    { code: 'loss_probe_already_attempted_or_resumed' });
  assert.equal(f.remote.armBatches, 1);
});
test('the D1 builder emits the same append-only transaction without HTTP or runtime mutations', async t => {
  const f = await setup(t), context = await f.context(), before = durableState(f.db);
  const built = await buildLossProbeArm({ ...context, now: f.remote.now });
  assert.equal(armRows(f).length, 0); assert.equal(built.armId, `${f.prepared.approvalId}-loss-probe-arm`);
  f.db.exec('BEGIN IMMEDIATE');
  for (const statement of built.statements) f.db.prepare(statement.sql).all(...statement.params);
  f.db.exec('COMMIT');
  assert.equal(armRows(f)[0].details_json, JSON.stringify(built.arm));
  assert.equal(durableState(f.db), before); assert.equal(f.remote.armBatches, 0); assert.equal(f.remote.queueWrites, 0);
});
test('arm marker drift after inspection rolls back the resume journal in the same snapshot guard', async t => {
  const f = await setup(t); await armLossProbe(f.options);
  const { guard } = await f.inspect();
  f.db.prepare('UPDATE audit_events SET details_json=? WHERE event_type=?').run(' ' + armRows(f)[0].details_json, LOST_HINT_ARM_EVENT);
  f.db.exec('BEGIN IMMEDIATE');
  assert.throws(() => {
    f.db.prepare(guard.sql).all(...guard.params);
    f.db.prepare("INSERT INTO audit_events VALUES('resume-race','staging_fixture_queue_resume_intent','x',1,'{}')").run();
  });
  f.db.exec('ROLLBACK');
  assert.equal(f.db.prepare("SELECT COUNT(*) n FROM audit_events WHERE id='resume-race'").get().n, 0);
});
for (const [name, change] of [
  ['extra field', arm => { arm.extra = true; }],
  ['different job', arm => { arm.jobId += ':other'; }],
  ['different publication', arm => { arm.publicationId = '00000000-0000-4000-8000-000000000099'; }],
  ['different source', arm => { arm.sourceVersion = '00000000-0000-4000-8000-000000000099'; }],
  ['different active version', arm => { arm.activatedVersion = '00000000-0000-4000-8000-000000000099'; }],
  ['different bytes', arm => { arm.bytesDigest = 'd'.repeat(64); }],
  ['longer expiry', arm => { arm.until++; }],
  ['future arm time', arm => { arm.armedAt++; }],
]) test(`resume rejects ${name} in an armed marker`, async t => {
  const f = await setup(t), receipt = await armLossProbe(f.options), arm = structuredClone(receipt.arm); change(arm);
  f.db.prepare('UPDATE audit_events SET details_json=? WHERE id=?').run(JSON.stringify(arm), receipt.armId);
  await assert.rejects(resumeFixtureDelivery({ ...f.options, outputDir: join(f.privateDir, 'resume') }),
    { code: 'repair_loss_probe_mismatch' });
  assert.equal(f.remote.queueWrites, 0);
});
test('CLI requires explicit staging, sealed context and owner headroom review with no job or deadline override', () => {
  const args = ['arm', '--apply', '--environment', 'staging', '--activation', '/private/activation', '--claims', '/private/claims',
    '--artifact-dir', '/sealed', '--headroom', '/private/headroom', '--headroom-reviewed', '--output-dir', '/private/result'];
  assert.equal(argumentsFor(args)['--environment'], 'staging');
  assert.equal(argumentsFor([...args, '--manifest-dir', '/private/manifests'])['--manifest-dir'], '/private/manifests');
  for (const bad of [args.filter(value => value !== '--apply'), args.filter(value => value !== '--headroom-reviewed'),
    args.map(value => value === 'staging' ? 'production' : value), [...args, '--apply'], [...args, '--job-id', 'chosen'],
    [...args, '--until', '1800000000'], args.slice(0, -1), ['resume', ...args.slice(1)]]) assert.throws(() => argumentsFor(bad));
});
