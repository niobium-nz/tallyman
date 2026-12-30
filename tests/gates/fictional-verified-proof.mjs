// Shared synthetic admission fixture. Calls the genuine verifier with exact
// fictional GitHub metadata and retained bytes; never contacts either service.
import assert from 'node:assert/strict';
import {verifyPinnedSmallProof, SMALL_PROOF_BLOB_SHA,SMALL_PROOF_SHA256,SMALL_PROOF_SIZE} from '../../scripts/gates/small-evidence-pin.mjs';

export async function fictionalVerifiedProof({repositoryId,ownerId,sourceCommit}) {
  const github='https://api.github.com/repos/niobium-nz/tallyman', evidence=github+'.evidence';
  const pin={schemaVersion:1,repositoryId,ownerId,runId:'777',runAttempt:1,headSha:'e'.repeat(40),
    creationCommit:'f'.repeat(40),blobSha:SMALL_PROOF_BLOB_SHA,sha256:SMALL_PROOF_SHA256,size:SMALL_PROOF_SIZE};
  const bytes=Buffer.from('{"schemaVersion":1,"fictional":true,"proof":"storage-only"}\n');
  const path='gate-evidence/v1/proof-777/fictional-storage-proof.json', timestamp='2026-12-30T00:00:00Z';
  const blobs={
    '.github/workflows/evidence-proof.yml':'42311aa68a8ee96947f61931325b4ce8ed0b94f1',
    'scripts/gates/evidence-proof.mjs':'b283fac236d2b291996cc7df2605648d69b06fa2',
    'scripts/gates/private-files.mjs':'f412b4552488a90b6f307d1a87b716bfac97e74c',
    'scripts/release/common.mjs':'981182fa0490bd03eb6b7c900af9e6b8ed186fe4',
    'scripts/gates/evidence-store.mjs':'704d7d28587cc0e8cc1536c4d5160a25319caef6',
    'scripts/release/protection.mjs':'a80e5e449a9bdf6104f15dee3fce962e095d27b2',
  };
  const workflow={id:31,path:'.github/workflows/evidence-proof.yml',name:'Private evidence storage proof',state:'active'};
  const run={id:777,workflow_id:31,path:workflow.path,event:'workflow_dispatch',status:'completed',conclusion:'success',
    head_branch:'main',run_attempt:1,repository:{full_name:'niobium-nz/tallyman'},head_repository:{full_name:'niobium-nz/tallyman'},
    head_sha:pin.headSha,updated_at:timestamp};
  const fetcher=async(url,opts)=>{
    assert.equal(opts.redirect,'error');assert.ok(!opts.method||opts.method==='GET');
    if(url===evidence||url.startsWith(evidence+'/')){
      assert.equal(opts.headers.Authorization,'Bearer fictional-evidence');
      if(url===evidence)return Response.json({id:repositoryId,name:'tallyman.evidence',full_name:'niobium-nz/tallyman.evidence',
        owner:{login:'niobium-nz',type:'User',id:ownerId},private:true,visibility:'private',fork:false,archived:false,disabled:false,default_branch:'main'});
      assert.ok([evidence+'/contents/'+path+'?ref='+pin.creationCommit,evidence+'/contents/'+path+'?ref=main'].includes(url));
      return Response.json({type:'file',path,name:path.split('/').at(-1),size:bytes.length,sha:pin.blobSha,encoding:'base64',content:bytes.toString('base64')});
    }
    assert.equal(opts.headers.Authorization,'Bearer fictional-github');assert.ok(url.startsWith(github+'/'));
    if(url.endsWith('/branches/main'))return Response.json({name:'main',commit:{sha:sourceCommit}});
    if(url.endsWith('/actions/workflows/evidence-proof.yml'))return Response.json(workflow);
    if(url.endsWith('/actions/runs/777'))return Response.json(run);
    if(url.endsWith('/actions/runs/777/attempts/1/jobs?per_page=100'))return Response.json({total_count:1,jobs:[{id:7,name:'evidence-proof',
      run_id:777,run_attempt:1,head_sha:pin.headSha,head_branch:'main',status:'completed',conclusion:'success',completed_at:timestamp,
      steps:[{name:'Prove private evidence write and readback',status:'completed',conclusion:'success'}]}]});
    const [file,ref]=url.split('/contents/')[1].split('?ref=');
    assert.equal(ref,pin.headSha);assert.ok(blobs[file]);
    return Response.json({type:'file',path:file,sha:blobs[file]});
  };
  return verifyPinnedSmallProof({pin:JSON.stringify(pin),ghToken:'fictional-github',evidenceToken:'fictional-evidence',
    fetcher,now:Date.parse(timestamp)+60000,sourceCommit});
}
