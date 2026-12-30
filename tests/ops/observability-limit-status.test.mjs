import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CloudflareAPI } from '../../scripts/infra/cloudflare.mjs';
import { readObservabilityLimitStatus } from '../../scripts/ops/observability-limit-status.mjs';

const ACCOUNT = 'a'.repeat(32), TOKEN = 'fictional-token';
const NOW = Date.parse('2026-12-30T06:00:00Z'), RESET = '2026-12-31T00:00:00.000Z';
const envelope = () => ({ success:true, errors:[], messages:[], result:{
  limit:{daily:500000000,unit:'bytes'},plan:'free',resets_at:null,sample_rate:1,status:'normal',
} });
const expected = status => ({status,disposition:'diagnostic_only',headroom:'not_evaluated'});
function fixture(body=envelope(), status=200) {
  const calls=[];
  const api=new CloudflareAPI(TOKEN, async (url,options)=>{
    calls.push({url:String(url),options}); return Response.json(body,{status});
  });
  return {calls,run:(extra={})=>readObservabilityLimitStatus({api,accountId:ACCOUNT,now:()=>NOW,...extra})};
}
test('one fixed existing read-only request, no raw fields or positive headroom', async()=>{
  const f=fixture(), result=await f.run();
  assert.deepEqual(result,expected('normal'));assert.ok(Object.isFrozen(result));
  assert.equal(f.calls.length,1);
  assert.equal(f.calls[0].url,'https://api.cloudflare.com/client/v4/accounts/'+ACCOUNT+'/observability/usage/limit');
  assert.equal(f.calls[0].options.method,'GET');assert.equal(f.calls[0].options.redirect,'error');
  assert.equal(f.calls[0].options.headers.Authorization,'Bearer '+TOKEN);
  assert.equal(f.calls[0].options.body,undefined);
});
test('limited Free with exact next UTC midnight and zero retention, both documented units',async()=>{
  for(const unit of ['bytes','events']){
    const e=envelope();Object.assign(e.result,{status:'limited',sample_rate:0,resets_at:RESET});e.result.limit.unit=unit;
    assert.deepEqual(await fixture(e).run(),expected('limited'));
  }
});
test('restricted Free with partial or complete drop and no reset',async()=>{
  for(const rate of [0,0.25,0.99]){
    const e=envelope();Object.assign(e.result,{status:'restricted',sample_rate:rate});
    assert.deepEqual(await fixture(e).run(),expected('restricted'));
  }
});
test('unknown plan/status/unit, inconsistent rates/reset and malformed/extra fields are unavailable',async()=>{
  const mutations=[
    e=>e.result.status='future',e=>e.result.plan='paid',e=>e.result.limit.unit='MB',
    e=>e.result.limit.daily=0,e=>e.result.limit.daily=1.5,e=>e.result.limit.daily=2**53,
    e=>e.result.sample_rate=0.01,e=>e.result.sample_rate=-1,e=>e.result.sample_rate=2,e=>e.result.sample_rate='1',
    e=>e.result.resets_at=RESET,e=>Object.assign(e.result,{status:'limited',sample_rate:0,resets_at:'2027-01-01T00:00:00Z'}),
    e=>Object.assign(e.result,{status:'limited',sample_rate:0,resets_at:'2026-12-31T00:01:00Z'}),
    e=>Object.assign(e.result,{status:'limited',sample_rate:0.1,resets_at:RESET}),
    e=>Object.assign(e.result,{status:'limited',sample_rate:0,resets_at:null}),
    e=>Object.assign(e.result,{status:'restricted',sample_rate:1}),e=>Object.assign(e.result,{status:'restricted',sample_rate:0,resets_at:RESET}),
    e=>e.result.remaining=42,e=>delete e.result.limit,e=>e.errors=[{message:'fictional'}],
    e=>e.messages=[{message:'ambiguous'}],e=>e.result_info={has_more:true},e=>e.success=false,
  ];
  for(const change of mutations){const e=envelope();change(e);assert.deepEqual(await fixture(e).run(),expected('unavailable'));}
});
test('denied, throttled, malformed, transport failure unavailable without retry or fallback',async()=>{
  for(const status of [401,403,404,429,500]){const f=fixture(envelope(),status);assert.deepEqual(await f.run(),expected('unavailable'));assert.equal(f.calls.length,1);}
  let calls=0;const api=new CloudflareAPI(TOKEN,async()=>{calls++;throw Error('fictional internal detail');});
  assert.deepEqual(await readObservabilityLimitStatus({api,accountId:ACCOUNT,now:()=>NOW}),expected('unavailable'));assert.equal(calls,1);
});
test('invalid input does not query, stale or reversed or cross-midnight clocks do not qualify',async()=>{
  const f=fixture();
  for(const args of [{accountId:ACCOUNT+'\n'},{accountId:'../other'},{now:()=>0},{unexpected:true}]){
    assert.deepEqual(await f.run(args),expected('unavailable'));
  }
  assert.equal(f.calls.length,0);
  for(const [a,b] of [[NOW,NOW-1],[NOW,NOW+30001],[Date.parse(RESET)-1,Date.parse(RESET)]]){
    let n=0;assert.deepEqual(await f.run({now:()=>n++ ? b : a}),expected('unavailable'));
  }
});
