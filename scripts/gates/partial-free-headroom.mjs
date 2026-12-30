// Pure partial inventory candidate adapter. No API, credentials, billing,
// live reads/writes or gate authorization. Local Git reads verify exact
// public owned manifests against the genuine retained source.
import {createHash} from 'node:crypto';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {readFile,lstat,realpath} from 'node:fs/promises';
import {resolve,join} from 'node:path';
import {QUOTAS} from './contract.mjs';
import {isVerifiedRetainedCustody} from './original-custody-rehydrate.mjs';
import {validateManifest} from '../infra/reconcile.mjs';
import {gateError} from './private-files.mjs';
const exec=promisify(execFile),HOUR=3600000;
const fail=(v,code='partial_headroom_unverified')=>{if(!v)gateError(code);};
const obj=v=>v!==null&&typeof v==='object'&&!Array.isArray(v);
const exact=(v,k)=>obj(v)&&Object.keys(v).length===k.length&&k.every(x=>Object.hasOwn(v,x));
const allowed=(v,required,optional)=>obj(v)&&required.every(x=>Object.hasOwn(v,x))&&Object.keys(v).every(x=>required.includes(x)||optional.includes(x));
const hash=b=>createHash('sha256').update(b).digest('hex');
const sha=v=>typeof v==='string'&&/^[a-f0-9]{64}$(?![\s\S])/.test(v);
const nat=v=>Number.isSafeInteger(v)&&v>=0;
const uuid=v=>typeof v==='string'&&/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$(?![\s\S])/.test(v);
const positive=v=>nat(v)&&v>0;
const fresh=(v,now)=>positive(now)&&positive(v)&&v<=now&&now-v<=HOUR;
const clean=v=>(!Object.hasOwn(v,'truncated')||v.truncated===false);
function parse(bytes,digest,limit){
 fail(Buffer.isBuffer(bytes)&&bytes.length>0&&bytes.length<=limit&&sha(digest)&&hash(bytes)===digest);
 let v;try{v=JSON.parse(bytes);}catch{gateError('partial_headroom_unverified');}
 fail(Buffer.from(JSON.stringify(v,null,2)+'\n').equals(bytes));return v;
}
const childEnv=Object.freeze({PATH:process.env.PATH||'/usr/bin:/bin',LANG:'C',LC_ALL:'C',
 GIT_NO_LAZY_FETCH:'1',GIT_TERMINAL_PROMPT:'0',GIT_PROTOCOL_FROM_USER:'0',GIT_ALLOW_PROTOCOL:'',
 GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:'/dev/null',GIT_OPTIONAL_LOCKS:'0'});
async function manifests(custody,sourceRoot){
 fail(typeof sourceRoot==='string'&&sourceRoot.length>0);
 const root=resolve(sourceRoot);fail(await realpath(root)===root);
 const git=async(args)=>{try{return (await exec('git',['-C',root,...args],{encoding:'buffer',timeout:15000,maxBuffer:262144,env:childEnv})).stdout;}catch{gateError('partial_headroom_source_unverified');}};
 fail((await git(['rev-parse','HEAD'])).toString().trim()===custody.source.commit,'partial_headroom_source_unverified');
 const states={};
 for(const env of ['staging','production']){
  const path='infra/environments/'+env+'.json',file=join(root,path),st=await lstat(file);
  fail(st.isFile()&&!st.isSymbolicLink()&&st.size<=65536&&await realpath(file)===file,'partial_headroom_source_unverified');
  const bytes=await readFile(file),tracked=await git(['cat-file','blob',custody.source.commit+':'+path]);
  fail(bytes.equals(tracked),'partial_headroom_source_unverified');
  try{states[env]=JSON.parse(bytes);}catch{gateError('partial_headroom_source_unverified');}
 }
 const {staging,production}=states;
 validateManifest(staging,'staging',production);validateManifest(production,'production',staging);
 fail(staging.ownership.workerCreated&&production.ownership.workerCreated&&uuid(staging.database.id)&&uuid(production.database.id)&&
  staging.database.id!==production.database.id&&staging.database.id===custody.target.databaseId&&
  staging.queue.id===custody.target.queueId&&staging.workerName===custody.target.workerName&&
  staging.ownership.marker===custody.target.ownershipMarker,'partial_headroom_source_unverified');
 return {staging,production};
}
// Single closed first-page inventory; no unknown continuation field or
// ambiguous errors/messages/truncation. Optional per_page is exact 50.
function rows(envelope){
 if(!allowed(envelope,['success','errors','messages','result','result_info'],['truncated'])||!clean(envelope)||
  envelope.success!==true||!Array.isArray(envelope.errors)||envelope.errors.length!==0||
  !Array.isArray(envelope.messages)||envelope.messages.length!==0||!Array.isArray(envelope.result)||envelope.result.length>50)return null;
 const i=envelope.result_info,r=envelope.result;
 if(!allowed(i,['count','page','total_count','total_pages'],['per_page','truncated'])||!clean(i)||
  i.page!==1||i.total_pages!==1||i.count!==r.length||i.total_count!==r.length||
  (Object.hasOwn(i,'per_page')&&i.per_page!==50))return null;
 return r;
}
function d1Candidates(e,staging,production){
 const r=rows(e);
 if(!r||!r.every(x=>obj(x)&&clean(x)&&uuid(x.uuid)&&typeof x.name==='string'&&x.name.length>0&&x.name.length<=128&&
  !Object.hasOwn(x,'errors')&&!Object.hasOwn(x,'messages'))||new Set(r.map(x=>x.uuid)).size!==r.length||
  new Set(r.map(x=>x.name)).size!==r.length)return {};
 for(const m of [staging,production]){
  const d=r.find(x=>x.uuid===m.database.id);
  fail(d?.name===m.database.name,'partial_headroom_inventory_target_mismatch');
 }
 const owned=r.find(x=>x.uuid===staging.database.id);
 const total=r.every(x=>nat(x.file_size))?r.reduce((a,x)=>a+x.file_size,0):NaN;
 return {account_d1_databases:r.length,...nat(total)?{account_d1_bytes:total}:{},
  ...nat(owned.file_size)?{database_bytes:owned.file_size}:{}};
}
function accessCandidate(e){
 const r=rows(e);
 // Only a separately reviewed redacted stable user-ID/seat projection.
 // Not billing/subscription or authoritative seat entitlement evidence.
 if(!r||!r.every(x=>exact(x,['id','access_seat'])&&typeof x.id==='string'&&x.id.length>0&&x.id.length<=128&&typeof x.access_seat==='boolean')||
  new Set(r.map(x=>x.id)).size!==r.length)return {};
 return {account_access_seats:r.filter(x=>x.access_seat===true).length};
}
/** Exact supplied evidence only; never converts candidate values into the
 * gate's 'known' usage contract or substitutes daily analytics estimates. */
export async function derivePartialFreeHeadroom({custody,sourceRoot,observationBytes,observationSha256,forecastBytes,forecastSha256,now=Date.now()}){
 fail(isVerifiedRetainedCustody(custody)&&positive(now),'partial_headroom_custody_required');
 const o=parse(observationBytes,observationSha256,1048576),f=parse(forecastBytes,forecastSha256,65536);
 fail(exact(o,['schemaVersion','source','accountId','targetDigest','sourceCommit','d1','access'])&&o.schemaVersion===1&&o.source==='cloudflare_inventory_candidate'&&
  o.accountId===custody.target.accountId&&o.targetDigest===custody.targetDigest&&o.sourceCommit===custody.source.commit);
 fail(exact(f,['schemaVersion','source','targetDigest','sourceCommit','observedAt','forecastProofSha256','quotas'])&&f.schemaVersion===1&&
  f.source==='owner_reviewed_measured_forecast'&&f.targetDigest===custody.targetDigest&&f.sourceCommit===custody.source.commit&&fresh(f.observedAt,now)&&sha(f.forecastProofSha256)&&
  Array.isArray(f.quotas)&&f.quotas.length===Object.keys(QUOTAS).length);
 const plans=new Map();
 for(const q of f.quotas){
  fail(exact(q,['id','scope','plannedAdditional'])&&Object.hasOwn(QUOTAS,q.id)&&!plans.has(q.id)&&q.scope===QUOTAS[q.id].scope&&nat(q.plannedAdditional)&&q.plannedAdditional>0);
  plans.set(q.id,q.plannedAdditional);
 }
 const {staging,production}=await manifests(custody,sourceRoot);
 const obs=(value)=>{if(value===null)return null;fail(exact(value,['observedAt','envelope'])&&fresh(value.observedAt,now));return value;};
 const d=obs(o.d1),a=obs(o.access),candidates={...d?d1Candidates(d.envelope,staging,production):{},...a?accessCandidate(a.envelope):{}};
 const quotas=Object.entries(QUOTAS).map(([id,q])=>{
  const plannedAdditional=plans.get(id),used=candidates[id];
  if(q.daily||used===undefined)return {id,scope:q.scope,status:'unknown',reason:q.daily?'daily_analytics_not_qualified':'inventory_unavailable'};
  const observedAt=id==='account_access_seats'?a.observedAt:d.observedAt;
  fail(nat(used)&&Number.isSafeInteger(used+plannedAdditional));
  const remainingAfterForecast=q.limit-used-plannedAdditional;
  return {id,scope:q.scope,status:remainingAfterForecast>0?'candidate':'insufficient',source:'point_in_time_inventory_candidate',
   observedAt,used,plannedAdditional,remainingAfterForecast};
 });
 return {schemaVersion:1,disposition:'partial_only',activationReady:false,knownQuotaCount:0,
  targetDigest:custody.targetDigest,sourceCommit:custody.source.commit,observationSha256,forecastSha256,quotas};
}
