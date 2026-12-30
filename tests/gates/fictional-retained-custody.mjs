import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,readFile,rm,cp,readdir} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {createHash} from 'node:crypto';
import {fixture,manifest} from '../release/helpers.mjs';
import {sealArtifact} from '../../scripts/release/artifact.mjs';
import {verifyOriginalArtifactCustody} from '../../scripts/gates/original-artifact-custody.mjs';

const exec=promisify(execFile);
const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
const zipScript=`
import io, os, sys, zipfile
root, out, variant = sys.argv[1:]
class NonSeekable(io.BytesIO):
    def seek(self,*args): raise OSError('fictional stream')
sink=NonSeekable() if variant in ('descriptor','descriptor_corrupt') else out
with zipfile.ZipFile(sink,'w',compression=zipfile.ZIP_DEFLATED) as z:
    for base, dirs, files in os.walk(root):
        dirs.sort()
        for f in sorted(files):
            p=os.path.join(base,f)
            z.write(p,os.path.relpath(p,root))
    if variant in ('directory','dir_crc','dir_local_flag','dir_local_method'):
        z.writestr('build/workers/default/assets/',b'')
    if variant=='traversal': z.writestr('../escape','fictional')
    if variant=='absolute': z.writestr('/tmp/escape-fiction','fictional')
    if variant=='backslash': z.writestr('build\\\\other','fictional')
    if variant=='duplicate': z.writestr('release.json','fictional')
    if variant=='case_collision': z.writestr('build/CONFIG.json','fictional')
    if variant=='prefix_collision': z.writestr('build/config.json/child','fictional')
    if variant=='unsafe_root': z.writestr('unexpected.json','fictional')
    if variant=='symlink':
        i=zipfile.ZipInfo('build/workers/default/assets/link');i.create_system=3;i.external_attr=0o120777<<16;z.writestr(i,'fiction-target')
    if variant=='oversize': z.writestr('build/workers/default/assets/too-large',b'x'*(20*1024*1024+1))
    if variant=='depth': z.writestr('build/workers/default/assets/'+ '/'.join(['x']*20),'fictional')
    if variant=='entry_count':
        for n in range(4000): z.writestr('build/workers/default/assets/f'+str(n),'')
    if variant=='unsupported':
        i=zipfile.ZipInfo('build/workers/default/assets/special');i.compress_type=zipfile.ZIP_BZIP2;z.writestr(i,'fictional')
if not isinstance(sink,str):
    with open(out,'wb') as f: f.write(sink.getvalue())
if variant in ('descriptor_corrupt','crc_corrupt','encrypted','central_disk','dir_crc','dir_local_flag','dir_local_method','local_flag','local_method','local_size'):
    import struct
    with zipfile.ZipFile(out) as z:
        entries=z.infolist(); index=len(entries)-1 if variant.startswith('dir_') else 0
        offset=entries[index].header_offset; compressed=entries[index].compress_size
        central=z.start_dir
    with open(out,'rb') as f:
        f.seek(central)
        for _ in range(index):
            header=f.read(46); lengths=struct.unpack_from('<HHH',header,28);f.seek(sum(lengths),1)
            central=f.tell()
    with open(out,'r+b') as f:
        f.seek(offset); header=f.read(30)
        name_length, extra_length=struct.unpack_from('<HH',header,26)
        if variant=='descriptor_corrupt':
            f.seek(offset+30+name_length+extra_length+compressed+4);f.write(struct.pack('<I',0))
        elif variant=='crc_corrupt':
            f.seek(offset+30+name_length+extra_length); byte=f.read(1);f.seek(-1,1);f.write(bytes([byte[0]^0xff]))
        elif variant=='central_disk':
            f.seek(central+34);f.write(struct.pack('<H',1))
        elif variant=='dir_crc':
            f.seek(central+16);f.write(struct.pack('<I',1))
            f.seek(offset+14);f.write(struct.pack('<I',1))
        elif variant in ('local_method','dir_local_method'):
            f.seek(offset+8);f.write(struct.pack('<H',0))
        elif variant in ('local_flag','dir_local_flag'):
            f.seek(offset+6);flags=struct.unpack('<H',f.read(2))[0];f.seek(offset+6);f.write(struct.pack('<H',flags^0x800))
        elif variant=='local_size':
            f.seek(offset+22);f.write(struct.pack('<I',1))
        else:
            f.seek(offset+6);flags=struct.unpack('<H',f.read(2))[0];f.seek(offset+6);f.write(struct.pack('<H',flags|1))
            f.seek(0);data=f.read();central=data.index(b'PK\\x01\\x02')
            f.seek(central+8);flags=struct.unpack('<H',f.read(2))[0];f.seek(central+8);f.write(struct.pack('<H',flags|1))
`;

async function setup(t,runAttempt='1',canonicalInventory=false) {
  const f=await fixture(t), root=await mkdtemp(join(tmpdir(),'tallyman-original-custody-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const sourceRoot=join(root,'source'), privateRoot=join(root,'private');
  await mkdir(sourceRoot,{mode:0o700});await mkdir(privateRoot,{mode:0o700});
  await mkdir(join(sourceRoot,'infra/environments'),{recursive:true});
  await cp(f.migrationsDir,join(sourceRoot,'migrations'),{recursive:true});
  await cp(f.lockfile,join(sourceRoot,'package-lock.json'));
  for(const env of ['staging','production']){const m=manifest(env);if(canonicalInventory){m.database.id=env==='staging'?target.databaseId:'33333333-3333-3333-3333-333333333333';m.queue.id=env==='staging'?target.queueId:'4'.repeat(32);}await writeFile(join(sourceRoot,'infra/environments',env+'.json'),JSON.stringify(m));}
  await exec('git',['init','-q',sourceRoot]);
  await exec('git',['-C',sourceRoot,'add','.']);
  await exec('git',['-C',sourceRoot,'-c','user.name=Fictional','-c','user.email=fictional@example.invalid','commit','-qm','fixture']);
  const commit=(await exec('git',['-C',sourceRoot,'rev-parse','HEAD'])).stdout.trim();
  const context={commit,runId:'101',runAttempt,repositoryId:17};
  const artifact=join(root,'original-sealed-fixture');
  const release=await sealArtifact({sourceDir:f.sourceDir,artifactDir:artifact,migrationsDir:join(sourceRoot,'migrations'),
    lockfile:join(sourceRoot,'package-lock.json'),context:{commit,runId:context.runId,runAttempt:context.runAttempt}});
  const origins={release:artifact};
  for(const env of ['staging','production']){
    origins[env]=join(root,env+'-origin');await mkdir(origins[env]);
    await writeFile(join(origins[env],'receipt.json'),JSON.stringify({schemaVersion:1,environment:env,commit,runId:context.runId,
      runAttempt:context.runAttempt,artifactDigest:release.artifactDigest,bytesDigest:release.bytesDigest,schemaVersionExpected:release.schemaVersionExpected,
      result:'passed',scansPaused:true,smokeCoverage:'empty'},null,2)+'\n');
  }
  const archives={};
  const make=async(kind,variant='valid')=>{
    const path=join(root,kind+'-'+variant+'.zip');await exec('python3',['-c',zipScript,origins[kind],path,variant]);
    const bytes=await readFile(path);
    archives[kind]={path,metadata:{id:1+['release','staging','production'].indexOf(kind),
      name:`tallyman-${kind}-${commit}-${context.runAttempt}`,expired:false,size_in_bytes:bytes.length,digest:'sha256:'+sha(bytes),
      workflow_run:{id:Number(context.runId),repository_id:17,head_repository_id:17,head_branch:'main',head_sha:commit}}};
  };
  for(const kind of Object.keys(origins))await make(kind);
  return {archives,context,sourceRoot,privateRoot,origins,release,make,verify:()=>verifyOriginalArtifactCustody({archives,context,sourceRoot,privateRoot})};
}

import {verifyPinnedLargeProof,LARGE_PROOF_SIZE,LARGE_PROOF_SHA256} from '../../scripts/gates/large-evidence-pin.mjs';
import {fictionalVerifiedProof} from './fictional-verified-proof.mjs';
import {rehydrateOriginalCustody,isVerifiedRetainedCustody} from '../../scripts/gates/original-custody-rehydrate.mjs';
import {deriveEpochTargetDigest} from '../../scripts/gates/epoch-guard.mjs';
import {evidencePath} from '../../scripts/gates/evidence-store.mjs';
const pub='https://api.github.com/repos/niobium-nz/tallyman', priv=pub+'.evidence', up='https://uploads.github.com/repos/niobium-nz/tallyman.evidence';
const cdn='https://release-assets.githubusercontent.com/fictional?sig=fictional';
const headSha='a'.repeat(40),targetCommit='c'.repeat(40);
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
async function proofFixture(sourceCommit){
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
    const [path,ref]=url.split('/contents/')[1].split('?ref=');assert.ok([headSha,sourceCommit].includes(ref));return Response.json({type:'file',path,sha:f.blobs[path]});
  };
  f.verify=(patch={})=>verifyPinnedLargeProof({pin:JSON.stringify(pin),smallProof,ghToken:'fictional-github',evidenceToken:'fictional-evidence',fetcher,now,sourceCommit,...patch});
  return f;
}
const target={environment:'staging',accountId:'1'.repeat(32),workerName:'tallyman-staging',workerTag:'fictional-tag',ownershipMarker:'tallyman:v1:staging',databaseId:'11111111-1111-1111-1111-111111111111',queueId:'2'.repeat(32)};
const targetDigest=deriveEpochTargetDigest(target), scope='cohort-'+targetDigest.slice(0,32);
const recordDigest='d'.repeat(64);
const main='f'.repeat(40), rootParent='e'.repeat(40);
const encode=x=>Buffer.from(JSON.stringify(x)+'\n');
const blob=b=>createHash('sha1').update('blob '+b.length+'\0').update(b).digest('hex');
export async function retainedFixture(t,runAttempt='1',canonicalInventory=false){
  const s=await setup(t,runAttempt,canonicalInventory), p=await proofFixture(s.context.commit), small=p.smallProof, large=await p.verify();
  const source={commit:s.context.commit,runId:'101',runAttempt,artifactDigest:s.release.artifactDigest,versionId:'fictional-version'};
  const controller={commit:source.commit,runId:'102',runAttempt:'1',repositoryId:17};
  const archives=Object.fromEntries(Object.entries(s.archives).map(([k,v])=>[k,{...v.metadata,expires_at:'2020-01-01T00:00:00Z'}]));
  const identity={repositoryId,ownerId},files=new Map(),names=new Map(),calls=[];
  function put(name,bytes,n){
    const path=evidencePath(scope,'original-custody/'+name),commit=n.repeat(40),parent=({2:'1'.repeat(40),3:'2'.repeat(40),5:'3'.repeat(40)})[n]??rootParent;
    const receipt={path,branch:'main',size:bytes.length,sha256:sha(bytes),blobSha:blob(bytes),...identity,commit};
    files.set(path,{receipt,bytes,parent});names.set(name,path);return receipt;
  }
  const intent={schemaVersion:1,state:'intent',controller,target,targetDigest,source,recordDigest,bytesDigest:s.release.bytesDigest,archives,proofs:{small,large}};
  const intentBytes=encode(intent), intentReceipt=put('intent.json',intentBytes,'1');
  const releaseBytes=await readFile(s.archives.release.path),tag='tallyman-evidence-v1-'+scope;
  const archiveReceipt={...identity,releaseId:94,tag,targetCommit:intentReceipt.commit,assetId:95,name:'sealed-release.bin',size:releaseBytes.length,sha256:sha(releaseBytes)};
  const receiptFiles={staging:put('staging-receipt.bin',await readFile(s.archives.staging.path),'2'),production:put('production-receipt.bin',await readFile(s.archives.production.path),'3')};
  const result={schemaVersion:1,state:'verified',controller,targetDigest,source,intentDigest:sha(intentBytes),intentReceipt,archiveReceipt,receiptFiles,bytesDigest:s.release.bytesDigest};
  put('result.json',encode(result),'5');
  const owner=p.repo.owner;
  const release={...p.release,id:94,tag_name:tag,name:tag,target_commitish:archiveReceipt.targetCommit,url:priv+'/releases/94',upload_url:up+'/releases/94/assets{?name,label}'};
  const asset={...p.asset,id:95,name:archiveReceipt.name,size:archiveReceipt.size,digest:'sha256:'+archiveReceipt.sha256,url:priv+'/releases/assets/95'};
  const workflow={id:80,path:'.github/workflows/original-custody.yml',name:'Protected original archive custody',state:'active'};
  const run={id:102,workflow_id:80,path:workflow.path,event:'workflow_dispatch',head_branch:'main',head_sha:source.commit,run_attempt:1,status:'completed',conclusion:'success',repository:{id:17,full_name:'niobium-nz/tallyman'},head_repository:{id:17,full_name:'niobium-nz/tallyman'}};
  const job={id:81,name:'original-custody',run_id:102,run_attempt:1,head_sha:source.commit,head_branch:'main',status:'completed',conclusion:'success',steps:[{name:'Verify and retain exact original archives in private custody',status:'completed',conclusion:'success'}]};
  const f={s,p,source,controller,files,names,calls,intent,result,put,release,asset,releaseBytes,run,job,workflow,identity,main};
  f.refreshResult=()=>put('result.json',encode(result),'5');
  f.refreshIntent=()=>{result.intentReceipt=put('intent.json',encode(intent),'1');result.intentDigest=sha(encode(intent));f.refreshResult();};
  const ghFetch=async(url,o)=>{
    calls.push(url);assert.equal(o.method,'GET');assert.equal(o.headers.Authorization,'Bearer fictional-github');assert.equal(o.redirect,'error');
    if(url===pub)return Response.json({id:17,full_name:'niobium-nz/tallyman',default_branch:'main'});
    if(url===pub+'/branches/main')return Response.json({name:'main',commit:{sha:source.commit}});
    if(url===pub+'/actions/workflows/original-custody.yml')return Response.json(workflow);
    if(url===pub+'/actions/runs/102')return Response.json(run);
    if(url===pub+'/actions/runs/102/attempts/1/jobs?per_page=100')return Response.json({total_count:1,jobs:[job]});
    assert.fail('unexpected public request '+url);
  };
  const evidenceFetch=async(url,o)=>{
    calls.push(url);assert.equal(o.method??'GET','GET');
    if(url===cdn){assert.deepEqual(o.headers,{Accept:'application/octet-stream'});return new Response(f.releaseBytes,{headers:{'content-type':'application/octet-stream'}});}
    assert.equal(o.headers.Authorization,'Bearer fictional-evidence');
    const override=f.override?.(url,o);if(override!==undefined)return override;
    if(url===priv)return Response.json(p.repo);
    if(url===priv+'/branches/main')return Response.json({name:'main',commit:{sha:f.main}});
    if(url===priv+'/releases/94')return Response.json(release);
    if(url===priv+'/releases/94/assets?per_page=100')return Response.json([asset]);
    if(url===priv+'/releases/assets/95')return o.headers.Accept==='application/octet-stream'?new Response(null,{status:302,headers:{Location:cdn}}):Response.json(asset);
    const u=new URL(url),suffix=u.pathname.slice(new URL(priv).pathname.length);
    if(suffix==='/commits'){const e=files.get(u.searchParams.get('path'));assert.ok(e);return Response.json([{sha:e.receipt.commit}]);}
    if(suffix.startsWith('/commits/')){
      const e=[...files.values()].find(e=>e.receipt.commit===suffix.split('/').at(-1));assert.ok(e);
      return Response.json({sha:e.receipt.commit,parents:[{sha:e.parent}],files:[{filename:e.receipt.path,status:'added',sha:e.receipt.blobSha}]});
    }
    if(suffix.startsWith('/contents/')){
      const e=files.get(suffix.slice(10)),ref=u.searchParams.get('ref');assert.ok(e);
      if(ref===e.parent)return new Response(null,{status:404});
      assert.ok([e.receipt.commit,'main'].includes(ref));
      return Response.json({type:'file',name:e.receipt.path.split('/').at(-1),path:e.receipt.path,size:e.bytes.length,sha:e.receipt.blobSha,encoding:'base64',content:e.bytes.toString('base64')});
    }
    assert.fail('unexpected private request '+url);
  };
  f.verify=(patch={})=>rehydrateOriginalCustody({target,source,recordDigest,repositoryId:17,smallProof:small,largeProof:large,ghToken:'fictional-github',evidenceToken:'fictional-evidence',ghFetch,evidenceFetch,sourceRoot:s.sourceRoot,privateRoot:s.privateRoot,...patch});
  return f;
}

export {target,scope,pub,priv,up,cdn,repositoryId,ownerId,rootParent,encode,sha,blob};
