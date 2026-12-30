import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdtemp,readFile,readdir,stat,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {acquireOriginalArchives} from '../../scripts/gates/original-archive-acquisition.mjs';
const repo='niobium-nz/tallyman', api='https://api.github.com/repos/'+repo;
const commit='a'.repeat(40), context={commit,runId:'101',runAttempt:'1',repositoryId:17};
const kinds=['release','staging','production'], token='fictional-only', now=()=>Date.parse('2026-12-30T00:00:00Z');
const zipHeaders={'Content-Type':'application/zip'};
const sha=b=>'sha256:'+createHash('sha256').update(b).digest('hex');
function model(){
  const repository={id:17,full_name:repo,default_branch:'main'};
  const workflow={id:55,name:'Release',path:'.github/workflows/release.yml',state:'active'};
  const run={id:101,run_attempt:1,workflow_id:55,name:'Release',path:workflow.path,status:'completed',conclusion:'success',
    head_branch:'main',head_sha:commit,event:'push',repository,head_repository:repository};
  const steps={build:['Build once and seal tested source, output and migrations','Upload original sealed Release archive'],
    staging:['Verify protected main-only environment before cloud access','Pause, migrate, deploy sealed artifact and verify private reads','Upload original staging Release receipt'],
    production:['Verify production review and branch protection','Promote identical bytes, remain paused and verify private reads','Upload original production Release receipt']};
  const jobs={total_count:3,jobs:['build','staging','production'].map((name,i)=>({id:60+i,name,run_id:101,run_attempt:1,head_sha:commit,status:'completed',conclusion:'success',steps:steps[name].map(name=>({name,status:'completed',conclusion:'success'}))}))};
  const bytes=kinds.map(k=>Buffer.from('fictional archive '+k));
  const artifacts=kinds.map((k,i)=>({id:10+i,name:`tallyman-${k}-${commit}-1`,expired:false,expires_at:'2026-12-31T00:00:00Z',size_in_bytes:bytes[i].length,digest:sha(bytes[i]),
    workflow_run:{id:101,repository_id:17,head_repository_id:17,head_branch:'main',head_sha:commit}}));
  const paths={'':repository,'/actions/workflows/release.yml':workflow,'/actions/runs/101':run,
    '/actions/runs/101/attempts/1':run,'/actions/runs/101/attempts/1/jobs?per_page=100':jobs,
    '/actions/runs/101/artifacts?per_page=100':{total_count:3,artifacts}};
  artifacts.forEach(a=>paths['/actions/artifacts/'+a.id]=a);
  return {paths,bytes,artifacts};
}
async function setup(t,change=()=>{},clock=now){
  const root=await mkdtemp(join(tmpdir(),'fictional-original-download-'));t.after(()=>rm(root,{recursive:true,force:true}));
  const m=model(), calls=[];let n=0;
  const fetcher=async(url,options)=>{
    calls.push({url,options});const path=url.slice(api.length);
    if(url.startsWith(api)){
      assert.equal(options.headers.Authorization,'Bearer '+token);
      assert.equal(options.credentials,'omit');
      assert.equal(options.referrerPolicy,'no-referrer');
      const match=/^\/actions\/artifacts\/(1[012])\/zip$/.exec(path);
      if(match){
        assert.equal(options.redirect,'manual');
        const i=Number(match[1])-10;
        const location=i===0?'https://results-receiver.actions.githubusercontent.com/artifacts/fictional?sig=fictional':'https://fictional123.blob.core.windows.net/container/'+i+'?sig=fictional';
        return change({path,url,options,kind:'redirect',i,m,n:++n})??new Response(null,{status:302,headers:{Location:location}});
      }
      assert.equal(options.redirect,'error');
      assert.ok(Object.hasOwn(m.paths,path));
      return change({path,url,options,kind:'metadata',m,n:++n})??Response.json(m.paths[path]);
    }
    const i=url.includes('results-receiver')?0:Number(new URL(url).pathname.split('/').at(-1));
    assert.equal(options.redirect,'error');
    assert.equal(options.credentials,'omit');
    assert.equal(options.referrerPolicy,'no-referrer');
    assert.deepEqual(options.headers,{Accept:'application/zip','Accept-Encoding':'identity'});
    assert.equal(options.signal.aborted,false);
    return change({url,options,kind:'raw',i,m,n:++n})??new Response(m.bytes[i],{headers:zipHeaders});
  };
  return {root,m,calls,run:()=>acquireOriginalArchives({context,token,privateRoot:root,fetcher,now:clock})};
}
test('exact independent native inventory and only one credential-free GET per authenticated 302',async t=>{
  const s=await setup(t), result=await s.run();
  for(let i=0;i<3;i++){
    const {path,metadata}=result[kinds[i]];
    assert.deepEqual(await readFile(path),s.m.bytes[i]);assert.deepEqual(metadata,s.m.artifacts[i]);assert.equal((await stat(path)).mode&0o777,0o600);
  }
  assert.equal(s.calls.filter(x=>x.options.redirect==='manual').length,3);
  assert.equal(s.calls.filter(x=>!x.url.startsWith(api)).length,3);
});
for(const location of ['http://results-receiver.actions.githubusercontent.com/a?s=x','https://user@results-receiver.actions.githubusercontent.com/a?s=x',
  'https://results-receiver.actions.githubusercontent.com:443/a?s=x','https://results-receiver.actions.githubusercontent.com/a?s=x#x',
  'https://results-receiver.actions.githubusercontent.com.evil.invalid/a?s=x','https://a.b.blob.core.windows.net/a?s=x',
  'https://fictional.blob.core.windows.net.evil.invalid/a?s=x','https://127.0.0.1/a?s=x','/a?s=x','https://fictional.blob.core.windows.net/a',
  'https://fictional.blob.core.windows.net/'+ 'a'.repeat(2100)+'?s=x']){
  test('unexpected redirect refuses without second GET '+location.slice(0,70),async t=>{
    const s=await setup(t,x=>x.kind==='redirect'?new Response(null,{status:302,headers:{Location:location}}):undefined);
    await assert.rejects(s.run(),{code:'original_acquisition_redirect'});assert.equal(s.calls.filter(x=>!x.url.startsWith(api)).length,0);assert.deepEqual(await readdir(s.root),[]);
  });
}
for(const status of [200,301,303,307,308,404]){
  test('authenticated ZIP endpoint must return only 302: '+status,async t=>{
    const s=await setup(t,x=>x.kind==='redirect'?new Response(null,{status}):undefined);
    await assert.rejects(s.run(),{code:'original_acquisition_redirect'});assert.deepEqual(await readdir(s.root),[]);
  });
}
for(const [name,change] of [
  ['wrong repo',x=>x.path===''?Response.json({...x.m.paths[''],id:18}):undefined],
  ['wrong original attempt',x=>x.path==='/actions/runs/101'?Response.json({...x.m.paths[x.path],run_attempt:2}):undefined],
  ['failed production job',x=>x.path?.endsWith('jobs?per_page=100')?Response.json({total_count:3,jobs:x.m.paths[x.path].jobs.map(j=>j.name==='production'?{...j,conclusion:'failure'}:j)}):undefined],
  ['individual digest mismatch',x=>x.path==='/actions/artifacts/10'?Response.json({...x.m.artifacts[0],digest:'sha256:'+'0'.repeat(64)}):undefined],
  ['extra artifact',x=>x.path?.endsWith('artifacts?per_page=100')?Response.json({total_count:4,artifacts:[...x.m.artifacts,x.m.artifacts[0]]}):undefined],
  ['expired artifact',x=>x.path?.endsWith('artifacts?per_page=100')?Response.json({total_count:3,artifacts:x.m.artifacts.map(a=>({...a,expired:true}))}):undefined],
  ['metadata drift after acquisition',x=>x.path==='/actions/artifacts/10'&&x.n>15?Response.json({...x.m.artifacts[0],expired:true}):undefined],
]){
  test(name+' refuses and removes newly created files',async t=>{const s=await setup(t,change);await assert.rejects(s.run(),{code:'original_acquisition_metadata'});assert.deepEqual(await readdir(s.root),[]);});
}
for(const [name,code,raw] of [
  ['redirect','original_acquisition_redirect',()=>new Response(null,{status:302,headers:{Location:'https://fictional.invalid'}})],
  ['short','original_acquisition_digest',()=>new Response(Buffer.from('x'),{headers:zipHeaders})],
  ['wrong digest','original_acquisition_digest',x=>new Response(Buffer.alloc(x.m.bytes[x.i].length,0),{headers:zipHeaders})],
  ['overflow','original_acquisition_size',x=>new Response(Buffer.alloc(x.m.bytes[x.i].length+1,0),{headers:zipHeaders})],
]){
  test('raw '+name+' refuses and cleans partial private files',async t=>{const s=await setup(t,x=>x.kind==='raw'?raw(x):undefined);
    await assert.rejects(s.run(),{code});assert.deepEqual(await readdir(s.root),[]);});
}

for(const [name,headers] of [
  ['missing type',{}],['HTML type',{'Content-Type':'text/html'}],
  ['wrong encoding',{'Content-Type':'application/zip','Content-Encoding':'gzip'}],
  ['wrong length',{'Content-Type':'application/zip','Content-Length':'1'}],
  ['malformed length',{'Content-Type':'application/zip','Content-Length':'00'}],
]){
  test('raw response rejects '+name+' before private write',async t=>{
    const s=await setup(t,x=>x.kind==='raw'?new Response(x.m.bytes[x.i],{headers}):undefined);
    await assert.rejects(s.run(),{code:'original_acquisition_content'});assert.deepEqual(await readdir(s.root),[]);
  });
}
test('exact octet-stream, identity encoding and pinned length accepted',async t=>{
  const s=await setup(t,x=>x.kind==='raw'?new Response(x.m.bytes[x.i],{headers:{'Content-Type':'application/octet-stream','Content-Encoding':'identity','Content-Length':String(x.m.bytes[x.i].length)}}):undefined);
  await s.run();
});
for(const expires_at of [undefined,null,'2026-12-30T00:00:00Z','2026-12-29T23:59:59Z','2026-12-32T00:00:00Z','2026-12-31T00:00:00+00:00','not-a-date']){
  test('native expiry missing/stale/malformed rejected '+String(expires_at),async t=>{
    const s=await setup(t,x=>x.path?.endsWith('artifacts?per_page=100')?Response.json({total_count:3,artifacts:x.m.artifacts.map(a=>({...a,expires_at}))}):undefined);
    await assert.rejects(s.run(),{code:'original_acquisition_metadata'});assert.equal(s.calls.filter(x=>!x.url.startsWith(api)).length,0);
  });
}
test('expiration drift after raw reads refuses durable admission',async t=>{
  const s=await setup(t,x=>x.path==='/actions/artifacts/10'&&x.n>15?Response.json({...x.m.artifacts[0],expires_at:'2027-01-01T00:00:00Z'}):undefined);
  await assert.rejects(s.run(),{code:'original_acquisition_metadata'});assert.deepEqual(await readdir(s.root),[]);
});

test('native expiry during acquisition refuses final inventory without widening retention',async t=>{
  let calls=0;const s=await setup(t,()=>{},()=>++calls<=2?now():Date.parse('2026-12-31T00:00:00Z'));
  await assert.rejects(s.run(),{code:'original_acquisition_metadata'});assert.deepEqual(await readdir(s.root),[]);
});

test('skipped required original upload step refuses before raw download',async t=>{
  const s=await setup(t,x=>x.path?.endsWith('jobs?per_page=100')?Response.json({total_count:3,jobs:x.m.paths[x.path].jobs.map(j=>({...j,steps:j.steps.map(step=>step.name==='Upload original sealed Release archive'?{...step,conclusion:'skipped'}:step)}))}):undefined);
  await assert.rejects(s.run(),{code:'original_acquisition_metadata'});assert.equal(s.calls.filter(x=>!x.url.startsWith(api)).length,0);
});
