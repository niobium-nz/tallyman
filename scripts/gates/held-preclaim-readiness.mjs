// Separate held, pre-INSERT observation only. Never ordinary admission.
// No CLI, default transport, mutation, status invocation, or claim authority.
import {createHash} from 'node:crypto';
import {isDeepStrictEqual as same} from 'node:util';
import {isVerifiedRetainedCustody} from './original-custody-rehydrate.mjs';
import {verifyGateController,isVerifiedGateController,sameVerifiedGateController,verifyPreclaimNative,isVerifiedPreclaimNative,sameVerifiedPreclaimNative} from './controller-provenance.mjs';
import {deriveEpochTargetDigest,EPOCH_ROWS_SQL,EPOCH_ROWS_PARAMS} from './epoch-guard.mjs';
import {verifyInheritanceSource} from '../ops/worker-version.mjs';
import {deploymentCredentials,inspectDeployment} from '../release/deploy.mjs';
import {verifyStagingInvocationLogging} from '../release/staging-observability.mjs';
import {validateManifest} from '../infra/reconcile.mjs';
import {gateError} from './private-files.mjs';

const check=(v)=>{if(!v)gateError('held_preclaim_readiness_unverified');};
const obj=v=>v!==null&&typeof v==='object'&&!Array.isArray(v);
const exact=(v,keys)=>obj(v)&&Object.keys(v).length===keys.length&&keys.every(k=>Object.hasOwn(v,k));
const nat=v=>Number.isSafeInteger(v)&&v>=0&&!Object.is(v,-0);
const zero=v=>Object.is(v,0);
const hash=s=>createHash('sha256').update(s).digest('hex');
const frozen=v=>{if(obj(v)||Array.isArray(v)){Object.values(v).forEach(frozen);Object.freeze(v);}return v;};
const brands=new WeakSet(),unclaimedBrands=new WeakSet();
export const isVerifiedUnclaimedPreclaimReadback=v=>unclaimedBrands.has(v);
export const isVerifiedHeldPreclaimReadiness=v=>brands.has(v);
const SQL=Object.freeze({
 controls:`SELECT o.scans_paused,r.active AS recovery_active,p.enabled AS production_enabled,
 d.enabled AS development_enabled,d.cumulative_cap_microusd AS development_cap,
 (SELECT COUNT(*) FROM businesses WHERE enabled<>0) AS enabled_businesses,
 (SELECT COUNT(*) FROM schedules) AS schedules,
 (SELECT COUNT(*) FROM scan_summaries) AS summaries
 FROM operational_control o JOIN recovery_control r ON r.id=o.id
 JOIN spending_phases p ON p.id='production' JOIN spending_phases d ON d.id='development' WHERE o.id=1`,
 counts:`SELECT (SELECT COUNT(*) FROM scans) AS scans,(SELECT COUNT(*) FROM jobs) AS jobs,
 (SELECT COUNT(*) FROM recovery_reservations) AS reservations,
 (SELECT COUNT(*) FROM recovery_evidence) AS evidence,(SELECT COUNT(*) FROM recovery_slots) AS slots`,
 phases:'SELECT id,cumulative_cap_microusd,enabled FROM spending_phases ORDER BY id LIMIT 3',
 months:'SELECT month,cap_microusd,policy_revision FROM monthly_budgets ORDER BY month LIMIT 1001',
 release:"SELECT id,details_json FROM audit_events WHERE event_type='release_record' AND subject_id='release' AND json_extract(details_json,'$.deployedVersion')=? LIMIT 2",
 markers:EPOCH_ROWS_SQL
});
function noFailure(v){
 check(obj(v)&&(!Object.hasOwn(v,'success')||v.success===true)&&
  ['errors','messages'].every(k=>!Object.hasOwn(v,k)||Array.isArray(v[k])&&v[k].length===0)&&
  (!Object.hasOwn(v,'error')||v.error===null)&&(!Object.hasOwn(v,'truncated')||v.truncated===false));
}
function complete(v,n){
 noFailure(v);check((!Object.hasOwn(v,'count')||v.count===n)&&(!Object.hasOwn(v,'total_count')||v.total_count===n)&&
 (!Object.hasOwn(v,'page')||v.page===1)&&(!Object.hasOwn(v,'total_pages')||v.total_pages===1||n===0&&zero(v.total_pages))&&
 !['cursor','next_cursor','next_page','has_more'].some(k=>Object.hasOwn(v,k)));
}
const permitted=(v,keys)=>obj(v)&&Object.keys(v).every(k=>keys.includes(k));
const flags=['success','errors','messages','error','truncated'];
const page=['count','total_count','page','total_pages'];
function info(v,n){check(permitted(v,[...flags,...page]));complete(v,n);}
function meta(v,n){
 check(permitted(v,[...flags,...page,'served_by','served_by_region','served_by_colo','served_by_primary','timings','duration','changes','last_row_id','changed_db','size_after','rows_read','rows_written','total_attempts']));
 complete(v,n);
 check(['rows_written','changes'].every(k=>!Object.hasOwn(v,k)||zero(v[k]))&&(!Object.hasOwn(v,'changed_db')||v.changed_db===false)&&
 ['rows_read','size_after','last_row_id','total_attempts'].every(k=>!Object.hasOwn(v,k)||nat(v[k]))&&
 (!Object.hasOwn(v,'served_by_colo')||typeof v.served_by_colo==='string'&&/^[A-Z]{3}$/.test(v.served_by_colo)&&v.served_by_colo.length===3));
}
function readRows(e){
 check(permitted(e,[...flags,...page,'result','result_info','meta']));
 noFailure(e);check(e.success===true&&Array.isArray(e.result)&&e.result.length===1);
 const r=e.result[0];check(permitted(r,[...flags,...page,'results','result_info','meta']));noFailure(r);check(r.success===true&&Array.isArray(r.results));const n=r.results.length;
 complete(r,n);complete(e,1);
 for(const [v,count] of [[e,1],[r,n]])if(Object.hasOwn(v,'result_info'))info(v.result_info,count);
 if(Object.hasOwn(r,'meta'))meta(r.meta,n);
 if(Object.hasOwn(e,'meta'))meta(e.meta,1);
 return r.results;
}
function bindings(rows,state,commit){
 const text={SCANS_ENABLED:'false',LOCAL_IDENTITY:'false',ENVIRONMENT:'staging',APPLICATION_VERSION:commit,PROVIDER_MODE:'fixture',ACCESS_ISSUER:state.access.issuer,ACCESS_AUDIENCE:state.access.audience};
 const expected=[...Object.entries(text).map(([name,text])=>({name,type:'plain_text',text})),{name:'DB',type:'d1',id:state.database.id},{name:'JOBS',type:'queue',queue_name:state.queue.name}];
 check(Array.isArray(rows)&&rows.length>=expected.length&&rows.length<=expected.length+1&&new Set(rows.map(r=>r?.name)).size===rows.length&&
 expected.every(e=>rows.some(r=>same(r,e)))&&rows.every(r=>expected.some(e=>same(r,e))||same(r,{name:'ASSETS',type:'assets'})));
 return structuredClone(rows).sort((a,b)=>a.name.localeCompare(b.name));
}
// Closed owned Queue projection, never retain arbitrary native metadata.
const queueSettings={delivery_delay:0,message_retention_period:86400,delivery_paused:true};
const consumerSettings={batch_size:1,max_concurrency:2,max_retries:3,max_wait_time_ms:1000,retry_delay:60};
const timestamp=v=>typeof v==='string'&&v.length<=40&&/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$(?![\s\S])/.test(v)&&Number.isFinite(Date.parse(v));
const timestamps=['created_on','modified_on'];
const validTimes=v=>timestamps.every(k=>!Object.hasOwn(v,k)||timestamp(v[k]));
const closed=(v,required,optional=[])=>permitted(v,[...required,...optional])&&required.every(k=>Object.hasOwn(v,k));
async function ownedPausedQueue(reads,t,state){
 const path=`/accounts/${t.accountId}/queues/${t.queueId}`,q=await reads.get(path),rows=await reads.list(path+'/consumers');
 check(closed(q,['queue_id','queue_name','settings','producers'],['id','jurisdiction','producers_total_count','consumers_total_count','consumers',...timestamps])&&validTimes(q)&&q.queue_id===t.queueId&&q.queue_name===state.queue.name&&
 (!Object.hasOwn(q,'id')||q.id===t.queueId)&&(!Object.hasOwn(q,'jurisdiction')||['eu','us','fedramp'].includes(q.jurisdiction))&&
 ['producers_total_count','consumers_total_count'].every(k=>!Object.hasOwn(q,k)||q[k]===1)&&same(q.settings,queueSettings)&&Array.isArray(q.producers)&&q.producers.length===1);
 const p=q.producers[0];
 check(closed(p,['type','script'],['script_name','service'])&&p.type==='worker'&&p.script===t.workerName&&['script_name','service'].every(k=>!Object.hasOwn(p,k)||p[k]===t.workerName));
 const consumer=v=>{
  check(closed(v,['type','consumer_id','settings'],['script','script_name','queue_id','queue_name','dead_letter_queue',...timestamps])&&validTimes(v)&&v.type==='worker'&&typeof v.consumer_id==='string'&&/^[a-f0-9]{32}$(?![\s\S])/.test(v.consumer_id)&&
  ['script','script_name'].some(k=>Object.hasOwn(v,k))&&['script','script_name'].every(k=>!Object.hasOwn(v,k)||v[k]===t.workerName)&&
  (!Object.hasOwn(v,'queue_id')||v.queue_id===t.queueId)&&(!Object.hasOwn(v,'queue_name')||v.queue_name===state.queue.name)&&(!Object.hasOwn(v,'dead_letter_queue')||v.dead_letter_queue==='')&&same(v.settings,consumerSettings));
  return {type:'worker',consumer_id:v.consumer_id,script:t.workerName,settings:{...consumerSettings}};
 };
 check(Array.isArray(rows)&&rows.length===1);const c=consumer(rows[0]);
 check(!Object.hasOwn(q,'consumers')||Array.isArray(q.consumers)&&q.consumers.length===1&&same(consumer(q.consumers[0]),c));
 return {schemaVersion:1,target:{accountId:t.accountId,environment:'staging',workerName:t.workerName,queueId:t.queueId},
  queue:{queue_id:t.queueId,queue_name:state.queue.name,settings:{delivery_delay:0,message_retention_period:86400},producers:[{type:'worker',script:t.workerName}],...(Object.hasOwn(q,'jurisdiction')?{jurisdiction:q.jurisdiction}:{})},consumers:[c]};
}
export async function heldPreclaimReadiness({custody,env,api,ghFetch,load,...extra}={}){
 check(Object.keys(extra).length===0&&isVerifiedRetainedCustody(custody)&&env?.GITHUB_JOB==='epoch-claim'&&typeof ghFetch==='function'&&api&&typeof load==='function');
 const originalEnv=env;env=Object.freeze({...env});
 const unchangedEnv=()=>check(same({...originalEnv},env));
 const native=()=>verifyGateController({env,fetcher:ghFetch});
 const controller=await native();unchangedEnv();const source={...custody.source,bytesDigest:custody.release.bytesDigest};
 check(isVerifiedGateController(controller)&&controller.job==='epoch-claim'&&controller.phase===null&&controller.commit===source.commit&&controller.repositoryId===custody.repositoryId&&
 ![source.runId,custody.controller.runId].includes(controller.runId));
 const {accountId,ownerEmail}=deploymentCredentials(env),clientId=env.ACCESS_SERVICE_TOKEN_ID;
 check(typeof clientId==='string'&&clientId.length>0);
 const {target:t,facts:first}=await readClosedFacts({custody,source,accountId,ownerEmail,clientId,api,load});
 check(sameVerifiedGateController(controller,await native()));unchangedEnv();
 const result=frozen({disposition:'held_preclaim_readback_only',controller,target:structuredClone(t),targetDigest:custody.targetDigest,source,recordDigest:custody.recordDigest,custodyResultReceipt:structuredClone(custody.resultReceipt),...first,gateAdmission:false,effectAuthority:false});
 brands.add(result);return result;
}

// Purely read-only private common observation implementation. Both wrappers
// establish their own distinct native brands, without a caller-selected mode.
async function readClosedFacts({custody,source,accountId,ownerEmail,clientId,api,load}){
 const {state,peer}=structuredClone(await load());
 validateManifest(state,'staging',peer);validateManifest(peer,'production',state);
 const t=custody.target;
 check([state,peer].every(v=>v.ownership.workerCreated&&v.database.id&&v.queue.id&&v.domain.id&&v.access.applicationId&&v.access.policyId&&v.access.servicePolicyId&&v.access.issuer&&v.access.audience)&&
 accountId===t.accountId&&state.workerName===t.workerName&&state.ownership.marker===t.ownershipMarker&&state.database.id===t.databaseId&&state.queue.id===t.queueId&&deriveEpochTargetDigest(t)===custody.targetDigest);
 const reads=Object.freeze({get:p=>api.get(p),list:(p,q)=>api.list(p,q)});
 const read=async(key)=>readRows(await api.request('POST',`/accounts/${accountId}/d1/database/${t.databaseId}/query`,{sql:SQL[key],params:key==='markers'?[...EPOCH_ROWS_PARAMS]:key==='release'?[source.versionId]:[]}));
 const observe=async()=>{
  const deployment=await inspectDeployment(reads,accountId,state,peer,{after:true,commit:source.commit,clientId,ownerEmail,requireStagingInvocationLogging:true});
  check(deployment.hardOff&&deployment.version===source.versionId&&deployment.secretNames.length===0);
  const service=await reads.get(`/accounts/${accountId}/workers/services/${t.workerName}`),script=service?.default_environment?.script;
  check(service?.id===t.workerName&&script?.id===t.workerName&&script.tag===t.workerTag&&same(script.tags,[t.ownershipMarker]));
  const settings=await reads.get(deployment.workerPath+'/settings'),logging=verifyStagingInvocationLogging(settings);
  const b=bindings(settings.bindings,state,source.commit),latest=await verifyInheritanceSource(reads,deployment.workerPath,b);
  check(latest.version===source.versionId&&same(b,bindings(latest.bindings,state,source.commit)));
  const database=await reads.get(`/accounts/${accountId}/d1/database/${t.databaseId}`);
  check(database?.uuid===t.databaseId&&database.name===state.database.name);
  const stableQueue=await ownedPausedQueue(reads,t,state);
  const [controls,counts,phases,months,release,rows]=await (async()=>{const result=[];for(const key of ['controls','counts','phases','months','release','markers'])result.push(await read(key));return result;})();
  const c=controls[0],n=counts[0];
  check(controls.length===1&&exact(c,['scans_paused','recovery_active','production_enabled','development_enabled','development_cap','enabled_businesses','schedules','summaries'])&&c.scans_paused===1&&c.development_enabled===1&&nat(c.development_cap)&&c.development_cap<=1000000&&
  ['recovery_active','production_enabled','enabled_businesses','schedules','summaries'].every(k=>zero(c[k])));
  check(counts.length===1&&exact(n,['scans','jobs','reservations','evidence','slots'])&&Object.values(n).every(zero)&&rows.length===0);
  check(phases.length===2&&phases.every(v=>exact(v,['id','cumulative_cap_microusd','enabled']))&&same(phases[0],{id:'development',cumulative_cap_microusd:c.development_cap,enabled:1})&&phases[1].id==='production'&&zero(phases[1].enabled)&&(phases[1].cumulative_cap_microusd===null||nat(phases[1].cumulative_cap_microusd)));
  check(months.length<=1000&&months.every((v,i)=>exact(v,['month','cap_microusd','policy_revision'])&&typeof v.month==='string'&&/^\d{4}-(0[1-9]|1[0-2])$(?![\s\S])/.test(v.month)&&nat(v.cap_microusd)&&v.cap_microusd<=5000000&&typeof v.policy_revision==='string'&&v.policy_revision.length>0&&v.policy_revision.length<=128&&(i===0||months[i-1].month<v.month)));
  const r=release[0];check(release.length===1&&exact(r,['id','details_json'])&&r.id===`release-${source.runId}-${source.runAttempt}-staging`&&typeof r.details_json==='string'&&Buffer.byteLength(r.details_json)<=65536&&hash(r.details_json)===custody.recordDigest);
  let raw;try{raw=JSON.parse(r.details_json);}catch{gateError('held_preclaim_readiness_unverified');}
  check(obj(raw)&&JSON.stringify(raw)===r.details_json&&raw.schemaVersion===1&&raw.environment==='staging'&&raw.state==='passed'&&raw.scansPaused===true&&raw.commit===source.commit&&raw.runId===source.runId&&raw.runAttempt===source.runAttempt&&raw.artifactDigest===source.artifactDigest&&raw.deployedVersion===source.versionId&&!Object.hasOwn(raw,'restoration')&&(!Object.hasOwn(raw,'bytesDigest')||raw.bytesDigest===source.bytesDigest)&&['empty','grid','selectors'].includes(raw.smokeCoverage));
  return {controls:c,counts:n,phases,months,rows,originalReleaseRaw:r.details_json,stableQueue,bindings:b,logging};
 };
 const first=await observe(),last=await observe();check(same(first,last));
 return {target:t,facts:first};
}

// Prospective unclaimed control evidence only. The native context is the
// genuinely independent native-only fence, never a filtered writer env. The
// separately authorized adapter is explicit; this source creates no transport.
export async function unclaimedPreclaimReadback({custody,nativeEnv,ghFetch,api,load,ownerClient,...extra}={}){
 try{
  check(Object.keys(extra).length===0&&isVerifiedRetainedCustody(custody)&&obj(nativeEnv)&&typeof ghFetch==='function'&&
   api&&['get','list','request'].every(k=>typeof api[k]==='function')&&typeof load==='function'&&exact(ownerClient,['ownerEmail','clientId']));
  const snapshot=Object.freeze({...nativeEnv}),identity=Object.freeze({...ownerClient}),methods={get:api.get,list:api.list,request:api.request};
  const unchanged=()=>check(same({...nativeEnv},snapshot)&&same({...ownerClient},identity)&&Object.entries(methods).every(([k,v])=>api[k]===v));
  const {ownerEmail,clientId}=identity;
  // Nonsecret identity metadata only; no token, account override or secret
  // accepted. Use the same owner-address shape as deploymentCredentials.
  check(typeof ownerEmail==='string'&&ownerEmail.length<=254&&ownerEmail===ownerEmail.trim().toLowerCase()&&
   /^[a-z0-9.!#$%&'+/=?^_`{|}~-]+@(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(ownerEmail)&&
   !ownerEmail.startsWith('.')&&!ownerEmail.includes('..')&&!ownerEmail.includes('.@')&&
   typeof clientId==='string'&&/^[a-zA-Z0-9._-]{8,253}$/.test(clientId));
  const fixedApi=Object.freeze({get:methods.get.bind(api),list:methods.list.bind(api),request:methods.request.bind(api)});
  const native=()=>verifyPreclaimNative({env:snapshot,fetcher:ghFetch});
  const controller=await native();unchanged();
  const source={...custody.source,bytesDigest:custody.release.bytesDigest};
  check(isVerifiedPreclaimNative(controller)&&controller.job==='preclaim'&&controller.phase===null&&controller.runAttempt==='1'&&controller.commit===source.commit&&
   controller.repositoryId===custody.repositoryId&&![source.runId,custody.controller.runId].includes(controller.runId));
  const {target:t,facts}=await readClosedFacts({custody,source,accountId:custody.target.accountId,ownerEmail,clientId,api:fixedApi,load});unchanged();
  const final=await native();unchanged();check(sameVerifiedPreclaimNative(controller,final));
  const result=frozen({disposition:'unclaimed_preclaim_control_readback_only',controller,target:structuredClone(t),targetDigest:custody.targetDigest,source,
   recordDigest:custody.recordDigest,custodyResultReceipt:structuredClone(custody.resultReceipt),...facts,
   holdDelivery:'unclaimed_snapshot_only',continuousHold:'not_evaluated',physicalBacklog:'not_evaluated',actualAcquisitionTiming:'not_evaluated',
   ownerReview:'not_evaluated',headroom:'not_qualified',quiescence:'not_evaluated',gateAdmission:false,effectAuthority:false});
  unclaimedBrands.add(result);return result;
 }catch{gateError('unclaimed_preclaim_readback_unverified');}
}
