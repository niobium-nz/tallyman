import test from 'node:test';
import assert from 'node:assert/strict';
import {deriveFetchWorkload,verifyFetchWorkload} from '../../scripts/gates/fetch-workload-proof.mjs';
import {sha256} from '../../scripts/gates/evaluate.mjs';
import {NOW} from './fixtures.mjs';
import {malformedMarkerCandidates,duplicatedMarkerVersion} from './log-marker-fixtures.mjs';
const payload=(overrides={})=>({event:'tallyman_fetch_workload',schemaVersion:1,firstHandledEvent:false,remoteJwks:'not_observed',route:'status',responseStatus:200,assetBindingCompleted:false,assetCache:'unknown',gridSize:null,gridPoints:null,gridMeasured:null,historyRows:null,d1Statements:1,d1RowsRead:3,d1RowsWritten:0,...overrides});
const bytes=raw=>Buffer.from(JSON.stringify(raw,null,2)+'\n');
const derive=raw=>{const b=bytes(raw);return deriveFetchWorkload(b,{rawProofSha256:sha256(b),now:NOW});};
function fixture(id='fetch_cold_auth'){
 const scenario={id,workerName:'tallyman-staging',versionId:'fictional-version',from:NOW-60000,to:NOW-1000,expectedInvocations:100},events=[];
 for(let i=0;i<100;i++){
  const common={timestamp:NOW-5000+i,$workers:{scriptName:scenario.workerName,scriptVersion:{id:scenario.versionId},eventType:'fetch',requestId:'fictional-request-'+i}};
  events.push({...structuredClone(common),$metadata:{type:'cf-worker-event',id:'fictional-event-'+i,requestId:'fictional-request-'+i},$workers:{...common.$workers,cpuTimeMs:0,wallTimeMs:20,outcome:'ok',event:{request:{url:'https://fixture.invalid/fictional-private?jwt=fictional-token'},response:{status:200}}},source:{message:'fictional-private'}});
  const v=payload(i===0?{firstHandledEvent:true,remoteJwks:'response_200_observed'}:{});
  events.push({...structuredClone(common),$metadata:{type:'cf-worker-log',id:'fictional-log-'+i,requestId:'fictional-request-'+i,level:'log'},source:i%2?JSON.stringify(v):v});
 }
 return {source:'cloudflare_workers_logs',capturedAt:NOW,scenario,pages:[{success:true,result:{run:{status:'COMPLETED'},events:{count:events.length,events}}}]};
}
const all=r=>r.pages[0].result.events.events,log=r=>all(r)[1],inv=r=>all(r)[0];
function append(r,e){all(r).push(e);r.pages[0].result.events.count++;}
test('correlates every native request, exact field, private hashes, no platform cold or network assertion',()=>{
 const r=fixture(),v=derive(r);
 assert.equal(v.coverage,'complete_observation');assert.equal(v.summary.invocations,100);assert.equal(v.summary.reportedModuleFirstEvents,1);assert.equal(v.summary.reportedJwks200Observations,1);assert.equal(v.summary.representativeCandidates,1);assert.equal(v.summary.moduleFirstJwksCandidates,1);assert.equal(v.summary.correlatedJwks200Observations,1);
 assert.equal(v.platformCold,'not_evaluated');assert.equal(v.physicalNetwork,'not_evaluated');assert.equal(v.gateAcceptance,'not_evaluated');assert.equal(v.effectAuthority,false);
 assert.equal(v.invocations.find(x=>x.id===sha256('fictional-request-0')).observation.remoteJwks,'response_200_observed');
 for(const s of ['fictional-request-','fictional-event-','fictional-log-','fictional-private','fictional-token','https://'])assert.ok(!JSON.stringify(v).includes(s));
 const b=bytes(r),options={rawProofSha256:sha256(b),now:NOW};assert.equal(verifyFetchWorkload(b,v,options),true);
 assert.throws(()=>verifyFetchWorkload(b,{...v,summary:{...v.summary,reportedJwks200Observations:99}},options));assert.throws(()=>deriveFetchWorkload(b,{...options,rawProofSha256:'0'.repeat(64)}));assert.throws(()=>deriveFetchWorkload(Buffer.from(JSON.stringify(r)),{rawProofSha256:sha256(JSON.stringify(r)),now:NOW}));
});
test('generic failure, missing workload and unknown D1/native status retained in complete population, not accepted',()=>{
 const r=fixture();inv(r).$workers.outcome='exceededCpu';inv(r).$workers.cpuTimeMs=10;delete inv(r).$workers.event.response;
 all(r).splice(1,1);r.pages[0].result.events.count--;
 const ordinary=structuredClone(all(r)[1]);ordinary.$metadata={type:'cf-worker-log',id:'generic-error',requestId:'fictional-request-0',level:'error',error:'fictional-sensitive'};ordinary.$workers.requestId='fictional-request-0';ordinary.source='fictional-secret';append(r,ordinary);
 const next=all(r).find(e=>e.$metadata.id==='fictional-log-1');next.source=payload({d1RowsRead:null,d1RowsWritten:null,remoteJwks:'ambiguous_concurrent'});
 r.pages[0].result.events.series=[{data:[{sampleInterval:1,interval:1,count:100,errors:2}]}];
 const v=derive(r),failed=v.invocations.find(x=>x.id===sha256('fictional-request-0'));
 assert.equal(v.invocations.length,100);assert.equal(failed.outcome,'exceededCpu');assert.equal(failed.cpuMs,10);assert.equal(failed.observation,null);assert.equal(failed.logErrorCount,1);assert.equal(failed.nativeStatus,null);
 assert.equal(v.coverage,'incomplete_observation');assert.equal(v.summary.missingWorkload,1);assert.equal(v.summary.failedInvocations,1);assert.equal(v.summary.seriesErrorReported,true);assert.equal(v.summary.representativeCandidates,0);assert.ok(!JSON.stringify(v).includes('fictional-secret'));
});
test('duplicates, aliases, missing requestId, truncation and malformed workload refuse; no fallback',()=>{
 for(const change of [
  r=>delete log(r).$metadata.requestId,r=>log(r).$workers.requestId='different',r=>log(r).$workers.scriptName='other',r=>log(r).$workers.scriptVersion.id='other',r=>log(r).$workers.eventType='queue',
  r=>delete log(r).source.remoteJwks,r=>log(r).source.remoteJwks='inferred_cold',r=>log(r).source.extra='secret',r=>log(r).source.firstHandledEvent=1,r=>log(r).source.d1Statements=-0,
  r=>log(r).source.d1RowsRead=null,r=>log(r).source.d1Statements=4,r=>log(r).source.gridSize=9,r=>log(r).source.assetBindingCompleted=true,r=>log(r).source.assetCache='hit',
  r=>log(r).source.historyRows=51,r=>log(r).source.responseStatus=503,r=>{log(r).$metadata.message=JSON.stringify(log(r).source);log(r).source='unexpected';},
  r=>log(r).source={message:JSON.stringify(log(r).source)},r=>log(r).source=JSON.stringify(JSON.stringify(log(r).source)),
  r=>{const e=structuredClone(log(r));e.$metadata.id='duplicate-log';append(r,e);},
  r=>{const e=structuredClone(inv(r));e.$metadata.id='duplicate-invocation';append(r,e);},
  r=>log(r).$workers.truncated=true,r=>r.pages[0].result.events.count++,r=>r.pages[0].result.statistics={abr_level:2},
 ]){const r=fixture();change(r);assert.throws(()=>derive(r));}
});
test('asset/cache, max grid and history observations bounded; unknowns retained rather than inferred',()=>{
 const a=fixture('fetch_protected_assets');for(const e of all(a))if(e.$metadata.type==='cf-worker-log')e.source=payload({route:'asset',assetBindingCompleted:true,assetCache:'unknown',d1Statements:0,d1RowsRead:0});
 const x=derive(a);assert.equal(x.summary.representativeCandidates,100);assert.ok(x.invocations.every(r=>r.observation.assetCache==='unknown'));
 const g=fixture('fetch_max_grid');for(const e of all(g))if(e.$metadata.type==='cf-worker-log')e.source=payload({route:'grid',gridSize:9,gridPoints:81,gridMeasured:0,d1Statements:3});
 all(g)[1].source=payload({route:'history',historyRows:50,d1Statements:2});
 const y=derive(g);assert.equal(y.summary.representativeCandidates,100);assert.equal(y.summary.grid9x9Candidates,99);assert.equal(y.summary.boundedHistoryCandidates,1);assert.ok(y.invocations.some(r=>r.observation.gridMeasured===0));assert.ok(y.invocations.some(r=>r.observation.historyRows===50));
 all(g)[3].source=payload({route:'grid',gridSize:9,gridPoints:82,gridMeasured:0,d1Statements:3});assert.throws(()=>derive(g));
});

test('native status absence, unrecognized platform outcome and unexpected D1 write remain incomplete without exposing error text',()=>{
 const r=fixture();inv(r).$workers.event=null;inv(r).$workers.outcome='fictional-private-outcome';log(r).source=payload({d1RowsWritten:1});
 const v=derive(r),row=v.invocations.find(x=>x.id===sha256('fictional-request-0'));
 assert.equal(v.coverage,'incomplete_observation');assert.equal(row.nativeStatus,null);assert.equal(row.outcome,'other');assert.equal(row.observation.d1RowsWritten,1);assert.equal(row.representativeCandidate,false);assert.ok(!JSON.stringify(v).includes('fictional-private-outcome'));
});

test('history-only is never 9x9; raw first/JWKS fields are not qualified attribution in failed or incomplete rows',()=>{
 const h=fixture('fetch_max_grid');for(const e of all(h))if(e.$metadata.type==='cf-worker-log')e.source=payload({route:'history',historyRows:50,d1Statements:2});
 const history=derive(h);assert.equal(history.summary.boundedHistoryCandidates,100);assert.equal(history.summary.grid9x9Candidates,0);assert.equal(history.summary.representativeCandidates,100);assert.equal(history.gateAcceptance,'not_evaluated');
 const r=fixture();log(r).source=payload({firstHandledEvent:true,remoteJwks:'response_200_observed',d1RowsWritten:1});
 const l2=all(r)[3];l2.source=payload({firstHandledEvent:true,remoteJwks:'response_200_observed'});all(r)[2].$workers.outcome='exception';
 const l3=all(r)[5];l3.source=payload({firstHandledEvent:true,remoteJwks:'response_200_observed',d1RowsRead:null,d1RowsWritten:null});
 const v=derive(r);assert.equal(v.summary.reportedModuleFirstEvents,3);assert.equal(v.summary.reportedJwks200Observations,3);assert.equal(v.summary.correlatedJwks200Observations,0);assert.equal(v.summary.moduleFirstJwksCandidates,0);assert.equal(v.summary.representativeCandidates,0);
});
test('unassociated native series errors suppress candidate attribution while preserving raw reported counts',()=>{
 const r=fixture();r.pages[0].result.events.series=[{data:[{sampleInterval:1,interval:1,count:100,errors:1}]}];
 const v=derive(r);assert.equal(v.summary.reportedModuleFirstEvents,1);assert.equal(v.summary.reportedJwks200Observations,1);assert.equal(v.summary.correlatedJwks200Observations,0);assert.equal(v.summary.moduleFirstJwksCandidates,0);assert.equal(v.summary.seriesErrorReported,true);assert.equal(v.coverage,'incomplete_observation');assert.equal(v.invocations.length,100);
});

const omitted=['gridSize','gridPoints','gridMeasured','historyRows'];
function nativeStructured(e,value){
 e.$metadata.type='cf-worker';e.source={...value};for(const k of omitted)delete e.source[k];
}
test('observed structured native cf-worker custom shape joins all exact request IDs and restores only four route-inapplicable nulls',()=>{
 const r=fixture(),variants=[
  payload({firstHandledEvent:true,remoteJwks:'response_200_observed',route:'status',d1RowsRead:97}),
  payload({route:'businesses',d1RowsRead:4}),
  payload({route:'api_other',responseStatus:404,d1Statements:0,d1RowsRead:0}),
  payload({route:'asset',assetBindingCompleted:true,assetCache:'unknown',d1Statements:0,d1RowsRead:0})
 ];
 for(let i=0;i<100;i++){const v=variants[i%variants.length];nativeStructured(all(r)[2*i+1],v);all(r)[2*i].$workers.event.response.status=v.responseStatus;}
 all(r)[0].$workers.cpuTimeMs=11;
 const b=bytes(r),v=derive(r);assert.equal(v.invocations.length,100);
 assert.equal(v.summary.missingWorkload,0);assert.equal(v.summary.failedInvocations,25);assert.equal(v.summary.reportedJwks200Observations,25);
 assert.equal(v.summary.moduleFirstJwksCandidates,25);assert.equal(v.coverage,'incomplete_observation');assert.equal(v.gateAcceptance,'not_evaluated');
 const row=v.invocations.find(x=>x.id===sha256('fictional-request-0'));assert.equal(row.cpuMs,11);assert.equal(row.observation.d1RowsRead,97);assert.equal(row.observation.remoteJwks,'response_200_observed');assert.equal(row.platformCold,'not_evaluated');
 for(const x of v.invocations)for(const k of omitted)assert.equal(x.observation[k],null);
 assert.ok(all(r).filter(e=>e.$metadata.type==='cf-worker').every(e=>omitted.every(k=>!Object.hasOwn(e.source,k))));
 assert.equal(v.rawProofSha256,sha256(b));assert.equal(verifyFetchWorkload(b,v,{rawProofSha256:sha256(b),now:NOW}),true);
});
test('native classifier supports complete explicit producer records but never infers omitted grid/history/keywords or D1 values',()=>{
 const full=fixture('fetch_max_grid');
 for(let i=0;i<100;i++){
  const e=all(full)[i*2+1];e.$metadata.type='cf-worker';e.source=payload(i%2?{route:'history',historyRows:50,d1Statements:2}:{route:'grid',gridSize:9,gridPoints:81,gridMeasured:0,d1Statements:3});
 }
 const v=derive(full);assert.equal(v.summary.grid9x9Candidates,50);assert.equal(v.summary.boundedHistoryCandidates,50);
 for(const route of ['grid','history','keywords']){
  const r=fixture();nativeStructured(log(r),payload({route}));assert.throws(()=>derive(r));
 }
 for(const change of [
  e=>e.source.gridSize=null, // partial all-four omission
  e=>e.source.historyRows=0,
  e=>delete e.source.d1RowsRead,
  e=>delete e.source.d1RowsWritten,
  e=>delete e.source.d1Statements,
  e=>delete e.source.remoteJwks,
  e=>e.source.extra='fictional',
  e=>e.source.route='unknown',
  e=>e.source=JSON.stringify(e.source),
  e=>e.source={message:JSON.stringify(e.source)},
  e=>e.$metadata.type='cf-worker-log',
  e=>e.$metadata.type='other',
  e=>e.$metadata.requestId='orphan',
  e=>e.$workers.requestId='different',
  e=>e.$workers.eventType='scheduled',
  e=>e.$workers.scriptVersion.id='other-version',
  e=>e.$workers.truncated=true
 ]){
  const r=fixture();nativeStructured(log(r),payload());change(log(r));assert.throws(()=>derive(r));
 }
});
test('actual custom type keeps duplicate, error, incomplete count and timestamp refusals or diagnostics unchanged',()=>{
 const r=fixture();nativeStructured(log(r),payload({firstHandledEvent:true,remoteJwks:'response_200_observed'}));log(r).$metadata.error='fictional-secret';
 const v=derive(r);assert.equal(v.summary.failedInvocations,1);assert.equal(v.summary.reportedJwks200Observations,1);assert.equal(v.summary.correlatedJwks200Observations,0);assert.equal(v.summary.moduleFirstJwksCandidates,0);
 assert.ok(!JSON.stringify(v).includes('fictional-secret'));
 for(const change of [
  x=>{const e=structuredClone(log(x));e.$metadata.id='duplicate-native';append(x,e);},
  x=>{const e=structuredClone(log(x));e.$metadata.id='mixed-duplicate';e.$metadata.type='cf-worker-log';e.source=payload();append(x,e);},
  x=>x.pages[0].result.events.count++,
  x=>log(x).timestamp=x.scenario.to+1,
  x=>log(x).$metadata.id=inv(x).$metadata.id,
  x=>x.pages[0].result.statistics={abr_level:2}
 ]){const q=fixture();nativeStructured(log(q),payload());change(q);assert.throws(()=>derive(q));}
});


test('duplicate, shadowed and malformed escaped Fetch marker text cannot replace or hide beside a valid record',()=>{
 const base=fixture(), value=log(base).source;
 for(const source of malformedMarkerCandidates('tallyman_fetch_workload')){
  const r=fixture(),extra=structuredClone(log(r));extra.$metadata.id='ambiguous-extra';extra.source=source;append(r,extra);assert.throws(()=>derive(r));
  const m=fixture(),other=structuredClone(log(m));other.$metadata.id='ambiguous-message';other.source='ordinary';other.$metadata.message=source;append(m,other);assert.throws(()=>derive(m));
 }
 log(base).source=duplicatedMarkerVersion(value);assert.throws(()=>derive(base));
 const valid=fixture();log(valid).source=JSON.stringify(log(valid).source);assert.equal(derive(valid).invocations.length,100);
});
