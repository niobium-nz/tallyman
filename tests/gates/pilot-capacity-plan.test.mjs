import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {USAGE_METRICS} from '../../src/worker/usage.ts';
import {PILOT_FORECAST,buildPilotCapacityReview,projectPilotDatabaseInventory,pilotLedgerDisposition} from '../../scripts/gates/pilot-capacity-plan.mjs';
import {runPilotCapacity} from '../../scripts/gates/pilot-capacity-runner.mjs';
const NOW=Date.parse('2027-01-02T06:00:00Z'),sec=NOW/1000,day=Math.floor(sec/86400)*86400;
const observation=()=>({version:1,environment:'staging',workerName:'tallyman-staging',databaseId:'fixture-db',queueId:'fixture-queue',capturedAt:sec,
 metrics:Object.fromEntries(Object.entries(USAGE_METRICS).map(([id,scope])=>[id,{quality:'unknown',source:'unavailable',scope,coverage:'unknown',value:null,windowStart:null,windowEnd:null,observedAt:null,reason:'not_collected'}]))});
const row=(r,id)=>r.review.quotas.find(q=>q.id===id);
const ledger={development_cap:1000000,development_reserved:0,monthly_cap:null,monthly_reserved:0,paid_attempts_today:0};
const planClock={observedAt:sec,day,plannedAt:sec+900,month:'2027-01'};
test('pilot forecast preserves complete set of conservative roles and every unknown as null; no actual authority',()=>{
 const r=buildPilotCapacityReview({observation:observation(),now:NOW});
 assert.equal(r.disposition,'pending_independent_review');assert.equal(r.counts.unknown,12);assert.equal(r.review.quotas.length,12);
 assert.ok(r.review.quotas.every(q=>q.used===null&&q.plannedAdditional===PILOT_FORECAST[q.id]));
 assert.equal(row(r,'account_access_seats').source,'unavailable');assert.equal(row(r,'application_queue_operations').plannedAdditional,7350);
});
test('known partial and estimated pressure is retained, never labelled complete; own and account roles distinct',()=>{
 const o=observation(),known=(id,source,value,quality='measured')=>Object.assign(o.metrics[id],{source,quality,coverage:'partial',reason:null,value,windowStart:day,windowEnd:sec-1,observedAt:sec});
 known('d1RowsRead','cloudflare_d1_database_insights',250);known('accountD1RowsRead','cloudflare_d1_database_insights',500);
 known('queueOperations','cloudflare_graphql_queues',100,'estimated');
 const r=buildPilotCapacityReview({observation:o,databaseInventory:{observedAt:NOW,count:{lowerBound:2,complete:true},accountBytes:{lowerBound:null,complete:false},databaseBytes:null},now:NOW});
 assert.equal(row(r,'application_d1_rows_read').used,250);assert.equal(row(r,'account_d1_rows_read').used,500);assert.equal(row(r,'account_d1_databases').used,2);
 assert.equal(row(r,'application_queue_operations').quality,'estimated');
 known('queueOperations','cloudflare_graphql_queues',150,'estimated');
 const blocked=buildPilotCapacityReview({observation:o,now:NOW});assert.equal(blocked.disposition,'known_pressure');assert.equal(row(blocked,'application_queue_operations').used,150);
});
test('point inventory is only from exact complete native page; contradictory row, missing target and permission absence are distinct',()=>{
 const a={id:'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',name:'staging'},b={id:'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb',name:'production'};
 const e={success:true,result:[{uuid:a.id,name:a.name},{uuid:b.id,name:b.name}],result_info:{page:1,count:2,total_count:2,total_pages:1}};
 assert.deepEqual(projectPilotDatabaseInventory(e,a,b,sec),{observedAt:NOW,count:{lowerBound:2,complete:true},accountBytes:{lowerBound:null,complete:false},databaseBytes:null});
 assert.deepEqual(projectPilotDatabaseInventory({...e,result:[{...e.result[0],error:'invented'},e.result[1]]},a,b,sec),{unknown:'incomplete'});
 assert.throws(()=>projectPilotDatabaseInventory({...e,result:[{...e.result[0],name:'other'},e.result[1]]},a,b,sec));
 const r=buildPilotCapacityReview({observation:observation(),databaseInventory:{unknown:'permission_denied'},now:NOW});
 assert.equal(row(r,'account_d1_databases').reason,'permission_denied');assert.equal(row(r,'account_d1_databases').used,null);
});
test('pilot actual ledger reserves whole 395-job budget margin, 245 UTC intents and future start; no reset or grant',()=>{
 assert.deepEqual(pilotLedgerDisposition(ledger,planClock,sec),[]);
 assert.deepEqual(pilotLedgerDisposition({...ledger,development_reserved:12501},planClock,sec),['development_budget']);
 assert.deepEqual(pilotLedgerDisposition({...ledger,monthly_cap:612499},planClock,sec),['monthly_budget']);
 assert.deepEqual(pilotLedgerDisposition({...ledger,paid_attempts_today:1},planClock,sec),['daily_intents']);
 assert.deepEqual(pilotLedgerDisposition(ledger,{...planClock,plannedAt:day+23*3600},sec),['utc_window']);
 assert.throws(()=>pilotLedgerDisposition(ledger,{...planClock,month:'2027-02'},sec));
});
test('new fixed workflow is manual exact protected staging, no actual provider or mutation inputs; ordinary source cannot call runner',async()=>{
 const y=await readFile('.github/workflows/staging-pilot-capacity.yml','utf8');
 assert.match(y,/workflow_dispatch:/);assert.match(y,/environment: staging/);assert.match(y,/group: tallyman-cloudflare/);assert.match(y,/github.run_attempt == 1/);
 assert.doesNotMatch(y,/DATAFORSEO|workflow_call|pull_request|schedule:|inputs:|contents: write/);
 let calls=0;const deny=()=>{calls++;throw new Error('no network');};
 await assert.rejects(runPilotCapacity({env:{},ghFetch:deny,evidenceFetch:deny}));assert.equal(calls,0);
});

test('coherent partial native page retains observed lower bounds and blocks known count/storage pressure without complete point claim',()=>{
 const a={id:'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',name:'staging'},b={id:'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb',name:'production'};
 const rows=[{uuid:a.id,name:a.name},{uuid:b.id,name:b.name},...Array.from({length:48},(_,i)=>({uuid:'00000000-0000-0000-0000-'+(i+1).toString(16).padStart(12,'0'),name:'other-'+i,file_size:2e8}))];
 const e={success:true,result:rows,result_info:{page:1,count:50,total_count:100,total_pages:2,per_page:50}};
 const inventory=projectPilotDatabaseInventory(e,a,b,sec);
 assert.deepEqual(inventory.count,{lowerBound:50,complete:false});assert.deepEqual(inventory.accountBytes,{lowerBound:9600000000,complete:false});
 const result=buildPilotCapacityReview({observation:observation(),databaseInventory:inventory,now:NOW});
 assert.equal(result.disposition,'known_pressure');assert.equal(row(result,'account_d1_databases').used,null);assert.equal(row(result,'account_d1_bytes').used,null);
});
test('strict pilot storage can never be promoted from unrelated legacy complete claims',()=>{
 const o=observation();Object.assign(o.metrics.databaseBytes,{quality:'measured',coverage:'complete',source:'cloudflare_d1_database_inventory',value:1,windowStart:sec,windowEnd:sec,observedAt:sec,reason:null});
 assert.throws(()=>buildPilotCapacityReview({observation:o,databaseInventory:{unknown:'incomplete'},now:NOW}),{code:'pilot_capacity_storage_mismatch'});
});
