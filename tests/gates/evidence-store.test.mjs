import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createEvidenceStore, evidencePath, MAX_EVIDENCE_BYTES } from '../../scripts/gates/evidence-store.mjs';
import { runEvidenceProof } from '../../scripts/gates/evidence-proof.mjs';

const ROOT = 'https://api.github.com/repos/niobium-nz/tallyman.evidence';
const PUBLIC = 'https://api.github.com/repos/niobium-nz/tallyman/';
const SCOPE = 'proof-12345', NAME = 'fictional-storage-proof.json';
const PATH = evidencePath(SCOPE, NAME);
const COMMIT = '1'.repeat(40);
const BYTES = Buffer.from('{"fictional":true}\n');
const token = 'fictional-evidence';
const ghToken = 'fictional-public-token';
const context = {
  GITHUB_ACTIONS: 'true', GITHUB_REPOSITORY: 'niobium-nz/tallyman', GITHUB_REF: 'refs/heads/main',
  GITHUB_EVENT_NAME: 'workflow_dispatch', GITHUB_SHA: '2'.repeat(40), GITHUB_RUN_ID: '12345',
  GITHUB_RUN_ATTEMPT: '1', GITHUB_WORKFLOW_REF: 'niobium-nz/tallyman/.github/workflows/evidence-proof.yml@refs/heads/main',
  GITHUB_JOB: 'evidence-proof', GH_TOKEN: ghToken, TALLYMAN_GATE_EVIDENCE_TOKEN: token
};

function fixture() {
  const repo = { id: 251, name: 'tallyman.evidence', full_name: 'niobium-nz/tallyman.evidence',
    owner: { login: 'niobium-nz', type: 'User', id: 981 }, private: true, visibility: 'private',
    fork: false, archived: false, disabled: false, default_branch: 'main' };
  const calls = [];
  let saved;
  const f = { repo, calls, config: { name: 'staging', deployment_branch_policy: { custom_branch_policies: true } },
    main: { name: 'main', commit: { sha: context.GITHUB_SHA } },
    branches: { total_count: 1, branch_policies: [{ name: 'main', type: 'branch' }] } };
  const metadata = () => ({
    type: 'file', path: PATH, name: NAME, size: saved.length,
    sha: createHash('sha1').update(`blob ${saved.length}\0`).update(saved).digest('hex')
  });
  const fetcher = async (url, opts) => {
    const method = opts.method ?? 'GET';
    calls.push({ url, method, body: opts.body && JSON.parse(opts.body) });
    assert.equal(opts.redirect, 'error');
    assert.equal(opts.headers.Authorization, `Bearer ${url.startsWith(PUBLIC) ? ghToken : token}`);
    assert.equal(opts.headers['X-GitHub-Api-Version'], '2022-11-28');
    if (url.startsWith(PUBLIC)) {
      if (url.endsWith('environments/staging')) return Response.json(f.config);
      if (url.endsWith('deployment-branch-policies?per_page=100')) return Response.json(f.branches);
      if (url.endsWith('branches/main')) return Response.json(f.main);
      assert.fail('unexpected public URL');
    }
    assert.ok(url.startsWith(ROOT));
    const override = await f.override?.(url, opts);
    if (override !== undefined) return override;
    if (url === ROOT) return Response.json(repo);
    if (url === `${ROOT}/contents/${PATH}` && method === 'PUT') {
      const body = JSON.parse(opts.body);
      assert.equal(body.branch, 'main');
      assert.equal(Object.hasOwn(body, 'sha'), false);
      assert.equal(saved, undefined);
      saved = Buffer.from(body.content, 'base64');
      return Response.json({ content: metadata(), commit: { sha: COMMIT } }, { status: 201 });
    }
    assert.equal(method, 'GET');
    assert.ok([`${ROOT}/contents/${PATH}?ref=main`, `${ROOT}/contents/${PATH}?ref=${COMMIT}`].includes(url));
    return saved ? Response.json({ ...metadata(), encoding: 'base64', content: saved.toString('base64') + '\n',
      download_url: 'https://untrusted.invalid/ignored' }) : new Response(null, { status: 404 });
  };
  f.fetcher = fetcher;
  f.store = () => createEvidenceStore({ token, fetcher });
  f.puts = () => calls.filter(c => c.method === 'PUT');
  f.getSaved = () => saved;
  return f;
}

test('create-only write verifies independent pinned-commit and main content and restores via new client', async () => {
  const f = fixture();
  const receipt = await f.store().put(SCOPE, NAME, BYTES);
  assert.equal(receipt.sha256, createHash('sha256').update(BYTES).digest('hex'));
  assert.equal(receipt.size, BYTES.length);
  assert.equal(receipt.commit, COMMIT);
  assert.deepEqual(await f.store().get(SCOPE, NAME, receipt), BYTES);
  assert.equal(f.puts().length, 1);
  assert.equal(f.calls.filter(c => c.url.endsWith(`ref=${COMMIT}`)).length, 2);
  assert.ok(f.calls.every(c => c.url.startsWith(ROOT)));
});
test('duplicates stop without write and no retry', async () => {
  const f = fixture();
  await f.store().put(SCOPE, NAME, BYTES);
  await assert.rejects(f.store().put(SCOPE, NAME, BYTES), { code: 'evidence_already_exists' });
  assert.equal(f.puts().length, 1);
});
test('strict private target, visibility, owner type, fork, lifecycle, branch, numeric identity', async () => {
  for (const change of [
    { private: false }, { visibility: 'public' }, { visibility: 'internal' },
    { owner: { login: 'other', type: 'Organization', id: 981 } },
    { owner: { login: 'niobium-nz', type: 'Organization', id: 981 } },
    { name: 'other' }, { full_name: 'other/tallyman.evidence' }, { fork: true },
    { archived: true }, { disabled: true }, { default_branch: 'develop' }, { id: '251' }
  ]) {
    const f = fixture(); Object.assign(f.repo, change);
    await assert.rejects(f.store().put(SCOPE, NAME, BYTES), { code: 'evidence_repository_invalid' });
    assert.equal(f.puts().length, 0);
  }
});
test('repository identity drift before write or during readback stops', async () => {
  for (const moveAt of [2, 3]) {
    const f = fixture();
    let count = 0;
    f.override = url => { if (url === ROOT && ++count === moveAt) f.repo.id += 1; };
    await assert.rejects(f.store().put(SCOPE, NAME, BYTES), { code: 'evidence_repository_changed' });
    assert.equal(f.puts().length, moveAt === 2 ? 0 : 1);
  }
});
test('bad path scope filename traversal slash URL hidden newline oversized and bytes rejected before network', async () => {
  const f = fixture();
  for (const [scope, name] of [
    ['../proof-1', NAME], ['proof-01', NAME], ['proof-1\n', NAME],
    [SCOPE, '../file.json'], [SCOPE, 'https://invalid.test/a.json'], [SCOPE, 'x%2f.json'],
    [SCOPE, '.hidden.json'], [SCOPE, 'a/b/c/d/e.json'], [SCOPE, 'foo.json\n'],
    [SCOPE, 'foo?ref=main.json'], [SCOPE, 'a.yml'], [SCOPE, 'a\\b.json']
  ]) await assert.rejects(f.store().put(scope, name, BYTES), { code: 'evidence_path_invalid' });
  for (const bytes of [Buffer.alloc(0), Buffer.alloc(MAX_EVIDENCE_BYTES + 1), 'bad'])
    await assert.rejects(f.store().put(SCOPE, NAME, bytes), { code: 'evidence_size_invalid' });
  assert.equal(f.calls.length, 0);
});
test('permission denial, absence uncertainty and redirects stop before writes', async () => {
  for (const status of [301, 302, 307, 401, 403, 404, 429, 502]) {
    const f = fixture(); f.override = url => url === ROOT ? new Response(null, { status, headers: { location: 'https://untrusted.invalid' } }) : undefined;
    await assert.rejects(f.store().put(SCOPE, NAME, BYTES), { code: 'evidence_repository_unavailable' });
    assert.equal(f.puts().length, 0);
  }
  const f = fixture(); f.override = url => url.endsWith('?ref=main') ? new Response(null, { status: 403 }) : undefined;
  await assert.rejects(f.store().put(SCOPE, NAME, BYTES), { code: 'evidence_absence_unverified' });
  assert.equal(f.puts().length, 0);
});
test('ambiguous PUT timeout or rejected/conflicting create never retried', async () => {
  for (const status of [200, 403, 409, 422, 502, null]) {
    const f = fixture(); f.override = (url, opts) => {
      if (opts.method === 'PUT') {
        if (status === null) throw new DOMException('fictional timeout', 'TimeoutError');
        return new Response(null, { status });
      }
    };
    await assert.rejects(f.store().put(SCOPE, NAME, BYTES), { code: status === null ? 'evidence_write_ambiguous' : 'evidence_create_not_verified' });
    assert.equal(f.puts().length, 1);
  }
});
test('invalid create metadata never qualifies and is not retried', async () => {
  const f = fixture();
  f.override = (url, opts) => opts.method === 'PUT' ? Response.json({ content: { type: 'file', path: 'other.json' } }, { status: 201 }) : undefined;
  await assert.rejects(f.store().put(SCOPE, NAME, BYTES), { code: 'evidence_metadata_mismatch' });
  assert.equal(f.puts().length, 1);
});
test('invalid markup, oversized response and malformed repo cannot pass', async () => {
  for (const body of ['not JSON', 'x'.repeat(1024 * 1024 + 1)]) {
    const f = fixture(); f.override = url => url === ROOT ? new Response(body) : undefined;
    await assert.rejects(f.store().put(SCOPE, NAME, BYTES), { code: 'evidence_response_invalid' });
    assert.equal(f.puts().length, 0);
  }
});
test('wrong readback bytes, missing content and redirect fail even after successful PUT', async () => {
  for (const content of [Buffer.from('x'.repeat(BYTES.length)).toString('base64'), 'not_base64!', undefined, null]) {
    const f = fixture();
    f.override = url => {
      if (!url.endsWith(`ref=${COMMIT}`)) return;
      if (content === null) return new Response(null, { status: 302, headers: { location: 'https://untrusted.invalid' } });
      return Response.json({ path: PATH, type: 'file', name: NAME, size: BYTES.length,
        sha: createHash('sha1').update(`blob ${BYTES.length}\0`).update(BYTES).digest('hex'), encoding: 'base64', content });
    };
    await assert.rejects(f.store().put(SCOPE, NAME, BYTES), { code: content === null ? 'evidence_readback_failed' :
      content === undefined ? 'evidence_content_invalid' : 'evidence_digest_mismatch' });
    assert.equal(f.puts().length, 1);
  }
});
test('receipt is strictly validated and private identity stays pinned on restore', async () => {
  const f = fixture(); const receipt = await f.store().put(SCOPE, NAME, BYTES);
  const calls = f.calls.length;
  for (const patch of [{ path: '../a.json' }, { commit: '1'.repeat(40) + '\n' }, { commit: [COMMIT] }, { branch: 'other' },
    { size: 0 }, { sha256: 'x' }])
    await assert.rejects(f.store().get(SCOPE, NAME, { ...receipt, ...patch }), { code: 'evidence_receipt_invalid' });
  assert.equal(f.calls.length, calls);
  await assert.rejects(f.store().get(SCOPE, NAME, { ...receipt, sha256: '0'.repeat(64) }), { code: 'evidence_digest_mismatch' });
  f.repo.id++;
  await assert.rejects(f.store().get(SCOPE, NAME, receipt), { code: 'evidence_repository_changed' });
});
test('fixed proof authorizes only exact workflow, first attempt, current main and exact staging branch policy', async () => {
  const f = fixture();
  assert.equal(await runEvidenceProof({ env: context, fetcher: f.fetcher }), true);
  assert.equal(f.puts().length, 1);
  assert.deepEqual(JSON.parse(f.getSaved()), { schemaVersion: 1, fictional: true, proof: 'storage-only' });
  for (const patch of [{ GITHUB_REPOSITORY: 'other/tallyman' }, { GITHUB_REF: 'refs/heads/other' },
    { GITHUB_EVENT_NAME: 'push' }, { GITHUB_JOB: 'other' }, { GITHUB_RUN_ATTEMPT: '2' },
    { GITHUB_WORKFLOW_REF: 'other' }]) {
    const failed = fixture();
    await assert.rejects(runEvidenceProof({ env: { ...context, ...patch }, fetcher: failed.fetcher }));
    assert.equal(failed.calls.length, 0);
  }
  for (const modify of [f => { f.main.commit.sha = '0'.repeat(40); },
    f => { f.config.deployment_branch_policy.custom_branch_policies = false; },
    f => { f.branches.branch_policies[0].name = '*'; }]) {
    const failed = fixture(); modify(failed);
    await assert.rejects(runEvidenceProof({ env: context, fetcher: failed.fetcher }));
    assert.equal(failed.puts().length, 0);
    assert.ok(failed.calls.every(call => call.url.startsWith(PUBLIC)));
  }
});
test('workflow is manual fixed protected no cloud/provider/public write or artifact transfer', async () => {
  const workflow = await readFile(new URL('../../.github/workflows/evidence-proof.yml', import.meta.url), 'utf8');
  assert.match(workflow, /workflow_dispatch:\s*\n/);
  assert.match(workflow, /environment: staging/);
  assert.match(workflow, /group: tallyman-cloudflare/);
  assert.match(workflow, /permissions:\s*\n\s*contents: read/);
  assert.match(workflow, /    permissions:\s*\n      contents: read\s*\n      actions: read/);
  assert.match(workflow, /persist-credentials: false/);
  assert.doesNotMatch(workflow, /pull_request:|push:| inputs:|CLOUDFLARE_|ACCESS_SERVICE|DATAFORSEO|upload-artifact|npm ci|contents: write/);
  assert.deepEqual([...workflow.matchAll(/secrets\.([A-Z_]+)/g)].map(m => m[1]), ['TALLYMAN_GATE_EVIDENCE_TOKEN']);
});

test('same store permits only one in-flight operation', async () => {
  const f = fixture(), store = f.store();
  let release;
  const deferred = new Promise(resolve => { release = resolve; });
  f.override = async url => { if (url === ROOT) await deferred; };
  const first = store.put(SCOPE, NAME, BYTES);
  await assert.rejects(store.put(SCOPE, NAME, BYTES), { code: 'evidence_operation_in_progress' });
  release(); await first;
  assert.equal(f.puts().length, 1);
});

test('independently pinned repository identity is required before write and conflicting restore', async () => {
  const f = fixture();
  const pinned = { repositoryId:f.repo.id, ownerId:f.repo.owner.id };
  const store = createEvidenceStore({token,fetcher:f.fetcher,expectedIdentity:pinned});
  const receipt = await store.put(SCOPE,NAME,BYTES);
  f.repo.id++;
  await assert.rejects(createEvidenceStore({token,fetcher:f.fetcher,expectedIdentity:pinned}).get(SCOPE,NAME,{...receipt,repositoryId:f.repo.id}),
    {code:'evidence_repository_changed'});
  assert.equal(f.puts().length,1);
  await assert.rejects(createEvidenceStore({token,fetcher:f.fetcher,expectedIdentity:pinned}).put(SCOPE,NAME,BYTES),
    {code:'evidence_repository_changed'});
  assert.equal(f.puts().length,1);
});
