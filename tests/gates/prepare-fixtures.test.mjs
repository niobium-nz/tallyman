import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtemp, mkdir, readFile, rm, writeFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { createPhaseEvidenceWriter } from '../../scripts/gates/phase-evidence-writer.mjs';
import { tmpdir } from 'node:os';
import { prepareFixtures, validateRequest, argumentsFor } from '../../scripts/gates/prepare-fixtures.mjs';
import { buildFixtureBatch } from '../../scripts/gates/fixture.mjs';
import { fixture, applyMigrations } from '../release/helpers.mjs';

async function setup(t, stage = 'pilot') {
  const f = await fixture(t, { realMigrations: true });
  const privateDir = await mkdtemp(join(tmpdir(), 'tallyman-prepare-test-'));
  t.after(() => rm(privateDir, { recursive: true, force: true }));
  const db = new DatabaseSync(':memory:'); t.after(() => db.close());
  db.exec('PRAGMA foreign_keys=ON'); await applyMigrations(db, f.migrationsDir);
  const now = 1_800_000_000;
  const request = { schemaVersion: 1, environment: 'staging', runId: 'synthetic-run', stage,
    scheduledAt: Math.ceil((now + 1800) / 900) * 900,
    release: { ...f.context, artifactDigest: f.release.artifactDigest, versionId: 'version-synthetic' } };
  const releaseRecord = { schemaVersion: 1, environment: 'staging', ...f.context, artifactDigest: f.release.artifactDigest,
    state: 'passed', scansPaused: true, deployedVersion: request.release.versionId };
  function record(value = releaseRecord) {
    db.prepare("INSERT INTO audit_events VALUES(?,'release_record','release',?,?) ON CONFLICT(id) DO UPDATE SET details_json=excluded.details_json")
      .run(`release-${f.context.runId}-${f.context.runAttempt}-staging`, now, JSON.stringify(value));
  }
  record();
  const settings = { bindings: [{ name: 'DB', type: 'd1', id: f.state.database.id },
    { name: 'JOBS', type: 'queue', queue_name: f.state.queue.name },
    ...Object.entries({ SCANS_ENABLED: 'false', ENVIRONMENT: 'staging', LOCAL_IDENTITY: 'false', PROVIDER_MODE: 'fixture',
      APPLICATION_VERSION: f.context.commit, ACCESS_ISSUER: f.state.access.issuer, ACCESS_AUDIENCE: f.state.access.audience })
      .map(([name, text]) => ({ name, type: 'plain_text', text }))] };
  const state = { settings, cron: [], versionId: request.release.versionId, batchCalls: 0, batchMode: 'success', events: [] };
  const env = { CLOUDFLARE_ACCOUNT_ID: '0'.repeat(32), CLOUDFLARE_API_TOKEN: 'synthetic-token',
    TALLYMAN_ACCESS_EMAILS: 'synthetic@example.com', ACCESS_SERVICE_TOKEN_ID: 'synthetic-client' };
  const api = {
    async get(path) {
      if (path.endsWith('/subscriptions')) return [{ state: 'Provisioned', price: 0, rate_plan: { id: 'teams_free' } }];
      if (path.endsWith('/settings')) { state.onSettings?.(); return structuredClone(state.settings); }
      if (path.endsWith('/subdomain')) return { enabled: false, previews_enabled: false };
      if (path.endsWith('/schedules')) return { schedules: state.cron };
      if (path.endsWith('/deployments')) return { deployments: [{ created_on: '2027-01-01', versions: [{ version_id: state.versionId, percentage: 100 }] }] };
      if (path.includes('/access/apps/')) return { domain: f.state.hostname, type: 'self_hosted', aud: f.state.access.audience };
      assert.fail('Unexpected read API path');
    },
    async list(path) {
      if (path.endsWith('/workers/domains')) return [{ id: f.state.domain.id, hostname: f.state.hostname, service: f.state.workerName }];
      if (path.endsWith('/service_tokens')) return [{ id: 'synthetic-service-id', client_id: 'synthetic-client', enabled: true, duration: 'forever' }];
      if (path.endsWith('/policies')) return [
        { id: f.state.access.policyId, decision: 'allow', precedence: 1, include: [{ email: { email: 'synthetic@example.com' } }] },
        { id: f.state.access.servicePolicyId, name: `${f.state.workerName}-machine`, decision: 'non_identity', precedence: 2,
          include: [{ service_token: { token_id: 'synthetic-service-id' } }] },
      ];
      assert.fail('Unexpected list API path');
    },
    async write(method, path, body) {
      assert.equal(method, 'POST'); assert.ok(path.endsWith(`/${f.state.database.id}/query`));
      if (!body.batch) {
        assert.match(body.sql, /^SELECT /); state.events.push('read');
        return [{ success: true, results: db.prepare(body.sql).all(...(body.params ?? [])) }];
      }
      state.batchCalls++; state.events.push('batch');
      state.beforeBatch?.();
      assert.equal(JSON.parse(await readFile(join(privateDir, 'output/intent.json'), 'utf8')).state, 'intent');
      db.exec('BEGIN IMMEDIATE');
      let result;
      try {
        result = body.batch.map(item => ({ success: true, results: db.prepare(item.sql).all(...item.params) }));
        db.exec('COMMIT');
      } catch (error) { db.exec('ROLLBACK'); throw error; }
      if (state.batchMode === 'ambiguous') throw new Error('PRIVATE response lost after commit');
      if (state.batchMode === 'malformed') return [];
      return result;
    },
  };
  const requestFile = join(privateDir, 'request.json'), outputDir = join(privateDir, 'output'), manifestDir = join(f.root, 'manifests');
  await mkdir(manifestDir);
  for (const manifest of [f.state, f.peer]) await writeFile(join(manifestDir, `${manifest.environment}.json`), JSON.stringify(manifest));
  const saveRequest = () => writeFile(requestFile, JSON.stringify(request), { mode: 0o600 }); await saveRequest();
  return { ...f, privateDir, db, state, request, releaseRecord, record, saveRequest,
    options: { requestFile, artifactDir: f.artifactDir, outputDir, manifestDir, lockfile: f.lockfile, env, api, now: () => now } };
}

test('a passed same-artifact restoration prepares a new cohort without replacing the original release', async t => {
  const s = await setup(t, 'oversized'), originalId = `release-${s.context.runId}-${s.context.runAttempt}-staging`;
  const originalRaw = s.db.prepare('SELECT details_json FROM audit_events WHERE id=?').get(originalId).details_json;
  s.request.release.versionId = s.state.versionId = 'version-restored';
  const restored = { ...s.releaseRecord, bytesDigest: s.release.bytesDigest, deployedVersion: s.state.versionId,
    restoration: { id: 'oversized', originalReleaseId: originalId, originalReleaseRecord: originalRaw } };
  s.db.prepare("INSERT INTO audit_events VALUES(?,'release_record','release',?,?)")
    .run(`${originalId}-restore-oversized`, s.options.now(), JSON.stringify(restored));
  await s.saveRequest();
  const result = await prepareFixtures(s.options);
  assert.equal(result.jobs, 100); assert.equal(s.state.batchCalls, 1);
  assert.equal(s.db.prepare('SELECT details_json FROM audit_events WHERE id=?').get(originalId).details_json, originalRaw);
  const receipt = JSON.parse(await readFile(join(s.options.outputDir, 'result.json'), 'utf8'));
  assert.deepEqual(Object.keys(receipt.request.release).sort(), ['artifactDigest', 'commit', 'runAttempt', 'runId', 'versionId']);
  assert.equal(receipt.request.release.versionId, s.state.versionId);
});

for (const [stage, jobs, scans] of [['pilot', 245, 1], ['oversized', 100, 2]]) {
  test(`${stage} prepares the real SQLite batch once and keeps both pauses`, async t => {
    const s = await setup(t, stage), result = await prepareFixtures(s.options);
    assert.deepEqual(result, { ok: true, operation: 'prepare_staging_fixtures', scans, jobs, scansPaused: true, workerHardOff: true });
    assert.equal(s.state.batchCalls, 1);
    assert.equal(s.db.prepare('SELECT COUNT(*) AS n FROM jobs WHERE paid_attempts=0 AND state=\'pending\'').get().n, jobs);
    assert.equal(s.db.prepare('SELECT SUM(reserved_microusd) AS n FROM scans').get().n, jobs * 2500);
    assert.equal(s.db.prepare('SELECT scans_paused FROM operational_control').get().scans_paused, 1);
    assert.equal(s.db.prepare('SELECT COUNT(*) AS n FROM schedules').get().n, 0);
    assert.equal(s.state.settings.bindings.find(b => b.name === 'SCANS_ENABLED').text, 'false');
    const intent = JSON.parse(await readFile(join(s.options.outputDir, 'intent.json'), 'utf8'));
    const receipt = JSON.parse(await readFile(join(s.options.outputDir, 'result.json'), 'utf8'));
    assert.equal(intent.request.release.versionId, s.request.release.versionId);
    assert.equal(intent.expected.jobs, jobs); assert.equal(receipt.state, 'prepared');
    assert.equal((await stat(join(s.options.outputDir, 'intent.json'))).mode & 0o777, 0o600);
    assert.equal(JSON.stringify(result).includes(s.state.settings.bindings[0].id), false);
  });
}

const unsafe = [
  ['production request', s => { s.request.environment = 'production'; }],
  ['live provider', s => { s.state.settings.bindings.find(b => b.name === 'PROVIDER_MODE').text = 'live'; }],
  ['provider secret', s => { s.state.settings.bindings.push({ name: 'DATAFORSEO_APIKEY_BASE64', type: 'secret_text' }); }],
  ['other provider binding spelling', s => { s.state.settings.bindings.push({ name: 'DATAFORSEO', type: 'plain_text', text: 'private' }); }],
  ['active Cron', s => { s.state.cron.push({ cron: '*/15 * * * *' }); }],
  ['version mismatch', s => { s.state.versionId = 'another-version'; }],
  ['refused release', s => { s.record({ ...s.releaseRecord, state: 'failed' }); }],
  ['release digest mismatch', s => { s.record({ ...s.releaseRecord, artifactDigest: 'b'.repeat(64) }); }],
  ['Worker unpaused', s => { s.state.settings.bindings.find(b => b.name === 'SCANS_ENABLED').text = 'true'; }],
  ['D1 unpaused', s => { s.db.exec('UPDATE operational_control SET scans_paused=0'); }],
  ['recovery active', s => { s.db.exec('UPDATE recovery_control SET active=1'); }],
  ['production phase enabled', s => { s.db.exec("UPDATE spending_phases SET enabled=1 WHERE id='production'"); }],
  ['external recovery lock', s => { s.state.settings.bindings.push({ name: 'RECOVERY_LOCK', type: 'plain_text', text: 'incident' }); }],
];
for (const [name, mutate] of unsafe) test(`${name} refuses preparation before any mutation`, async t => {
  const s = await setup(t); mutate(s); await s.saveRequest();
  await assert.rejects(prepareFixtures(s.options));
  assert.equal(s.state.batchCalls, 0); assert.equal(s.db.prepare('SELECT COUNT(*) AS n FROM jobs').get().n, 0);
});

test('private intent creation failure prevents the D1 mutation', async t => {
  const s = await setup(t);
  await mkdir(s.options.outputDir, { mode: 0o700 });
  await mkdir(join(s.options.outputDir, 'intent.json'));
  await assert.rejects(prepareFixtures(s.options), { code: 'fixture_output_exists' });
  assert.equal(s.state.batchCalls, 0);
});

test('unfinished jobs make an occupied database ineligible', async t => {
  const s = await setup(t), batch = await buildFixtureBatch({ runId: 'occupied', stage: 'oversized', scheduledAt: s.request.scheduledAt,
    sourceCommit: s.request.release.commit, now: s.options.now() });
  for (const statement of batch.statements) s.db.prepare(statement.sql).run(...statement.params);
  await assert.rejects(prepareFixtures(s.options), { code: 'fixture_database_not_idle' });
  assert.equal(s.state.batchCalls, 0);
});

for (const mode of ['ambiguous', 'malformed']) test(`${mode} write response is never replayed and retains only intent`, async t => {
  const s = await setup(t); s.state.batchMode = mode;
  await assert.rejects(prepareFixtures(s.options));
  assert.equal(s.state.batchCalls, 1); assert.equal(s.db.prepare('SELECT COUNT(*) AS n FROM jobs').get().n, 245);
  assert.equal(JSON.parse(await readFile(join(s.options.outputDir, 'intent.json'), 'utf8')).state, 'intent');
  await assert.rejects(stat(join(s.options.outputDir, 'result.json')), { code: 'ENOENT' });
  await assert.rejects(prepareFixtures(s.options)); assert.equal(s.state.batchCalls, 1);
});

test('duplicate fixture identity aborts the transaction without retry', async t => {
  const s = await setup(t);
  s.db.prepare("INSERT INTO audit_events VALUES(?,'staging_fixture_prepared',?,?,'{}')")
    .run('staging-fixture-synthetic-run-pilot', 'staging-fixture-synthetic-run-pilot', s.options.now());
  await assert.rejects(prepareFixtures(s.options));
  assert.equal(s.state.batchCalls, 1); assert.equal(s.db.prepare('SELECT COUNT(*) AS n FROM scans').get().n, 0);
  assert.equal(s.db.prepare('SELECT COUNT(*) AS n FROM businesses').get().n, 0);
});

test('actual sealed artifact bytes and complete peer ownership are checked', async t => {
  const s = await setup(t);
  await writeFile(join(s.artifactDir, 'build/workers/default/bundle/index.js'), 'tampered');
  await assert.rejects(prepareFixtures(s.options), { code: 'artifact_bytes_mismatch' }); assert.equal(s.state.batchCalls, 0);
  const other = await setup(t); other.peer.database.id = null;
  await writeFile(join(other.options.manifestDir, 'production.json'), JSON.stringify(other.peer));
  await assert.rejects(prepareFixtures(other.options)); assert.equal(other.state.batchCalls, 0);
});

test('target drift after intent is caught before the only transaction', async t => {
  const s = await setup(t); let reads = 0;
  s.state.onSettings = () => {
    if (++reads === 3) s.state.settings.bindings.find(binding => binding.name === 'SCANS_ENABLED').text = 'true';
  };
  await assert.rejects(prepareFixtures(s.options)); assert.equal(s.state.batchCalls, 0);
  assert.equal(JSON.parse(await readFile(join(s.options.outputDir, 'intent.json'), 'utf8')).state, 'intent');
});

test('atomic control guard rejects a pause change immediately before the transaction', async t => {
  const s = await setup(t); s.state.beforeBatch = () => s.db.exec('UPDATE operational_control SET scans_paused=0');
  await assert.rejects(prepareFixtures(s.options)); assert.equal(s.state.batchCalls, 1);
  assert.equal(s.db.prepare('SELECT COUNT(*) AS n FROM jobs').get().n, 0);
  assert.equal(s.db.prepare('SELECT COUNT(*) AS n FROM scans').get().n, 0);
});

test('request and CLI accept only explicit staging preparation', () => {
  const command = ['prepare', '--apply', '--environment', 'staging', '--request', '/private/request', '--artifact-dir', '/sealed', '--output-dir', '/private/output'];
  assert.equal(argumentsFor(command)['--apply'], true);
  for (const args of [command.filter(x => x !== '--apply'), command.map(x => x === 'staging' ? 'production' : x), [...command, '--activate'], [...command, '--apply']])
    assert.throws(() => argumentsFor(args));
  assert.throws(() => validateRequest({ schemaVersion: 1 }));
});

test('preparation receipt preserves the batch timestamp across second boundaries', async t => {
  const s = await setup(t); let clock = s.options.now();
  s.options.now = () => clock++;
  await prepareFixtures(s.options);
  const receipt = JSON.parse(await readFile(join(s.options.outputDir, 'result.json'), 'utf8'));
  const batch = await buildFixtureBatch({ runId: receipt.request.runId, stage: receipt.request.stage,
    scheduledAt: receipt.request.scheduledAt, sourceCommit: receipt.request.release.commit, now: receipt.createdAt });
  const audit = s.db.prepare('SELECT created_at,details_json FROM audit_events WHERE id=?').get(receipt.approvalId);
  assert.equal(audit.created_at, receipt.createdAt);
  assert.equal(audit.details_json, batch.statements[0].params.at(-1));
  assert.ok(receipt.completedAt > receipt.createdAt);
});

test('fixture preparation rejects a fabricated protected writer before its batch',async t=>{
 const s=await setup(t);await assert.rejects(prepareFixtures({...s.options,phaseEvidenceWriter:{writeJSON:async()=>{throw Error('not authorized matrix');}}}),{code:'phase_evidence_writer_binding_invalid'});assert.equal(s.state.batchCalls,0);
});
test('protected writer seam durably records exact intent before the existing fictional D1 batch and result immediately after',async t=>{
 const s=await setup(t),directory=s.options.outputDir;await mkdir(directory,{mode:0o700});
 const digest=b=>createHash('sha256').update(b).digest('hex'),blob=b=>createHash('sha1').update('blob '+b.length+'\0').update(b).digest('hex');
 const targetDigest='a'.repeat(64),scope='cohort-'+targetDigest.slice(0,32),repositoryId=60,ownerId=61,files=new Map();
 const originalId=`release-${s.context.runId}-${s.context.runAttempt}-staging`,recordDigest=digest(s.db.prepare('SELECT details_json FROM audit_events WHERE id=?').get(originalId).details_json);
 const context={targetDigest,epochClaimDigest:'b'.repeat(64),custodyResultDigest:'c'.repeat(64),
  original:{...s.request.release,bytesDigest:s.release.bytesDigest,recordDigest},controller:{commit:s.context.commit,runId:'999999',runAttempt:'1',repositoryId:55},
  predecessorReceiptDigest:'d'.repeat(64),phase:'pilot-prepare',repositoryId,ownerId};
 const release={repositoryId,ownerId,tag:'tallyman-evidence-v1-'+scope,releaseId:91,targetCommit:'1'.repeat(40)};
 const writer=await createPhaseEvidenceWriter({context,localRoot:directory,release,verifyContext:async()=>structuredClone(context),small:{
  requireAbsent:async(sc,n)=>{assert.equal(sc,scope);assert.ok(!files.has(n));},put:async(sc,n,b)=>{assert.equal(sc,scope);assert.ok(!files.has(n));files.set(n,Buffer.from(b));return {repositoryId,ownerId,path:'gate-evidence/v1/'+scope+'/'+n,branch:'main',commit:'2'.repeat(40),blobSha:blob(b),sha256:digest(b),size:b.length};},
  get:async(sc,n)=>{assert.equal(sc,scope);return Buffer.from(files.get(n));}},large:{put:async()=>assert.fail('unexpected large'),get:async()=>assert.fail('unexpected large')}});
 await writer.begin();s.state.beforeBatch=()=>{assert.ok(files.has('phases/pilot-prepare/phase-intent.json')&&files.has('phases/pilot-prepare/intent.json')&&files.has('phases/pilot-prepare/slot-intent.json'));assert.ok(!files.has('phases/pilot-prepare/result.json'));};
 const result=await prepareFixtures({...s.options,phaseEvidenceWriter:writer});assert.equal(result.jobs,245);assert.equal(s.state.batchCalls,1);
 assert.ok(files.has('phases/pilot-prepare/result.json')&&files.has('phases/pilot-prepare/slot-result.json'));await writer.finish();
 assert.deepEqual(files.get('phases/pilot-prepare/result.json'),await readFile(join(directory,'result.json')));
});
