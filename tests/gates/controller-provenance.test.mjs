import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,rm,symlink,readFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {verifyGateController,isVerifiedGateController,sameVerifiedGateController,qualifyGateController,observeExternalHoldDelivery,verifyPreclaimNative,isVerifiedPreclaimNative,readPreclaimReportedStart,readControllerReportedStart} from '../../scripts/gates/controller-provenance.mjs';

import {qualificationFailure} from '../../scripts/gates/controller-qualification.mjs';

const base='https://api.github.com/repos/niobium-nz/tallyman',sha='a'.repeat(40),repo={id:45,full_name:'niobium-nz/tallyman'};
async function fixture(t,job='gate-phase'){
 const temp=await mkdtemp(join(tmpdir(),'controller-fiction-'));t.after(()=>rm(temp,{force:true,recursive:true}));
 const dir=join(temp,'_github_workflow');await mkdir(dir);
 const path=join(dir,'event.json'),phase=job==='gate-phase'?'pilot-prepare':null,
 filename=job==='preclaim'?'staging-gate-preclaim.yml':job==='epoch-hold-status'?'staging-gate-hold-status.yml':job==='controller-qualification'?'controller-qualification.yml':job==='gate-phase'?'staging-gate-phase.yml':'staging-gate-epoch-claim.yml',
 flow='.github/workflows/'+filename,
 name=job==='preclaim'?'Protected staging gate preclaim':job==='epoch-hold-status'?'Protected staging gate hold status':job==='controller-qualification'?'Protected staging controller qualification':job==='gate-phase'?'Protected staging gate phase':'Protected staging gate epoch claim',
 step=job==='preclaim'?'Retain exact unclaimed staging gate preclaim evidence':job==='epoch-hold-status'?'Verify delivered held staging gate status':job==='controller-qualification'?'Qualify native controller provenance without effects':job==='gate-phase'?'Execute exact held staging gate phase':'Claim exact held staging gate epoch';
 const env={GITHUB_ACTIONS:'true',GITHUB_REPOSITORY:repo.full_name,GITHUB_REPOSITORY_ID:'45',GITHUB_REF:'refs/heads/main',
  GITHUB_EVENT_NAME:'workflow_dispatch',GITHUB_RUN_ID:'12',GITHUB_RUN_ATTEMPT:'1',GITHUB_JOB:job,GITHUB_SHA:sha,
  GITHUB_WORKFLOW_SHA:sha,GITHUB_WORKFLOW_REF:repo.full_name+'/'+flow+'@refs/heads/main',
  GITHUB_SERVER_URL:'https://github.com',GITHUB_API_URL:'https://api.github.com',TARGET_ENVIRONMENT:'staging',
  TALLYMAN_STAGING_GATE_HOLD:job==='controller-qualification'||job==='preclaim'?'unclaimed-v1':'held-v1',GH_TOKEN:'fictional-token',RUNNER_TEMP:temp,GITHUB_EVENT_PATH:path};
 const event={ref:'main',repository:repo,workflow:flow,inputs:phase?{phase}:null};
 const write=async()=>writeFile(path,JSON.stringify(event));await write();
 const routes={
  '':{...repo,default_branch:'main'},
  '/environments/staging':{name:'staging',id:23,deployment_branch_policy:{custom_branch_policies:true,protected_branches:false},protection_rules:[{type:'branch_policy'}]},
  '/environments/staging/deployment-branch-policies?per_page=100':{total_count:1,branch_policies:[{type:'branch',name:'main'}]},
  ['/actions/workflows/'+filename]:{id:34,name,path:flow,state:'active'},
  '/actions/runs/12/attempts/1':{display_title:job==='preclaim'?'Tallyman staging gate preclaim':job==='epoch-hold-status'?'Tallyman staging gate hold status':job==='controller-qualification'?'Tallyman staging controller qualification':job==='epoch-claim'?'Tallyman staging gate epoch claim':'Tallyman staging gate phase: '+phase,id:12,workflow_id:34,path:flow,event:'workflow_dispatch',head_branch:'main',head_sha:sha,run_attempt:1,status:'in_progress',conclusion:null,repository:repo,head_repository:repo},
  '/actions/runs/12/attempts/1/jobs?per_page=100':{total_count:1,jobs:[{id:56,name:job,run_id:12,run_attempt:1,head_sha:sha,head_branch:'main',status:'in_progress',conclusion:null,steps:[{name:step,status:'in_progress',conclusion:null}]}]},
  '/branches/main':{name:'main',commit:{sha},protected:true},
 };
 if(['controller-qualification','epoch-claim','gate-phase'].includes(job)){
  const r=routes['/actions/runs/12/attempts/1'],j=routes['/actions/runs/12/attempts/1/jobs?per_page=100'].jobs[0],s=j.steps[0];
  Object.assign(r,{created_at:'2026-12-30T00:00:00Z',run_started_at:'2026-12-30T00:00:01Z'});
  Object.assign(j,{started_at:'2026-12-30T00:00:02Z',completed_at:null});
  Object.assign(s,{number:4,started_at:'2026-12-30T00:00:03Z',completed_at:null});
 }
 const calls=[];
 const fetcher=async(url,init)=>{
  assert.equal(init.method,'GET');assert.equal(init.redirect,'error');assert.equal(init.credentials,'omit');assert.equal(init.headers.Authorization,'Bearer fictional-token');
  assert.ok(url.startsWith(base));const route=url.slice(base.length);calls.push(route);assert.ok(Object.hasOwn(routes,route));return Response.json(routes[route]);
 };
 return {env,event,write,path,routes,calls,fetcher};
}
const run=f=>verifyGateController({env:f.env,fetcher:f.fetcher});
test('exact phase native controller and actual fictional event file; brand only returned object',async t=>{
 const f=await fixture(t);const r=await run(f);
 assert.deepEqual(r,{commit:sha,runId:'12',runAttempt:'1',repositoryId:45,workflowId:34,jobId:56,job:'gate-phase',phase:'pilot-prepare'});
 assert.ok(Object.isFrozen(r)&&isVerifiedGateController(r));assert.equal(isVerifiedGateController({...r}),false);assert.equal(f.calls.at(-1),'/branches/main');assert.equal(f.calls.length,14);
});
test('exact epoch claim no inputs',async t=>{const f=await fixture(t,'epoch-claim');assert.equal((await run(f)).phase,null);f.event.inputs={phase:'pilot-prepare'};await f.write();await assert.rejects(()=>run(f));});
for(const [name,edit] of Object.entries({
 'wrong ref':f=>f.env.GITHUB_REF='refs/heads/other',
 'wrong workflow':f=>f.env.GITHUB_WORKFLOW_REF+='x',
 'wrong source workflow SHA':f=>f.env.GITHUB_WORKFLOW_SHA='b'.repeat(40),
 'wrong attempt':f=>f.env.GITHUB_RUN_ATTEMPT='2',
 'wrong target':f=>f.env.TARGET_ENVIRONMENT='production',
 'missing hold':f=>delete f.env.TALLYMAN_STAGING_GATE_HOLD,
 'unclaimed hold':f=>f.env.TALLYMAN_STAGING_GATE_HOLD='unclaimed-v1',
 'provider credentials':f=>f.env.DATAFORSEO_APIKEY_BASE64='fictional',
 'monitoring credentials':f=>f.env.MONITORING_ACCESS_SERVICE_TOKEN_ID='fictional',
 'arbitrary event path':f=>f.env.GITHUB_EVENT_PATH+='.other',
 'event wrong repo':f=>f.event.repository={...repo,id:99},
 'event unknown phase':f=>f.event.inputs.phase='run-command',
 'event extra input':f=>f.event.inputs.path='/tmp/other',
 'event wrong workflow':f=>f.event.workflow='other.yml',
 'event wrong ref':f=>f.event.ref='other',
}))test(name+' stops before any native read',async t=>{const f=await fixture(t);edit(f);await f.write();await assert.rejects(()=>run(f));assert.equal(f.calls.length,0);});
test('symlink event file rejected before native read',async t=>{const f=await fixture(t);await rm(f.path);await symlink('/dev/null',f.path);await assert.rejects(()=>run(f));assert.equal(f.calls.length,0);});
for(const [name,edit] of Object.entries({
 'wrong branch policy':r=>r['/environments/staging/deployment-branch-policies?per_page=100'].branch_policies[0].name='*',
 'additional protection rule':r=>r['/environments/staging'].protection_rules.push({type:'required_reviewers'}),
 'wrong native phase title':r=>r['/actions/runs/12/attempts/1'].display_title='Tallyman staging gate phase: pilot-resume',
 'missing native title':r=>delete r['/actions/runs/12/attempts/1'].display_title,
 'wrong workflow native ID':r=>r['/actions/runs/12/attempts/1'].workflow_id=999,
 'missing run status':r=>delete r['/actions/runs/12/attempts/1'].status,
 'wrong native attempt':r=>r['/actions/runs/12/attempts/1'].run_attempt=2,
 'forked native repo':r=>r['/actions/runs/12/attempts/1'].head_repository={...repo,id:99},
 'multiple jobs':r=>r['/actions/runs/12/attempts/1/jobs?per_page=100'].total_count=2,
 'missing step metadata':r=>delete r['/actions/runs/12/attempts/1/jobs?per_page=100'].jobs[0].steps,
 'step queued':r=>r['/actions/runs/12/attempts/1/jobs?per_page=100'].jobs[0].steps[0].status='queued',
 'step completed':r=>r['/actions/runs/12/attempts/1/jobs?per_page=100'].jobs[0].steps[0].status='completed',
 'main drift':r=>r['/branches/main'].commit.sha='b'.repeat(40),
 'main unprotected':r=>r['/branches/main'].protected=false,
}))test(name+' refuses native result',async t=>{const f=await fixture(t);edit(f.routes);await assert.rejects(()=>run(f));});
test('event phase changes during native reads',async t=>{const f=await fixture(t);const fetcher=async(...args)=>{const r=await f.fetcher(...args);if(args[0].endsWith('/branches/main')){f.event.inputs.phase='pilot-resume';await f.write();}return r;};await assert.rejects(()=>verifyGateController({env:f.env,fetcher}));});
const qualify=f=>qualifyGateController({env:f.env,fetcher:f.fetcher});
test('qualification exact native metadata + unclaimed hold, categorical only, never branded',async t=>{
 const f=await fixture(t,'controller-qualification');const result=await qualify(f);
 assert.deepEqual(result,{controllerQualification:'passed',gateAdmission:false});
 assert.equal(isVerifiedGateController(result),false);assert.equal(isVerifiedPreclaimNative(result),false);assert.throws(()=>readPreclaimReportedStart(result));assert.throws(()=>readControllerReportedStart(result));assert.ok(Object.isFrozen(result));assert.equal(f.calls.length,14);
 await assert.rejects(()=>run(f));
 f.env.TALLYMAN_STAGING_GATE_HOLD='held-v1';await assert.rejects(()=>run(f));
});
test('real held controller cannot qualify even when unclaimed',async t=>{
 const f=await fixture(t);f.env.TALLYMAN_STAGING_GATE_HOLD='unclaimed-v1';await assert.rejects(()=>qualify(f));assert.equal(f.calls.length,0);
});
for(const name of ['CLOUDFLARE_API_TOKEN','CLOUDFLARE_ACCOUNT_ID','CF_API_TOKEN','ACCESS_SERVICE_TOKEN_ID','ACCESS_SERVICE_TOKEN_SECRET','TALLYMAN_ACCESS_EMAILS','TALLYMAN_GATE_EVIDENCE_TOKEN','TALLYMAN_GATE_EVIDENCE_PROOF_PIN','DATAFORSEO_APIKEY_BASE64','MONITORING_ACCESS_SERVICE_TOKEN_ID']){
 test('qualification refuses '+name+' before any native read',async t=>{
  const f=await fixture(t,'controller-qualification');f.env[name]='fictional';await assert.rejects(()=>qualify(f));assert.equal(f.calls.length,0);
 });
}
test('qualification rejects held and any input before native reads',async t=>{
 const f=await fixture(t,'controller-qualification');f.env.TALLYMAN_STAGING_GATE_HOLD='held-v1';
 await assert.rejects(()=>qualify(f));f.env.TALLYMAN_STAGING_GATE_HOLD='unclaimed-v1';
 f.event.inputs={phase:'pilot-prepare'};await f.write();await assert.rejects(()=>qualify(f));assert.equal(f.calls.length,0);
});
test('qualification reports fixed failure categories for absent step/job or drift, redacts arbitrary errors',async t=>{
 const f=await fixture(t,'controller-qualification'),job=f.routes['/actions/runs/12/attempts/1/jobs?per_page=100'].jobs[0];
 job.steps=[];let e;
 try{await qualify(f);}catch(error){e=error;}
 assert.deepEqual(qualificationFailure(e),{controllerQualification:'failed',reason:'gate_controller_job_unverified',gateAdmission:false});
 assert.deepEqual(qualificationFailure({code:'fictional raw private credential'}),{controllerQualification:'failed',reason:'unverified',gateAdmission:false});
});
test('qualification workflow only manual canonical staging attempt 1, pinned actions, 2 exact protected inputs plus read token',async()=>{
 const yaml=await readFile(new URL('../../.github/workflows/controller-qualification.yml',import.meta.url),'utf8');
 assert.match(yaml,/^run-name: Tallyman staging controller qualification$/m);
 assert.match(yaml,/^on:\n  workflow_dispatch:\npermissions:\n  contents: read\n  actions: read$/m);
 assert.match(yaml,/^concurrency:\n  group: tallyman-cloudflare\n  cancel-in-progress: false$/m);
 assert.match(yaml,/^    if: github.repository == 'niobium-nz\/tallyman' && github.ref == 'refs\/heads\/main' && github.event_name == 'workflow_dispatch' && github.run_attempt == '1'$/m);
 assert.match(yaml,/^    environment: staging$/m);
 assert.equal([...yaml.matchAll(/uses: actions\/[a-z-]+@[a-f0-9]{40}$/gm)].length,2);
 assert.match(yaml,/^          persist-credentials: false$/m);
 assert.equal([...yaml.matchAll(/secrets\.([A-Z_]+)/g)].map(x=>x[1]).join(','),'TALLYMAN_STAGING_GATE_HOLD');
 assert.match(yaml,/^          GH_TOKEN: \$\{\{ github.token \}\}$/m);
 assert.match(yaml,/^          TARGET_ENVIRONMENT: staging$/m);
 assert.equal([...yaml.matchAll(/run: ([^\n]+)/g)].map(x=>x[1]).join(','),'node scripts/gates/controller-qualification.mjs');
});
test('qualification distinguishes fixed-path mismatch, unreadable file, invalid payload without revealing paths',async t=>{
 const f=await fixture(t,'controller-qualification');
 const reason=async()=>{try{await qualify(f);}catch(e){return qualificationFailure(e).reason;}};
 f.env.GITHUB_EVENT_PATH+='.unexpected';assert.equal(await reason(),'gate_controller_event_path_unverified');
 f.env.GITHUB_EVENT_PATH=f.path;await rm(f.path);assert.equal(await reason(),'gate_controller_event_file_unverified');
 await writeFile(f.path,'fictional invalid JSON');assert.equal(await reason(),'gate_controller_event_invalid');
 assert.equal(f.calls.length,0);
});

test('genuine current controller start metadata is separate, required and strict',async t=>{
 const {readControllerReportedStart,requireControllerReportedStepStarted}=await import('../../scripts/gates/controller-provenance.mjs'),f=await fixture(t);
 const original=await run(f);assert.ok(readControllerReportedStart(original));
 const r=f.routes['/actions/runs/12/attempts/1'],j=f.routes['/actions/runs/12/attempts/1/jobs?per_page=100'].jobs[0],s=j.steps[0];
 Object.assign(r,{created_at:'2026-12-30T00:00:00Z',run_started_at:'2026-12-30T00:00:01Z',updated_at:'2026-12-30T00:00:01Z'});Object.assign(j,{started_at:'2026-12-30T00:00:02Z',completed_at:null});Object.assign(s,{number:4,started_at:'2026-12-29T16:00:03.137-08:00',completed_at:null});
 const c=await run(f),p=readControllerReportedStart(c),atMs=p.stepStartedAtMs;assert.deepEqual(c,original);assert.equal(sameVerifiedGateController(c,original),false);assert.ok(Object.isFrozen(p));assert.equal(atMs,Date.parse(s.started_at));assert.equal(requireControllerReportedStepStarted({controller:c,atMs}).effectAuthority,false);
 assert.throws(()=>readControllerReportedStart({...c}));assert.throws(()=>requireControllerReportedStepStarted({controller:c,atMs:atMs-1}));
 delete s.completed_at;delete j.completed_at;assert.deepEqual(readControllerReportedStart(await run(f)),p);
 for(const v of [null,'2026-02-30T00:00:03Z','2026-12-30T00:00:03','2026-12-30T00:00:01Z']){s.started_at=v;await assert.rejects(run(f),{code:'gate_controller_reported_start_unverified'});}
 delete s.started_at;await assert.rejects(run(f),{code:'gate_controller_reported_start_unverified'});
 delete r.created_at;delete r.run_started_at;delete j.started_at;await assert.rejects(run(f),{code:'gate_controller_reported_start_unavailable'});
 Object.assign(r,{created_at:'2026-12-30T00:00:00Z',run_started_at:'2026-12-30T00:00:01Z'});j.started_at='2026-12-30T00:00:02Z';
 s.started_at='2026-12-30T00:00:03Z';s.completed_at='2026-12-30T00:00:04Z';await assert.rejects(run(f),{code:'gate_controller_reported_start_unverified'});
});

const status=f=>observeExternalHoldDelivery({env:f.env,fetcher:f.fetcher});
test('fixed held delivery status is categorical, never an admission or a controller brand',async t=>{const f=await fixture(t,'epoch-hold-status'),r=await status(f);assert.deepEqual(r,{externalHoldDelivery:'held_confirmed',scopeUniqueness:'not_evaluated',transitionIdle:'not_evaluated',gateAdmission:false});assert.ok(Object.isFrozen(r));assert.equal(isVerifiedGateController(r),false);assert.equal(f.calls.length,7);await assert.rejects(()=>run(f));await assert.rejects(()=>qualify(f));});
for(const value of [undefined,'','unclaimed-v1','closed-v1','held-v1 '])test('status rejects non-held input '+String(value),async t=>{const f=await fixture(t,'epoch-hold-status');if(value===undefined)delete f.env.TALLYMAN_STAGING_GATE_HOLD;else f.env.TALLYMAN_STAGING_GATE_HOLD=value;await assert.rejects(()=>status(f));assert.equal(f.calls.length,0);});
test('status refuses injected other inputs, credentials, partial native proof or drift',async t=>{for(const edit of [f=>f.event.inputs={phase:'pilot-prepare'},f=>f.env.CLOUDFLARE_API_TOKEN='fictional',f=>f.env.ACCESS_SERVICE_TOKEN_ID='fictional',f=>f.env.TALLYMAN_GATE_EVIDENCE_TOKEN='fictional',f=>f.env.GITHUB_RUN_ATTEMPT='2',f=>f.routes['/branches/main'].protected=false,f=>f.routes['/environments/staging/deployment-branch-policies?per_page=100'].branch_policies[0].name='*',f=>f.routes['/actions/runs/12/attempts/1'].display_title='other']){const f=await fixture(t,'epoch-hold-status');edit(f);await f.write();await assert.rejects(()=>status(f));}});

test('status never obtains genuine timed admission identity or projects incomplete current timing',async t=>{const f=await fixture(t,'epoch-hold-status');f.routes['/actions/runs/12/attempts/1'].created_at='2026-12-30T00:00:00Z';const r=await status(f);assert.equal(r.gateAdmission,false);const {readControllerReportedStart}=await import('../../scripts/gates/controller-provenance.mjs');assert.throws(()=>readControllerReportedStart(r));});

async function preclaimFixture(t){
 const f=await fixture(t,'preclaim'),r=f.routes['/actions/runs/12/attempts/1'],j=f.routes['/actions/runs/12/attempts/1/jobs?per_page=100'].jobs[0],s=j.steps[0];
 Object.assign(r,{created_at:'2026-12-30T00:00:00Z',run_started_at:'2026-12-30T00:00:01Z'});
 Object.assign(j,{started_at:'2026-12-30T00:00:02Z',completed_at:null});
 Object.assign(s,{number:4,started_at:'2026-12-30T00:00:03Z',completed_at:null});
 return f;
}
const preclaim=f=>verifyPreclaimNative({env:f.env,fetcher:f.fetcher});
test('distinct prospective current preclaim native reader repeats strict metadata and never emits gate controller brand',async t=>{
 const f=await preclaimFixture(t),r=await preclaim(f);
 assert.ok(isVerifiedPreclaimNative(r)&&Object.isFrozen(r));assert.equal(isVerifiedPreclaimNative({...r}),false);
 assert.equal(isVerifiedGateController(r),false);assert.throws(()=>readControllerReportedStart(r));
 assert.equal(r.effectAuthority,false);assert.equal(r.holdDelivery,'unclaimed_snapshot_only');assert.equal(r.markerRows,'not_evaluated');
 assert.equal(r.ownerReview,'not_evaluated');assert.equal(r.headroom,'not_qualified');assert.equal(r.quiescence,'not_evaluated');
 assert.equal(readPreclaimReportedStart(r).stepStartedAtMs,Date.parse('2026-12-30T00:00:03Z'));
 assert.throws(()=>readPreclaimReportedStart({...r}));assert.equal(f.calls.length,14);
 await assert.rejects(run(f));await assert.rejects(qualify(f));await assert.rejects(status(f));
 assert.equal(f.calls.length,14);
});
test('prospective preclaim rejects wrong context, hold, event, forbidden secrets and arbitrary arguments before native reads',async t=>{
 for(const edit of [
  f=>f.env.GITHUB_JOB='epoch-claim',f=>f.env.GITHUB_WORKFLOW_REF+='x',f=>f.env.GITHUB_RUN_ATTEMPT='2',
  f=>f.env.TALLYMAN_STAGING_GATE_HOLD='held-v1',f=>delete f.env.TALLYMAN_STAGING_GATE_HOLD,
  f=>f.env.TARGET_ENVIRONMENT='production',f=>f.env.GH_TOKEN='fictional\n',f=>f.env.GITHUB_EVENT_PATH+='.other',f=>f.event.inputs={phase:'pilot-prepare'},
  f=>f.event.workflow='other.yml',f=>f.event.repository={...repo,id:99},
  ...['DATAFORSEO_APIKEY_BASE64','MONITORING_ACCESS_SERVICE_TOKEN_ID','CLOUDFLARE_API_TOKEN','CLOUDFLARE_ACCOUNT_ID','CF_API_TOKEN','ACCESS_SERVICE_TOKEN_ID','ACCESS_SERVICE_TOKEN_SECRET','TALLYMAN_ACCESS_EMAILS','TALLYMAN_GATE_EVIDENCE_TOKEN','TALLYMAN_GATE_EVIDENCE_PROOF_PIN'].map(k=>f=>f.env[k]='fictional'),
 ]){const f=await preclaimFixture(t);edit(f);await f.write();await assert.rejects(preclaim(f));assert.equal(f.calls.length,0);}
 const f=await preclaimFixture(t);await assert.rejects(verifyPreclaimNative({env:f.env}));await assert.rejects(verifyPreclaimNative({env:f.env,fetcher:f.fetcher,phase:'other'}));assert.equal(f.calls.length,0);
 const raw=JSON.stringify(f.event).replace('{','{"ref":"other",');await writeFile(f.path,raw);await assert.rejects(preclaim(f));assert.equal(f.calls.length,0);
});
test('prospective preclaim rejects malformed/ambiguous native metadata, missing start and invalid step without a brand',async t=>{
 for(const mutate of [
  f=>f.routes['/branches/main'].protected=false,
  f=>f.routes['/environments/staging/deployment-branch-policies?per_page=100'].branch_policies[0].name='*',
  f=>f.routes['/actions/runs/12/attempts/1'].display_title='other',
  f=>f.routes['/actions/runs/12/attempts/1'].run_attempt=2,
  f=>f.routes['/actions/runs/12/attempts/1/jobs?per_page=100'].total_count=2,
  f=>f.routes['/actions/runs/12/attempts/1/jobs?per_page=100'].jobs[0].steps[0].status='completed',
  f=>delete f.routes['/actions/runs/12/attempts/1'].created_at,
  f=>{const r=f.routes['/actions/runs/12/attempts/1'],j=f.routes['/actions/runs/12/attempts/1/jobs?per_page=100'].jobs[0];delete r.created_at;delete r.run_started_at;delete j.started_at;delete j.steps[0].started_at;},
 ]){const f=await preclaimFixture(t);mutate(f);await assert.rejects(preclaim(f));}
 for(const respond of [()=>new Response('{"id":1,"id":2}'),()=>new Response('x'.repeat(1024**2+1)),()=>new Response(null,{status:403}),()=>new Response(null,{status:302,headers:{location:'https://example.test'}}),()=>new Response('{}',{headers:{link:'<other>; rel="next"'}})]){
  const f=await preclaimFixture(t);await assert.rejects(verifyPreclaimNative({env:f.env,fetcher:async()=>respond()}));
 }
});
test('prospective preclaim rejects repeat branch/environment/run identity or event drift; legacy mode remains distinct',async t=>{
 for(const change of [
  f=>f.routes['/branches/main'].commit.sha='b'.repeat(40),
  f=>f.routes['/environments/staging'].id++,
  f=>f.routes['/environments/staging'].protection_rules=[],
  f=>f.routes['/actions/runs/12/attempts/1/jobs?per_page=100'].jobs[0].id++,
  f=>f.routes['/actions/runs/12/attempts/1/jobs?per_page=100'].jobs[0].steps[0].started_at='2026-12-30T00:00:04Z',
  f=>{f.env.TALLYMAN_STAGING_GATE_HOLD='held-v1';},
 ]){const f=await preclaimFixture(t);let n=0;const fetcher=async(...args)=>{const r=await f.fetcher(...args);if(++n===7)change(f);return r;};await assert.rejects(verifyPreclaimNative({env:f.env,fetcher}));}
 const f=await preclaimFixture(t);await assert.rejects(verifyPreclaimNative({env:f.env,fetcher:async(...args)=>{const r=await f.fetcher(...args);if(args[0].endsWith('/branches/main')){f.event.inputs={arbitrary:'other'};await f.write();}return r;}}));
 const gate=await fixture(t,'epoch-claim');await assert.rejects(preclaim(gate));assert.equal(gate.calls.length,0);
});

test('strict qualification requires four complete native reported starts and unique step; failure is categorical',async t=>{
 const f=await fixture(t,'controller-qualification'),r=f.routes['/actions/runs/12/attempts/1'],j=f.routes['/actions/runs/12/attempts/1/jobs?per_page=100'].jobs[0],s=j.steps[0];
 const refused=async code=>{let e;try{await qualify(f);}catch(error){e=error;}assert.deepEqual(qualificationFailure(e),{controllerQualification:'failed',reason:code,gateAdmission:false});};
 delete r.created_at;await refused('gate_controller_reported_start_unverified');
 delete r.run_started_at;delete j.started_at;delete s.started_at;await refused('gate_controller_reported_start_unavailable');
 Object.assign(r,{created_at:'2026-12-30T00:00:00Z',run_started_at:'2026-12-30T00:00:01Z'});
 Object.assign(j,{started_at:'2026-12-30T00:00:02Z'});
 for(const bad of ['2026-02-30T00:00:03Z','2026-12-30T00:00:01Z',null]){
  s.started_at=bad;await refused('gate_controller_reported_start_unverified');
 }
 s.started_at='2026-12-30T00:00:03Z';s.number=0;await refused('gate_controller_reported_start_unverified');
 s.number=4;s.completed_at='2026-12-30T00:00:04Z';await refused('gate_controller_reported_start_unverified');
 assert.equal(qualificationFailure({code:'private arbitrary error details'}).reason,'unverified');
});
test('strict qualification independently rejects ambiguous event/API wire, redirection and pagination',async t=>{
 for(const invalid of [
  e=>JSON.stringify(e).replace('{','{"ref":"other",'),
  e=>'\uFEFF'+JSON.stringify(e),
 ]){const f=await fixture(t,'controller-qualification');await writeFile(f.path,invalid(f.event));await assert.rejects(qualify(f),{code:'gate_controller_event_invalid'});assert.equal(f.calls.length,0);}
 for(const bad of [
  ()=>new Response('{"id":45,"\\u0069d":45}'),
  ()=>new Response('\uFEFF{}'),
  ()=>new Response(new Uint8Array([0xff])),
  ()=>new Response('x'.repeat(1024**2+1)),
  ()=>new Response(null,{status:302,headers:{location:'https://example.test'}}),
  ()=>new Response('{}',{headers:{link:'<other>; rel="next"'}}),
  ()=>{throw Error('private native detail');},
 ]){const f=await fixture(t,'controller-qualification');await assert.rejects(qualifyGateController({env:f.env,fetcher:async()=>bad()}),{code:'gate_controller_native_unavailable'});}
});
test('strict qualification repeats its own exact native context and rejects branch/env/job/timing drift without any brand',async t=>{
 for(const change of [
  f=>f.routes['/environments/staging'].id++,
  f=>f.routes['/environments/staging'].protection_rules=[],
  f=>f.routes['/actions/runs/12/attempts/1/jobs?per_page=100'].jobs[0].id++,
  f=>f.routes['/actions/runs/12/attempts/1/jobs?per_page=100'].jobs[0].steps[0].started_at='2026-12-30T00:00:04Z',
 ]){const f=await fixture(t,'controller-qualification');let n=0;await assert.rejects(qualifyGateController({env:f.env,fetcher:async(...args)=>{const r=await f.fetcher(...args);if(++n===7)change(f);return r;}}),{code:'gate_controller_qualification_drift'});}
 for(const change of [f=>f.routes['/branches/main'].protected=false,f=>f.env.TALLYMAN_STAGING_GATE_HOLD='held-v1',f=>f.env.GH_TOKEN='other-fictional']){
  const f=await fixture(t,'controller-qualification');let n=0;await assert.rejects(qualifyGateController({env:f.env,fetcher:async(...args)=>{const r=await f.fetcher(...args);if(++n===7)change(f);return r;}}));
 }
 const f=await fixture(t,'controller-qualification');await assert.rejects(qualifyGateController({env:f.env,fetcher:f.fetcher,mode:'preclaim'}));assert.equal(f.calls.length,0);
 const pre=await fixture(t,'preclaim');await assert.rejects(qualify(pre));assert.equal(pre.calls.length,0);
});

test('strict held native groups reject wire ambiguity, metadata drift and changed input; distinct genuine pair only',async t=>{
 for(const kind of ['gate-phase','epoch-claim']){
 for(const [path,key] of [['/environments/staging/deployment-branch-policies?per_page=100','branch_policies'],['/actions/runs/12/attempts/1/jobs?per_page=100','jobs']]){const malformed=await fixture(t,kind),value=malformed.routes[path][key];malformed.routes[path][key]={length:1,0:value[0]};await assert.rejects(run(malformed));}
 const f=await fixture(t,kind),a=await run(f),b=await run(f);assert.ok(sameVerifiedGateController(a,b));assert.ok(!sameVerifiedGateController(a,a));assert.ok(!sameVerifiedGateController(a,{...b}));
 f.routes['/environments/staging'].id++;const changed=await run(f);assert.deepEqual(changed,a);assert.ok(!sameVerifiedGateController(changed,a));
 for(const edit of [x=>x.routes['/environments/staging'].id++,x=>x.routes['/environments/staging'].protection_rules=[],x=>x.routes['/actions/runs/12/attempts/1/jobs?per_page=100'].jobs[0].steps[0].started_at='2026-12-30T00:00:04Z',x=>x.env.GH_TOKEN='changed']){
  const x=await fixture(t,kind);let n=0;await assert.rejects(verifyGateController({env:x.env,fetcher:async(...args)=>{const response=await x.fetcher(...args);if(++n===7)edit(x);return response;}}));
 }
 for(const response of [()=>new Response('{"id":1,"id":45}'),()=>new Response('{"id":1,"\\u0069d":45}'),()=>new Response('{}',{headers:{link:'<other>; rel="next"'}}),()=>new Response(null,{status:302})])
  await assert.rejects(verifyGateController({env:f.env,fetcher:response}));
 await assert.rejects(verifyGateController({env:f.env,fetcher:f.fetcher,mode:'held'}));
 f.env.GH_TOKEN='unsafe\n';await assert.rejects(run(f));
 }
});
