import { test } from 'node:test';
import assert from 'node:assert/strict';
import { verifyInheritanceSource } from '../../scripts/ops/worker-version.mjs';

const PATH = `/accounts/${'a'.repeat(32)}/workers/scripts/tallyman-staging`;
const VERSION = '00000000-0000-4000-8000-000000000001';
const OTHER = '00000000-0000-4000-8000-000000000002';
function fixture() {
  const bindings = [{ name: 'DB', type: 'd1', id: 'synthetic-database' }, { name: 'ASSETS', type: 'assets' },
    { name: 'JOBS', type: 'queue', queue_name: 'tallyman-staging-jobs' }, { name: 'SCANS_ENABLED', type: 'plain_text', text: 'false' },
    { name: 'OPTIONAL_SECRET', type: 'secret_text' }];
  const values = { versions: { items: [{ id: VERSION }] }, deployments: { deployments: [{ versions: [{ version_id: VERSION, percentage: 100 }] }] },
    detail: { id: VERSION, resources: { bindings: structuredClone(bindings) } }, calls: [] };
  const api = { async get(path) {
    values.calls.push(path);
    if (path === `${PATH}/versions?per_page=1`) return structuredClone(values.versions);
    if (path === `${PATH}/deployments?per_page=1`) return structuredClone(values.deployments);
    if (path === `${PATH}/versions/${VERSION}`) return structuredClone(values.detail);
    assert.fail('Unexpected read; guard must not mutate or inspect another Worker');
  } };
  return { bindings, values, api };
}

test('known latest upload, sole active version and exact immutable bindings agree', async () => {
  const s = fixture(), result = await verifyInheritanceSource(s.api, PATH, s.bindings);
  assert.equal(result.version, VERSION); assert.deepEqual(result.bindings, s.bindings); assert.equal(s.values.calls.length, 3);
  result.bindings[0].id = 'altered-copy'; assert.equal(s.values.detail.resources.bindings[0].id, 'synthetic-database');
});

test('binding and object key order are semantically insignificant', async () => {
  const s = fixture(); s.values.detail.resources.bindings.reverse();
  s.values.detail.resources.bindings = s.values.detail.resources.bindings.map(binding => Object.fromEntries(Object.entries(binding).reverse()));
  assert.equal((await verifyInheritanceSource(s.api, PATH, s.bindings)).version, VERSION);
});

const invalid = [
  ['empty latest inventory', s => { s.values.versions.items = []; }, 'inheritance_latest_version_unknown'],
  ['unbounded latest response', s => { s.values.versions.items.push({ id: OTHER }); }, 'inheritance_latest_version_unknown'],
  ['missing latest ID', s => { s.values.versions.items = [{}]; }, 'inheritance_latest_version_unknown'],
  ['non-UUID latest ID', s => { s.values.versions.items[0].id = 'version-placeholder'; }, 'inheritance_latest_version_unknown'],
  ['missing active inventory', s => { s.values.deployments = {}; }, 'inheritance_active_version_unknown'],
  ['multiple active versions', s => { s.values.deployments.deployments[0].versions.push({ version_id: OTHER, percentage: 0 }); }, 'inheritance_active_version_unknown'],
  ['partial traffic', s => { s.values.deployments.deployments[0].versions[0].percentage = 99; }, 'inheritance_active_version_unknown'],
  ['string traffic', s => { s.values.deployments.deployments[0].versions[0].percentage = '100'; }, 'inheritance_active_version_unknown'],
  ['latest upload differs from deployed version', s => { s.values.deployments.deployments[0].versions[0].version_id = OTHER; }, 'inheritance_latest_not_active'],
  ['wrong detailed version', s => { s.values.detail.id = OTHER; }, 'inheritance_version_detail_unknown'],
  ['missing detailed resources', s => { delete s.values.detail.resources; }, 'inheritance_version_detail_unknown'],
  ['changed binding value', s => { s.values.detail.resources.bindings[3].text = 'true'; }, 'inheritance_binding_inventory_mismatch'],
  ['extra binding', s => { s.values.detail.resources.bindings.push({ name: 'EXTRA', type: 'plain_text', text: 'value' }); }, 'inheritance_binding_inventory_mismatch'],
  ['missing binding', s => { s.values.detail.resources.bindings.pop(); }, 'inheritance_binding_inventory_mismatch'],
  ['duplicate binding', s => { s.values.detail.resources.bindings.push(s.values.detail.resources.bindings[0]); }, 'inheritance_bindings_invalid'],
  ['unknown binding type', s => { s.values.detail.resources.bindings[0].type = 'future_unknown_type'; }, 'inheritance_binding_type_unsupported'],
  ['missing D1 identity', s => { delete s.values.detail.resources.bindings[0].id; }, 'inheritance_bindings_invalid'],
  ['missing Queue identity', s => { delete s.values.detail.resources.bindings[2].queue_name; }, 'inheritance_bindings_invalid'],
  ['unreadable plain text', s => { delete s.values.detail.resources.bindings[3].text; }, 'inheritance_bindings_invalid'],
];
for (const [name, mutate, code] of invalid) test(`${name} fails closed`, async () => {
  const s = fixture(); mutate(s); await assert.rejects(verifyInheritanceSource(s.api, PATH, s.bindings), { code });
});

test('invalid protected path and unknown expected inventory fail before API reads', async () => {
  const s = fixture();
  await assert.rejects(verifyInheritanceSource(s.api, `${PATH}?unexpected=1`, s.bindings), { code: 'inheritance_target_invalid' });
  await assert.rejects(verifyInheritanceSource(s.api, PATH, []), { code: 'inheritance_bindings_invalid' });
  await assert.rejects(verifyInheritanceSource(s.api, PATH, [{ name: 'DB', type: 'd1' }]), { code: 'inheritance_bindings_invalid' });
  assert.equal(s.values.calls.length, 0);
});

test('API failure is not retried and private response contents never become local error messages', async () => {
  let calls = 0;
  const api = { async get() { calls++; throw new Error('synthetic transport failure'); } };
  await assert.rejects(verifyInheritanceSource(api, PATH, fixture().bindings)); assert.equal(calls, 1);
  const s = fixture(); s.values.detail.resources.bindings[3].text = 'PRIVATE_VALUE';
  await assert.rejects(verifyInheritanceSource(s.api, PATH, s.bindings), error => {
    assert.equal(error.message, 'inheritance_binding_inventory_mismatch'); assert.equal(error.message.includes('PRIVATE_VALUE'), false); return true;
  });
});
