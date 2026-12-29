import { test } from 'node:test';
import assert from 'node:assert/strict';
import { rename, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { prepareClaims } from '../../scripts/gates/prepare-claims.mjs';
import { startFixtures } from '../../scripts/gates/start.mjs';
import { stopFixtureRun } from '../../scripts/gates/stop.mjs';
import { setupClaims } from './claim-helpers.mjs';
import { CRON } from './fixture-helpers.mjs';

async function setup(t) {
  const f = await setupClaims(t), claims = await prepareClaims(f.options);
  const preparedDir = join(f.privateDir, 'claims-prepared');
  await rename(f.options.outputDir, preparedDir);
  f.options.claimsFile = join(preparedDir, 'result.json');
  f.remote.now = claims.claimReceipt.leaseUntil + 1;
  f.remote.repair = true;
  f.remote.events = []; f.remote.patches = 0; f.remote.batches = 0; f.remote.cronWrites = 0;
  return { ...f, claims };
}
function paused(f) {
  assert.equal(f.remote.settings.bindings.find(b => b.name === 'SCANS_ENABLED').text, 'false');
  assert.equal(f.db.prepare('SELECT scans_paused FROM operational_control').get().scans_paused, 1);
  assert.equal(f.remote.queue.settings.delivery_paused, true);
}
async function noResult(f) { await assert.rejects(f.privateJSON('result.json'), { code: 'ENOENT' }); }

test('genuine claims prepare then activate after expiry, reuse profile, install Cron last and remain stoppable', async t => {
  const f = await setup(t), result = await startFixtures(f.options);
  assert.equal(result.queueDeliveryPaused, true);
  assert.deepEqual(f.remote.events, ['enable', 'activate', 'cron']);
  assert.equal(f.remote.patches, 1); assert.equal(f.remote.batches, 1); assert.equal(f.remote.cronWrites, 1);
  assert.equal(f.remote.queue.settings.delivery_paused, true);
  assert.deepEqual(f.remote.cron, [{ cron: CRON }]);
  assert.equal(f.db.prepare("SELECT COUNT(*) AS n FROM jobs WHERE state='claimed' AND paid_attempts=0").get().n, 25);
  assert.equal(f.db.prepare("SELECT COUNT(*) AS n FROM jobs WHERE state='pending' AND paid_attempts=0").get().n, 75);
  assert.equal(f.db.prepare('SELECT SUM(reserved_microusd) AS n FROM scans').get().n, 250000);
  const receipt = await f.privateJSON('result.json');
  assert.equal(receipt.profileReused, true); assert.equal(receipt.queueDeliveryPaused, true);
  assert.deepEqual(receipt.profile, f.claims.profile); assert.deepEqual(receipt.claimReceipt, f.claims.claimReceipt);
  assert.equal(receipt.expected.claimedJobs, 25); assert.equal(receipt.measurementGate, 'not_evaluated');
  await assert.rejects(f.privateJSON('profile-intent.json'), { code: 'ENOENT' });
  assert.deepEqual(await f.privateJSON('profile-result.json'), f.claims.profile);
  f.remote.stopping = true;
  await stopFixtureRun({ ...f.options, activationFile: join(f.options.outputDir, 'result.json'), outputDir: join(f.privateDir, 'stop') });
  paused(f); assert.deepEqual(f.remote.cron, []);
  assert.equal(f.db.prepare("SELECT COUNT(*) AS n FROM jobs WHERE state='claimed'").get().n, 25);
});

for (const [name, change] of [
  ['unexpired real lease', f => { f.remote.now = f.claims.claimReceipt.leaseUntil - 1; }],
  ['changed finite window', f => { f.options.until++; }],
  ['resumed Queue delivery', f => { f.remote.queue.settings.delivery_paused = false; }],
  ['changed profile version', f => { f.remote.version = '00000000-0000-4000-8000-000000000009'; }],
  ['missing profile journal', f => { f.db.prepare('DELETE FROM audit_events WHERE id=?').run(f.claims.profile.journalId); }],
  ['missing claim journal', f => { f.db.prepare('DELETE FROM audit_events WHERE id=?').run(f.claims.claimReceipt.claimApprovalId); }],
  ['changed original release', f => { f.db.prepare("UPDATE audit_events SET details_json='{}' WHERE event_type='release_record'").run(); }],
]) test(`${name} refuses repair activation before mutation`, async t => {
  const f = await setup(t); change(f);
  await assert.rejects(startFixtures(f.options)); assert.deepEqual(f.remote.events, []);
  await assert.rejects(f.privateJSON('intent.json'), { code: 'ENOENT' });
});

test('claim preparation receipt is closed and anchored to the same prepared cohort', async t => {
  const f = await setup(t), raw = await readFile(f.options.claimsFile, 'utf8');
  for (const change of [v => { v.prepared.request.runId = 'other'; }, v => { v.extra = true; },
    v => { v.profile.beforeVersion = v.profile.afterVersion; }, v => { v.completedAt = f.remote.now + 1; },
    v => { v.claimReceipt.claims[0].token = 'invalid'; }, v => { v.queueSnapshot.stableConfig.queue.settings.delivery_delay = 1; }]) {
    const value = JSON.parse(raw); change(value); await writeFile(f.options.claimsFile, JSON.stringify(value));
    await assert.rejects(startFixtures(f.options)); assert.deepEqual(f.remote.events, []);
  }
});

for (const [name, sql] of [
  ['profile journal', "UPDATE audit_events SET details_json='{}' WHERE event_type='staging_fixture_profile'"],
  ['release journal', "UPDATE audit_events SET details_json='{}' WHERE event_type='release_record'"],
  ['claim token', "UPDATE jobs SET claim_token='changed' WHERE id=(SELECT id FROM jobs WHERE state='claimed' LIMIT 1)"],
]) test(`${name} drift during enable rolls back activation and leaves Cron absent`, async t => {
  const f = await setup(t);
  f.remote.afterPatch = operation => { if (operation === 'enable') f.db.exec(sql); };
  await assert.rejects(startFixtures(f.options)); paused(f); await noResult(f);
  assert.equal(f.remote.batches, 1); assert.equal(f.remote.cronWrites, 0);
  assert.equal(f.db.prepare("SELECT COUNT(*) AS n FROM audit_events WHERE event_type='staging_fixture_activated'").get().n, 0);
  assert.equal(f.db.prepare('SELECT SUM(enabled) AS n FROM businesses').get().n, 0);
});

for (const operation of ['enable', 'activate', 'cron']) test(`ambiguous repair ${operation} is not replayed and attempts both pauses`, async t => {
  const f = await setup(t); f.remote.ambiguous = operation;
  await assert.rejects(startFixtures(f.options)); paused(f); await noResult(f);
  assert.equal(f.remote.events.filter(event => event === operation).length, 1);
  assert.equal(f.remote.cronWrites, operation === 'cron' ? 1 : 0);
  const prior = [...f.remote.events]; await assert.rejects(startFixtures(f.options)); assert.deepEqual(f.remote.events, prior);
});
