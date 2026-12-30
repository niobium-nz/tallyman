import {existsSync,renameSync,symlinkSync,mkdirSync,chmodSync} from 'node:fs';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm,readdir,readFile,stat,mkdir,writeFile,lstat} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createHash} from 'node:crypto';
import {createPhaseEvidenceWriter,isPhaseEvidenceWriter,phaseJSONWriter,phaseCaptureOutput} from '../../scripts/gates/phase-evidence-writer.mjs';
const hash=b=>createHash('sha256').update(b).digest('hex');
const blob=b=>createHash('sha1').update('blob '+b.length+'\0').update(b).digest('hex');
const targetDigest='a'.repeat(64),repoId=60,ownerId=61,scope='cohort-'+targetDigest.slice(0,32);
function context(phase){
 return {targetDigest,epochClaimDigest:'b'.repeat(64),custodyResultDigest:'9'.repeat(64),original:{commit:'c'.repeat(40),runId:'100',runAttempt:'1',artifactDigest:'d'.repeat(64),bytesDigest:'e'.repeat(64),versionId:'fictional-version-id',recordDigest:'8'.repeat(64)},
   controller:{commit:'c'.repeat(40),runId:'200',runAttempt:'1',repositoryId:55},predecessorReceiptDigest:'f'.repeat(64),phase,repositoryId:repoId,ownerId};
}
async function fixture(t,phase='pilot-prepare',output){
 const directory=output?join(output,'phase-evidence',phase):await mkdtemp(join(tmpdir(),'fictional-phase-writer-'));
 if(output)await mkdir(directory,{recursive:true,mode:0o700});else t.after(()=>rm(directory,{recursive:true,force:true}));
 const files=new Map(),assets=new Map(),events=[];
 const c=context(phase),release={repositoryId:repoId,ownerId,tag:'tallyman-evidence-v1-'+scope,releaseId:91,targetCommit:'1'.repeat(40)};
 const f={c,release,directory,files,assets,events};
 const opts={context:c,localRoot:directory,release,verifyContext:async()=>{events.push('verify');return f.actual??structuredClone(c);},
 small:{
   requireAbsent:async(s,n)=>{assert.equal(s,scope);assert.ok(!files.has(n));events.push('absent:'+n);},
   put:async(s,n,b)=>{assert.equal(s,scope);assert.ok(!files.has(n));events.push('put:'+n);files.set(n,Buffer.from(b));
     if(f.afterPut)f.afterPut(n);
     if(f.lost===n)throw Error('fictional response lost');
     const r={repositoryId:repoId,ownerId,path:'gate-evidence/v1/'+scope+'/'+n,branch:'main',commit:'2'.repeat(40),blobSha:blob(b),sha256:hash(b),size:b.length};
     return f.forge===n?{...r,ownerId:99}:r;},
   get:async(s,n,r)=>{assert.equal(s,scope);assert.equal(r.path,'gate-evidence/v1/'+scope+'/'+n);events.push('get:'+n);return Buffer.from(files.get(n));}},
 large:{
   put:async(s,k,d,r,b)=>{assert.equal(s,scope);assert.deepEqual(r,release);assert.ok(!assets.has(k+d));events.push('asset-put:'+k);assets.set(k+d,Buffer.from(b));
     return {...r,assetId:92,name:(k==='record'?'evidence-record-':'telemetry-')+d+'.bin',sha256:d,size:b.length};},
   get:async(s,k,d,r)=>{assert.equal(s,scope);assert.equal(r.sha256,d);events.push('asset-get:'+k);return Buffer.from(assets.get(k+d));}}
 };
 f.make=overrides=>createPhaseEvidenceWriter({...opts,...overrides});
 return f;
}
test('phase intent, each command intent/result and final receipt independently read back before exact local files',async t=>{
 const f=await fixture(t),w=await f.make();assert.ok(isPhaseEvidenceWriter(w)&&Object.isFrozen(w));assert.ok(!isPhaseEvidenceWriter({...w}));
 await w.begin();const raw={schemaVersion:1,state:'intent'};
 await w.writeJSON('intent',raw);await w.writeJSON('result',{state:'prepared'});const final=await w.finish();
 assert.equal((await readFile(join(f.directory,'intent.json'))).toString(),JSON.stringify(raw,null,2)+'\n');
 assert.equal((await stat(join(f.directory,'intent.json'))).mode&0o777,0o600);
 const result=JSON.parse(await readFile(join(f.directory,'phase-result.json')));
 assert.deepEqual(result.binding,f.c);assert.equal(result.acceptance,'not_evaluated');assert.deepEqual(result.outputs.map(x=>x.name),['intent','result']);
 assert.equal(final.sha256,hash(await readFile(join(f.directory,'phase-result.json'))));
 assert.ok(f.events.indexOf('get:phases/pilot-prepare/phase-intent.json')<f.events.indexOf('put:phases/pilot-prepare/intent.json'));
 assert.ok(f.events.lastIndexOf('get:phases/pilot-prepare/result.json')<f.events.indexOf('put:phases/pilot-prepare/phase-result.json'));
});
test('raw record and JSON >512KiB use independent record kind, exact digest slot receipt and local bytes',async t=>{
 const f=await fixture(t),w=await f.make();await w.begin();
 const value={text:'x'.repeat(512*1024)};await w.writeJSON('intent',value);await w.writeJSON('result',{ok:true});await w.finish();
 const bytes=Buffer.from(JSON.stringify(value,null,2)+'\n');
 assert.deepEqual([...f.assets.values()],[bytes]);assert.equal(JSON.parse(await readFile(join(f.directory,'slot-intent.json'))).storage,'record');
 const g=await fixture(t,'capture-queue-facts'),z=await g.make();await z.begin();const data=Buffer.alloc(600000,42);await z.writeRaw('facts',data);await z.finish();
 assert.deepEqual(await readFile(join(g.directory,'facts.bin')),data);assert.ok(g.events.includes('asset-put:record'));
});
test('raw telemetry always uses telemetry storage and is never JSON/record',async t=>{
 const f=await fixture(t,'capture-fetch_cold_auth'),w=await f.make();await w.begin();const bytes=Buffer.from('invented raw bytes');
 await w.writeRaw('raw',bytes);await w.writeJSON('scenario-result',{fictional:true});await w.finish();assert.ok(f.events.includes('asset-put:telemetry'));assert.deepEqual(await readFile(join(f.directory,'raw.bin')),bytes);
});
test('prior phase intent or result prevents every new private write, across a new writer',async t=>{
 for(const name of ['phase-intent.json','phase-result.json','slot-result.json']){
   const f=await fixture(t);f.files.set('phases/pilot-prepare/'+name,Buffer.from('prior'));const w=await f.make();await assert.rejects(w.begin());
   assert.ok(!f.events.some(x=>x.startsWith('put:')));assert.deepEqual(await readdir(f.directory),[]);
 }
});
test('lost remote intent or manifest prevents local copy and any further operation or replay',async t=>{
 const f=await fixture(t);f.lost='phases/pilot-prepare/phase-intent.json';const w=await f.make();await assert.rejects(w.begin());assert.deepEqual(await readdir(f.directory),[]);await assert.rejects(w.begin());await assert.rejects((await f.make()).begin());
 const g=await fixture(t),v=await g.make();await v.begin();g.lost='phases/pilot-prepare/slot-intent.json';await assert.rejects(v.writeJSON('intent',{ok:true}));assert.deepEqual(await readdir(g.directory),['phase-intent.json']);await assert.rejects(v.writeJSON('result',{ok:true}));await assert.rejects((await g.make()).begin());
});
test('wrong context, prior receipt, controller, slot order/class, incomplete result fail closed',async t=>{
 const f=await fixture(t);f.actual={...f.c,predecessorReceiptDigest:'0'.repeat(64)};await assert.rejects((await f.make()).begin(),{code:'phase_evidence_context_changed'});assert.ok(!f.events.some(x=>x.startsWith('put:')));
 await assert.rejects(f.make({context:{...f.c,controller:{...f.c.controller,runAttempt:'2'}}}));
 const g=await fixture(t),v=await g.make();await v.begin();await assert.rejects(v.writeJSON('result',{ok:true}),{code:'phase_evidence_slot_order'});await assert.rejects(v.finish());
 const h=await fixture(t,'capture-fetch_cold_auth'),x=await h.make();await x.begin();await assert.rejects(x.writeJSON('raw',{ok:true}),{code:'phase_evidence_slot_kind'});
 const j=await fixture(t),z=await j.make();await z.begin();await z.writeJSON('intent',{ok:true});await assert.rejects(z.finish(),{code:'phase_evidence_incomplete'});
});
test('caps, malformed receipt, and changed retained content block completion',async t=>{
 const f=await fixture(t,'capture-queue-facts'),w=await f.make();await w.begin();await assert.rejects(w.writeRaw('facts',Buffer.alloc(8*1024**2+1)),{code:'phase_evidence_size'});assert.equal(f.assets.size,0);
 const g=await fixture(t,'capture-fetch_cold_auth'),v=await g.make();await v.begin();await assert.rejects(v.writeRaw('raw',Buffer.alloc(32*1024**2+1)),{code:'phase_evidence_size'});assert.equal(g.assets.size,0);
 const h=await fixture(t),z=await h.make();await z.begin();h.forge='phases/pilot-prepare/intent.json';await assert.rejects(z.writeJSON('intent',{ok:true}),{code:'phase_evidence_receipt_mismatch'});assert.deepEqual(await readdir(h.directory),['phase-intent.json']);
 const j=await fixture(t),a=await j.make();await a.begin();await a.writeJSON('intent',{ok:true});await a.writeJSON('result',{ok:true});j.files.set('phases/pilot-prepare/result.json',Buffer.from('changed'));await assert.rejects(a.finish(),{code:'phase_evidence_readback_failed'});
});

test('versionId or exact original record/custody digest drift refuses before any slot or local output',async t=>{
 for(const changed of ['versionId','recordDigest','custodyResultDigest']){
   const f=await fixture(t),w=await f.make();await w.begin();
   f.actual=structuredClone(f.c);
   if(changed==='custodyResultDigest')f.actual[changed]='0'.repeat(64);
   else f.actual.original[changed]=changed==='versionId'?'replacement-version-id':'0'.repeat(64);
   await assert.rejects(w.writeJSON('intent',{ok:true}),{code:'phase_evidence_context_changed'});
   assert.deepEqual(await readdir(f.directory),['phase-intent.json']);assert.equal(f.files.size,1);
 }
});
test('raw Contents conflict after begin blocks even digest-addressed asset storage',async t=>{
 const f=await fixture(t,'capture-queue-facts'),w=await f.make();await w.begin();
 f.files.set('phases/capture-queue-facts/facts.bin',Buffer.from('unexpected'));
 await assert.rejects(w.writeRaw('facts',Buffer.alloc(600000,42)));assert.equal(f.assets.size,0);
 assert.deepEqual(await readdir(f.directory),['phase-intent.json']);
});
test('raw data changed after manifest creation stops before local output for small and large slots',async t=>{
 for(const large of [false,true]){
   const f=await fixture(t),w=await f.make();await w.begin();
   f.afterPut=n=>{if(n.endsWith('/slot-intent.json')){
     if(large){const [key]=f.assets.keys();f.assets.set(key,Buffer.from('altered'));}
     else f.files.set('phases/pilot-prepare/intent.json',Buffer.from('altered'));
   }};
   await assert.rejects(w.writeJSON('intent',{text:large?'x'.repeat(600000):'small'}),{code:'phase_evidence_readback_failed'});
   assert.deepEqual(await readdir(f.directory),['phase-intent.json']);
 }
});
test('restore success requires ordered append-only preparing/prepared/deployed/passed and result slots',async t=>{
 const f=await fixture(t,'pilot-restore'),w=await f.make();await w.begin();await w.writeJSON('intent',{state:'intent'});
 await assert.rejects(w.writeJSON('result',{state:'restored'}),{code:'phase_evidence_slot_order'});
 const g=await fixture(t,'pilot-restore'),v=await g.make();await v.begin();await v.writeJSON('intent',{state:'intent'});
 for(const state of ['preparing','prepared','deployed','passed'])await v.writeJSON('deployment-'+state,{state});
 await v.writeJSON('result',{state:'restored'});await v.finish();
 assert.deepEqual(JSON.parse(await readFile(join(g.directory,'phase-result.json'))).outputs.map(x=>x.name),['intent','deployment-preparing','deployment-prepared','deployment-deployed','deployment-passed','result']);
});
test('restore failed diagnostic is terminal, cannot finalize nor be replayed',async t=>{
 const f=await fixture(t,'oversized-restore'),w=await f.make();await w.begin();await w.writeJSON('intent',{state:'intent'});
 await w.writeJSON('deployment-preparing',{state:'preparing'});await w.writeJSON('deployment-failed',{state:'failed'});
 assert.equal(JSON.parse(await readFile(join(f.directory,'deployment-failed.json'))).state,'failed');
 await assert.rejects(w.finish());await assert.rejects(w.writeJSON('deployment-prepared',{state:'prepared'}));
 await assert.rejects((await f.make()).begin());assert.ok(!f.files.has('phases/oversized-restore/phase-result.json'));
});

test('explicit JSON injection requires genuine open exact-phase writer and rooted fixed slots; local fallback remains unchanged',async t=>{
 const f=await fixture(t),w=await f.make();
 assert.throws(()=>phaseJSONWriter({writer:w,phase:'pilot-prepare',outputDir:f.directory}),{code:'phase_evidence_writer_binding_invalid'});
 await w.begin();
 for(const patch of [{writer:{...w}},{phase:'oversized-prepare'},{outputDir:join(f.directory,'other')}])
   assert.throws(()=>phaseJSONWriter({writer:w,phase:'pilot-prepare',outputDir:f.directory,...patch}),{code:'phase_evidence_writer_binding_invalid'});
 const write=phaseJSONWriter({writer:w,phase:'pilot-prepare',outputDir:f.directory});
 await assert.rejects(write(join(f.directory,'bad.json'),{ok:true}),{code:'phase_evidence_slot_kind'});
 await assert.rejects(write(f.directory+'/../intent.json',{ok:true}),{code:'phase_evidence_writer_binding_invalid'});
 assert.equal(f.files.size,1);
 await write(join(f.directory,'intent.json'),{state:'intent'});await write(join(f.directory,'result.json'),{state:'prepared'});await w.finish();
 assert.deepEqual(JSON.parse(await readFile(join(f.directory,'result.json'))),{state:'prepared'});
 const g=await fixture(t);const local=phaseJSONWriter({phase:'unused',outputDir:g.directory});await local(join(g.directory,'local.json'),{local:true});
 assert.equal(g.files.size,0);assert.equal((await readFile(join(g.directory,'local.json'))).toString(),'{\n  "local": true\n}\n');
});

test('post-pilot pause has its own fixed durable slots, separate from initial native pause',async t=>{
 const f=await fixture(t,'pilot-queue-pause'),w=await f.make();await w.begin();
 const write=phaseJSONWriter({writer:w,phase:'pilot-queue-pause',outputDir:f.directory});
 await write(join(f.directory,'intent.json'),{beforePaused:false,requestedPaused:true});
 await write(join(f.directory,'result.json'),{currentPaused:true});await w.finish();
 assert.ok(f.files.has('phases/pilot-queue-pause/phase-result.json'));
});
async function captureRoot(t){
 const root=await mkdtemp(join(tmpdir(),'fictional-capture-output-'));t.after(()=>rm(root,{recursive:true,force:true}));
 await mkdir(join(root,'proofs'),{mode:0o700});return root;
}
test('capture aliases preserve exact raw and pretty JSON bytes only after durable readback',async t=>{
 const output=await captureRoot(t),phase='capture-queue_near_limit',f=await fixture(t,phase,output),w=await f.make();await w.begin();
 const write=phaseCaptureOutput({writer:w,phase,outputDir:output});
 const diagnostic={eligibleForGate:false,synthetic:true};
 await write('diagnostic',diagnostic);
 assert.equal((await readFile(join(output,'diagnostics','queue_near_limit.json'))).toString(),JSON.stringify(diagnostic,null,2)+'\n');
 const bytes=Buffer.from('fictional raw exact\n'),path=join(output,'proofs',hash(bytes)+'.json');
 f.afterPut=name=>{if(name.endsWith('/slot-raw.json'))assert.equal(existsSync(path),false);};
 await write('raw',bytes);assert.deepEqual(await readFile(path),bytes);assert.deepEqual(await readFile(join(f.directory,'raw.bin')),bytes);
 assert.equal((await stat(path)).mode&0o777,0o600);await w.writeJSON('scenario-result',{fictional:true});await w.finish();
 const facts=await fixture(t,'capture-queue-facts',output),fw=await facts.make();await fw.begin();
 const json=Buffer.from('{"fictional":true}\n');
 await phaseCaptureOutput({writer:fw,phase:'capture-queue-facts',outputDir:output})('facts',json);
 assert.deepEqual(await readFile(join(output,'facts.json')),json);await fw.finish();
 const scheduled=await fixture(t,'capture-scheduled_dispatch_25',output),sched=await scheduled.make();await sched.begin();
 const swrite=phaseCaptureOutput({writer:sched,phase:'capture-scheduled_dispatch_25',outputDir:output});
 await swrite('raw',Buffer.from('fictional scheduled raw'));const workload={fixture:true},workloadBytes=Buffer.from(JSON.stringify(workload,null,2)+'\n');
 await swrite('workload',workload);assert.deepEqual(await readFile(join(output,'proofs',hash(workloadBytes)+'.json')),workloadBytes);await sched.writeJSON('scenario-result',{fictional:true});await sched.finish();
 const summary=await fixture(t,'capture-summary',output),sw=await summary.make();await sw.begin();
 await phaseCaptureOutput({writer:sw,phase:'capture-summary',outputDir:output})('summary',{fictional:true});
 assert.equal((await readFile(join(output,'telemetry.json'))).toString(),'{\n  "fictional": true\n}\n');await sw.finish();
});
test('capture aliases reject fabricated/wrong-phase/root writer and ambiguous durable raw result, no copy',async t=>{
 const output=await captureRoot(t),phase='capture-queue_near_limit',f=await fixture(t,phase,output),w=await f.make();await w.begin();
 for(const p of [{writer:{...w},phase,outputDir:output},{writer:w,phase:'capture-summary',outputDir:output},{writer:w,phase,outputDir:join(output,'other')}])
  assert.throws(()=>phaseCaptureOutput(p),{code:'phase_evidence_writer_binding_invalid'});
 const write=phaseCaptureOutput({writer:w,phase,outputDir:output}),bytes=Buffer.from('fictional');
 f.lost='phases/'+phase+'/slot-raw.json';
 await assert.rejects(write('raw',bytes));assert.deepEqual(await readdir(join(output,'proofs')),[]);
 await assert.rejects(write('raw',bytes));
});
test('scenario result is mandatory and a raw-only capture cannot finalize',async t=>{
 const f=await fixture(t,'capture-queue_near_limit'),w=await f.make();await w.begin();await w.writeRaw('raw',Buffer.from('fictional'));
 await assert.rejects(w.finish(),{code:'phase_evidence_incomplete'});assert.ok(!f.files.has('phases/capture-queue_near_limit/phase-result.json'));
});
test('one-scenario capture rejects forged prefix before query even with an open genuine writer',async t=>{
 const {captureProtectedScenario}=await import('../../scripts/gates/protected-capture.mjs'),output=await captureRoot(t),now=Date.now();
 for(const id of ['queue_over_limit','queue_near_limit']){
  const f=await fixture(t,'capture-'+id,output),writer=await f.make();await writer.begin();let queries=0;
  await assert.rejects(captureProtectedScenario({prefix:{next:'capture-'+id},scenario:{id,workerName:'tallyman-staging',versionId:'fictional-version',from:now-60000,to:now-1000,expectedInvocations:100},writer,outputDir:output,now:()=>now,fetcher:async()=>{queries++;}}),{code:'phase_sequence_unverified'});
  assert.equal(queries,0);
 }
});

test('changed private alias directory after durable write never receives bytes or permits replay',async t=>{
 for(const change of ['symlink','replacement','mode']){
   const output=await captureRoot(t),phase='capture-queue_near_limit',f=await fixture(t,phase,output),w=await f.make();await w.begin();
   const write=phaseCaptureOutput({writer:w,phase,outputDir:output}),bytes=Buffer.from('fictional private');
   const proofs=join(output,'proofs'),moved=join(output,'moved-proofs');
   f.afterPut=name=>{if(name.endsWith('/slot-raw.json')){
     if(change==='mode')chmodSync(proofs,0o755);
     else{renameSync(proofs,moved);if(change==='symlink')symlinkSync(moved,proofs);else mkdirSync(proofs,{mode:0o700});}
   }};
   await assert.rejects(write('raw',bytes),{code:'phase_evidence_private_root'});
   assert.equal(existsSync(join(proofs,hash(bytes)+'.json')),false);
   assert.equal(existsSync(join(moved,hash(bytes)+'.json')),false);
   assert.ok(f.files.has('phases/'+phase+'/slot-raw.json'));assert.deepEqual(await readFile(join(f.directory,'raw.bin')),bytes);
   await assert.rejects(write('raw',bytes));await assert.rejects(w.finish());
 }
});

test('own phase files refuse root replacement, symlink or mode change during remote intent/slot/result readback',async t=>{
 for(const timing of ['phase-intent','slot-intent','phase-result'])for(const change of ['replacement','symlink','mode']){
  const f=await fixture(t),w=await f.make(),moved=f.directory+'-moved';
  t.after(()=>rm(moved,{recursive:true,force:true}));
  if(timing!=='phase-intent'){await w.begin();if(timing==='phase-result'){await w.writeJSON('intent',{fictional:true});await w.writeJSON('result',{fictional:true});}}
  const before=await readdir(f.directory);let didChange=false;
  f.afterPut=name=>{if(name.endsWith('/'+timing+'.json')){didChange=true;
   if(change==='mode')chmodSync(f.directory,0o755);else{renameSync(f.directory,moved);if(change==='replacement')mkdirSync(f.directory,{mode:0o700});else symlinkSync(moved,f.directory);}
  }};
  const operation=timing==='phase-intent'?()=>w.begin():timing==='slot-intent'?()=>w.writeJSON('intent',{fictional:true}):()=>w.finish();
  await assert.rejects(operation,{code:'phase_evidence_private_root'});assert.ok(didChange);
  if(change==='mode')assert.deepEqual(await readdir(f.directory),before);
  else{assert.deepEqual(await readdir(moved),before);if(change==='replacement')assert.deepEqual(await readdir(f.directory),[]);}
  await assert.rejects(w.finish());await assert.rejects(w.begin());
 }
});
