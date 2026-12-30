import { test } from 'node:test';
import assert from 'node:assert/strict';
import { verifyProtection } from '../../scripts/release/protection.mjs';
import { github } from './helpers.mjs';

function setup(environment = 'production') {
  const config = { id: 12345, name: environment, deployment_branch_policy: { custom_branch_policies: true, protected_branches: false },
    protection_rules: [{ type: 'required_reviewers', reviewers: [{ type: 'User', reviewer: { id: 123 } }], prevent_self_review: false }] };
  const branches = { total_count: 1, branch_policies: [{ name: 'main', type: 'branch' }] };
  const fetcher = async (url, options) => {
    assert.equal(options.redirect, 'error'); assert.equal(options.headers.Authorization, 'Bearer example');
    return Response.json(url.includes('deployment-branch-policies') ? branches : config);
  };
  return { environment, token: 'example', context: github, fetcher, config, branches };
}
test('reviewed production and main-only staging are accepted', async () => {
  assert.equal(await verifyProtection(setup()), true);
  const stage = setup('staging'); stage.config.protection_rules = [];
  assert.equal(await verifyProtection(stage), true);
});
test('automatically created unprotected environment is rejected', async () => {
  const s = setup(); s.config.deployment_branch_policy = null;
  await assert.rejects(verifyProtection(s), { code: 'environment_not_protected' });
});
test('wildcard, tag, additional branch and missing reviewers fail', async () => {
  for (const mutation of [{ name: '*' }, { name: 'main', type: 'tag' }]) {
    const s = setup(); Object.assign(s.branches.branch_policies[0], mutation);
    await assert.rejects(verifyProtection(s), { code: 'environment_branch_policy' });
  }
  const s = setup(); s.branches.total_count = 2;
  await assert.rejects(verifyProtection(s), { code: 'environment_branch_policy' });
  const noReview = setup(); noReview.config.protection_rules = [];
  await assert.rejects(verifyProtection(noReview), { code: 'production_reviewer_missing' });
  const deadlock = setup(); deadlock.config.protection_rules[0].prevent_self_review = true;
  await assert.rejects(verifyProtection(deadlock), { code: 'production_owner_cannot_review' });
});
test('403 and transport failure cannot be mistaken for verified protection', async () => {
  await assert.rejects(verifyProtection({ ...setup(), fetcher: async () => new Response('private response', { status: 403 }) }), { code: 'environment_protection_unavailable' });
  await assert.rejects(verifyProtection({ ...setup(), fetcher: async () => { throw new Error('private identity'); } }), { code: 'environment_protection_unavailable' });
});
test('protected-branches policy requires main itself to be protected', async () => {
  const s = setup(); s.config.deployment_branch_policy = { custom_branch_policies: false, protected_branches: true };
  s.fetcher = async url => Response.json(url.endsWith('/branches/main') ? { protected: true } : s.config);
  assert.equal(await verifyProtection(s), true);
  s.fetcher = async url => Response.json(url.endsWith('/branches/main') ? { protected: false } : s.config);
  await assert.rejects(verifyProtection(s), { code: 'environment_branch_policy' });
});

test('sandbox integration requires exact current main, custom main-only branch policy and a reviewer', async () => {
  const fixture = () => {
    const s = setup('sandbox-integration');
    s.context = { ...github, GITHUB_EVENT_NAME: 'workflow_dispatch' };
    const original = s.fetcher;
    s.fetcher = async (url, options) => url.endsWith('/branches/main') ?
      Response.json({ commit: { sha: s.context.GITHUB_SHA } }) : original(url, options);
    return s;
  };
  assert.equal(await verifyProtection(fixture()), true);
  const noReview = fixture(); noReview.config.protection_rules = [];
  await assert.rejects(verifyProtection(noReview), {code:'sandbox_reviewer_missing'});
  const broad = fixture(); broad.config.deployment_branch_policy.custom_branch_policies = false;
  await assert.rejects(verifyProtection(broad), {code:'sandbox_environment_policy'});
  const push = fixture(); push.context.GITHUB_EVENT_NAME = 'push';
  await assert.rejects(verifyProtection(push), {code:'sandbox_environment_policy'});
  const moved = fixture(); const read = moved.fetcher;
  moved.fetcher = async (url, options) => url.endsWith('/branches/main') ?
    Response.json({ commit: { sha: '0'.repeat(40) } }) : read(url, options);
  await assert.rejects(verifyProtection(moved), {code:'sandbox_source_not_current_main'});
});

test('monitoring exact trusted main-only, no reviewer, schedule requires explicit release flag', async () => {
  const s = setup('monitoring'); s.config.protection_rules = [];
  s.operation = 'production-monitoring';
  s.context = { ...github, GITHUB_EVENT_NAME:'workflow_dispatch',
    GITHUB_WORKFLOW_REF:'niobium-nz/tallyman/.github/workflows/health.yml@refs/heads/main', GITHUB_JOB:'health' };
  const fetcher=s.fetcher;
  s.fetcher=async(url,options)=>url.endsWith('/branches/main')?Response.json({name:'main',commit:{sha:s.context.GITHUB_SHA}}):fetcher(url,options);
  assert.equal(await verifyProtection(s),true);
  s.config.protection_rules=[{id:17,node_id:'fiction-branch-rule',type:'branch_policy'}];
  assert.equal(await verifyProtection(s),true);
  for (const rules of [
    [{type:'wait_timer',wait_timer:1}], [{type:'required_reviewers',reviewers:[{}]}],
    [{type:'branch_policy'}, {type:'branch_policy'}], [{type:'branch_policy',wait_timer:1}],
    [{type:'branch_policy',reviewers:[{}]}], [{type:'branch_policy',id:0}], [{type:'unknown'}],
  ]) {
    s.config.protection_rules=rules;
    await assert.rejects(verifyProtection(s),{code:'monitoring_environment_policy'});
  }
  s.config.protection_rules=[];
  s.config.id=undefined;
  await assert.rejects(verifyProtection(s),{code:'monitoring_environment_policy'});
  s.config.id=12345;
  s.context.GITHUB_EVENT_NAME='schedule';
  await assert.rejects(verifyProtection(s),{ code:'monitoring_untrusted_context' });
  s.context.TALLYMAN_RELEASED='true';assert.equal(await verifyProtection(s),true);
  s.config.protection_rules=[{type:'required_reviewers',reviewers:[{}]}];
  await assert.rejects(verifyProtection(s),{code:'monitoring_environment_policy'});
  s.config.protection_rules=[];s.branches.branch_policies[0].name='*';
  await assert.rejects(verifyProtection(s),{code:'environment_branch_policy'});
});

test('workflow wiring limits monitoring pair to production health, not deployment or provider credentials', async () => {
  const {readFile} = await import('node:fs/promises');
  const read = name => readFile(new URL('../../.github/workflows/'+name, import.meta.url), 'utf8');
  const health=await read('health.yml');
  assert.match(health,/environment: monitoring/);
  assert.match(health,/TALLYMAN_ENVIRONMENT: production/);
  assert.match(health,/TARGET_OPERATION: production-monitoring/);
  assert.match(health,/github\.event_name == 'schedule' && vars\.TALLYMAN_RELEASED == 'true'/);
  assert.doesNotMatch(health,/github\.event\.inputs|description: Private environment|options:/);
  assert.match(health,/notification_test:[\s\S]*?type: boolean[\s\S]*?default: false/);
  assert.match(health,/success\(\) && github\.event_name == 'workflow_dispatch' && inputs\.notification_test == true/);
  assert.match(health,/intentional_notification_test/);
  const secrets=[...health.matchAll(/secrets\.([A-Z_]+)/g)].map(m=>m[1]).sort();
  assert.deepEqual(secrets,['ACCESS_SERVICE_TOKEN_ID','ACCESS_SERVICE_TOKEN_SECRET']);
  const release=await read('release.yml');
  assert.doesNotMatch(release.split('  production:')[0], /MONITORING_ACCESS_SERVICE_TOKEN_ID/);
  assert.match(release.split('  production:')[1],/MONITORING_ACCESS_SERVICE_TOKEN_ID:.*secrets\.MONITORING_ACCESS_SERVICE_TOKEN_ID/);
  assert.doesNotMatch(await read('staging-readiness.yml'),/MONITORING_ACCESS_SERVICE_TOKEN_ID/);
  assert.equal((await read('calibration-secret.yml')).match(/secrets\.MONITORING_ACCESS_SERVICE_TOKEN_ID/g).length,2);
  assert.equal((await read('infrastructure.yml')).match(/secrets\.MONITORING_ACCESS_SERVICE_TOKEN_ID/g).length,1);
});

test('production infrastructure protected exact current main, branch and reviewer verified for enrollment', async () => {
  const s=setup();s.operation='production-infrastructure';
  s.context={...github,GITHUB_EVENT_NAME:'workflow_dispatch',GITHUB_WORKFLOW_REF:'niobium-nz/tallyman/.github/workflows/infrastructure.yml@refs/heads/main',GITHUB_JOB:'bootstrap'};
  const read=s.fetcher; let main=s.context.GITHUB_SHA;
  s.fetcher=async(url,options)=>url.endsWith('/branches/main')?Response.json({name:'main',commit:{sha:main}}):read(url,options);
  assert.equal(await verifyProtection(s),true);
  main='0'.repeat(40);
  await assert.rejects(verifyProtection(s),{code:'production_infrastructure_source_not_current_main'});
  main=s.context.GITHUB_SHA;s.context.GITHUB_JOB='wrong';
  await assert.rejects(verifyProtection(s),{code:'production_infrastructure_untrusted_context'});
});

test('initial pause native workflow exact manual first attempt, staging main-only and current source',async()=>{
  const s=setup('staging');s.operation='initial-pause';s.context={...github,GITHUB_EVENT_NAME:'workflow_dispatch',
    GITHUB_WORKFLOW_REF:'niobium-nz/tallyman/.github/workflows/initial-pause.yml@refs/heads/main',GITHUB_JOB:'initial-pause',GITHUB_RUN_ATTEMPT:'1'};
  const original=s.fetcher;let main=s.context.GITHUB_SHA;
  s.fetcher=async(url,options)=>url.endsWith('/branches/main')?Response.json({name:'main',commit:{sha:main}}):original(url,options);
  assert.equal(await verifyProtection(s),true);
  main='0'.repeat(40);await assert.rejects(verifyProtection(s),{code:'initial_pause_source_not_current_main'});
  main=s.context.GITHUB_SHA;s.context.GITHUB_RUN_ATTEMPT='2';await assert.rejects(verifyProtection(s),{code:'initial_pause_untrusted_context'});
  s.context.GITHUB_RUN_ATTEMPT='1';s.context.GITHUB_EVENT_NAME='schedule';await assert.rejects(verifyProtection(s));
});
