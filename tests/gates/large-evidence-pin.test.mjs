import {test} from 'node:test';
import assert from 'node:assert/strict';
import {verifyPinnedLargeProof,isVerifiedLargeProof,LARGE_PROOF_SIZE,LARGE_PROOF_SHA256} from '../../scripts/gates/large-evidence-pin.mjs';
import {fictionalVerifiedProof} from './fictional-verified-proof.mjs';
const pub='https://api.github.com/repos/niobium-nz/tallyman', priv=pub+'.evidence', up='https://uploads.github.com/repos/niobium-nz/tallyman.evidence';
const cdn='https://release-assets.githubusercontent.com/fictional?sig=fictional';
const headSha='a'.repeat(40),sourceCommit='b'.repeat(40),targetCommit='c'.repeat(40);
const time='2026-12-30T00:00:00Z',now=Date.parse(time)+60000,repositoryId=123,ownerId=456;
const pin={schemaVersion:1,repositoryId,ownerId,runId:'89',runAttempt:1,headSha,releaseId:51,
  tag:'tallyman-evidence-v1-proof-89',targetCommit,assetId:91,name:'fictional-storage-proof.bin',size:LARGE_PROOF_SIZE,sha256:LARGE_PROOF_SHA256};
const blobs={
  '.github/workflows/evidence-assets-proof.yml':'5fc799665829947665f066817d09603a50522db2',
  'scripts/gates/evidence-assets-proof.mjs':'2640e33cb1ca9031102fc0ab741404af2cb13721',
  'scripts/gates/evidence-assets.mjs':'46c6d755fdceff2076655354a6837fed7a24641a',
  'scripts/gates/small-evidence-pin.mjs':'73de627677ae1f33d9e4bc2ef358cd3357e3823b',
  'scripts/gates/evidence-store.mjs':'26466eec66fc68e4f22e0352d104a4a9520a4ffc',
  'scripts/gates/private-files.mjs':'f412b4552488a90b6f307d1a87b716bfac97e74c',
  'scripts/release/common.mjs':'981182fa0490bd03eb6b7c900af9e6b8ed186fe4',
  'scripts/release/protection.mjs':'c0a64c3c14a5bbef597ca1802d2e7c7da11f2165'
};
async function fixture(){
  const smallProof=await fictionalVerifiedProof({repositoryId,ownerId,sourceCommit});
  const owner={id:ownerId,login:'niobium-nz',type:'User'};
  const repo={id:repositoryId,name:'tallyman.evidence',full_name:'niobium-nz/tallyman.evidence',owner,private:true,visibility:'private',default_branch:'main',fork:false,archived:false,disabled:false};
  const workflow={id:55,name:'Private large evidence storage proof',path:'.github/workflows/evidence-assets-proof.yml',state:'active'};
  const run={id:89,workflow_id:55,path:workflow.path,event:'workflow_dispatch',status:'completed',conclusion:'success',head_branch:'main',run_attempt:1,head_sha:headSha,updated_at:time,repository:{full_name:'niobium-nz/tallyman'},head_repository:{full_name:'niobium-nz/tallyman'}};
  const job={id:58,name:'evidence-assets-proof',run_id:89,run_attempt:1,head_sha:headSha,head_branch:'main',status:'completed',conclusion:'success',completed_at:time,steps:[{name:'Prove private large evidence write and readback',status:'completed',conclusion:'success'}]};
  const release={id:51,tag_name:pin.tag,name:pin.tag,body:'Private Tallyman staging evidence; draft, never publish.',target_commitish:targetCommit,draft:true,prerelease:false,published_at:null,immutable:false,author:owner,url:priv+'/releases/51',upload_url:up+'/releases/51/assets{?name,label}'};
  const asset={id:91,name:pin.name,state:'uploaded',content_type:'application/octet-stream',size:pin.size,digest:'sha256:'+pin.sha256,url:priv+'/releases/assets/91',uploader:owner};
  const bytes=Buffer.alloc(pin.size);for(let i=0;i<bytes.length;i++)bytes[i]=i%251;
  const calls=[];
  const f={smallProof,repo,run,job,release,asset,bytes,calls,main:sourceCommit,blobs:{...blobs},location:cdn};
  const fetcher=async(url,opts)=>{
    calls.push(url);assert.equal(opts.method??'GET','GET');assert.equal(opts.body,undefined);
    const override=f.override?.(url,opts);if(override!==undefined)return override;
    if(url===cdn){assert.deepEqual(opts.headers,{Accept:'application/octet-stream'});assert.equal(opts.redirect,'error');return new Response(f.bytes,{headers:{'content-type':'application/octet-stream'}});}
    if(url===priv||url.startsWith(priv+'/')){
      assert.equal(opts.headers.Authorization,'Bearer fictional-evidence');
      if(url===priv)return Response.json(repo);
      if(url===priv+'/releases/51')return Response.json(release);
      if(url===priv+'/releases/51/assets?per_page=100')return Response.json([asset]);
      if(url===priv+'/releases/assets/91')return opts.headers.Accept==='application/octet-stream'?new Response(null,{status:302,headers:{Location:f.location}}):Response.json(asset);
      assert.fail('unexpected private request');
    }
    assert.equal(opts.headers.Authorization,'Bearer fictional-github');assert.equal(opts.redirect,'error');
    if(url===pub+'/branches/main')return Response.json({name:'main',commit:{sha:f.main}});
    if(url===pub+'/actions/workflows/evidence-assets-proof.yml')return Response.json(workflow);
    if(url===pub+'/actions/runs/89')return Response.json(run);
    if(url===pub+'/actions/runs/89/attempts/1/jobs?per_page=100')return Response.json({total_count:1,jobs:[job]});
    const [path,ref]=url.split('/contents/')[1].split('?ref=');assert.ok([headSha,sourceCommit].includes(ref));return Response.json({type:'file',path,sha:(ref===sourceCommit?f.currentBlobs?.[path]:f.historicalBlobs?.[path])??f.blobs[path]});
  };
  f.verify=(patch={})=>verifyPinnedLargeProof({pin:JSON.stringify(pin),smallProof,ghToken:'fictional-github',evidenceToken:'fictional-evidence',fetcher,now,sourceCommit,...patch});
  return f;
}
test('exact retained deterministic large proof, genuine small proof, current source, private read only',async()=>{
  const f=await fixture(),r=await f.verify();assert.ok(isVerifiedLargeProof(r)&&Object.isFrozen(r));assert.equal(r.assetId,91);assert.equal(r.sourceCommit,sourceCommit);assert.equal(f.calls.at(-1),pub+'/branches/main');assert.equal(f.calls.filter(x=>x===cdn).length,1);
});
test('pins and fabricated small proof reject before reads',async()=>{
  const f=await fixture();
  for(const patch of [{runAttempt:2},{runId:'089'},{name:'other.bin'},{tag:'other'},{sha256:'0'.repeat(64)},{size:1},{assetId:0},{releaseId:0},{repositoryId:999},{ownerId:999}]){
    await assert.rejects(f.verify({pin:JSON.stringify({...pin,...patch})}));
  }
  await assert.rejects(f.verify({pin:JSON.stringify(pin,null,2)}));
  await assert.rejects(f.verify({pin:JSON.stringify(pin).replace('"schemaVersion":1','"schemaVersion":1,"schemaVersion":1')}));
  await assert.rejects(f.verify({smallProof:{...f.smallProof}}));await assert.rejects(f.verify({sourceCommit:headSha}));
  assert.equal(f.calls.length,0);
});
for(const [name,change] of [
  ['wrong run',f=>f.run.id=90],['second attempt',f=>f.run.run_attempt=2],['wrong event',f=>f.run.event='push'],
  ['skipped step',f=>f.job.steps[0].conclusion='skipped'],['wrong job',f=>f.job.name='other'],['stale',f=>f.run.updated_at='2026-12-01T00:00:00Z'],
  ['future',f=>f.job.completed_at='2026-12-31T00:00:00Z'],['wrong source',f=>f.run.head_sha='d'.repeat(40)],
  ['unreviewed source',f=>f.blobs['scripts/release/protection.mjs']='d'.repeat(40)],['wrong main',f=>f.main=headSha],
  ['changed private identity',f=>f.repo.id=999],['published release',f=>f.release.draft=false],['wrong asset ID',f=>f.asset.id=92],
  ['wrong asset name',f=>f.asset.name='wrong.bin'],['wrong asset digest',f=>f.asset.digest='sha256:'+'0'.repeat(64)],
  ['changed raw bytes',f=>f.bytes[0]=1],['unsafe redirect',f=>f.location='https://other.invalid/a?sig=fictional'],
  ['drifting main',f=>{let count=0;f.override=url=>url===pub+'/branches/main'&&++count===2?Response.json({name:'main',commit:{sha:headSha}}):undefined;}],
]){
  test(name+' refuses',async()=>{const f=await fixture();change(f);await assert.rejects(f.verify());});
}

const successor='772e2f27d46682922a634bbad8d5bc940acc704a';
test('explicit reviewed current record adapter successor preserves exact historical proof',async()=>{
  const f=await fixture();f.currentBlobs={'scripts/gates/evidence-assets.mjs':successor};
  assert.ok(isVerifiedLargeProof(await f.verify()));
});
test('no arbitrary current adapter or historical-successor fallback',async()=>{
  const f=await fixture();f.currentBlobs={'scripts/gates/evidence-assets.mjs':'e'.repeat(40)};
  await assert.rejects(f.verify());
  const g=await fixture();g.historicalBlobs={'scripts/gates/evidence-assets.mjs':successor};g.currentBlobs=g.historicalBlobs;
  await assert.rejects(g.verify());
  const h=await fixture();h.currentBlobs={'scripts/gates/evidence-store.mjs':successor};await assert.rejects(h.verify());
});
