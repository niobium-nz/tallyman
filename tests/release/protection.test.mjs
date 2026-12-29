import { test } from 'node:test';
import assert from 'node:assert/strict';
import { verifyProtection } from '../../scripts/release/protection.mjs';
import { github } from './helpers.mjs';

function setup(environment = 'production') {
  const config = { name: environment, deployment_branch_policy: { custom_branch_policies: true, protected_branches: false },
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
