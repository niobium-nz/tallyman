import { test } from 'node:test';
import { createHash } from 'node:crypto';
import { createPhaseEvidenceWriter } from '../../scripts/gates/phase-evidence-writer.mjs';
import assert from 'node:assert/strict';
import { readFile, writeFile, mkdir, chmod, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { setupFixtureStart, NOW } from './fixture-helpers.mjs';
import { startFixtures } from '../../scripts/gates/start.mjs';
import { stopFixtureRun } from '../../scripts/gates/stop.mjs';
import { restoreArtifact, argumentsFor } from '../../scripts/gates/restore-artifact.mjs';
import { prepareFixtures } from '../../scripts/gates/prepare-fixtures.mjs';
import { resolveFixtureRelease } from '../../scripts/gates/release-record.mjs';
import { RemoteOperations } from '../../scripts/ops/control.mjs';
import { environmentMetadata, WORKER_CONFIG } from '../../scripts/release/artifact.mjs';
import { convertToWranglerConfig } from '@cloudflare/config';
import { QUOTAS } from '../../scripts/gates/contract.mjs';

const json = path => readFile(path, 'utf8').then(JSON.parse);
const paused = s => {
  assert.equal(s.db.prepare('SELECT scans_paused FROM operational_control').get().scans_paused, 1);
  assert.equal(s.remote.settings.bindings.find(binding => binding.name === 'SCANS_ENABLED').text, 'false');
};
function terminalPilot(s) {
  s.db.prepare(`UPDATE jobs SET state='succeeded',paid_attempts=1,started_at=?,finished_at=?,observed_at=?,
    outcome='not_found',provider_cost_microusd=0 WHERE scan_id=?`).run(NOW, NOW + 60, NOW + 60, s.prepared.scanIds[0]);
  s.db.prepare("UPDATE scans SET state='complete',finished_at=? WHERE id=?").run(NOW + 60, s.prepared.scanIds[0]);
}
function refreshHeadroom(s, at, jobs = 100) {
  s.headroom.capturedAt = at * 1000;
  for (const quota of s.headroom.quotas) {
    quota.observedAt = quota.windowEnd = at * 1000;
    quota.windowStart = QUOTAS[quota.id].daily ? Math.floor(at / 86400) * 86400000 : at * 1000;
    if (quota.id.endsWith('queue_operations')) quota.plannedAdditional = jobs * 30;
  }
}
async function setup(t, { terminal = true } = {}) {
  const s = await setupFixtureStart(t, 'pilot', { canonicalResources: true }), api = s.options.api;
  let sequence = 10;
  const nextVersion = () => `00000000-0000-4000-8000-${String(sequence++).padStart(12, '0')}`;
  s.remote.afterPatch = () => { s.remote.version = nextVersion(); };
  await startFixtures(s.options);
  if (terminal) terminalPilot(s);
  s.remote.now = NOW + 120; s.remote.stopping = true;
  const activationFile = join(s.options.outputDir, 'result.json'), stopDir = join(s.privateDir, 'stop-pilot');
  await stopFixtureRun({ activationFile, outputDir: stopDir, manifestDir: s.options.manifestDir, env: s.options.env, api, now: s.options.now });
  s.db.exec('CREATE TABLE d1_migrations(id INTEGER PRIMARY KEY,name TEXT UNIQUE,applied_at TEXT)');
  for (const [index, migration] of s.release.migrations.entries()) s.db.prepare('INSERT INTO d1_migrations VALUES(?,?,?)').run(index + 1, migration.path, 'synthetic');
  const originalId = `release-${s.context.runId}-${s.context.runAttempt}-staging`;
  const originalRaw = s.db.prepare('SELECT details_json FROM audit_events WHERE id=?').get(originalId).details_json;
  const restore = { cliCalls: 0, smokeCalls: 0, mode: 'success', nextVersion };
  const deploymentDir = join(s.root, 'restored-build'), outputDir = join(s.privateDir, 'restoration');
  const cli = async args => {
    restore.cliCalls++; assert.deepEqual(args, ['deploy', '--prebuilt', '--provision=false', '--mode', 'fixture']);
    paused(s); assert.equal((await json(join(outputDir, 'intent.json'))).state, 'intent');
    const original = await json(join(s.artifactDir, 'build', WORKER_CONFIG));
    const built = await json(join(deploymentDir, WORKER_CONFIG));
    assert.deepEqual(built, environmentMetadata(original, s.state, s.context.commit));
    // The pinned config converter derives the same requested native settings
    // as the release CLI; this remains fictional native readback, not a live
    // deployment receipt. Never infer native persistence in production.
    const native = convertToWranglerConfig({ worker: built });
    assert.equal(native.logpush, false);
    assert.deepEqual(native.observability, { enabled: true, head_sampling_rate: 1, redact_query_string: true, issues: { enabled: false },
      logs: { enabled: true, head_sampling_rate: 1, invocation_logs: true, persist: true, destinations: [] }, traces: { enabled: false, destinations: [] } });
    s.remote.settings.logpush = native.logpush;
    s.remote.settings.observability = structuredClone(native.observability);
    if (restore.mode === 'missing-native-logging') delete s.remote.settings.observability;
    s.remote.settings.bindings = Object.entries(built.env).map(([name, binding]) => {
      if (binding.type === 'text') return { name, type: 'plain_text', text: binding.value };
      if (binding.type === 'd1') return { name, type: 'd1', id: binding.id };
      if (binding.type === 'queue') return { name, type: 'queue', queue_name: binding.name };
      assert.equal(binding.type, 'assets'); return { name, type: 'assets' };
    });
    s.remote.version = nextVersion(); restore.deployedVersion = s.remote.version;
    restore.afterDeploy?.();
    if (restore.mode === 'ambiguous') throw new Error('PRIVATE ambiguous deployment response');
  };
  const smoke = async ({ state, release, artifactDir }) => {
    restore.smokeCalls++; paused(s); assert.equal(state.environment, 'staging');
    assert.equal(release.artifactDigest, s.release.artifactDigest); assert.equal(artifactDir, s.artifactDir);
    if (restore.mode === 'smoke-failed') throw new Error('PRIVATE smoke failed');
    restore.afterSmoke?.(); return { coverage: 'grid', anonymousDenied: true, assetsVerified: true, privateReadsPassed: true };
  };
  const operator = new RemoteOperations({ api, accountId: s.options.env.CLOUDFLARE_ACCOUNT_ID, manifest: s.state, now: s.options.now });
  return { ...s, originalId, originalRaw, restore, operator,
    restoreOptions: { activationFile, stopFile: join(stopDir, 'result.json'), artifactDir: s.artifactDir,
      headroomFile: s.options.headroomFile, restorationId: 'between-cohorts', outputDir, deploymentDir,
      manifestDir: s.options.manifestDir, lockfile: s.lockfile, env: { ...s.options.env, TALLYMAN_STAGING_GATE_HOLD: 'unclaimed-v1', ACCESS_SERVICE_TOKEN_SECRET: 'synthetic-secret' },
      quiescenceVerified: true, headroomReviewed: true, api, cli, smoke, now: s.options.now } };
}

test('pilot start, terminal accounting, stop, same-artifact restore and next-day oversized preparation/start/stop remain one sealed release', async t => {
  const s = await setup(t), heldPilot = s.db.prepare('SELECT * FROM jobs ORDER BY id').all();
  const result = await restoreArtifact(s.restoreOptions);
  assert.deepEqual(result, { ok: true, operation: 'restore_staging_artifact', scansPaused: true, workerHardOff: true, measurementGate: 'not_evaluated' });
  assert.equal(s.restore.cliCalls, 1); assert.equal(s.restore.smokeCalls, 1); paused(s);
  assert.equal(s.remote.settings.logpush, false);
  assert.deepEqual(s.remote.settings.observability, { enabled: true, head_sampling_rate: 1, redact_query_string: true, issues: { enabled: false },
    logs: { enabled: true, head_sampling_rate: 1, invocation_logs: true, persist: true, destinations: [] }, traces: { enabled: false, destinations: [] } });
  assert.equal(s.db.prepare('SELECT details_json FROM audit_events WHERE id=?').get(s.originalId).details_json, s.originalRaw);
  assert.deepEqual(s.db.prepare('SELECT * FROM jobs ORDER BY id').all(), heldPilot);
  const receipt = await json(join(s.restoreOptions.outputDir, 'result.json'));
  assert.equal(receipt.release.runId, s.context.runId); assert.equal(receipt.release.runAttempt, s.context.runAttempt);
  assert.equal(receipt.release.artifactDigest, s.release.artifactDigest); assert.equal(receipt.bytesDigest, s.release.bytesDigest);
  assert.equal(receipt.release.versionId, s.restore.deployedVersion);
  const resolved = await resolveFixtureRelease({ operator: s.operator, release: receipt.release, bytesDigest: s.release.bytesDigest });
  assert.equal(resolved.recordId, `${s.originalId}-restore-between-cohorts`); assert.equal(resolved.originalRaw, s.originalRaw);
  s.remote.now = Math.floor(NOW / 86400) * 86400 + 86400 + 900;
  const request = { ...s.prepared.request, stage: 'oversized', scheduledAt: s.remote.now, release: receipt.release };
  const requestFile = join(s.privateDir, 'oversized-request.json'), importDir = join(s.privateDir, 'oversized-prepared');
  await writeFile(requestFile, JSON.stringify(request), { mode: 0o600 });
  const originalWrite = s.options.api.write.bind(s.options.api);
  s.options.api.write = async (method, path, body) => {
    if (body.batch?.[0]?.sql.match(/VALUES\s*\(\?,\s*'([^']+)'/)?.[1] === 'staging_fixture_prepared') {
      paused(s); s.db.exec('BEGIN IMMEDIATE');
      try { const values = body.batch.map(statement => ({ success: true, results: s.db.prepare(statement.sql).all(...statement.params) })); s.db.exec('COMMIT'); return values; }
      catch (error) { s.db.exec('ROLLBACK'); throw error; }
    }
    return originalWrite(method, path, body);
  };
  await prepareFixtures({ requestFile, artifactDir: s.artifactDir, outputDir: importDir, manifestDir: s.options.manifestDir,
    lockfile: s.lockfile, env: s.options.env, api: s.options.api, now: s.options.now });
  refreshHeadroom(s, s.remote.now); await writeFile(s.options.headroomFile, JSON.stringify(s.headroom), { mode: 0o600 });
  s.remote.stopping = false;
  const startDir = join(s.privateDir, 'oversized-start');
  await startFixtures({ ...s.options, preparedFile: join(importDir, 'result.json'), outputDir: startDir, until: s.remote.now + 25 * 3600 });
  assert.equal(s.db.prepare('SELECT SUM(reserved_microusd) AS total FROM scans').get().total, 862500);
  assert.deepEqual(s.db.prepare('SELECT * FROM jobs WHERE scan_id=? ORDER BY id').all(s.prepared.scanIds[0]), heldPilot);
  assert.equal(s.db.prepare("SELECT COUNT(*) AS n FROM jobs WHERE state='pending' AND paid_attempts=0").get().n, 100);
  s.remote.stopping = true;
  await stopFixtureRun({ activationFile: join(startDir, 'result.json'), outputDir: join(s.privateDir, 'oversized-stop'),
    manifestDir: s.options.manifestDir, env: s.options.env, api: s.options.api, now: s.options.now });
  paused(s); assert.equal(s.remote.cron.length, 0);
  assert.equal(s.db.prepare('SELECT SUM(reserved_microusd) AS total FROM scans').get().total, 862500);
  assert.equal(s.db.prepare('SELECT COUNT(*) AS n FROM jobs WHERE paid_attempts=1').get().n, 245);
  assert.equal(s.db.prepare('SELECT details_json FROM audit_events WHERE id=?').get(s.originalId).details_json, s.originalRaw);
});

test('known API-origin restoration refuses without journal, pause mutation or CLI attempt', async t => {
  const s = await setup(t), events = [...s.remote.events];
  s.remote.uploadOrigin = 'api';
  await assert.rejects(restoreArtifact(s.restoreOptions), { code: 'worker_upload_native_confirmation_required' });
  assert.deepEqual(s.remote.events, events);
  assert.equal(s.restore.cliCalls, 0); assert.equal(s.restore.smokeCalls, 0);
  assert.equal(s.db.prepare('SELECT details_json FROM audit_events WHERE id=?').get(s.originalId).details_json, s.originalRaw);
  paused(s);
});

test('required reviews and provider credentials fail before restoration writes', async t => {
  const s = await setup(t), events = [...s.remote.events];
  for (const change of [{ quiescenceVerified: false }, { headroomReviewed: false },
    { env: { ...s.restoreOptions.env, DATAFORSEO_APIKEY_BASE64: 'synthetic-provider' } },
    { env: { ...s.restoreOptions.env, ACCESS_SERVICE_TOKEN_SECRET: '' } }]) await assert.rejects(restoreArtifact({ ...s.restoreOptions, ...change }));
  assert.equal(s.restore.cliCalls, 0); assert.deepEqual(s.remote.events, events); paused(s);
});

test('private receipt permissions and exclusive intent paths prevent restoration mutation', async t => {
  const s = await setup(t), events = [...s.remote.events];
  await chmod(s.restoreOptions.stopFile, 0o644); await assert.rejects(restoreArtifact(s.restoreOptions));
  await chmod(s.restoreOptions.stopFile, 0o600);
  await mkdir(s.restoreOptions.outputDir, { mode: 0o700 }); await mkdir(join(s.restoreOptions.outputDir, 'intent.json'));
  await assert.rejects(restoreArtifact(s.restoreOptions), { code: 'restoration_output_exists' });
  assert.equal(s.restore.cliCalls, 0); assert.deepEqual(s.remote.events, events);
});

const preflight = [
  ['schema drift', s => s.db.exec('CREATE TABLE unexpected_schema(id TEXT)'), 'restoration_schema_mismatch'],
  ['migration history mismatch', s => s.db.exec("INSERT INTO d1_migrations VALUES(99,'9999_unknown.sql','synthetic')"), 'restoration_migration_inventory_mismatch'],
  ['unfinished scan', s => s.db.exec("UPDATE scans SET state='running'"), 'restoration_database_not_quiescent'],
  ['recovery active', s => s.db.exec('UPDATE recovery_control SET active=1'), 'restoration_database_not_quiescent'],
  ['enabled business', s => s.db.exec('UPDATE businesses SET enabled=1'), 'restoration_database_not_quiescent'],
  ['production spending', s => s.db.exec("UPDATE spending_phases SET enabled=1 WHERE id='production'"), 'restoration_database_not_quiescent'],
  ['provider binding', s => s.remote.settings.bindings.push({ name: 'DATAFORSEO_APIKEY_BASE64', type: 'secret_text' }), 'staging_provider_secret'],
  ['external recovery lock', s => s.remote.settings.bindings.push({ name: 'RECOVERY_LOCK', type: 'plain_text', text: 'incident' }), 'recovery_lock_active'],
  ['unreviewed latest upload', s => { s.remote.latestVersion = '00000000-0000-4000-8000-999999999999'; }, 'inheritance_latest_not_active'],
  ['source release no longer passed', s => s.db.prepare("UPDATE audit_events SET details_json=json_set(details_json,'$.state','failed') WHERE id=?").run(s.originalId), 'fixture_release_not_passed'],
];
for (const [name, mutate, code] of preflight) test(`${name} blocks restoration before any mutation`, async t => {
  const s = await setup(t); mutate(s); const events = [...s.remote.events];
  await assert.rejects(restoreArtifact(s.restoreOptions), { code });
  assert.equal(s.restore.cliCalls, 0); assert.deepEqual(s.remote.events, events);
});

test('unfinished pilot jobs are never reset or made eligible by restoration', async t => {
  const s = await setup(t, { terminal: false }), before = s.db.prepare('SELECT * FROM jobs ORDER BY id').all();
  await assert.rejects(restoreArtifact(s.restoreOptions), { code: 'restoration_database_not_quiescent' });
  assert.equal(s.restore.cliCalls, 0); assert.deepEqual(s.db.prepare('SELECT * FROM jobs ORDER BY id').all(), before); paused(s);
});

test('a changed sealed artifact or private stop receipt cannot authorize restoration', async t => {
  const s = await setup(t);
  const stop = await json(s.restoreOptions.stopFile); stop.sourceVersion = '00000000-0000-4000-8000-999999999999';
  await writeFile(s.restoreOptions.stopFile, JSON.stringify(stop), { mode: 0o600 });
  await assert.rejects(restoreArtifact(s.restoreOptions), { code: 'restoration_stop_receipt_mismatch' });
  const other = await setup(t); await writeFile(join(other.artifactDir, 'build/workers/default/bundle/index.js'), 'modified sealed output');
  await assert.rejects(restoreArtifact(other.restoreOptions), { code: 'artifact_bytes_mismatch' });
  assert.equal(s.restore.cliCalls + other.restore.cliCalls, 0);
});

for (const mode of ['ambiguous', 'smoke-failed', 'missing-native-logging']) test(`${mode} deployment remains paused, is never retried and cannot resolve as passed`, async t => {
  const s = await setup(t); s.restore.mode = mode;
  await assert.rejects(restoreArtifact(s.restoreOptions), mode === 'missing-native-logging' ? { code: 'staging_invocation_logging_unverified' } : undefined); paused(s);
  assert.equal(s.restore.cliCalls, 1); assert.equal(s.restore.smokeCalls, mode === 'smoke-failed' ? 1 : 0);
  assert.equal(s.db.prepare('SELECT details_json FROM audit_events WHERE id=?').get(s.originalId).details_json, s.originalRaw);
  const recordId = `${s.originalId}-restore-between-cohorts`;
  assert.equal(JSON.parse(s.db.prepare('SELECT details_json FROM audit_events WHERE id=?').get(recordId).details_json).state, 'failed');
  await assert.rejects(resolveFixtureRelease({ operator: s.operator,
    release: { ...s.prepared.request.release, versionId: s.restore.deployedVersion }, bytesDigest: s.release.bytesDigest }));
  await assert.rejects(stat(join(s.restoreOptions.outputDir, 'result.json')), { code: 'ENOENT' });
});

test('duplicate restoration journal cannot overwrite or redeploy an earlier execution', async t => {
  const s = await setup(t); await restoreArtifact(s.restoreOptions);
  const recordId = `${s.originalId}-restore-between-cohorts`;
  const before = s.db.prepare('SELECT details_json FROM audit_events WHERE id=?').get(recordId).details_json;
  await assert.rejects(restoreArtifact(s.restoreOptions), { code: 'restoration_already_recorded' });
  assert.equal(s.restore.cliCalls, 1); assert.equal(s.db.prepare('SELECT details_json FROM audit_events WHERE id=?').get(recordId).details_json, before);
});

test('postdeployment durable-data drift fails before pass and the resolver rejects its new version', async t => {
  const s = await setup(t);
  s.restore.afterSmoke = () => s.db.exec("UPDATE businesses SET name='unexpected deployment write'");
  await assert.rejects(restoreArtifact(s.restoreOptions), { code: 'restoration_durable_data_changed' });
  paused(s); assert.equal(s.restore.cliCalls, 1);
  const raw = s.db.prepare('SELECT details_json FROM audit_events WHERE id=?').get(`${s.originalId}-restore-between-cohorts`).details_json;
  assert.equal(JSON.parse(raw).state, 'failed');
  await assert.rejects(resolveFixtureRelease({ operator: s.operator,
    release: { ...s.prepared.request.release, versionId: s.restore.deployedVersion }, bytesDigest: s.release.bytesDigest }), { code: 'fixture_release_not_passed' });
  assert.equal(s.db.prepare('SELECT details_json FROM audit_events WHERE id=?').get(s.originalId).details_json, s.originalRaw);
});

test('restoration CLI requires explicit staging scope and both owner reviews', () => {
  const args = ['restore', '--apply', '--environment', 'staging', '--activation', '/private/activation.json', '--stop', '/private/stop.json',
    '--artifact-dir', '/sealed', '--headroom', '/private/headroom.json', '--restoration-id', 'between-cohorts',
    '--output-dir', '/private/restored', '--quiescence-verified', '--headroom-reviewed'];
  assert.equal(argumentsFor(args)['--environment'], 'staging');
  for (const argv of [args.filter(value => value !== '--apply'), args.filter(value => value !== '--quiescence-verified'),
    args.filter(value => value !== '--headroom-reviewed'), args.map(value => value === 'staging' ? 'production' : value), [...args, '--activate']])
    assert.throws(() => argumentsFor(argv));
});
test('held or closed legacy local restoration refuses before any deployment or private restoration intent', async t => {
  const s = await setup(t);
  for (const hold of ['held-v1','closed-v1']) {
    await assert.rejects(restoreArtifact({...s.restoreOptions,env:{...s.restoreOptions.env,TALLYMAN_STAGING_GATE_HOLD:hold}}),
      {code:hold==='held-v1'?'epoch_held':'epoch_restoration_not_admitted'});
    assert.equal(s.restore.cliCalls,0);
    await assert.rejects(stat(join(s.restoreOptions.outputDir,'intent.json')));
  }
});

async function restorationWriter(s,{phase='pilot-restore',failAt}={}){
 const directory=s.restoreOptions.outputDir;await mkdir(directory,{mode:0o700});
 const hash=b=>createHash('sha256').update(b).digest('hex'),blob=b=>createHash('sha1').update('blob '+b.length+'\0').update(b).digest('hex');
 const targetDigest='a'.repeat(64),scope='cohort-'+targetDigest.slice(0,32),repositoryId=60,ownerId=61,files=new Map(),events=[];
 const original=JSON.parse(s.originalRaw);
 const context={targetDigest,epochClaimDigest:'b'.repeat(64),custodyResultDigest:'c'.repeat(64),
   original:{commit:original.commit,runId:original.runId,runAttempt:original.runAttempt,artifactDigest:original.artifactDigest,bytesDigest:s.release.bytesDigest,versionId:original.deployedVersion,recordDigest:hash(s.originalRaw)},
   controller:{commit:original.commit,runId:'999999',runAttempt:'1',repositoryId:55},predecessorReceiptDigest:'d'.repeat(64),phase,repositoryId,ownerId};
 const release={repositoryId,ownerId,tag:'tallyman-evidence-v1-'+scope,releaseId:91,targetCommit:'1'.repeat(40)};
 const writer=await createPhaseEvidenceWriter({context,localRoot:directory,release,verifyContext:async()=>structuredClone(context),small:{
  requireAbsent:async(sc,n)=>{assert.equal(sc,scope);assert.ok(!files.has(n));},
  put:async(sc,n,b)=>{assert.equal(sc,scope);assert.ok(!files.has(n));events.push(n);files.set(n,Buffer.from(b));
    if(/\/deployment-(preparing|prepared|deployed|passed|failed)\.json$/.test(n)){
      const record=JSON.parse(b),prior=await json(join(directory,'deployment.json')).catch(e=>{assert.equal(e.code,'ENOENT');return null;});
      if(record.state==='preparing'){assert.equal(prior,null);assert.equal(s.db.prepare('SELECT COUNT(*) AS n FROM audit_events WHERE id=?').get(s.originalId+'-restore-between-cohorts').n,0);}
      else assert.notEqual(prior?.state,record.state);
      if(failAt===record.state)throw Error('fictional lost private append response');
    }
    return {repositoryId,ownerId,path:'gate-evidence/v1/'+scope+'/'+n,branch:'main',commit:'2'.repeat(40),blobSha:blob(b),sha256:hash(b),size:b.length};},
  get:async(sc,n)=>{assert.equal(sc,scope);return Buffer.from(files.get(n));}},
  large:{put:async()=>assert.fail('unexpected large'),get:async()=>assert.fail('unexpected large')}});
 await writer.begin();return {writer,files,events};
}
test('actual fictional restore durably appends every deployment state before mutable local and exact effects',async t=>{
 const s=await setup(t),f=await restorationWriter(s),orig=s.restoreOptions.cli;
 s.restoreOptions.cli=async args=>{
   assert.ok(f.files.has('phases/pilot-restore/deployment-preparing.json'));
   assert.ok(f.files.has('phases/pilot-restore/deployment-prepared.json'));
   assert.ok(f.files.has('phases/pilot-restore/slot-deployment-prepared.json'));
   assert.ok(!f.files.has('phases/pilot-restore/deployment-deployed.json'));
   return orig(args);
 };
 const smoke=s.restoreOptions.smoke;s.restoreOptions.smoke=async args=>{
  assert.ok(f.files.has('phases/pilot-restore/slot-deployment-deployed.json'));assert.ok(!f.files.has('phases/pilot-restore/deployment-passed.json'));return smoke(args);
 };
 await restoreArtifact({...s.restoreOptions,phaseEvidenceWriter:f.writer});await f.writer.finish();
 const states=['preparing','prepared','deployed','passed'];
 assert.deepEqual(f.events.filter(n=>/\/deployment-.*\.json$/.test(n)).map(n=>JSON.parse(f.files.get(n)).state),states);
 assert.deepEqual(f.files.get('phases/pilot-restore/deployment-passed.json'),await readFile(join(s.restoreOptions.outputDir,'deployment.json')));
 assert.ok(f.files.has('phases/pilot-restore/phase-result.json'));assert.equal(s.restore.cliCalls,1);assert.equal(s.restore.smokeCalls,1);paused(s);
});
for(const [state,cliCount,smokeCount] of [['preparing',0,0],['prepared',0,0],['deployed',1,0],['passed',1,1]])test('ambiguous durable restoration '+state+' append stops subsequent effect without replay',async t=>{
 const s=await setup(t),f=await restorationWriter(s,{failAt:state});
 await assert.rejects(restoreArtifact({...s.restoreOptions,phaseEvidenceWriter:f.writer}),/fictional lost private append response/);
 assert.equal(s.restore.cliCalls,cliCount);assert.equal(s.restore.smokeCalls,smokeCount);assert.ok(!f.files.has('phases/pilot-restore/deployment-failed.json'));
 assert.ok(!f.files.has('phases/pilot-restore/result.json'));await assert.rejects(f.writer.finish());paused(s);
 if(state==='preparing')assert.equal(s.db.prepare('SELECT COUNT(*) AS n FROM audit_events WHERE id=?').get(s.originalId+'-restore-between-cohorts').n,0);
 else assert.notEqual((await json(join(s.restoreOptions.outputDir,'deployment.json'))).state,state);
});
test('actual fictional smoke failure appends terminal failed deployment diagnostic, not phase result',async t=>{
 const s=await setup(t),f=await restorationWriter(s);s.restore.mode='smoke-failed';
 await assert.rejects(restoreArtifact({...s.restoreOptions,phaseEvidenceWriter:f.writer}));assert.ok(f.files.has('phases/pilot-restore/deployment-failed.json'));
 assert.ok(!f.files.has('phases/pilot-restore/result.json'));await assert.rejects(f.writer.finish());assert.equal(s.restore.cliCalls,1);paused(s);
});
test('wrong branded restoration phase and held external metadata both refuse before deployment',async t=>{
 const s=await setup(t),f=await restorationWriter(s,{phase:'oversized-restore'});
 await assert.rejects(restoreArtifact({...s.restoreOptions,phaseEvidenceWriter:f.writer}),{code:'phase_evidence_writer_binding_invalid'});
 assert.equal(s.restore.cliCalls,0);
 const g=await setup(t),v=await restorationWriter(g);
 await assert.rejects(restoreArtifact({...g.restoreOptions,phaseEvidenceWriter:v.writer,env:{...g.restoreOptions.env,TALLYMAN_STAGING_GATE_HOLD:'held-v1'}}),{code:'epoch_held'});
 assert.equal(g.restore.cliCalls,0);assert.equal(v.files.size,1);
});
