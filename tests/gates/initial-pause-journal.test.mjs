import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createInitialQueuePauseJournal } from '../../scripts/gates/initial-pause-journal.mjs';
import { fictionalVerifiedProof } from './fictional-verified-proof.mjs';
import { manifest } from '../release/helpers.mjs';

const ROOT = 'https://api.github.com/repos/niobium-nz/tallyman.evidence';
const accountId = '0'.repeat(32);
const state = manifest('staging');
const source = { commit: 'a'.repeat(40), runId: '101', runAttempt: '1', artifactDigest: 'b'.repeat(64),
  versionId: '00000000-0000-4000-8000-000000000001' };
const evidenceIdentity = { repositoryId: 17, ownerId: 21 };
const verifiedProof = await fictionalVerifiedProof({...evidenceIdentity,sourceCommit:source.commit});
const changedProof = await fictionalVerifiedProof({...evidenceIdentity,sourceCommit:'c'.repeat(40)});
const target = { accountId, environment: 'staging', workerName: state.workerName, queueId: state.queue.id };
const intent = { schemaVersion: 1, operation: 'set_staging_fixture_queue_delivery', state: 'intent', createdAt: 1000,
  target, beforePaused: null, requestedPaused: true, changed: true,
  stableConfig: { schemaVersion: 1, target, queue: { invented: true }, consumers: [{ invented: true }] },
  workerVersion: source.versionId, quiescenceVerified: false };
const result = { ...intent, state: 'configured', completedAt: 1001, currentPaused: true };

function fixture() {
  const repo = { id: evidenceIdentity.repositoryId, name: 'tallyman.evidence', full_name: 'niobium-nz/tallyman.evidence',
    owner: { login: 'niobium-nz', type: 'User', id: evidenceIdentity.ownerId }, private: true, visibility: 'private',
    fork: false, archived: false, disabled: false, default_branch: 'main' };
  const calls = [], saved = new Map();
  let nextCommit = 0;
  const f = { repo, calls, saved, override: undefined };
  const metadata = (path, bytes) => ({
    type: 'file', path, name: path.split('/').at(-1), size: bytes.length,
    sha: createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex')
  });
  const fetcher = async (url, options) => {
    assert.ok(url === ROOT || url.startsWith(ROOT+'/contents/gate-evidence/v1/cohort-'));
    assert.equal(options.redirect,'error'); assert.equal(options.headers.Authorization,'Bearer fictional');
    const method = options.method ?? 'GET';
    calls.push({ url, method });
    const override = await f.override?.(url, options);
    if (override !== undefined) return override;
    if (url === ROOT) return Response.json(repo);
    const [path, ref] = url.slice((ROOT+'/contents/').length).split('?ref=');
    const existing = saved.get(path);
    if (method === 'PUT') {
      assert.equal(ref, undefined);
      if (existing) return Response.json({message:'fictional conflict'}, {status:422});
      const body = JSON.parse(options.body);
      assert.equal(body.branch,'main'); assert.equal(Object.hasOwn(body,'sha'),false);
      const bytes = Buffer.from(body.content,'base64'), commit = (++nextCommit).toString(16).padStart(40,'0');
      saved.set(path,{bytes,commit});
      return Response.json({content:metadata(path, bytes),commit:{sha:commit}}, {status:201});
    }
    assert.equal(method,'GET');
    if (!existing || !['main', existing.commit].includes(ref)) return new Response(null,{status:404});
    return Response.json({...metadata(path,existing.bytes),encoding:'base64',content:existing.bytes.toString('base64')});
  };
  f.journal = (patch = {}) => createInitialQueuePauseJournal({ state, accountId, source, verifiedProof, token:'fictional', fetcher, verifyBeforeEffect:async()=>{}, ...patch });
  f.puts = () => calls.filter(c => c.method==='PUT');
  return f;
}

test('intent and result are independently read back and linked at fixed target path', async () => {
  const f = fixture(), journal = f.journal();
  await journal.recordIntent(intent);
  const [[intentPath, original]] = [...f.saved.entries()];
  assert.match(intentPath, /^gate-evidence\/v1\/cohort-[a-f0-9]{32}\/initial-queue-pause\/intent.json$/);
  assert.deepEqual(JSON.parse(original.bytes), {schemaVersion:1,operation:'initial_staging_queue_pause',phase:'intent',source,target,record:intent});
  assert.equal(f.calls.filter(c=>c.url.endsWith('?ref='+original.commit)).length, 2);
  await journal.recordResult(result);
  const resultPath = intentPath.replace('intent.json','result.json'), record = JSON.parse(f.saved.get(resultPath).bytes);
  assert.deepEqual(record.record,result);
  assert.equal(record.intentReceipt.commit,original.commit);
  assert.equal(record.intentReceipt.sha256,createHash('sha256').update(original.bytes).digest('hex'));
  assert.equal(f.puts().length,2);
  assert.equal(f.calls.filter(c=>c.url.endsWith('?ref='+original.commit)).length, 3);
});

test('fixed target path blocks ambiguous replay across worker releases, runs and process instances', async () => {
  const f = fixture(); await f.journal().recordIntent(intent);
  const changedRelease={...source,commit:'c'.repeat(40),runId:'202',versionId:'00000000-0000-4000-8000-000000000002'};
  await assert.rejects(f.journal({source:changedRelease,verifiedProof:changedProof}).recordIntent({...intent,workerVersion:changedRelease.versionId}), {code:'evidence_already_exists'});
  assert.equal(f.puts().length,1); assert.equal(f.saved.size,1);
});

test('result conflict before intent refuses any new write', async () => {
  const f=fixture(); f.override=url=>url.includes('/result.json?ref=main')?Response.json({fictional:true}):undefined;
  await assert.rejects(f.journal().recordIntent(intent),{code:'evidence_already_exists'});
  assert.equal(f.puts().length,0);
});

test('recreated repository or altered owner is refused before any write', async () => {
  for (const change of [repo=>repo.id++,repo=>repo.owner.id++]) {
    const f=fixture(); change(f.repo);
    await assert.rejects(f.journal().recordIntent(intent),{code:'evidence_repository_changed'}); assert.equal(f.puts().length,0);
  }
});

test('source and target shape pinning rejects invented authority changes before access', () => {
  const f=fixture();
  for (const bad of [{source:{...source,commit:'bad'}},{source:{...source,runId:'0'}},{source:{...source,extra:true}},
    {state:manifest('production')},{accountId:'invalid'},{verifiedProof:undefined},{verifiedProof:{...verifiedProof}},{verifiedProof:{...verifiedProof,repositoryId:0}},
    {verifiedProof:changedProof},{verifyBeforeEffect:undefined}])
    assert.throws(()=>f.journal(bad));
  assert.equal(f.calls.length,0);
});

test('only omitted initial pause, exact source/target and no quiescence claim can be recorded', async () => {
  for(const bad of [{beforePaused:false},{beforePaused:true},{requestedPaused:false},{changed:false},{workerVersion:'wrong'},
    {quiescenceVerified:true},{state:'configured'},{target:{...target,environment:'production'}},{stableConfig:{...intent.stableConfig,target:{...target,queueId:'other'}}},{extra:true}]) {
    const f=fixture(); await assert.rejects(f.journal().recordIntent({...intent,...bad}),{code:'initial_pause_intent_invalid'});
    assert.equal(f.calls.length,0);
  }
});

test('unverified or altered result and repeated local attempt cannot create success', async () => {
  let f=fixture(), j=f.journal();
  await assert.rejects(j.recordResult(result),{code:'initial_pause_journal_intent_unverified'}); assert.equal(f.calls.length,0);
  for (const bad of [{currentPaused:false},{completedAt:999},{changed:false},{quiescenceVerified:true},{stableConfig:{...intent.stableConfig,queue:{changed:true}}}]) {
    f=fixture();j=f.journal();await j.recordIntent(intent);
    await assert.rejects(j.recordResult({...result,...bad}));
    await assert.rejects(j.recordResult(result),{code:'initial_pause_journal_intent_unverified'});
    assert.equal(f.puts().length,1);
  }
});

test('unavailable private storage or lost create response stops and cannot retry locally', async () => {
  for (const status of [403,429,502,null]) {
    const f=fixture(), j=f.journal();
    f.override=(url,opts)=>opts.method==='PUT'?(status===null?Promise.reject(new Error('fictional timeout')):new Response(null,{status})):undefined;
    await assert.rejects(j.recordIntent(intent));
    await assert.rejects(j.recordIntent(intent),{code:'initial_pause_journal_already_attempted'});
    await assert.rejects(j.recordResult(result),{code:'initial_pause_journal_intent_unverified'});
    assert.equal(f.puts().length,1);
  }
});

test('corrupted previously verified intent refuses result, original immutable bytes stay authoritative', async () => {
  const f=fixture(), j=f.journal(); await j.recordIntent(intent);
  const key=[...f.saved.keys()][0]; f.saved.get(key).bytes=Buffer.from('modified');
  await assert.rejects(j.recordResult(result)); assert.equal(f.puts().length,1);
});

test('result response lost leaves durable intent and refuses a new intent in another run', async () => {
  const f=fixture(), j=f.journal(); await j.recordIntent(intent);
  f.override=(url,opts)=>opts.method==='PUT'&&url.endsWith('/result.json')?new Response(null,{status:502}):undefined;
  await assert.rejects(j.recordResult(result));
  f.override=undefined;
  await assert.rejects(f.journal().recordIntent(intent),{code:'evidence_already_exists'});
  assert.equal(f.puts().length,2);
});

test('orphan result appearing after durable intent prevents effect and cannot replay', async()=>{
  const f=fixture(), j=f.journal();
  f.override=(url,opts)=>url.endsWith('/result.json?ref=main')&&f.saved.size===1?Response.json({fictional:true}):undefined;
  await assert.rejects(j.recordIntent(intent),{code:'evidence_already_exists'});
  assert.equal(f.puts().length,1);
  await assert.rejects(j.recordResult(result),{code:'initial_pause_journal_intent_unverified'});
  await assert.rejects(j.recordIntent(intent),{code:'initial_pause_journal_already_attempted'});
});
test('trusted runner hook after durable readback can refuse effect; cannot allow replay or result',async()=>{
  const f=fixture();let checked=false;
  const j=f.journal({verifyBeforeEffect:async({intentReceipt})=>{
    checked=true;assert.equal(f.saved.size,1);assert.ok(intentReceipt.commit);throw new Error('fictional source drift');
  }});
  await assert.rejects(j.recordIntent(intent),/fictional source drift/);
  assert.equal(checked,true);assert.equal(f.puts().length,1);
  await assert.rejects(j.recordResult(result),{code:'initial_pause_journal_intent_unverified'});
});

test('genuine frozen proof cannot be fabricated or wrapped and must bind the exact source',()=>{
  const f=fixture();
  assert.ok(Object.isFrozen(verifiedProof));
  for(const proof of [{...verifiedProof},new Proxy(verifiedProof,{}),changedProof])
    assert.throws(()=>f.journal({verifiedProof:proof}),{code:'initial_pause_repository_pin_required'});
  assert.throws(()=>f.journal({verifyBeforeEffect:undefined}),{code:'initial_pause_verifier_invalid'});
});
