import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readQueueAnalytics } from '../../scripts/ops/queue-analytics.mjs';
const ACCOUNT = 'a'.repeat(32), QUEUE = 'b'.repeat(32), TOKEN = 'synthetic-only-token';
const NOW = Date.parse('2026-12-30T06:00:00Z') / 1000;
const START = NOW - 21600;
const minute = offset => new Date((START + offset * 60) * 1000).toISOString();
const row = (offset, value, owned = false) => ({
  sum: { billableOperations: value },
  dimensions: { datetimeMinute: minute(offset), ...(owned ? { queueId: QUEUE } : {}) },
});
function sample() {
  return {
    data: { viewer: { accounts: [{
      owned: [row(4, 5001.5, true), row(0, 2500, true)],
      accountTotals: [row(5, 10), row(4, 5011.5), row(0, 2510)],
    }] } }, errors: null,
  };
}
function fixture(body = sample()) {
  const calls = [];
  const fetcher = async (url, opts) => { calls.push({ url, opts }); return Response.json(body); };
  const run = (overrides = {}) => readQueueAnalytics({ token: TOKEN, accountId: ACCOUNT, queueId: QUEUE,
    now: () => NOW, fetcher, ...overrides });
  return { run, calls, body };
}
test('one pinned read-only GraphQL query uses exact account and owned Queue, UTC range, no other dimensions or credentials', async () => {
  const f = fixture(), r = await f.run();
  assert.deepEqual(r, { owned:{value:7501.5,reason:null}, account:{value:7531.5,reason:null}, start:START,end:NOW,observedAt:NOW });
  assert.equal(f.calls.length, 1);
  const [{url, opts}] = f.calls;
  assert.equal(url,'https://api.cloudflare.com/client/v4/graphql');
  assert.equal(opts.method,'POST'); assert.equal(opts.redirect,'error');
  assert.equal(opts.headers.Authorization,'Bearer ' + TOKEN); assert.ok(opts.signal instanceof AbortSignal);
  const request = JSON.parse(opts.body);
  assert.deepEqual(request.variables,{accountTag:ACCOUNT,queueId:QUEUE});
  assert.match(request.query,/^query TallymanQueueUsage/);
  assert.match(request.query,/accounts\(filter: \{ accountTag: \$accountTag \}\)/);
  assert.match(request.query,/owned: queueMessageOperationsAdaptiveGroups\(limit: 1441, filter: \{ queueId: \$queueId,/);
  assert.match(request.query,/accountTotals: queueMessageOperationsAdaptiveGroups\(limit: 1441, filter: \{ datetime_geq:/);
  assert.equal(request.query.split('datetime_geq: "2026-12-30T00:00:00.000Z"').length,3);
  assert.equal(request.query.split('datetime_leq: "2026-12-30T06:00:00.000Z"').length,3);
  assert.equal(request.query.split('sum { billableOperations }').length,3);
  assert.match(request.query,/dimensions \{ datetimeMinute queueId \}/);
  assert.doesNotMatch(request.query,/queueID/);
  assert.doesNotMatch(request.query,/mutation|scriptName|queueName|actionType|consumerType|bytes|requests|\bcount\b|token|cpuTime/i);
  // (accountTag necessarily contains 'account'; avoid printing any target ID.)
  assert.doesNotMatch(JSON.stringify(r),new RegExp(TOKEN+'|'+ACCOUNT+'|'+QUEUE));
});
test('invalid account or Queue identifier and nonpositive UTC window never reach transport', async () => {
  for (const bad of [{accountId:'wrong"} malicious'}, {queueId:'other queue'}, {token:''}, {now:()=>START}, {now:()=>-1}]) {
    const f = fixture(), r = await f.run(bad);
    assert.equal(f.calls.length,0); assert.equal(r.owned.value,null); assert.equal(r.account.value,null);
  }
});
test('HTTP denial, transport failure, GraphQL errors with partial data and malformed account scope fail closed', async () => {
  for (const [fetcher, reason] of [
    [async()=>new Response('private scope', {status:403}), 'permission_denied'],
    [async()=>new Response('private scope', {status:401}), 'permission_denied'],
    [async()=>new Response('private transport error', {status:503}), 'unavailable'],
    [async()=>{throw Error('private token');}, 'unavailable'],
    [async()=>Response.json({...sample(),errors:[{message:'private scope'}]}), 'unavailable'],
    [async()=>Response.json({data:{viewer:{accounts:[]}},errors:null}), 'incomplete'],
    [async()=>Response.json({data:{viewer:{accounts:[{},{}]}},errors:null}), 'incomplete'],
    [async()=>{const s=sample();s.data.viewer.accounts[0].accountTag='private-other-account';return Response.json(s);}, 'incomplete'],
  ]) {
    const f = fixture(), r = await f.run({fetcher});
    assert.deepEqual(r.owned,{value:null,reason}); assert.deepEqual(r.account,{value:null,reason});
    assert.doesNotMatch(JSON.stringify(r),/private/);
  }
});
test('redirects, different URLs and over-limit body are never accepted', async () => {
  const redirected=Response.json(sample()); Object.defineProperty(redirected,'redirected',{value:true});
  const other=Response.json(sample()); Object.defineProperty(other,'url',{value:'https://example.test/other'});
  let cancelled=false;
  const huge=new Response(new ReadableStream({
    start(c){c.enqueue(new Uint8Array(1_048_577));},
    cancel(){cancelled=true;},
  }));
  for (const response of [redirected, other, huge]) {
    const f=fixture(), r=await f.run({fetcher:async()=>response});
    assert.equal(r.owned.value,null); assert.equal(r.account.value,null);
  }
  assert.equal(cancelled,true);
});
test('validate exact owned ID, descending unique UTC minute bins, numeric sums and bounds', async () => {
  for (const alter of [
    a=>{a.owned[0].dimensions.queueId='c'.repeat(32);},
    a=>{delete a.owned[0].dimensions.queueId;a.owned[0].dimensions.queueID=QUEUE;},
    a=>{a.owned[0].dimensions.queueID=QUEUE;},
    a=>{a.owned[0].dimensions.datetimeMinute='2026-12-29T23:59:00Z';},
    a=>{a.owned[0].dimensions.datetimeMinute='2026-12-30T06:01:00Z';},
    a=>{a.owned[0].dimensions.datetimeMinute='2026-12-30T00:00:01Z';},
    a=>{a.owned[1].dimensions.datetimeMinute=a.owned[0].dimensions.datetimeMinute;},
    a=>{a.owned.reverse();},
    a=>{a.owned[0].sum.billableOperations='7500';},
    a=>{a.owned[0].sum.billableOperations=-1;},
    a=>{a.owned[0].sum={count:1};},
    a=>{a.owned[0].dimensions.extra='unexpected';},
    a=>{a.owned=Array.from({length:1441},(_,i)=>row(1440-i,1,true));},
    a=>{a.owned[0].sum.billableOperations=Number.MAX_SAFE_INTEGER;},
  ]) {
    const f=fixture(); alter(f.body.data.viewer.accounts[0]); const result=await f.run();
    assert.equal(result.owned.value,null); assert.equal(result.owned.reason,'incomplete');
  }
});
test('missing rows are unknown rather than zero; explicit zero is partial estimate only',async()=>{
  const f=fixture(), a=f.body.data.viewer.accounts[0];
  a.owned=[]; const missing=await f.run(); assert.equal(missing.owned.value,null); assert.equal(missing.account.value,7531.5);
  a.owned=[row(0,0,true)]; a.accountTotals=[]; const zero=await f.run();
  assert.equal(zero.owned.value,0); assert.equal(zero.account.value,null);
  a.owned=[row(0,5000,true)]; a.accountTotals=[row(0,1)]; const inconsistent=await f.run();
  assert.equal(inconsistent.owned.value,5000); assert.equal(inconsistent.account.value,null);
});
