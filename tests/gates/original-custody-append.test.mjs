import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createHash} from 'node:crypto';
import {appendOriginalCustody} from '../../scripts/gates/original-custody-append.mjs';
const digest=b=>createHash('sha256').update(b).digest('hex');
async function fixture(t){
  const dir=await mkdtemp(join(tmpdir(),'fictional-custody-append-'));t.after(()=>rm(dir,{recursive:true,force:true}));
  const parts={}, receipts={};
  for(const [i,k] of ['release','staging','production'].entries()){
    const path=join(dir,k+'.zip'),bytes=Buffer.from('invented-'+k);await writeFile(path,bytes,{mode:0o600});
    parts[k]={path,metadata:{id:i+1,size_in_bytes:bytes.length,digest:'sha256:'+digest(bytes)}};receipts[k]=parts[k].metadata;
  }
  const events=[],files=new Map();let binary;
  const f={events,files,fences:0,stop:null,failPut:null};
  const store={
    requireAbsent:async(scope,name)=>{assert.equal(scope,'cohort-'+'a'.repeat(32));events.push('absent:'+name);assert.ok(!files.has(name));},
    put:async(scope,name,bytes)=>{assert.ok(!files.has(name));events.push('put:'+name);files.set(name,Buffer.from(bytes));if(f.failPut===name)throw Error('fictional lost response');return{name};},
    get:async(scope,name,receipt)=>{assert.equal(name,receipt.name);assert.ok(files.has(name));events.push('get:'+name);return Buffer.from(files.get(name));}
  };
  const assets={
    createRelease:async()=>{events.push('create-release');assert.equal(binary,undefined);return {id:1};},
    put:async(scope,kind,key,receipt,bytes)=>{events.push('put-archive');assert.equal(binary,undefined);binary=Buffer.from(bytes);return {id:2};},
    get:async()=>{events.push('get-archive');return Buffer.from(binary);}
  };
  const baseline={targetDigest:'a'.repeat(64),target:{environment:'staging'},source:{commit:'b'.repeat(40),runId:'98'},repositoryId:71,recordDigest:'c'.repeat(64)};
  const controller={commit:baseline.source.commit,runId:'99',runAttempt:'1',repositoryId:71};
  f.run=()=>appendOriginalCustody({baseline,controller,retained:{small:{},large:{}},archives:parts,sealed:{release:{bytesDigest:'d'.repeat(64)},archiveReceipts:receipts},store,assets,preflight:async()=>{events.push('draft-absence');return !f.preexisting;},
    fence:async()=>{events.push('fence');if(++f.fences===f.stop)throw Error('fictional source drift');}});
  f.parts=parts;return f;
}
test('immutable intent before archive and result after verified exact retained bytes',async t=>{
 const f=await fixture(t);assert.equal(await f.run(),true);
 const intent='put:original-custody/intent.json',result='put:original-custody/result.json';
 assert.ok(f.events.indexOf(intent)<f.events.indexOf('create-release'));
 const intentData=JSON.parse(f.files.get('original-custody/intent.json')),resultData=JSON.parse(f.files.get('original-custody/result.json'));
 assert.deepEqual(intentData.controller,{commit:'b'.repeat(40),runId:'99',runAttempt:'1',repositoryId:71});assert.deepEqual(resultData.controller,intentData.controller);assert.equal(resultData.source.runId,'98');assert.ok(f.events.indexOf('get-archive')<f.events.indexOf(result));
 assert.ok(f.events.lastIndexOf('get:original-custody/production-receipt.bin')<f.events.indexOf(result));
 await assert.rejects(f.run());assert.equal(f.events.filter(x=>x==='create-release').length,1);
});
test('pre-intent drift writes nothing; post-intent drift persists intent without archive or replay',async t=>{
 const f=await fixture(t);f.stop=1;await assert.rejects(f.run());assert.equal(f.files.size,0);
 f.fences=0;f.stop=3;await assert.rejects(f.run());assert.equal(f.files.size,1);assert.ok(!f.events.includes('create-release'));
 f.stop=null;await assert.rejects(f.run());assert.ok(!f.events.includes('create-release'));
});
test('ambiguous intent or receipt append is never automatically replayed',async t=>{
 const f=await fixture(t);f.failPut='original-custody/intent.json';await assert.rejects(f.run());
 assert.ok(!f.events.includes('create-release'));await assert.rejects(f.run());assert.ok(!f.events.includes('create-release'));
 const g=await fixture(t);g.failPut='original-custody/staging-receipt.bin';await assert.rejects(g.run());
 assert.equal(g.files.has('original-custody/result.json'),false);await assert.rejects(g.run());assert.equal(g.events.filter(x=>x==='put-archive').length,1);
});
test('source bytes tampered before intent stop all private writes',async t=>{
 const f=await fixture(t);await writeFile(f.parts.release.path,'invented-altered');await assert.rejects(f.run());assert.ok(!f.events.includes('put-archive'));assert.equal(f.files.has('original-custody/result.json'),false);
 await assert.rejects(f.run());assert.equal(f.events.filter(x=>x==='create-release').length,0);assert.equal(f.files.size,0);
});

const {runOriginalCustody,custodyFailureSummary}=await import('../../scripts/gates/original-custody-runner.mjs');
test('actual runner rejects wrong source context before any Cloudflare, GitHub or private storage request',async()=>{
  let calls=0;const forbidden=()=>{calls++;throw Error('fictional forbidden');};
  await assert.rejects(runOriginalCustody({env:{GITHUB_ACTIONS:'true',GITHUB_REPOSITORY:'niobium-nz/tallyman',GITHUB_REF:'refs/heads/main',
    GITHUB_EVENT_NAME:'workflow_dispatch',GITHUB_SHA:'a'.repeat(40),GITHUB_RUN_ID:'99',GITHUB_RUN_ATTEMPT:'2',GITHUB_JOB:'original-custody',
    GITHUB_WORKFLOW_REF:'niobium-nz/tallyman/.github/workflows/original-custody.yml@refs/heads/main',TALLYMAN_STAGING_GATE_HOLD:'unclaimed-v1'},
    api:{get:forbidden,request:forbidden,write:forbidden},ghFetch:forbidden,evidenceFetch:forbidden,statusFetch:forbidden}),error=>{assert.equal(custodyFailureSummary(error).failedStage,'protection');assert.equal(custodyFailureSummary(error).disposition,'stopped_before_private_intent_no_automatic_retry');return true;});
  assert.equal(calls,0);
});

test('preexisting private draft or tag prevents all writes',async t=>{
  const f=await fixture(t);f.preexisting=true;await assert.rejects(f.run());assert.equal(f.files.size,0);assert.ok(!f.events.includes('create-release'));
});
test('drift directly after draft creation prevents raw upload; drift after result refuses success and no replay',async t=>{
  const f=await fixture(t);f.stop=4;await assert.rejects(f.run());assert.ok(f.events.includes('create-release'));assert.ok(!f.events.includes('put-archive'));
  const g=await fixture(t);g.stop=9;await assert.rejects(g.run());assert.ok(g.files.has('original-custody/result.json'));
  g.stop=null;await assert.rejects(g.run());assert.equal(g.events.filter(x=>x==='put-archive').length,1);
});

test('untrusted arbitrary error cannot leak raw detail through runner failure summary',()=>{
 const summary=custodyFailureSummary(new Error('private path and token'));assert.ok(!JSON.stringify(summary).includes('private path'));assert.equal(summary.reason,'unverified');
});
