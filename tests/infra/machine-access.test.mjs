import { test } from 'node:test';
import assert from 'node:assert/strict';
import { monitorInputValid, resolveMachineTokens, machinePolicyMatches, desiredMachinePolicy } from '../../scripts/infra/machine-access.mjs';
const primary = { id:'primary-fiction', client_id:'primary.access.test', enabled:true, duration:'forever' };
const monitor = { id:'monitor-fiction', client_id:'monitor.access.test', name:'tallyman-production-monitor', enabled:true, expires_at:'2099-01-01T00:00:00Z' };
const state = { workerName:'tallyman-production' }, ids = [primary.id,monitor.id];
test('exact production pair or singleton resolves; monitor never accepted in staging', () => {
  assert.deepEqual(resolveMachineTokens([primary,monitor],'production',primary.client_id,monitor.client_id).tokens,[primary,monitor]);
  assert.deepEqual(resolveMachineTokens([primary,monitor],'staging',primary.client_id).tokens,[primary]);
  assert.equal(monitorInputValid('staging',primary.client_id,monitor.client_id),false);
  assert.equal(monitorInputValid('production',primary.client_id,primary.client_id),false);
  assert.equal(monitorInputValid('production',primary.client_id,'*'),false);
});
for (const [name, replacement] of [
  ['missing',[]],['duplicate',[monitor,monitor]],['foreign name',[{...monitor,name:'foreign'}]],
  ['same resource',[{...monitor,id:primary.id}]],['disabled',[{...monitor,enabled:false}]],
  ['expired',[{...monitor,expires_at:'2000-01-01T00:00:00Z'}]],['leaked',[{...monitor,leak_reported_at:'2026-01-01'}]],
]) test('rejects '+name+' monitor',()=>assert.ok(resolveMachineTokens([primary,...replacement],'production',primary.client_id,monitor.client_id).error));
test('exact selectors are order-independent; all foreign, duplicate, wildcard, extra and malformed selectors fail',()=>{
  const policy=desiredMachinePolicy(state,ids);
  assert.ok(machinePolicyMatches({...policy,include:[...policy.include].reverse()},state,ids));
  for(const include of [[policy.include[0]], [policy.include[0],policy.include[0]],
    [policy.include[0],{service_token:{token_id:'foreign'}}], [...policy.include,{everyone:{}}],
    [{any_valid_service_token:{}},policy.include[1]], [{...policy.include[0],everyone:{}},policy.include[1]],
    [{service_token:{token_id:primary.id,extra:true}},policy.include[1]]])
    assert.equal(machinePolicyMatches({...policy,include},state,ids),false);
  assert.equal(machinePolicyMatches({...policy,exclude:[{everyone:{}}]},state,ids),false);
  assert.equal(machinePolicyMatches({...policy,decision:'allow'},state,ids),false);
});
test('legacy singleton omitted optional empty rules remains compatible, pair requires explicit empty arrays',()=>{
  const singleton=desiredMachinePolicy(state,[primary.id]); delete singleton.exclude; delete singleton.require;
  assert.ok(machinePolicyMatches(singleton,state,[primary.id]));
  assert.equal(machinePolicyMatches({...singleton,require:null},state,[primary.id]),false);
  const pair=desiredMachinePolicy(state,ids);delete pair.require;
  assert.equal(machinePolicyMatches(pair,state,ids),false);
});
