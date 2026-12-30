import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {createWorkflowFreeEvidenceStore} from '../../scripts/gates/workflow-free-evidence-store.mjs';
const API='https://api.github.com/repos/niobium-nz/tallyman.evidence';
const token='fictional-evidence', expectedIdentity={repositoryId:123,ownerId:456};
const scope='cohort-'+'a'.repeat(32), name='original-custody/intent.json';
const path='gate-evidence/v1/'+scope+'/'+name;
const bytes=Buffer.from('{"fictional":true}\n');
const hash=b=>createHash('sha256').update(b).digest('hex');
const blob=b=>createHash('sha1').update('blob '+b.length+'\0').update(b).digest('hex');
const commit='1'.repeat(40), next='2'.repeat(40), tree='3'.repeat(40), nextTree='4'.repeat(40);
const file=(path,sha='a'.repeat(40),mode='100644')=>({path,sha,mode,type:'blob'});
const dir=(path,sha='b'.repeat(40))=>({path,sha,mode:'040000',type:'tree'});
function fixture(){
  const owner={id:456,login:'niobium-nz',type:'User'};
  const repo={id:123,name:'tallyman.evidence',full_name:'niobium-nz/tallyman.evidence',owner,private:true,visibility:'private',default_branch:'main',fork:false,archived:false,disabled:false};
  const before=[file('README.md')], after=[...before,...path.split('/').slice(0,-1).map((_,i)=>dir(path.split('/').slice(0,i+1).join('/'))),file(path,blob(bytes))];
  const receipt={...expectedIdentity,path,branch:'main',commit:next,blobSha:blob(bytes),sha256:hash(bytes),size:bytes.length};
  const f={repo,before,after,receipt,calls:[],puts:0,reads:0,absent:0,current:commit,currentTree:tree,parent:commit,commitTree:nextTree};
  const fetcher=async(url,opts)=>{
    f.calls.push(url);assert.ok(url===API||url.startsWith(API+'/'));assert.equal(opts.method,'GET');
    assert.equal(opts.redirect,'error');assert.equal(opts.credentials,'omit');assert.equal(opts.referrerPolicy,'no-referrer');
    assert.deepEqual(opts.headers,{Authorization:'Bearer '+token,Accept:'application/vnd.github+json','X-GitHub-Api-Version':'2022-11-28'});
    const override=f.override?.(url);if(override!==undefined)return override;
    if(url===API)return Response.json(repo);
    if(url===API+'/branches/main')return Response.json({name:'main',commit:{sha:f.current,commit:{tree:{sha:f.currentTree}}}});
    if(url===API+'/git/trees/'+tree+'?recursive=1')return Response.json({sha:tree,truncated:false,tree:f.before});
    if(url===API+'/git/trees/'+nextTree+'?recursive=1')return Response.json({sha:nextTree,truncated:false,tree:f.after});
    if(url===API+'/git/commits/'+next)return Response.json({sha:next,tree:{sha:f.commitTree},parents:[{sha:f.parent}]});
    assert.fail('unexpected metadata');
  };
  const store={
    async requireAbsent(s,n){assert.equal(s,scope);assert.equal(n,name);f.absent++;return true;},
    async get(s,n,r){assert.equal(s,scope);assert.equal(n,name);assert.deepEqual(r,receipt);f.reads++;return f.retained??Buffer.from(bytes);},
    async put(s,n,b){assert.equal(s,scope);assert.equal(n,name);assert.deepEqual(b,bytes);f.puts++;
      if(f.putError)throw new Error('fictional ambiguous effect');
      f.current=f.afterMain??next;f.currentTree=nextTree;return receipt;}
  };
  f.wrap=(identity=expectedIdentity)=>createWorkflowFreeEvidenceStore({token,fetcher,expectedIdentity:identity,store});
  return f;
}
test('exact create-only parent/tree/main plus independent retained readback, passthrough reads',async()=>{
  const f=fixture(),w=f.wrap();
  assert.equal(await w.requireAbsent(scope,name),true);
  assert.deepEqual(await w.put(scope,name,bytes),f.receipt);
  assert.equal(f.puts,1);assert.equal(f.reads,1);
  assert.deepEqual(await w.get(scope,name,f.receipt),bytes);assert.equal(f.reads,2);
});
test('same-identity exact target and malformed/foreign metadata fail before put',async()=>{
  for(const patch of [{id:7},{private:false},{visibility:'internal'},{owner:{id:456,login:'other',type:'User'}},{default_branch:'other'}]){
    const f=fixture();Object.assign(f.repo,patch);
    await assert.rejects(f.wrap().put(scope,name,bytes),{code:'contents_repository_changed'});assert.equal(f.puts,0);
  }
  assert.throws(()=>fixture().wrap({repositoryId:123}),{code:'contents_identity_invalid'});
});
test('existing workflow paths, case ambiguity, symlink, submodule and missing prefix fail before put',async()=>{
  for(const additions of [[dir('.github'),dir('.github/workflows'),file('.github/workflows/copy.yml')],
    [dir('.GITHUB'),dir('.GITHUB/Workflows')],[file('readme.md')],[file('symlink','a'.repeat(40),'120000')],
    [{path:'submodule',sha:'a'.repeat(40),mode:'160000',type:'commit'}],[file('unknown/path')]]){
    const f=fixture();f.before.push(...additions);
    await assert.rejects(f.wrap().put(scope,name,bytes));assert.equal(f.puts,0);
  }
});
test('truncated or malformed tree, redirect, permission denied and preflight main drift all refuse before put',async()=>{
  for(const response of [Response.json({sha:tree,truncated:true,tree:[]}),
    Response.json({sha:'0'.repeat(40),truncated:false,tree:[]}),new Response(null,{status:403}),
    new Response(null,{status:302,headers:{location:'https://other.invalid'}})]){
    const f=fixture();f.override=url=>url.includes('/git/trees/')?response:undefined;
    await assert.rejects(f.wrap().put(scope,name,bytes));assert.equal(f.puts,0);
  }
  const f=fixture();let reads=0;f.override=url=>url===API+'/branches/main'&&++reads===2?
    Response.json({name:'main',commit:{sha:next,commit:{tree:{sha:nextTree}}}}):undefined;
  await assert.rejects(f.wrap().put(scope,name,bytes),{code:'contents_main_changed'});assert.equal(f.puts,0);
});
test('case-conflicting planned path, parent blob or present exact file blocks before put',async()=>{
  for(const addition of [[dir('Gate-evidence')],[file('gate-evidence')],[...path.split('/').slice(0,-1).map((_,i)=>dir(path.split('/').slice(0,i+1).join('/'))),file(path)]]){
    const f=fixture();f.before.push(...addition);
    await assert.rejects(f.wrap().put(scope,name,bytes),{code:'contents_path_conflict'});assert.equal(f.puts,0);
  }
});
test('postwrite wrong parent, changed main, workflow, unrelated changed/deleted/added file fails and consumes attempt',async()=>{
  for(const change of [f=>{f.parent='0'.repeat(40);},f=>{f.afterMain='0'.repeat(40);},
    f=>{f.after.push(dir('.github'),dir('.github/workflows'));},f=>{f.after[0]=file('README.md','0'.repeat(40));},
    f=>{f.after.shift();},f=>{f.after.push(file('unrelated'));},f=>{f.retained=Buffer.alloc(bytes.length);}]) {
    const f=fixture(),w=f.wrap();change(f);
    await assert.rejects(w.put(scope,name,bytes));assert.equal(f.puts,1);
    const calls=f.calls.length;await assert.rejects(w.put(scope,name,bytes),{code:'contents_write_attempted'});
    assert.equal(f.puts,1);assert.equal(f.calls.length,calls);
  }
});
test('ambiguous underlying effect cannot retry, even if no result',async()=>{
  const f=fixture(),w=f.wrap();f.putError=true;
  await assert.rejects(w.put(scope,name,bytes));assert.equal(f.puts,1);
  await assert.rejects(w.put(scope,name,bytes),{code:'contents_write_attempted'});assert.equal(f.puts,1);
});
test('pre-existing exact valid ancestor tree changes only expected hashes',async()=>{
  const f=fixture();f.before.push(dir('gate-evidence','9'.repeat(40)));
  // Existing ancestor remains tree; its hash changes on exact file addition.
  assert.deepEqual(await f.wrap().put(scope,name,bytes),f.receipt);
});
test('same adapter rejects overlapping puts before effects',async()=>{
  const f=fixture(),w=f.wrap();
  const first=w.put(scope,name,bytes);
  await assert.rejects(w.put(scope,name,bytes),{code:'contents_operation_in_progress'});
  assert.deepEqual(await first,f.receipt);assert.equal(f.puts,1);
});
