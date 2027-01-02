// Pure prospective Worker configuration projection from genuine completed
// unclaimed candidate receipts, not actual runtime/configuration authority.
import {createHash} from 'node:crypto';
import {isDeepStrictEqual as same} from 'node:util';
import {readUnclaimedBackgroundControlReceiptCandidates} from './held-background-coordinator.mjs';
import {gateError} from './private-files.mjs';
const fail=v=>{if(!v)gateError('preclaim_worker_config_receipt_candidate_unverified');};
const exact=(v,k)=>v&&typeof v==='object'&&!Array.isArray(v)&&Object.keys(v).length===k.length&&k.every(x=>Object.hasOwn(v,x));
const hash=b=>createHash('sha256').update(b).digest('hex');
export function derivePreclaimWorkerConfigReceiptCandidate({coordinator,...extra}={}){
 try{
  fail(Object.keys(extra).length===0);
  const c=readUnclaimedBackgroundControlReceiptCandidates(coordinator),
   b=JSON.parse(c.beforeBytes),a=JSON.parse(c.afterBytes),{bindings,logging,stableQueue}=b.observation.facts;
  fail(c.effectAuthority===false&&b.schemaVersion===1&&a.schemaVersion===1&&b.role==='before_readback'&&a.role==='after_readback'&&
   same(b.binding,a.binding)&&hash(c.beforeBytes)===c.beforeDigest&&hash(c.afterBytes)===c.afterDigest&&c.beforeDigest!==c.afterDigest&&
   same(bindings,a.observation.facts.bindings)&&same(bindings,a.finalObservation.facts.bindings)&&
   same(logging,a.observation.facts.logging)&&same(logging,a.finalObservation.facts.logging));
  // Existing genuine readbacks validate the exact staging manifest, current
  // version and nonsecret binding values. Preserve that closed projection
  // without copying unretained raw settings, owner/client or credentials.
  const t=b.binding.target,s=b.binding.source,
   fixed={SCANS_ENABLED:'false',LOCAL_IDENTITY:'false',ENVIRONMENT:'staging',APPLICATION_VERSION:s.commit,PROVIDER_MODE:'fixture'};
  fail(Array.isArray(bindings)&&bindings.length>=9&&bindings.length<=10&&
   bindings.every((v,i)=>v&&typeof v.name==='string'&&(i===0||bindings[i-1].name.localeCompare(v.name)<0)));
  const rows=new Map(bindings.map(v=>[v.name,v]));
  fail(rows.size===bindings.length&&Object.entries(fixed).every(([name,text])=>same(rows.get(name),{name,type:'plain_text',text}))&&
   ['ACCESS_ISSUER','ACCESS_AUDIENCE'].every(name=>exact(rows.get(name),['name','type','text'])&&rows.get(name).type==='plain_text'&&typeof rows.get(name).text==='string'&&rows.get(name).text.length>0)&&
   same(rows.get('DB'),{name:'DB',type:'d1',id:t.databaseId})&&
   same(rows.get('JOBS'),{name:'JOBS',type:'queue',queue_name:stableQueue.queue.queue_name})&&
   (rows.size===9&&!rows.has('ASSETS')||rows.size===10&&same(rows.get('ASSETS'),{name:'ASSETS',type:'assets'}))&&
   same(logging,{configured:true,invocationLogs:true,samplingRate:1,queryStringRedacted:true,namedExportsConfigured:false,
    externalSinkReadback:'none_reported',acceptance:'not_evaluated'}));
  const bytes=Buffer.from(JSON.stringify({schemaVersion:1,role:'worker_config',binding:b.binding,
   beforeReceiptDigest:c.beforeDigest,afterReceiptDigest:c.afterDigest,bindings,logging},null,2)+'\n');
  const sha=hash(bytes);fail(bytes.length<=8*1024**2&&sha!==c.beforeDigest&&sha!==c.afterDigest);
  return {disposition:'worker_config_receipt_candidate_only',workerConfigReceiptBytes:bytes,workerConfigReceiptDigest:sha,
   beforeReceiptDigest:c.beforeDigest,afterReceiptDigest:c.afterDigest,actualConfiguration:'not_evaluated',
   continuousHold:'not_evaluated',physicalBacklog:'not_evaluated',actualIngestionFinality:'not_evaluated',
   ownerReviewVerified:false,headroomQualified:false,quiescenceVerified:false,effectAuthority:false};
 }catch{gateError('preclaim_worker_config_receipt_candidate_unverified');}
}
