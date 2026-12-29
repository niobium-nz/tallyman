import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { readFile, writeFile, rename, lstat, mkdir, chmod } from 'node:fs/promises';
import { stripTypeScriptTypes } from 'node:module';
import { prepareClaims } from '../../scripts/gates/prepare-claims.mjs';
import { startFixtures } from '../../scripts/gates/start.mjs';
import { resumeFixtureDelivery, argumentsFor, MIN_REPAIR_RESUME_SECONDS } from '../../scripts/gates/resume.mjs';
import { setupClaims } from './claim-helpers.mjs';
import { QUOTAS } from '../../scripts/gates/contract.mjs';
import { SqliteD1 } from '../db/sqlite-d1.ts';
import { dispatchPending } from '../../src/worker/dispatcher.ts';

// Execute the real repository recovery code. Node's native TS loader needs explicit URLs
// for its extensionless runtime imports; no implementation or audit SQL is reproduced here.
const repositoryURL = new URL('../../src/db/repository.ts', import.meta.url);
const repositoryCode = (await readFile(repositoryURL, 'utf8')).replace(/from '(\.\/[^']+)'/g,
  (_match, path) => `from '${new URL(`${path}.ts`, repositoryURL)}'`);
const { TallymanRepository } = await import(`data:text/javascript;base64,${Buffer.from(stripTypeScriptTypes(repositoryCode, { mode: 'transform' })).toString('base64')}`);

async function setup(t, { recover = true } = {}) {
  const f = await setupClaims(t), claims = await prepareClaims(f.options);
  const claimsDir = join(f.privateDir, 'claims-prepared'); await rename(f.options.outputDir, claimsDir);
  f.options.claimsFile = join(claimsDir, 'result.json');
  f.remote.now = claims.claimReceipt.leaseUntil + 1; f.remote.repair = true;
  await startFixtures(f.options);
  const activationFile = join(f.options.outputDir, 'result.json'), activation = await f.privateJSON('result.json');
  const d1 = Object.create(SqliteD1.prototype); d1.sqlite = f.db;
  const repository = new TallymanRepository(d1.asD1()), publications = [];
  const dispatch = () => dispatchPending(repository, { SCANS_ENABLED: 'true', JOBS: {
    async sendBatch(messages) { publications.push(structuredClone(messages)); },
  } }, f.remote.now);
  f.remote.now += 60;
  if (recover) {
    assert.deepEqual(await repository.recoverExpiredClaims(f.remote.now), { unpaidRecovered: 25, paidUnknown: 0 });
    assert.equal(await dispatch(), 25);
  }
  const underlying = f.options.api, outputDir = join(f.privateDir, 'resume');
  const read = name => readFile(join(outputDir, name), 'utf8').then(JSON.parse);
  f.remote.resumeBatches = 0; f.remote.queueWrites = 0; f.remote.resumeEvents = [];
  const api = { ...underlying,
    async write(method, path, body) {
      if (method === 'PATCH' && path.endsWith(`/queues/${f.state.queue.id}`)) {
        assert.deepEqual(body, { settings: { delivery_paused: false } });
        assert.equal((await read('intent.json')).state, 'intent');
        assert.equal((await read('queue-intent.json')).state, 'intent');
        assert.equal(f.db.prepare("SELECT COUNT(*) n FROM audit_events WHERE event_type='staging_fixture_queue_resume_intent'").get().n, 1);
        f.remote.queueWrites++; f.remote.resumeEvents.push('queue'); await f.remote.beforeQueue?.();
        f.remote.queue.settings.delivery_paused = false; await f.remote.afterQueue?.();
        if (f.remote.ambiguousResume === 'queue') throw new Error('PRIVATE synthetic accepted response lost');
        return {};
      }
      if (body?.batch?.some(statement => statement.sql.includes("'staging_fixture_queue_resume_intent'"))) {
        assert.equal(method, 'POST'); assert.equal((await read('intent.json')).state, 'intent');
        assert.equal(f.remote.queue.settings.delivery_paused, true);
        f.remote.resumeBatches++; f.remote.resumeEvents.push('intent'); await f.remote.beforeResumeBatch?.();
        f.db.exec('BEGIN IMMEDIATE'); let result;
        try { result = body.batch.map(statement => ({ success: true, results: f.db.prepare(statement.sql).all(...statement.params) })); f.db.exec('COMMIT'); }
        catch (error) { f.db.exec('ROLLBACK'); throw error; }
        await f.remote.afterResumeBatch?.();
        if (f.remote.ambiguousResume === 'journal') throw new Error('PRIVATE synthetic committed response lost');
        if (f.remote.badResumeBatch) result.at(-1).results = [];
        return result;
      }
      return underlying.write(method, path, body);
    },
  };
  const options = { ...f.options, activationFile, claimsFile: f.options.claimsFile, outputDir, api };
  const saveActivation = () => writeFile(activationFile, JSON.stringify(activation), { mode: 0o600 });
  const saveClaims = () => writeFile(options.claimsFile, JSON.stringify(claims), { mode: 0o600 });
  const refreshHeadroom = async () => {
    f.headroom.capturedAt = f.remote.now * 1000;
    for (const quota of f.headroom.quotas) {
      quota.observedAt = quota.windowEnd = f.remote.now * 1000;
      if (QUOTAS[quota.id].daily) quota.windowStart = Math.floor(f.remote.now / 86400) * 86400000;
    }
    await writeFile(options.headroomFile, JSON.stringify(f.headroom), { mode: 0o600 });
  };
  return { ...f, claims, activation, repository, dispatch, publications, options, read, saveActivation, saveClaims, refreshHeadroom };
}
function accounting(db) {
  return JSON.stringify(['scans', 'monthly_budgets', 'spending_phases', 'recovery_reservations', 'recovery_evidence', 'recovery_slots']
    .map(table => [table, db.prepare(`SELECT * FROM ${table} ORDER BY 1`).all()]));
}
async function noResult(f) { await assert.rejects(f.read('result.json'), { code: 'ENOENT' }); }

test('actual preparation, activation, runtime recovery and successful publication allow exactly one owned Queue resume', async t => {
  const f = await setup(t), before = accounting(f.db), bindings = structuredClone(f.remote.settings), version = f.remote.version;
  const receipt = await resumeFixtureDelivery(f.options);
  assert.deepEqual(receipt, await f.read('result.json'));
  assert.equal(receipt.state, 'resumed'); assert.equal(receipt.recoveredJobs, 25); assert.equal(receipt.queuePaused, false);
  assert.equal(receipt.activatedVersion, version); assert.equal(receipt.until, f.activation.until);
  assert.equal(receipt.measurementGate, 'not_evaluated'); assert.equal(receipt.quiescenceVerified, false);
  assert.deepEqual(f.remote.resumeEvents, ['intent', 'queue']); assert.equal(f.remote.queueWrites, 1);
  assert.equal(f.remote.resumeBatches, 1); assert.equal(accounting(f.db), before);
  assert.deepEqual(f.remote.settings, bindings); assert.equal(f.remote.version, version);
  assert.equal(f.publications.length, 1); assert.equal(f.publications[0].length, 25);
  assert.equal(f.db.prepare('SELECT SUM(reserved_microusd) n FROM scans').get().n, 250000);
  assert.equal(f.db.prepare('SELECT SUM(paid_attempts) n FROM jobs').get().n, 0);
  const intent = await f.read('intent.json');
  assert.equal(f.db.prepare('SELECT details_json FROM audit_events WHERE id=?').get(intent.journalId).details_json, JSON.stringify(intent));
  for (const name of ['intent.json', 'result.json', 'queue-intent.json', 'queue-result.json']) {
    assert.equal((await lstat(join(f.options.outputDir, name))).mode & 0o777, 0o600);
  }
  assert.equal((await lstat(f.options.outputDir)).mode & 0o777, 0o700);
});

for (const [name, change] of [
  ['missing owner review', f => { f.options.headroomReviewed = false; }],
  ['provider credentials', f => { f.options.env.DATAFORSEO_APIKEY_BASE64 = 'synthetic'; }],
  ['Queue already delivering', f => { f.remote.queue.settings.delivery_paused = false; }],
  ['Queue ownership drift', f => { f.remote.queue.producers[0].script = 'other'; }],
  ['consumer settings drift', f => { f.remote.consumers[0].settings.batch_size = 2; }],
  ['missing dispatcher Cron', f => { f.remote.cron = []; }],
  ['extraneous Cron', f => { f.remote.cron.push({ cron: '45 * * * *' }); }],
  ['wrong active version', f => { f.remote.version = '00000000-0000-4000-8000-000000000099'; }],
  ['inactive latest upload', f => { f.remote.latestVersion = '00000000-0000-4000-8000-000000000099'; }],
  ['provider binding', f => { f.remote.settings.bindings.push({ name: 'DATAFORSEO_SECRET', type: 'secret_text' }); }],
  ['live mode', f => { f.remote.settings.bindings.find(b => b.name === 'PROVIDER_MODE').text = 'live'; }],
  ['changed expiry', f => { f.remote.settings.bindings.find(b => b.name === 'STAGING_BENCHMARK_UNTIL').text = String(f.activation.until + 1); }],
  ['recovery lock', f => { f.remote.settings.bindings.push({ name: 'RECOVERY_LOCK', type: 'plain_text', text: 'incident' }); }],
  ['D1 paused', f => { f.db.exec('UPDATE operational_control SET scans_paused=1'); }],
  ['D1 recovery active', f => { f.db.exec('UPDATE recovery_control SET active=1'); }],
  ['production enabled', f => { f.db.exec("UPDATE spending_phases SET enabled=1 WHERE id='production'"); }],
  ['malformed CPU signal', f => { f.db.prepare("INSERT INTO audit_events VALUES('cloudflare-usage-cpu-signal','usage_cpu_signal','usage',?,'{}')").run(f.remote.now); }],
  ['missing recovery audit', f => { f.db.exec("DELETE FROM audit_events WHERE id=(SELECT id FROM audit_events WHERE event_type='claim_recovered' LIMIT 1)"); }],
  ['only publication intent', f => { f.db.exec("UPDATE audit_events SET details_json=json_set(details_json,'$.status','intent') WHERE id=(SELECT id FROM audit_events WHERE event_type='queue_publication' LIMIT 1)"); }],
  ['missing published proof', f => { f.db.exec("DELETE FROM audit_events WHERE id=(SELECT id FROM audit_events WHERE event_type='queue_publication' LIMIT 1)"); }],
  ['missing original release', f => { f.db.exec("DELETE FROM audit_events WHERE event_type='release_record'"); }],
  ['missing profile marker', f => { f.db.exec("DELETE FROM audit_events WHERE event_type='staging_fixture_profile'"); }],
  ['missing activation marker', f => { f.db.exec("DELETE FROM audit_events WHERE event_type='staging_fixture_activated'"); }],
  ['stale headroom', async f => { f.headroom.capturedAt -= 3600001; await writeFile(f.options.headroomFile, JSON.stringify(f.headroom)); }],
]) test(`refuses ${name} before any resume mutation`, async t => {
  const f = await setup(t); await change(f);
  await assert.rejects(resumeFixtureDelivery(f.options)); assert.equal(f.remote.resumeBatches, 0); assert.equal(f.remote.queueWrites, 0); await noResult(f);
});

test('pending jobs and dispatcher heartbeat cannot substitute for genuine claim recovery audits', async t => {
  const f = await setup(t, { recover: false });
  f.db.exec("UPDATE jobs SET state='pending',claim_token=NULL,lease_until=NULL WHERE state='claimed'");
  f.db.prepare("INSERT INTO audit_events VALUES('dispatcher-heartbeat','dispatcher_heartbeat','dispatcher',?,'{}')").run(f.remote.now);
  assert.equal(await f.dispatch(), 25);
  await assert.rejects(resumeFixtureDelivery(f.options)); assert.equal(f.remote.resumeBatches, 0); assert.equal(f.remote.queueWrites, 0);
});
test('later genuine cohort publications are accepted without claiming exact Queue contents', async t => {
  const f = await setup(t); f.remote.now += 900; assert.equal(await f.dispatch(), 25);
  const result = await resumeFixtureDelivery(f.options);
  assert.equal(result.proof.publishedJobs, 50); assert.equal(result.proof.queueContents, 'unknown'); assert.equal(f.remote.queueWrites, 1);
});
test('immediate consumers may progress after PATCH without invalidating frozen pre-resume evidence', async t => {
  const f = await setup(t);
  f.remote.afterQueue = async () => {
    const id = f.claims.claimReceipt.claims[0].jobId;
    assert.ok(await f.repository.claimJob(id, 'synthetic-consumer', f.remote.now));
    assert.ok(await f.repository.startPaidAttempt(id, 'synthetic-consumer', f.remote.now, true));
  };
  const result = await resumeFixtureDelivery(f.options);
  assert.equal(result.state, 'resumed'); assert.equal(f.db.prepare('SELECT SUM(paid_attempts) n FROM jobs').get().n, 1);
  assert.equal(result.proof.recoveredClaims, 25);
});
test('activation and claim files are closed and exactly linked to the same source, profile and finite window', async t => {
  const f = await setup(t), activation = structuredClone(f.activation), claims = structuredClone(f.claims);
  for (const change of [v => { v.state = 'intent'; }, v => { v.target.environment = 'production'; },
    v => { v.stage = 'pilot'; }, v => { v.extra = true; }, v => { v.until++; },
    v => { v.profile.afterVersion = v.sourceVersion; }, v => { v.claimReceipt.claims[0].token = 'wrong'; },
    v => { v.expected.activatedAt++; }, v => { v.completedAt = f.remote.now + 1; }]) {
    Object.assign(f.activation, structuredClone(activation)); delete f.activation.extra; change(f.activation); await f.saveActivation();
    await assert.rejects(resumeFixtureDelivery(f.options)); assert.equal(f.remote.resumeBatches, 0); assert.equal(f.remote.queueWrites, 0);
  }
  Object.assign(f.activation, activation); delete f.activation.extra; await f.saveActivation();
  f.claims.prepared.request.runId = 'wrong'; await f.saveClaims();
  await assert.rejects(resumeFixtureDelivery(f.options)); assert.equal(f.remote.queueWrites, 0);
  Object.assign(f.claims, claims);
});
test('sealed bytes are verified before any resume mutations', async t => {
  const f = await setup(t); await writeFile(join(f.artifactDir, 'build/workers/default/bundle/index.js'), 'tampered');
  await assert.rejects(resumeFixtureDelivery(f.options)); assert.equal(f.remote.resumeBatches, 0); assert.equal(f.remote.queueWrites, 0);
});
test('the earlier scan deadline must retain strictly more than two hours, even when Worker expiry is later', async t => {
  const f = await setup(t);
  f.remote.now = Math.min(...f.prepared.expected.scans.map(scan => scan.deadlineAt)) - MIN_REPAIR_RESUME_SECONDS;
  await f.refreshHeadroom();
  await assert.rejects(resumeFixtureDelivery(f.options), { code: 'resume_insufficient_remaining_time' });
  assert.equal(f.remote.resumeBatches, 0); assert.equal(f.remote.queueWrites, 0);
});
test('deadline reserve is rechecked after the durable intent and before Queue delivery', async t => {
  const f = await setup(t);
  f.remote.afterResumeBatch = async () => {
    f.remote.now = Math.min(...f.prepared.expected.scans.map(scan => scan.deadlineAt)) - MIN_REPAIR_RESUME_SECONDS;
  };
  await assert.rejects(resumeFixtureDelivery(f.options)); assert.equal(f.remote.resumeBatches, 1); assert.equal(f.remote.queueWrites, 0);
  assert.equal(f.remote.queue.settings.delivery_paused, true); await noResult(f);
});
test('private output collisions or public modes prevent durable intent and Queue mutation', async t => {
  const f = await setup(t); await mkdir(f.options.outputDir, { mode: 0o700 }); await chmod(f.options.outputDir, 0o755);
  await assert.rejects(resumeFixtureDelivery(f.options), { code: 'private_output_directory_required' });
  await chmod(f.options.outputDir, 0o700); await writeFile(join(f.options.outputDir, 'intent.json'), '{}', { mode: 0o600 });
  await assert.rejects(resumeFixtureDelivery(f.options), { code: 'resume_output_exists' });
  assert.equal(f.remote.resumeBatches, 0); assert.equal(f.remote.queueWrites, 0);
});

test('D1 evidence drift immediately before the intent batch rolls back the journal and refuses delivery', async t => {
  const f = await setup(t);
  f.remote.beforeResumeBatch = () => f.db.exec("DELETE FROM audit_events WHERE id=(SELECT id FROM audit_events WHERE event_type='claim_recovered' LIMIT 1)");
  await assert.rejects(resumeFixtureDelivery(f.options)); assert.equal(f.remote.resumeBatches, 1); assert.equal(f.remote.queueWrites, 0);
  assert.equal(f.db.prepare("SELECT COUNT(*) n FROM audit_events WHERE event_type='staging_fixture_queue_resume_intent'").get().n, 0);
  await noResult(f);
});
for (const [name, change] of [
  ['version', f => { f.remote.version = '00000000-0000-4000-8000-000000000099'; }],
  ['CPU', f => { f.db.prepare("INSERT INTO audit_events VALUES('cloudflare-usage-cpu-signal','usage_cpu_signal','usage',?,'{}')").run(f.remote.now); }],
  ['source', f => { f.db.exec("UPDATE audit_events SET details_json='{}' WHERE event_type='release_record'"); }],
  ['publication', f => { f.db.exec("DELETE FROM audit_events WHERE id=(SELECT id FROM audit_events WHERE event_type='queue_publication' LIMIT 1)"); }],
  ['Queue', f => { f.remote.queue.settings.delivery_delay = 1; }],
]) test(`${name} drift after durable intent prevents Queue resume`, async t => {
  const f = await setup(t); f.remote.afterResumeBatch = () => change(f);
  await assert.rejects(resumeFixtureDelivery(f.options)); assert.equal(f.remote.resumeBatches, 1); assert.equal(f.remote.queueWrites, 0);
  assert.equal(f.remote.queue.settings.delivery_paused, true); await noResult(f);
});
for (const kind of ['journal', 'queue', 'malformed journal response']) test(`${kind} ambiguity is not retried and leaves private evidence`, async t => {
  const f = await setup(t), before = accounting(f.db);
  if (kind === 'malformed journal response') f.remote.badResumeBatch = true; else f.remote.ambiguousResume = kind;
  await assert.rejects(resumeFixtureDelivery(f.options));
  assert.equal(f.remote.resumeBatches, 1); assert.equal(f.remote.queueWrites, kind === 'queue' ? 1 : 0);
  assert.equal(accounting(f.db), before); assert.equal((await f.read('intent.json')).state, 'intent'); await noResult(f);
  f.options.outputDir = join(f.privateDir, 'second-resume');
  await assert.rejects(resumeFixtureDelivery(f.options), { code: 'resume_already_attempted' });
  assert.equal(f.remote.resumeBatches, 1); assert.equal(f.remote.queueWrites, kind === 'queue' ? 1 : 0);
});

test('post-PATCH deployment drift reports ambiguity without touching a newer deployment or replaying delivery', async t => {
  const f = await setup(t), patchCount = f.remote.patches;
  f.remote.afterQueue = () => { f.remote.version = '00000000-0000-4000-8000-000000000099'; };
  await assert.rejects(resumeFixtureDelivery(f.options)); assert.equal(f.remote.queueWrites, 1);
  assert.equal(f.remote.patches, patchCount); assert.equal(f.remote.queue.settings.delivery_paused, false); await noResult(f);
});
test('final private receipt failure preserves accepted resume and blocks every later invocation', async t => {
  const f = await setup(t);
  f.remote.afterQueue = () => writeFile(join(f.options.outputDir, 'result.json'), '{"existing":true}', { mode: 0o600, flag: 'wx' });
  await assert.rejects(resumeFixtureDelivery(f.options), { code: 'EEXIST' }); assert.equal(f.remote.queueWrites, 1);
  assert.deepEqual(await f.read('result.json'), { existing: true });
  await assert.rejects(resumeFixtureDelivery({ ...f.options, outputDir: join(f.privateDir, 'retry') }), { code: 'resume_already_attempted' });
  assert.equal(f.remote.queueWrites, 1);
});
test('CLI requires explicit staging activation, claims and review, and cannot alter the finite deadline', () => {
  const args = ['resume', '--apply', '--environment', 'staging', '--activation', '/private/activation', '--claims', '/private/claims',
    '--artifact-dir', '/sealed', '--headroom', '/private/headroom', '--headroom-reviewed', '--output-dir', '/private/result'];
  assert.equal(argumentsFor(args)['--environment'], 'staging');
  for (const bad of [args.filter(value => value !== '--apply'), args.filter(value => value !== '--headroom-reviewed'),
    args.map(value => value === 'staging' ? 'production' : value), [...args, '--apply'], [...args, '--until', '1800000000'],
    [...args, '--quiescence-verified'], args.slice(0, -1)]) assert.throws(() => argumentsFor(bad));
});
