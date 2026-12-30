// Fixed private five-record readback only. No writer, default transport,
// native historical workflow qualification, owner or gate authority.
import {createHash} from 'node:crypto';
import {isDeepStrictEqual as same} from 'node:util';
import {isVerifiedRetainedCustody} from './original-custody-rehydrate.mjs';
import {evidencePath,MAX_EVIDENCE_BYTES} from './evidence-store.mjs';
import {validatePreclaimLinks} from './preclaim-record-contract.mjs';
import {gateError} from './private-files.mjs';
const fail=v=>{if(!v)gateError('retained_preclaim_storage_unverified');};
const BASE='https://api.github.com/repos/niobium-nz/tallyman.evidence';
const names=Object.freeze(['intent','headroom','quiescence','review','result']);
const hex=(v,n)=>typeof v==='string'&&v.length===n&&/^[a-f0-9]+$(?![\s\S])/.test(v);
const id=v=>Number.isSafeInteger(v)&&v>0;
const hash=b=>createHash('sha256').update(b).digest('hex');
const blob=b=>createHash('sha1').update('blob '+b.length+'\0').update(b).digest('hex');
const freeze=x=>{if(x&&typeof x==='object'&&!Object.isFrozen(x)){for(const y of Object.values(x))freeze(y);Object.freeze(x);}return x;};
const retained=new WeakMap();
export const isVerifiedRetainedPreclaimStorage=v=>retained.has(v);
// Scan syntax-validated bounded JSON tokens for duplicate/escaped keys. This
// shares the startup SQL diagnostic's finite-depth token semantics.
function noDuplicateKeys(text){
 const tokens=text.match(/"(?:[^"\\]|\\.)*"|[{}\[\]:,]|[^\s{}\[\]:,"]+/gs)??[];let i=0;
 function value(depth){
  fail(depth<=24&&i<tokens.length);const t=tokens[i++];
  if(t==='{'){
   const seen=new Set();if(tokens[i]==='}'){i++;return;}
   for(;;){const key=JSON.parse(tokens[i++]);fail(typeof key==='string'&&!seen.has(key));seen.add(key);fail(tokens[i++]===':');value(depth+1);if(tokens[i]==='}'){i++;break;}fail(tokens[i++]===',');}
  }else if(t==='['){
   if(tokens[i]===']'){i++;return;}
   for(;;){value(depth+1);if(tokens[i]===']'){i++;break;}fail(tokens[i++]===',');}
  }
 }
 value(0);fail(i===tokens.length);
}
function decode(bytes,canonical=false){
 const text=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(bytes),value=JSON.parse(text);
 noDuplicateKeys(text);
 if(canonical)fail(Buffer.from(JSON.stringify(value)+'\n').equals(bytes));
 return value;
}
function content(raw,path){
 fail(raw?.type==='file'&&raw.path===path&&raw.name===path.split('/').at(-1)&&raw.encoding==='base64'&&typeof raw.content==='string'&&id(raw.size)&&raw.size<=MAX_EVIDENCE_BYTES&&hex(raw.sha,40));
 const encoded=raw.content.replaceAll('\n',''),bytes=Buffer.from(encoded,'base64');
 fail(bytes.length===raw.size&&bytes.toString('base64')===encoded&&blob(bytes)===raw.sha);
 return {bytes,blobSha:raw.sha};
}
export async function verifyRetainedPreclaimStorage({custody,evidenceToken,evidenceFetch,...extra}={}){
 try{
  fail(Object.keys(extra).length===0&&isVerifiedRetainedCustody(custody)&&typeof evidenceToken==='string'&&evidenceToken.length>0&&evidenceToken.length<=4096&&evidenceToken.trim()===evidenceToken&&!/[\u0000-\u001f\u007f]/.test(evidenceToken)&&typeof evidenceFetch==='function');
  const identity=custody.privateIdentity,scope='cohort-'+custody.targetDigest.slice(0,32);
  const get=async(suffix,status=200)=>{
   const url=BASE+suffix;
   const response=await evidenceFetch(url,{method:'GET',redirect:'error',credentials:'omit',referrerPolicy:'no-referrer',cache:'no-store',signal:AbortSignal.timeout(15000),
    headers:{Authorization:'Bearer '+evidenceToken,Accept:'application/vnd.github+json','X-GitHub-Api-Version':'2022-11-28'}});
   fail(response.status===status&&response.redirected===false&&(!response.url||response.url===url)&&!response.headers.get('link'));
   if(status===404){await response.body?.cancel();return null;}
   fail(response.body);const chunks=[];let size=0;
   for await(const bytes of response.body){size+=bytes.length;fail(size<=1024**2);chunks.push(Buffer.from(bytes));}
   return decode(Buffer.concat(chunks));
  };
  const main=async()=>{
   const repo=await get(''),branch=await get('/branches/main');
   fail(repo?.full_name==='niobium-nz/tallyman.evidence'&&repo.name==='tallyman.evidence'&&repo.id===identity.repositoryId&&
    repo.owner?.id===identity.ownerId&&repo.owner.login==='niobium-nz'&&repo.owner.type==='User'&&repo.private===true&&repo.visibility==='private'&&
    repo.default_branch==='main'&&repo.fork===false&&repo.archived===false&&repo.disabled===false&&branch?.name==='main'&&hex(branch.commit?.sha,40));
   return branch.commit.sha;
  };
  const pinned=await main(),unchanged=async()=>fail(await main()===pinned);
  let parent=custody.resultReceipt.commit;const records={},seen=new Set([parent]);
  for(const name of names){
   await unchanged();const path=evidencePath(scope,'preclaim/'+name+'.json');
   const history=await get('/commits?sha='+pinned+'&path='+encodeURIComponent(path)+'&per_page=100');
   fail(Array.isArray(history)&&history.length===1&&hex(history[0]?.sha,40)&&!seen.has(history[0].sha));
   const commit=history[0].sha,d=await get('/commits/'+commit+'?per_page=100');
   fail(d?.sha===commit&&Array.isArray(d.parents)&&d.parents.length===1&&d.parents[0]?.sha===parent&&Array.isArray(d.files)&&d.files.length===1);
   const f=d.files[0];fail(f?.filename===path&&f.status==='added'&&hex(f.sha,40)&&!Object.hasOwn(f,'previous_filename'));
   await get('/contents/'+path+'?ref='+parent,404);
   const observed=content(await get('/contents/'+path+'?ref='+commit),path);
   fail(observed.blobSha===f.sha);
   const current=content(await get('/contents/'+path+'?ref=main'),path);
   fail(current.blobSha===observed.blobSha&&current.bytes.equals(observed.bytes));
   const receipt={path,branch:'main',size:observed.bytes.length,sha256:hash(observed.bytes),blobSha:observed.blobSha,...identity,commit};
   records[name]={receipt,bytes:observed.bytes,value:decode(observed.bytes,true)};
   seen.add(commit);parent=commit;await unchanged();
  }
  fail(parent===pinned);
  // Use only the recorded completion time to check the old candidate shape
  // and arithmetic; it is not an acquisition clock, native time or freshness.
  const digests=validatePreclaimLinks(custody,records,records.result.value.completedAt);
  await unchanged();
  const proof=freeze({disposition:'retained_preclaim_storage_only',targetDigest:custody.targetDigest,custodyResultReceipt:structuredClone(custody.resultReceipt),
   resultReceipt:structuredClone(records.result.receipt),privateMain:pinned,privateIdentity:structuredClone(identity),digests,
   nativePreclaimProvenance:'not_evaluated',ownerReview:'not_evaluated',headroom:'not_qualified',quiescence:'not_evaluated',effectAuthority:false});
  retained.set(proof,records);return proof;
 }catch{gateError('retained_preclaim_storage_unverified');}
}
export function readRetainedPreclaimRecord(proof,name){
 const records=retained.get(proof);fail(records&&names.includes(name));
 const r=records[name];return {receipt:structuredClone(r.receipt),bytes:Buffer.from(r.bytes)};
}
