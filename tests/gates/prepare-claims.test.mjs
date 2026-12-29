import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { mkdir, writeFile, readFile, lstat, chmod } from 'node:fs/promises';
import { prepareClaims, argumentsFor } from '../../scripts/gates/prepare-claims.mjs';
import { setupClaims } from './claim-helpers.mjs';

function accounting(db) {
  return JSON.stringify(['scans', 'businesses', 'monthly_budgets', 'spending_phases', 'recovery_evidence', 'recovery_reservations', 'recovery_slots']
    .map(table => [table, db.prepare(`SELECT * FROM ${table} ORDER BY 1`).all()]));
}
function paused(f) {
  assert.equal(f.db.prepare('SELECT scans_paused FROM operational_control').get().scans_paused, 1);
  assert.equal(f.remote.settings.bindings.find(binding => binding.name === 'SCANS_ENABLED').text, 'false');
}
async function noResult(f) { await assert.rejects(lstat(f.receiptFile), { code: 'ENOENT' }); }

test('profile precedes one actual-time claim batch, with private exact receipts and unchanged accounting', async t => {
  const f = await setupClaims(t), before = accounting(f.db), initialNow = f.remote.now;
  f.remote.afterPatch = operation => {
    assert.equal(operation, 'profile');
    assert.equal(f.db.prepare("SELECT COUNT(*) n FROM jobs WHERE state='pending' AND claim_token IS NULL AND paid_attempts=0").get().n, 100);
    assert.equal(f.remote.claimBatches, 0); f.remote.now += 12;
  };
  const result = await prepareClaims(f.options);
  assert.deepEqual(result, await f.readReceipt());
  assert.equal(result.operation, 'prepare_staging_claims'); assert.equal(result.state, 'claims_prepared');
  assert.equal(result.claimReceipt.claimedAt, initialNow + 12); assert.equal(result.claimReceipt.leaseUntil, initialNow + 72);
  assert.equal(result.profile.afterVersion, f.remote.version); assert.equal(result.queueSnapshot.currentPaused, true);
  assert.equal(result.artifactDigest, f.release.artifactDigest); assert.equal(result.bytesDigest, f.release.bytesDigest);
  assert.equal(result.scansPaused, true); assert.equal(result.workerHardOff, true);
  assert.equal(f.remote.claimBatches, 1); assert.equal(f.remote.patches, 1); assert.equal(f.remote.cronWrites, 0);
  assert.equal(f.remote.queue.settings.delivery_paused, true); paused(f); assert.equal(accounting(f.db), before);
  for (const claim of result.claimReceipt.claims) {
    const actual = f.db.prepare('SELECT state,claim_token,lease_until,paid_attempts,started_at,last_enqueued_at FROM jobs WHERE id=?').get(claim.jobId);
    assert.deepEqual({ ...actual }, { state: 'claimed', claim_token: claim.token, lease_until: claim.leaseUntil,
      paid_attempts: 0, started_at: null, last_enqueued_at: null });
  }
  const marker = f.db.prepare('SELECT * FROM audit_events WHERE id=?').get(result.claimReceipt.claimApprovalId);
  assert.equal(marker.event_type, 'staging_fixture_claims_prepared'); assert.equal(marker.subject_id, f.prepared.approvalId);
  assert.equal(marker.details_json, JSON.stringify(result.claimReceipt));
  assert.equal(f.db.prepare("SELECT COUNT(*) n FROM jobs WHERE state='pending'").get().n, 75);
  for (const name of ['intent.json', 'profile-intent.json', 'profile-result.json', 'claim-intent.json', 'result.json']) {
    assert.equal((await lstat(join(f.options.outputDir, name))).mode & 0o777, 0o600);
  }
  assert.equal((await lstat(f.options.outputDir)).mode & 0o777, 0o700);
});

for (const [name, alter] of [
  ['missing quiescence review', f => { f.options.quiescenceVerified = false; }],
  ['missing headroom review', f => { f.options.headroomReviewed = false; }],
  ['provider credentials', f => { f.options.env.DATAFORSEO_APIKEY_BASE64 = 'synthetic'; }],
  ['Queue not paused', f => { f.remote.queue.settings.delivery_paused = false; }],
  ['Cron installed', f => { f.remote.cron = [{ cron: '*/15 * * * *' }]; }],
  ['Worker enabled', f => { f.remote.settings.bindings.find(binding => binding.name === 'SCANS_ENABLED').text = 'true'; }],
  ['provider binding', f => { f.remote.settings.bindings.push({ name: 'DATAFORSEO_LOGIN', type: 'secret_text' }); }],
  ['database enabled', f => { f.db.exec('UPDATE operational_control SET scans_paused=0'); }],
  ['recovery active', f => { f.db.exec('UPDATE recovery_control SET active=1'); }],
  ['wrong active version', f => { f.remote.version = '00000000-0000-4000-8000-000000000099'; }],
  ['inactive latest upload', f => { f.remote.latestVersion = '00000000-0000-4000-8000-000000000099'; }],
  ['invalid CPU state', f => { f.db.prepare("INSERT INTO audit_events VALUES('cloudflare-usage-cpu-signal','usage_cpu_signal','usage',?,'{}')").run(f.remote.now); }],
  ['unpassed release', f => { f.db.exec("UPDATE audit_events SET details_json=json_set(details_json,'$.state','failed') WHERE event_type='release_record'"); }],
  ['noncanonical prepared payload', async f => { f.prepared.expected.jobs = 99; await f.save(); }],
  ['stale headroom', async f => { f.headroom.capturedAt -= 3600001; await f.save(); }],
]) test(`refuses ${name} before profile or claims mutation`, async t => {
  const f = await setupClaims(t); await alter(f);
  await assert.rejects(prepareClaims(f.options)); assert.equal(f.remote.patches, 0); assert.equal(f.remote.claimBatches, 0);
  await noResult(f);
});

test('rejects tampered sealed bytes before any cloud operations', async t => {
  const f = await setupClaims(t);
  await writeFile(join(f.artifactDir, 'build/workers/default/bundle/index.js'), 'tampered synthetic bytes');
  await assert.rejects(prepareClaims(f.options)); assert.equal(f.remote.patches, 0); assert.equal(f.remote.claimBatches, 0);
});
test('profile refuses touched jobs and does not overwrite or reset them', async t => {
  const f = await setupClaims(t); f.db.exec("UPDATE jobs SET last_enqueued_at=123 WHERE id=(SELECT id FROM jobs ORDER BY id LIMIT 1)");
  await assert.rejects(prepareClaims(f.options)); assert.equal(f.remote.patches, 0); assert.equal(f.remote.claimBatches, 0); paused(f);
  assert.equal(f.db.prepare('SELECT COUNT(*) n FROM jobs WHERE last_enqueued_at=123').get().n, 1); await noResult(f);
});
test('private output failures prevent profile and claims mutations', async t => {
  const f = await setupClaims(t); await mkdir(f.options.outputDir, { mode: 0o700 }); await chmod(f.options.outputDir, 0o755);
  await assert.rejects(prepareClaims(f.options), { code: 'private_output_directory_required' });
  await chmod(f.options.outputDir, 0o700); await writeFile(join(f.options.outputDir, 'claim-intent.json'), '{}', { mode: 0o600 });
  await assert.rejects(prepareClaims(f.options), { code: 'claims_output_exists' });
  assert.equal(f.remote.patches, 0); assert.equal(f.remote.claimBatches, 0);
});
test('failed private claim-intent write prevents the atomic batch after profile', async t => {
  const f = await setupClaims(t);
  f.remote.afterPatch = async () => writeFile(join(f.options.outputDir, 'claim-intent.json'), '{"existing":true}', { mode: 0o600, flag: 'wx' });
  await assert.rejects(prepareClaims(f.options), { code: 'EEXIST' });
  assert.equal(f.remote.patches, 1); assert.equal(f.remote.claimBatches, 0); paused(f); await noResult(f);
});
test('Queue or CPU drift during profiling refuses claims and preserves both pause controls', async t => {
  for (const kind of ['queue', 'cpu']) {
    const f = await setupClaims(t);
    f.remote.afterPatch = () => {
      if (kind === 'queue') f.remote.queue.jurisdiction = 'eu';
      else f.db.prepare("INSERT INTO audit_events VALUES('cloudflare-usage-cpu-signal','usage_cpu_signal','usage',?,'{}')").run(f.remote.now);
    };
    await assert.rejects(prepareClaims(f.options)); assert.equal(f.remote.claimBatches, 0); paused(f); await noResult(f);
  }
});
test('headroom aging out during profile refuses claims', async t => {
  const f = await setupClaims(t); f.remote.afterPatch = () => { f.remote.now += 3601; };
  await assert.rejects(prepareClaims(f.options)); assert.equal(f.remote.claimBatches, 0); paused(f); await noResult(f);
});
test('atomic claim guard rolls back when state changes after preflight', async t => {
  const f = await setupClaims(t); f.remote.beforeClaims = () => f.db.exec('UPDATE businesses SET enabled=1');
  await assert.rejects(prepareClaims(f.options)); assert.equal(f.remote.claimBatches, 1); paused(f);
  assert.equal(f.db.prepare("SELECT COUNT(*) n FROM jobs WHERE state='claimed'").get().n, 0);
  assert.equal(f.db.prepare("SELECT COUNT(*) n FROM audit_events WHERE event_type='staging_fixture_claims_prepared'").get().n, 0);
  await noResult(f);
});
for (const failure of ['ambiguous', 'empty', 'returning']) test(`${failure} claim result is never retried or reset`, async t => {
  const f = await setupClaims(t), before = accounting(f.db);
  if (failure === 'ambiguous') f.remote.ambiguous = 'claims'; else f.remote.badBatch = failure;
  await assert.rejects(prepareClaims(f.options)); assert.equal(f.remote.claimBatches, 1); paused(f); await noResult(f);
  assert.equal(accounting(f.db), before); assert.equal(f.db.prepare("SELECT COUNT(*) n FROM jobs WHERE state='claimed'").get().n, 25);
  const intent = await f.privateJSON('claim-intent.json');
  assert.equal(f.db.prepare('SELECT details_json FROM audit_events WHERE id=?').get(intent.claimReceipt.claimApprovalId).details_json, JSON.stringify(intent.claimReceipt));
  await assert.rejects(prepareClaims(f.options), { code: 'claims_output_exists' }); assert.equal(f.remote.claimBatches, 1);
});
for (const kind of ['token', 'lease', 'marker', 'Queue pause', 'Cron', 'CPU']) test(`post-batch ${kind} change prevents success receipt`, async t => {
  const f = await setupClaims(t);
  f.remote.afterClaims = () => {
    if (kind === 'token') f.db.exec("UPDATE jobs SET claim_token='another-token' WHERE id=(SELECT id FROM jobs WHERE state='claimed' LIMIT 1)");
    if (kind === 'lease') f.db.exec("UPDATE jobs SET lease_until=lease_until+1 WHERE id=(SELECT id FROM jobs WHERE state='claimed' LIMIT 1)");
    if (kind === 'marker') f.db.exec("UPDATE audit_events SET details_json='{}' WHERE event_type='staging_fixture_claims_prepared'");
    if (kind === 'Queue pause') f.remote.queue.settings.delivery_paused = false;
    if (kind === 'Cron') f.remote.cron = [{ cron: '*/15 * * * *' }];
    if (kind === 'CPU') f.db.prepare("INSERT INTO audit_events VALUES('cloudflare-usage-cpu-signal','usage_cpu_signal','usage',?,'{}')").run(f.remote.now);
  };
  await assert.rejects(prepareClaims(f.options)); assert.equal(f.remote.claimBatches, 1); paused(f); await noResult(f);
});
test('ambiguous profile never creates claims and safe cleanup does not replay the PATCH', async t => {
  const f = await setupClaims(t); f.remote.ambiguous = 'profile';
  await assert.rejects(prepareClaims(f.options)); assert.equal(f.remote.patches, 1); assert.equal(f.remote.claimBatches, 0); paused(f); await noResult(f);
});
test('final receipt failure leaves original claims and private intent available without retry', async t => {
  const f = await setupClaims(t);
  f.remote.afterClaims = async () => writeFile(f.receiptFile, '{"existing":true}', { mode: 0o600, flag: 'wx' });
  await assert.rejects(prepareClaims(f.options), { code: 'EEXIST' }); assert.equal(f.remote.claimBatches, 1); paused(f);
  assert.deepEqual(JSON.parse(await readFile(f.receiptFile, 'utf8')), { existing: true });
  assert.equal(f.db.prepare("SELECT COUNT(*) n FROM jobs WHERE state='claimed'").get().n, 25);
});
test('CLI requires every explicit staging review flag and rejects duplicate or unknown arguments', () => {
  const args = ['prepare', '--apply', '--environment', 'staging', '--prepared', '/private/prepared', '--artifact-dir', '/sealed/artifact',
    '--headroom', '/private/headroom', '--until', '1800090000', '--quiescence-verified', '--headroom-reviewed', '--output-dir', '/private/output'];
  assert.equal(argumentsFor(args)['--environment'], 'staging');
  for (const invalid of [args.filter(x => x !== '--quiescence-verified'), args.filter(x => x !== '--headroom-reviewed'),
    args.filter(x => x !== '--apply'), args.map(x => x === 'staging' ? 'production' : x), [...args, '--apply'],
    [...args, '--resume'], args.slice(0, -1), args.map(x => x === '1800090000' ? '1.5' : x)]) assert.throws(() => argumentsFor(invalid));
});
