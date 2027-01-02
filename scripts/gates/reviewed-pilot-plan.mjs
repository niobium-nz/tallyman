// Exact protected admission reference reader. No writer, caller or effect.
// The noncredential pin is issued only after a genuinely independent private
// review by the existing qualified holder; this source cannot issue that review.
import {createHash} from 'node:crypto';
import {isDeepStrictEqual as same} from 'node:util';
import {isVerifiedRetainedCustody} from './original-custody-rehydrate.mjs';
import {isVerifiedGateController,readControllerReportedStart} from './controller-provenance.mjs';
import {evidencePath,MAX_EVIDENCE_BYTES} from './evidence-store.mjs';
import {nativeTimestamp,projectNativeStepTiming,checkReportedStepInterval} from './retained-native-timing.mjs';
import {buildPilotCapacityReview,pilotLedgerDisposition} from './pilot-capacity-plan.mjs';
import {gateError} from './private-files.mjs';

const PUBLIC='https://api.github.com/repos/niobium-nz/tallyman', PRIVATE=PUBLIC+'.evidence';
const NAME='pilot-capacity-plan.json', WORKFLOW='.github/workflows/staging-pilot-capacity.yml';
const HOUR=3600000, DAY=86400, check=v=>{if(!v)gateError('reviewed_pilot_plan_unverified');};
const id=v=>Number.isSafeInteger(v)&&v>0;
const hex=(v,n)=>typeof v==='string'&&v.length===n&&/^[a-f0-9]+$(?![\s\S])/.test(v);
const run=v=>typeof v==='string'&&id(Number(v))&&String(Number(v))===v;
const exact=(v,k)=>v&&typeof v==='object'&&!Array.isArray(v)&&Object.keys(v).length===k.length&&k.every(x=>Object.hasOwn(v,x));
const hash=b=>createHash('sha256').update(b).digest('hex');
const blob=b=>createHash('sha1').update('blob '+b.length+'\0').update(b).digest('hex');
const freeze=x=>{if(x&&typeof x==='object'&&!Object.isFrozen(x)){Object.values(x).forEach(freeze);Object.freeze(x);}return x;};
const brands=new WeakSet();
export const isVerifiedReviewedPilotPlan=v=>brands.has(v);
const pinKeys=['schemaVersion','decision','sourceCommit','planRunId','repositoryId','ownerId','creationCommit','blobSha','sha256','size'];
const planKeys=['schemaVersion','operation','identity','source','targetDigest','capturedAt','observation','databaseInventory','planClock','ledger','capacity','counts','ledgerReasons','disposition','headroomReviewed','activationReady','deployedAcceptance'];
function checkedPin(pin,custody,controller){
 check(typeof pin==='string'&&Buffer.byteLength(pin)<=4096);
 let p;try{p=JSON.parse(pin);}catch{gateError('reviewed_pilot_plan_unverified');}
 check(exact(p,pinKeys)&&JSON.stringify(p)===pin&&p.schemaVersion===1&&p.decision==='reviewed_pilot_capacity'&&
  p.sourceCommit===custody.source.commit&&hex(p.sourceCommit,40)&&run(p.planRunId)&&
  ![controller.runId,custody.controller.runId,custody.source.runId].includes(p.planRunId)&&
  id(p.repositoryId)&&id(p.ownerId)&&p.repositoryId===custody.privateIdentity.repositoryId&&p.ownerId===custody.privateIdentity.ownerId&&
  hex(p.creationCommit,40)&&hex(p.blobSha,40)&&hex(p.sha256,64)&&id(p.size)&&p.size<=MAX_EVIDENCE_BYTES);
 return freeze(p);
}
function reader(base,token,fetcher){
 check(typeof token==='string'&&token.length>0&&token.length<=4096&&!/[\r\n]/.test(token)&&typeof fetcher==='function');
 return async(path,status=200)=>{
  try{
   const url=base+path,r=await fetcher(url,{method:'GET',redirect:'error',credentials:'omit',referrerPolicy:'no-referrer',cache:'no-store',
    signal:AbortSignal.timeout(15000),headers:{Authorization:'Bearer '+token,Accept:'application/vnd.github+json','X-GitHub-Api-Version':'2022-11-28'}});
   check(r.status===status&&r.redirected===false&&(!r.url||r.url===url)&&!r.headers?.get('link'));
   if(status===404){await r.body?.cancel();return null;}
   let size=0;const parts=[];for await(const b of r.body){size+=b.length;check(size<=1024*1024);parts.push(Buffer.from(b));}
   const text=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(Buffer.concat(parts)),value=JSON.parse(text);
   // Native metadata is not compact canonical JSON; reject duplicate member
   // names, including escaped aliases, rather than trusting JSON.parse alone.
   const tokens=text.match(/"(?:[^"\\]|\\.)*"|[{}\[\]:,]|[^\s{}\[\]:,"]+/gs)??[];let i=0;
   const visit=depth=>{check(depth<=32&&i<tokens.length);const v=tokens[i++];
    if(v==='{'){const seen=new Set();if(tokens[i]==='}'){i++;return;}
     for(;;){const key=JSON.parse(tokens[i++]);check(typeof key==='string'&&!seen.has(key)&&tokens[i++]===':');seen.add(key);visit(depth+1);if(tokens[i]==='}'){i++;break;}check(tokens[i++]===',');}}
    else if(v==='['){if(tokens[i]===']'){i++;return;}for(;;){visit(depth+1);if(tokens[i]===']'){i++;break;}check(tokens[i++]===',');}}
   };visit(0);check(i===tokens.length);return value;
  }catch{gateError('reviewed_pilot_plan_unverified');}
 };
}
async function native(get,p,custody){
 const repo=await get(''),main=await get('/branches/main');
 const sameRepo=v=>v?.id===custody.repositoryId&&v.full_name==='niobium-nz/tallyman';
 check(sameRepo(repo)&&repo.default_branch==='main'&&main.name==='main'&&main.protected===true&&main.commit?.sha===p.sourceCommit);
 const w=await get('/actions/workflows/staging-pilot-capacity.yml');
 check(id(w.id)&&w.path===WORKFLOW&&w.name==='Protected staging pilot capacity preparation'&&w.state==='active');
 const r=await get('/actions/runs/'+p.planRunId+'/attempts/1');
 check(r.id===Number(p.planRunId)&&r.workflow_id===w.id&&r.path===WORKFLOW&&r.event==='workflow_dispatch'&&r.head_branch==='main'&&
  r.head_sha===p.sourceCommit&&r.run_attempt===1&&r.status==='completed'&&r.conclusion==='success'&&sameRepo(r.repository)&&sameRepo(r.head_repository));
 const j=await get('/actions/runs/'+p.planRunId+'/attempts/1/jobs?per_page=100');
 check(j.total_count===1&&Array.isArray(j.jobs)&&j.jobs.length===1);
 const job=j.jobs[0],steps=Array.isArray(job.steps)?job.steps.filter(s=>s.name==='Read and retain current pilot capacity plan'):[];
 check(id(job.id)&&job.name==='pilot-capacity'&&job.run_id===r.id&&(job.run_attempt===undefined||job.run_attempt===1)&&
  job.head_sha===p.sourceCommit&&job.head_branch==='main'&&job.status==='completed'&&job.conclusion==='success'&&
  steps.length===1&&steps[0].status==='completed'&&steps[0].conclusion==='success');
 const timing=projectNativeStepTiming({run:r,job,step:steps[0]});check(timing!==null);
 return freeze({workflowId:w.id,jobId:job.id,timing});
}
async function retained(get,p){
 const requireRepo=async()=>{const repo=await get('');check(repo.id===p.repositoryId&&repo.owner?.id===p.ownerId&&repo.owner.login==='niobium-nz'&&repo.owner.type==='User'&&
  repo.full_name==='niobium-nz/tallyman.evidence'&&repo.name==='tallyman.evidence'&&repo.private===true&&repo.visibility==='private'&&
  repo.default_branch==='main'&&repo.fork===false&&repo.archived===false&&repo.disabled===false);};
 await requireRepo();const main=await get('/branches/main');check(main.name==='main'&&hex(main.commit?.sha,40));
 const scope='proof-'+p.planRunId,path=evidencePath(scope,NAME);
 const history=await get('/commits?sha='+main.commit.sha+'&path='+encodeURIComponent(path)+'&per_page=100');
 check(Array.isArray(history)&&history.length===1&&history[0].sha===p.creationCommit);
 const detail=await get('/commits/'+p.creationCommit+'?per_page=100');
 check(detail.sha===p.creationCommit&&Array.isArray(detail.parents)&&detail.parents.length===1&&hex(detail.parents[0].sha,40)&&detail.parents[0].sha!==p.creationCommit&&Array.isArray(detail.files)&&detail.files.length===1);
 const f=detail.files[0];check(f.filename===path&&f.status==='added'&&f.sha===p.blobSha&&!Object.hasOwn(f,'previous_filename'));
 await get('/contents/'+path+'?ref='+detail.parents[0].sha,404);
 const authoredAt=nativeTimestamp(detail.commit?.author?.date),committedAt=nativeTimestamp(detail.commit?.committer?.date);
 const receipt=freeze({repositoryId:p.repositoryId,ownerId:p.ownerId,path,branch:'main',commit:p.creationCommit,blobSha:p.blobSha,sha256:p.sha256,size:p.size});
 // Same existing Contents validation on both refs. Use the strict native
 // reader here too so contradictory duplicate metadata cannot be ignored.
 const readAt=async ref=>{await requireRepo();const m=await get('/contents/'+path+'?ref='+ref);
  check(m.type==='file'&&m.path===path&&m.name===NAME&&m.size===p.size&&m.sha===p.blobSha&&m.encoding==='base64'&&typeof m.content==='string');
  const encoded=m.content.replaceAll('\n',''),b=Buffer.from(encoded,'base64');
  check(b.length===p.size&&b.toString('base64')===encoded&&hash(b)===p.sha256&&blob(b)===p.blobSha);return b;
 };
 const bytes=await readAt(p.creationCommit);check(bytes.equals(await readAt('main')));
 await requireRepo();check(same(await get('/branches/main'),main));
 return {receipt,bytes,privateMain:main.commit.sha,authoredAt,committedAt};
}
function validateReport(bytes,p,custody,timing,{authoredAt,committedAt},claimStart,now){
 let v;try{v=JSON.parse(new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(bytes));}catch{gateError('reviewed_pilot_plan_unverified');}
 check(exact(v,planKeys)&&Buffer.from(JSON.stringify(v,null,2)+'\n').equals(bytes)&&v.schemaVersion===1&&v.operation==='staging_pilot_capacity_preparation'&&
  same(v.identity,{commit:p.sourceCommit,runId:p.planRunId,runAttempt:'1'})&&same(v.source,{...custody.source,recordDigest:custody.recordDigest})&&
  v.targetDigest===custody.targetDigest&&id(v.capturedAt)&&id(now)&&v.capturedAt<=now&&now-v.capturedAt<=HOUR&&
  timing.runUpdatedAtMs<=claimStart.stepStartedAtMs&&claimStart.stepStartedAtMs<=now&&v.capturedAt<=claimStart.stepStartedAtMs+999&&
  v.observation?.databaseId===custody.target.databaseId&&v.observation?.queueId===custody.target.queueId&&v.observation?.workerName===custody.target.workerName&&
  v.headroomReviewed===false&&v.activationReady===false&&v.deployedAcceptance==='not_evaluated'&&v.disposition==='pending_independent_review');
 // GitHub reports second-level clocks. Compare the captured and private
 // commit seconds only; do not manufacture subsecond ordering or finality.
 const sec=Math.floor(v.capturedAt/1000),a=Math.floor(authoredAt/1000),c=Math.floor(committedAt/1000);
 check(v.planClock?.day===Math.floor(now/1000/DAY)*DAY&&v.planClock.plannedAt===Math.ceil((v.planClock.observedAt+60)/900)*900&&
  v.planClock.observedAt<=v.observation.capturedAt&&v.observation.capturedAt<=sec);
 check(sec<=a&&a<=c);checkReportedStepInterval({timing,from:sec,to:c,unit:'seconds'});
 const calculated=buildPilotCapacityReview({observation:v.observation,databaseInventory:v.databaseInventory,now:v.capturedAt});
 const reasons=pilotLedgerDisposition(v.ledger,v.planClock,sec);
 check(calculated.disposition==='pending_independent_review'&&same(v.capacity,calculated.review)&&same(v.counts,calculated.counts)&&
  Array.isArray(v.ledgerReasons)&&v.ledgerReasons.length===0&&same(v.ledgerReasons,reasons));
 // Re-evaluate available applicable UTC-day headroom at use time, but don't
 // treat the historical planned quarter-hour as a current authorization.
 const fresh=buildPilotCapacityReview({observation:v.observation,databaseInventory:v.databaseInventory,now});
 check(fresh.disposition==='pending_independent_review'&&same(fresh.review,v.capacity));
 return freeze(v);
}
/** The branded result is exact independently pinned review metadata and
 * native/private evidence, not current ledger/plan readback, held admission,
 * gate acceptance, or authority. Required independent pin issuance and later
 * actual current usage/plan/ledger/held-control checks remain distinct. */
export async function verifyReviewedPilotPlan({pin,custody,controller,ghToken,evidenceToken,ghFetch=fetch,evidenceFetch=fetch,now=Date.now,...extra}={}){
 try{
  check(Object.keys(extra).length===0&&isVerifiedRetainedCustody(custody)&&isVerifiedGateController(controller)&&
   controller.job==='epoch-claim'&&controller.phase===null&&controller.runAttempt==='1'&&controller.commit===custody.source.commit&&
   controller.repositoryId===custody.repositoryId&&![custody.controller.runId,custody.source.runId].includes(controller.runId)&&typeof now==='function');
  const start=readControllerReportedStart(controller);check(start!==null);
  const p=checkedPin(pin,custody,controller),get=reader(PUBLIC,ghToken,ghFetch),privateGet=reader(PRIVATE,evidenceToken,evidenceFetch);
  const n=await native(get,p,custody),r=await retained(privateGet,p),v=validateReport(r.bytes,p,custody,n.timing,r,start,now());
  const final=await retained(privateGet,p);check(same(r,final)&&same(await native(get,p,custody),n));
  validateReport(final.bytes,p,custody,n.timing,final,start,now());
  const result=freeze({disposition:'reviewed_pilot_plan_reference_only',pinDigest:hash(pin),receipt:r.receipt,native:n,
   privateMain:r.privateMain,plan:v,externalIndependentReviewProvenance:'not_evaluated',gateAdmission:false,effectAuthority:false});brands.add(result);return result;
 }catch{gateError('reviewed_pilot_plan_unverified');}
}
