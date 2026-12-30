import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readWorkerAnalytics } from '../../scripts/ops/worker-analytics.mjs';
const accountId='a'.repeat(32), workerName='tallyman-staging', scriptTag='synthetic-worker-tag';
const oldVersion='11111111-1111-4111-8111-111111111111', newVersion='22222222-2222-4222-8222-222222222222';
const start=Date.parse('2026-12-30T00:00:00Z')/1000,end=start+3600;
const minute='2026-12-30T00:30:00Z', older='2026-12-30T00:00:00.000Z';
function row(status,requests,version=null,when=minute,sampleInterval=3) {
  return {dimensions:{datetimeMinute:when,eventType:'fetch',httpResponseStatus:status,
    ...(version?{scriptName:workerName,scriptTag,scriptVersion:version}:{})},sum:{requests},avg:{sampleInterval}};
}
function fixture(){
 const node={owned:[row(503,7000,newVersion),row(0,3000,oldVersion),row(200,2,oldVersion,older)],
  accountTotals:[row(503,8000),row(0,4000),row(200,12,null,older)],ownedUnknown:[],accountUnknown:[]};
 let calls=0;
 const fetcher=async(url,opts)=>{
  calls++;assert.equal(url,'https://api.cloudflare.com/client/v4/graphql');assert.equal(opts.method,'POST');assert.equal(opts.redirect,'error');
  const body=JSON.parse(opts.body),q=body.query;
  assert.deepEqual(body.variables,{accountTag:accountId,workerName,scriptTag});
  assert.match(q,/owned: workersInvocationsAdaptive\(limit: 2048, filter: \{ scriptName: \$workerName, scriptTag: \$scriptTag, eventType: "fetch"/);
  assert.match(q,/accountTotals: workersInvocationsAdaptive\(limit: 2048, filter: \{ eventType: "fetch"/);
  assert.match(q,/datetime_geq: "2026-12-30T00:00:00.000Z", datetime_lt: "2026-12-30T01:00:00.000Z"/);
  assert.doesNotMatch(q,/httpResponseStatus\s*:|status\s*:|scriptVersion\s*:/);
  assert.match(q,/ownedUnknown: workersInvocationsAdaptive\(limit: 1, filter: \{ scriptName: \$workerName, scriptTag: \$scriptTag, eventType: "unknown"/);
  assert.match(q,/accountUnknown: workersInvocationsAdaptive\(limit: 1, filter: \{ eventType: "unknown"/);
  assert.match(q,/accountTotals:.*dimensions \{ datetimeMinute eventType httpResponseStatus \}/);
  return Response.json({errors:null,data:{viewer:{accounts:[node]}}});
 };
 const run=(overrides={})=>readWorkerAnalytics({token:'synthetic',accountId,workerName,scriptTag,now:()=>end,fetcher,...overrides});
 return {node,run,requests:()=>calls};
}
test('fetch-only query retains HTTP failures/no response and all old/current owned versions, without rescaling ABR totals',async()=>{
 const f=fixture(),result=await f.run();assert.equal(f.requests(),1);assert.equal(result.owned.value,10002);assert.equal(result.account.value,12012);
 assert.equal(result.start,start);assert.equal(result.end,end);assert.equal(result.observedAt,end);
 assert.doesNotMatch(JSON.stringify(result),/synthetic-worker-tag|tallyman-staging|11111111|22222222|aaaaaa/);
});
for(const [name,change] of [
 ['empty',n=>{n.owned=[];}],['zero request',n=>{n.owned[0].sum.requests=0;}],['negative',n=>{n.owned[0].sum.requests=-1;}],
 ['overflow',n=>{n.owned[0].sum.requests=Number.MAX_SAFE_INTEGER;}],['truncation',n=>{n.owned=Array(2048).fill(n.owned[0]);}],
 ['duplicate',n=>{n.owned.splice(1,0,structuredClone(n.owned[0]));}],['wrong UTC',n=>{n.owned[0].dimensions.datetimeMinute='2026-12-29T23:59:00Z';}],
 ['end-exclusive minute',n=>{n.owned[0].dimensions.datetimeMinute='2026-12-30T01:00:00Z';}],
 ['wrong type',n=>{n.owned[0].dimensions.eventType='queue';}],['unknown returned',n=>{n.ownedUnknown=[{dimensions:{eventType:'unknown'},sum:{requests:1}}];}],
 ['unknown zero row ambiguous',n=>{n.ownedUnknown=[{dimensions:{eventType:'unknown'},sum:{requests:0}}];}],
 ['wrong Worker',n=>{n.owned[0].dimensions.scriptName='tallyman-production';}],['wrong tag',n=>{n.owned[0].dimensions.scriptTag='wrong-script-tag';}],
 ['missing version',n=>{delete n.owned[0].dimensions.scriptVersion;}],['invalid version',n=>{n.owned[0].dimensions.scriptVersion='unknown';}],
 ['zero sampling interval',n=>{n.owned[0].avg.sampleInterval=0;}],['invalid sample interval',n=>{n.owned[0].avg.sampleInterval='2';}],
 ['missing sample metadata',n=>{delete n.owned[0].avg;}],['bad HTTP status',n=>{n.owned[0].dimensions.httpResponseStatus=99;}],
 ['non-minute timestamp',n=>{n.owned[0].dimensions.datetimeMinute='2026-12-30T00:30:01Z';}],
]) test('owned '+name+' is unknown without invalidating independent account estimate',async()=>{
 const f=fixture();change(f.node);const r=await f.run();assert.deepEqual(r.owned,{value:null,reason:'incomplete'});assert.equal(r.account.value,12012);
});
for(const [name,change] of [
 ['omission',n=>{n.accountTotals=[];}],['unknown event',n=>{n.accountUnknown=[{dimensions:{eventType:'unknown'},sum:{requests:3}}];}],
 ['unrelated script detail',n=>{n.accountTotals[0].dimensions.scriptName='private-other-worker';}],
 ['less than owned',n=>{n.accountTotals=[row(200,9)];}],
]) test('account '+name+' is unknown without invalidating owned estimate',async()=>{
 const f=fixture();change(f.node);const r=await f.run();assert.equal(r.owned.value,10002);assert.deepEqual(r.account,{value:null,reason:'incomplete'});
});
test('missing unknown-probe alias cannot silently pass',async()=>{const f=fixture();delete f.node.ownedUnknown;const r=await f.run();assert.equal(r.owned.value,null);assert.equal(r.account.value,null);});
for(const [label,fetcher,reason] of [
 ['403',async()=>new Response('private response',{status:403}),'permission_denied'],
 ['GraphQL error',async()=>Response.json({errors:[{message:'private data'}],data:{}}),'unavailable'],
 ['redirect',async()=>new Response('',{status:302}),'unavailable'],
 ['oversized',async()=>new Response('x'.repeat(1048577)),'incomplete'],
 ['network',async()=>{throw Error('private data');},'unavailable'],
 ['two accounts',async()=>Response.json({errors:null,data:{viewer:{accounts:[{},{}]}}}),'incomplete'],
]) test(label+' is fail-closed, no replay',async()=>{
 const f=fixture();let calls=0;const result=await f.run({fetcher:async(...args)=>{calls++;return fetcher(...args);}});
 assert.equal(calls,1);assert.deepEqual(result.owned,{value:null,reason});assert.deepEqual(result.account,{value:null,reason});
});
test('no query at midnight or with arbitrary target',async()=>{
 const f=fixture();for(const override of [{now:()=>start},{workerName:'arbitrary'},{scriptTag:'bad tag'}]) assert.equal((await f.run(override)).owned.value,null);
 assert.equal(f.requests(),0);
});
