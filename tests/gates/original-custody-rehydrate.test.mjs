import {test} from 'node:test';
import assert from 'node:assert/strict';
import {isVerifiedRetainedCustody} from '../../scripts/gates/original-custody-rehydrate.mjs';
import {retainedFixture,rootParent,encode} from './fictional-retained-custody.mjs';
test('expired original native artifacts are not requested; exact retained raw archive and receipts verify',async t=>{
 const f=await retainedFixture(t);const r=await f.verify();
 assert.equal(r.release.artifactDigest,f.source.artifactDigest);assert.ok(isVerifiedRetainedCustody(r)&&Object.isFrozen(r)&&Object.isFrozen(r.source)&&Object.isFrozen(r.intentReceipt)&&Object.isFrozen(r.release));assert.equal(isVerifiedRetainedCustody({...r}),false);assert.equal(r.release.bytesDigest,f.s.release.bytesDigest);
 assert.equal(f.calls.some(x=>x.includes('/actions/artifacts')),false);
});
test('original native Release rerun attempt 2 retained, while custody controller stays attempt 1',async t=>{const f=await retainedFixture(t,'2');const r=await f.verify();assert.equal(r.release.runAttempt,'2');assert.equal(r.controller.runAttempt,'1');assert.equal(r.source.runAttempt,'2');await assert.rejects(f.verify({source:{...f.source,runAttempt:'1'}}));});
for(const [name,mutate] of [
 ['failed native controller',f=>f.run.conclusion='failure'],
 ['skipped exact custody step',f=>f.job.steps[0].conclusion='skipped'],
 ['wrong controller attempt',f=>f.run.run_attempt=2],
 ['wrong original metadata attempt',f=>{f.intent.archives.release.name=f.intent.archives.release.name.replace(/-1$/,'-2');f.refreshIntent();}],
 ['wrong native run',f=>f.run.id=103],
 ['wrong native repository',f=>f.run.head_repository.id=18],
 ['wrong source',f=>f.run.head_sha='0'.repeat(40)],
 ['wrong controller in result',f=>{f.result.controller={...f.controller,runId:'101'};f.refreshResult();}],
 ['wrong target in intent',f=>{f.intent.targetDigest='0'.repeat(64);f.refreshIntent();}],
 ['wrong original native metadata',f=>{f.intent.archives.staging.digest='sha256:'+'0'.repeat(64);f.refreshIntent();}],
 ['corrupt retained archive bytes',f=>{f.releaseBytes=Buffer.from(f.releaseBytes);f.releaseBytes[0]^=1;}],
 ['private repository drift',f=>f.p.repo.id=999],
 ['ambiguous path history',f=>{f.override=u=>u.includes('/commits?')?Response.json([{sha:'1'.repeat(40)},{sha:'2'.repeat(40)}]):undefined;}],
 ['creation commit has unrelated path',f=>{f.override=u=>u.includes('/commits/'+'5'.repeat(40))?Response.json({sha:'5'.repeat(40),parents:[{sha:rootParent}],files:[{filename:'unexpected',status:'added',sha:'7'.repeat(40)}]}):undefined;}],
 ['wrong receipt link',f=>{f.result.intentReceipt={...f.result.intentReceipt,commit:'9'.repeat(40)};f.refreshResult();}],
 ['unrelated commit between custody records',f=>f.files.get(f.names.get('production-receipt.bin')).parent=rootParent],
 ['raw receipt current bytes drift',f=>{f.override=u=>u.includes('/contents/'+f.names.get('staging-receipt.bin')+'?ref=main')?Response.json({type:'file',path:f.names.get('staging-receipt.bin'),name:'staging-receipt.bin',size:1,sha:'0'.repeat(40),encoding:'base64',content:'eA=='}):undefined;}],
 ['wrong retained archive target commit',f=>{f.result.archiveReceipt.targetCommit='9'.repeat(40);f.refreshResult();}],
 ['native metadata invalid UTC',f=>{f.intent.archives.release.expires_at='2020-01-01';f.refreshIntent();}],
 ['result duplicate-key bytes',f=>f.put('result.json',Buffer.from(encode(f.result).toString().replace('"schemaVersion":1','"schemaVersion":1,"schemaVersion":1')),'5')],
])test(name+' refuses',async t=>{const f=await retainedFixture(t);mutate(f);await assert.rejects(f.verify());});
