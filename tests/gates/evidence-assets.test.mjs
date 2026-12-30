import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createLargeEvidenceStore, LARGE_LIMITS } from '../../scripts/gates/evidence-assets.mjs';
import { runLargeEvidenceProof, FICTIONAL_SHA256 } from '../../scripts/gates/evidence-assets-proof.mjs';
import { verifyPinnedSmallProof, SMALL_PROOF_BLOB_SHA, SMALL_PROOF_SHA256, SMALL_PROOF_SIZE } from '../../scripts/gates/small-evidence-pin.mjs';

const ROOT = 'https://api.github.com/repos/niobium-nz/tallyman.evidence';
const UP = 'https://uploads.github.com/repos/niobium-nz/tallyman.evidence';
const PUB = 'https://api.github.com/repos/niobium-nz/tallyman/';
const CDN = 'https://release-assets.githubusercontent.com/fictional?sig=fictional';
const TAG = 'tallyman-evidence-v1-proof-123';
const SCOPE = 'proof-123', NAME = 'fictional-storage-proof.bin';
const MAIN = '1'.repeat(40), TREE = '2'.repeat(40), PUBLIC_SHA = '3'.repeat(40);
const BYTES = Buffer.from('fictional proof only');
const TOKEN = 'fictional-evidence', GH = 'fictional-public';
const NOW = Date.parse('2026-12-30T08:00:00Z');
const CREATION = '4'.repeat(40);
const SMALL_NAME = 'fictional-storage-proof.json';
const SMALL_PATH = 'gate-evidence/v1/proof-15/' + SMALL_NAME;
const SMALL_BYTES = Buffer.from('{"schemaVersion":1,"fictional":true,"proof":"storage-only"}\n');
const pin = { schemaVersion: 1, repositoryId: 402, ownerId: 871, runId: '15', runAttempt: 1, headSha: PUBLIC_SHA,
  creationCommit: CREATION, blobSha: SMALL_PROOF_BLOB_SHA, sha256: SMALL_PROOF_SHA256, size: SMALL_PROOF_SIZE };
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const context = { GITHUB_ACTIONS: 'true', GITHUB_REPOSITORY: 'niobium-nz/tallyman', GITHUB_REF: 'refs/heads/main',
  GITHUB_EVENT_NAME: 'workflow_dispatch', GITHUB_SHA: PUBLIC_SHA, GITHUB_RUN_ID: '123', GITHUB_RUN_ATTEMPT: '1',
  GITHUB_WORKFLOW_REF: 'niobium-nz/tallyman/.github/workflows/evidence-assets-proof.yml@refs/heads/main',
  GITHUB_JOB: 'evidence-assets-proof', GH_TOKEN: GH, TALLYMAN_GATE_EVIDENCE_TOKEN: TOKEN,
  TALLYMAN_GATE_EVIDENCE_PROOF_PIN: JSON.stringify(pin) };

function fixture({ direct = false } = {}) {
  const owner = { login: 'niobium-nz', type: 'User', id: 871 };
  const repo = { name: 'tallyman.evidence', full_name: 'niobium-nz/tallyman.evidence', id: 402,
    owner, private: true, visibility: 'private', default_branch: 'main', fork: false, archived: false, disabled: false };
  const privateMain = { name: 'main', commit: { sha: MAIN, commit: { tree: { sha: TREE } } } };
  const tree = { sha: TREE, truncated: false, tree: [{ path: 'README.md' }] };
  const workflow = { id: 731, path: '.github/workflows/evidence-proof.yml', name: 'Private evidence storage proof', state: 'active' };
  const prior = { id: 15, workflow_id: workflow.id, path: '.github/workflows/evidence-proof.yml', event: 'workflow_dispatch',
    status: 'completed', conclusion: 'success', head_branch: 'main', head_sha: PUBLIC_SHA, run_attempt: 1, updated_at: new Date(NOW - 10000).toISOString(),
    repository: { full_name: 'niobium-nz/tallyman' }, head_repository: { full_name: 'niobium-nz/tallyman' } };
  const job = { name: 'evidence-proof', run_id: prior.id, head_sha: PUBLIC_SHA, head_branch: 'main',
    status: 'completed', conclusion: 'success', completed_at: new Date(NOW - 11000).toISOString(),
    steps: [{ name: 'Prove private evidence write and readback', status: 'completed', conclusion: 'success' }] };
  const blobs = {
    '.github/workflows/evidence-proof.yml': '42311aa68a8ee96947f61931325b4ce8ed0b94f1',
    'scripts/gates/evidence-proof.mjs': 'b283fac236d2b291996cc7df2605648d69b06fa2',
    'scripts/gates/private-files.mjs': 'f412b4552488a90b6f307d1a87b716bfac97e74c',
    'scripts/release/common.mjs': '981182fa0490bd03eb6b7c900af9e6b8ed186fe4',
    'scripts/gates/evidence-store.mjs': '704d7d28587cc0e8cc1536c4d5160a25319caef6',
    'scripts/release/protection.mjs': 'a66e33c6bd97a2008bbf79e48af145c37ecf8683'
  };
  const calls = [], releases = [], assets = [];
  let saved;
  const f = { repo, privateMain, tree, workflow, prior, job, blobs, calls, releases, assets, direct, tagExists: false,
    publicMain: { name: 'main', commit: { sha: PUBLIC_SHA } },
    protection: { name: 'staging', deployment_branch_policy: { custom_branch_policies: true } },
    branchPolicies: { total_count: 1, branch_policies: [{ name: 'main', type: 'branch' }] } };
  const binary = () => new Response(saved, { headers: { 'content-type': 'application/octet-stream', 'content-length': String(saved.length) } });
  const fetcher = async (url, opts) => {
    const method = opts.method ?? 'GET';
    calls.push({ url, method, headers: opts.headers, body: opts.body });
    if (url.startsWith(PUB)) {
      assert.equal(opts.headers.Authorization, `Bearer ${GH}`);
      assert.equal(opts.redirect, 'error');
      if (url.endsWith('/branches/main')) return Response.json(f.publicMain);
      if (url.endsWith('/environments/staging')) return Response.json(f.protection);
      if (url.endsWith('/deployment-branch-policies?per_page=100')) return Response.json(f.branchPolicies);
      const override = await f.override?.(url, opts);
      if (override !== undefined) return override;
      if (url.endsWith('/actions/workflows/evidence-proof.yml')) return Response.json(workflow);
      if (url.endsWith('/actions/runs/15')) return Response.json(prior);
      if (url.includes('/actions/runs/15/attempts/1/jobs?')) return Response.json({ total_count: 1, jobs: [job] });
      if (url.startsWith(PUB + 'contents/')) {
        const path = url.slice((PUB + 'contents/').length).split('?')[0];
        return Response.json({ type: 'file', path, sha: blobs[path] });
      }
      assert.fail('unexpected public request');
    }
    if (opts.credentials === undefined) {
      // Existing fixed Contents adapter: only exact proof metadata/contents
      // GETs, no redirect or cookie.
      assert.equal(method, 'GET');
      assert.ok(url === ROOT || url.startsWith(ROOT + '/contents/' + SMALL_PATH + '?ref='));
    } else {
      assert.equal(opts.credentials, 'omit');
      assert.equal(opts.referrerPolicy, 'no-referrer');
    }
    if (url.startsWith('https://release-assets.githubusercontent.com/')) {
      assert.deepEqual(opts.headers, { Accept: 'application/octet-stream' });
      assert.equal(opts.redirect, 'error');
    } else {
      assert.ok(url === ROOT || url.startsWith(ROOT + '/') || url.startsWith(UP + '/'));
      assert.equal(opts.headers.Authorization, `Bearer ${TOKEN}`);
      assert.equal(opts.headers['X-GitHub-Api-Version'], '2022-11-28');
      assert.equal(opts.redirect, opts.headers.Accept === 'application/octet-stream' ? 'manual' : 'error');
    }
    const override = await f.override?.(url, opts);
    if (override !== undefined) return override;
    if (url === ROOT) return Response.json(repo);
    if ([ROOT + '/contents/' + SMALL_PATH + '?ref=' + CREATION,
      ROOT + '/contents/' + SMALL_PATH + '?ref=main'].includes(url))
      return Response.json({ type: 'file', name: SMALL_NAME, path: SMALL_PATH, size: SMALL_BYTES.length,
        sha: SMALL_PROOF_BLOB_SHA, encoding: 'base64', content: SMALL_BYTES.toString('base64') });
    if (url === ROOT + '/branches/main') return Response.json(privateMain);
    if (url === ROOT + `/git/trees/${TREE}?recursive=1`) return Response.json(tree);
    if (url === ROOT + '/releases?per_page=100') return Response.json(releases);
    if (url.startsWith(ROOT + '/git/ref/tags/')) return f.tagExists ? Response.json({ ref: 'refs/tags/fictional' }) : new Response(null, { status: 404 });
    if (url === ROOT + '/releases' && method === 'POST') {
      const body = JSON.parse(opts.body);
      assert.equal(body.draft, true); assert.equal(body.prerelease, false); assert.equal(body.make_latest, 'false');
      assert.equal(body.generate_release_notes, false); assert.equal(body.target_commitish, MAIN);
      const value = { id: 51, tag_name: body.tag_name, name: body.name, body: body.body, target_commitish: body.target_commitish,
        draft: true, prerelease: false, published_at: null, immutable: false, author: owner,
        url: ROOT + '/releases/51', upload_url: UP + '/releases/51/assets{?name,label}' };
      releases.push(value);
      return Response.json(value, { status: 201 });
    }
    if (url === ROOT + '/releases/51') return Response.json(releases[0]);
    if (url === ROOT + '/releases/51/assets?per_page=100') return Response.json(assets);
    if (url.startsWith(UP + '/releases/51/assets?name=') && method === 'POST') {
      assert.equal(opts.headers['Content-Type'], 'application/octet-stream');
      assert.equal(saved, undefined);
      saved = Buffer.from(opts.body);
      const asset = { id: 91, name: url.split('name=')[1], state: 'uploaded', content_type: 'application/octet-stream',
        size: saved.length, digest: `sha256:${digest(saved)}`, url: ROOT + '/releases/assets/91', uploader: owner };
      assets.push(asset);
      return Response.json(asset, { status: 201 });
    }
    if (url === ROOT + '/releases/assets/91') {
      if (opts.headers.Accept === 'application/octet-stream') return direct ? binary() : new Response(null, { status: 302, headers: { location: CDN } });
      return Response.json(assets[0]);
    }
    if (url === CDN) return binary();
    assert.fail('unexpected URL');
  };
  f.fetcher = fetcher;
  f.store = options => createLargeEvidenceStore({ token: TOKEN, fetcher, ...options });
  f.posts = () => calls.filter(call => call.method === 'POST');
  f.saved = () => saved;
  return f;
}

test('draft-only release and exact one-hop CDN restore: no token or cookie on CDN', async () => {
  const f = fixture(), store = f.store();
  const release = await store.createRelease(SCOPE);
  const receipt = await store.put(SCOPE, 'proof', null, release, BYTES);
  assert.equal(receipt.sha256, digest(BYTES)); assert.equal(receipt.assetId, 91);
  assert.deepEqual(await f.store().get(SCOPE, 'proof', null, receipt), BYTES);
  assert.equal(f.posts().length, 2);
  assert.equal(f.calls.filter(call => call.url === CDN).length, 2);
});
test('direct authenticated 200 raw asset supported without redirect', async () => {
  const f = fixture({ direct: true }), store = f.store();
  const release = await store.createRelease(SCOPE);
  const receipt = await store.put(SCOPE, 'proof', null, release, BYTES);
  assert.deepEqual(await f.store().get(SCOPE, 'proof', null, receipt), BYTES);
  assert.equal(f.calls.filter(call => call.url === CDN).length, 0);
});
test('exact private user owner and visibility, no wrong repository or lifecycle', async () => {
  for (const patch of [{ private: false }, { visibility: 'public' }, { visibility: 'internal' }, { name: 'other' },
    { full_name: 'other/tallyman.evidence' }, { owner: { login: 'niobium-nz', type: 'Organization', id: 871 } },
    { owner: { login: 'other', type: 'User', id: 871 } }, { fork: true }, { archived: true }, { disabled: true }, { default_branch: 'other' }]) {
    const f = fixture(); Object.assign(f.repo, patch);
    await assert.rejects(f.store().createRelease(SCOPE), { code: 'asset_repository_invalid' });
    assert.equal(f.posts().length, 0);
  }
});
test('reject repository identity change and unexpected visibility after upload', async () => {
  const f = fixture(), store = f.store(), release = await store.createRelease(SCOPE);
  f.repo.id++;
  await assert.rejects(store.put(SCOPE, 'proof', null, release, BYTES), { code: 'asset_repository_changed' });
  assert.equal(f.posts().length, 1);
  const g = fixture(), client = g.store(), r = await client.createRelease(SCOPE);
  g.override = url => { if (url === ROOT && g.posts().length === 2) g.repo.private = false; };
  await assert.rejects(client.put(SCOPE, 'proof', null, r, BYTES), { code: 'asset_repository_invalid' });
  assert.equal(g.posts().length, 2);
});
test('workflow tree missing, truncated or contains workflow forbids create', async () => {
  for (const patch of [{ truncated: true }, { tree: [{ path: '.github/workflows/copy.yml' }] }, { sha: '0'.repeat(40) }]) {
    const f = fixture(); Object.assign(f.tree, patch);
    await assert.rejects(f.store().createRelease(SCOPE), { code: 'asset_workflow_absence_unverified' });
    assert.equal(f.posts().length, 0);
  }
});
test('duplicate release, existing tag and pagination fail closed before create', async () => {
  const f = fixture(), store = f.store(); await store.createRelease(SCOPE);
  await assert.rejects(f.store().createRelease(SCOPE), { code: 'asset_release_exists' });
  assert.equal(f.posts().length, 1);
  const g = fixture(); g.tagExists = true;
  await assert.rejects(g.store().createRelease(SCOPE), { code: 'asset_release_tag_exists' });
  assert.equal(g.posts().length, 0);
  const h = fixture(); h.override = url => url.includes('/releases?') ? Response.json([], { headers: { Link: '<https://unexpected.invalid>; rel="next"' } }) : undefined;
  await assert.rejects(h.store().createRelease(SCOPE), { code: 'asset_release_inventory_incomplete' });
  assert.equal(h.posts().length, 0);
});
test('release drift/published state wrong author/target/upload URL cannot upload', async () => {
  for (const patch of [{ draft: false }, { published_at: '2026-12-30T00:00:00Z' }, { immutable: true },
    { target_commitish: '0'.repeat(40) }, { upload_url: 'https://unexpected.invalid' }, { author: { login: 'other', id: 871 } },
    { tag_name: 'other' }, { id: 99 }]) {
    const f = fixture(), store = f.store(), release = await store.createRelease(SCOPE);
    Object.assign(f.releases[0], patch);
    await assert.rejects(store.put(SCOPE, 'proof', null, release, BYTES), { code: 'asset_release_invalid' });
    assert.equal(f.posts().length, 1);
  }
});
test('invalid path and scope, oversize and malformed receipt are rejected pre-write', async () => {
  const f = fixture(), store = f.store();
  for (const scope of ['../proof-1', 'proof-1\n', 'proof-01', 'proof-1?slot=x']) {
    await assert.rejects(store.createRelease(scope), { code: 'asset_scope_invalid' });
  }
  assert.equal(f.calls.length, 0);
  const receipt = await store.createRelease(SCOPE);
  for (const [kind, key, bytes, code] of [
    ['archive', null, BYTES, 'asset_name_invalid'], ['proof', '../x', BYTES, 'asset_name_invalid'],
    ['proof', null, Buffer.alloc(0), 'asset_size_invalid'], ['proof', null, Buffer.alloc(LARGE_LIMITS.proof + 1), 'asset_size_invalid']
  ]) await assert.rejects(store.put(SCOPE, kind, key, receipt, bytes), { code });
  await assert.rejects(store.put(SCOPE, 'proof', null, { ...receipt, targetCommit: 'other' }, BYTES), { code: 'asset_release_receipt_invalid' });
  assert.equal(f.posts().length, 1);
});
test('cohort archive and telemetry names and bounds, telemetry digest required', async () => {
  const scope = 'cohort-' + 'a'.repeat(32);
  const f = fixture(), store = f.store(), receipt = await store.createRelease(scope);
  assert.equal(LARGE_LIMITS.archive, 100 * 1024 * 1024);
  assert.equal(LARGE_LIMITS.telemetry, 32 * 1024 * 1024);
  await assert.rejects(store.put(scope, 'telemetry', '0'.repeat(64), receipt, BYTES), { code: 'asset_input_digest_mismatch' });
  const saved = await store.put(scope, 'telemetry', digest(BYTES), receipt, BYTES);
  assert.equal(saved.name, `telemetry-${digest(BYTES)}.bin`);
  assert.equal(f.posts().length, 2);
});
test('private non-telemetry record uses its own exact digest name and bounded size', async () => {
  const scope = 'cohort-' + 'a'.repeat(32), f = fixture(), store = f.store(), release = await store.createRelease(scope);
  assert.equal(LARGE_LIMITS.record, 8 * 1024 * 1024);
  await assert.rejects(store.put(scope, 'record', '0'.repeat(64), release, BYTES), { code: 'asset_input_digest_mismatch' });
  await assert.rejects(store.put(scope, 'record', null, release, BYTES), { code: 'asset_name_invalid' });
  await assert.rejects(store.put(scope, 'record', digest(BYTES), release, Buffer.alloc(LARGE_LIMITS.record + 1)), { code: 'asset_size_invalid' });
  assert.equal(f.posts().length, 1);
  const receipt = await store.put(scope, 'record', digest(BYTES), release, BYTES);
  assert.equal(receipt.name, `evidence-record-${digest(BYTES)}.bin`);
  assert.deepEqual(await f.store().get(scope, 'record', digest(BYTES), receipt), BYTES);
  await assert.rejects(f.store().get(scope, 'telemetry', digest(BYTES), receipt), { code: 'asset_receipt_invalid' });
  await assert.rejects(f.store().get(scope, 'record', '0'.repeat(64), receipt), { code: 'asset_receipt_invalid' });
  assert.equal(f.posts().length, 2);
});
test('isolated proof namespace cannot store a private record', async () => {
  const f = fixture(), store = f.store(), release = await store.createRelease(SCOPE);
  await assert.rejects(store.put(SCOPE, 'record', digest(BYTES), release, BYTES), { code: 'asset_name_invalid' });
  assert.equal(f.posts().length, 1);
});
test('duplicate or incomplete asset inventory stops without upload, including starter assets', async () => {
  const f = fixture(), store = f.store(), receipt = await store.createRelease(SCOPE);
  f.assets.push({ id: 92, name: NAME, state: 'starter' });
  await assert.rejects(store.put(SCOPE, 'proof', null, receipt, BYTES), { code: 'asset_already_exists' });
  assert.equal(f.posts().length, 1);
  const g = fixture(), client = g.store(), r = await client.createRelease(SCOPE);
  g.override = url => url.includes('/assets?per_page=100') ? Response.json([], { headers: { Link: 'next' } }) : undefined;
  await assert.rejects(client.put(SCOPE, 'proof', null, r, BYTES), { code: 'asset_inventory_incomplete' });
  assert.equal(g.posts().length, 1);
});
test('permission denial, timeout, redirect and conflict on create/upload are terminal and not retried', async () => {
  for (const status of [403, 409, 422, 502, 302, null]) {
    const f = fixture(), store = f.store();
    f.override = (url, opts) => {
      if (opts.method !== 'POST') return;
      if (status === null) throw new DOMException('timeout', 'TimeoutError');
      return new Response(null, { status });
    };
    await assert.rejects(store.createRelease(SCOPE), { code: status === null ? 'asset_write_ambiguous' : 'asset_release_create_unverified' });
    assert.equal(f.posts().length, 1);
    const g = fixture(), client = g.store(), r = await client.createRelease(SCOPE);
    g.override = f.override;
    await assert.rejects(client.put(SCOPE, 'proof', null, r, BYTES), { code: status === null ? 'asset_write_ambiguous' : 'asset_upload_unverified' });
    assert.equal(g.posts().length, 2);
  }
});
test('wrong upload metadata digest/size and readback metadata cannot qualify', async () => {
  for (const patch of [{ digest: 'sha256:' + '0'.repeat(64) }, { size: 8 }, { state: 'starter' }, { name: 'other' }]) {
    const f = fixture(), store = f.store(), r = await store.createRelease(SCOPE);
    f.override = (url, opts) => opts.method === 'POST' ? Response.json({
      id: 91, name: NAME, state: 'uploaded', size: BYTES.length, digest: 'sha256:' + digest(BYTES),
      url: ROOT + '/releases/assets/91', uploader: f.repo.owner, content_type: 'application/octet-stream', ...patch
    }, { status: 201 }) : undefined;
    await assert.rejects(store.put(SCOPE, 'proof', null, r, BYTES), { code: 'asset_metadata_mismatch' });
    assert.equal(f.posts().length, 2);
  }
  const f = fixture(), store = f.store(), r = await store.createRelease(SCOPE);
  f.override = (url, opts) => url.endsWith('/releases/assets/91') && opts.headers.Accept !== 'application/octet-stream' ?
    Response.json({ ...f.assets[0], digest: 'sha256:' + '0'.repeat(64) }) : undefined;
  await assert.rejects(store.put(SCOPE, 'proof', null, r, BYTES), { code: 'asset_metadata_mismatch' });
});
test('reject unapproved or malformed redirect before any CDN access; one hop only', async () => {
  for (const location of [null, 'http://release-assets.githubusercontent.com/x', 'https://release-assets.githubusercontent.com.evil.test/x',
    'https://evil@release-assets.githubusercontent.com/x', 'https://release-assets.githubusercontent.com:123/x',
    'https://objects.githubusercontent.com/x', '/relative', 'https://release-assets.githubusercontent.com/x#fragment']) {
    const f = fixture(), store = f.store(), r = await store.createRelease(SCOPE);
    f.override = (url, opts) => url.endsWith('/releases/assets/91') && opts.headers.Accept === 'application/octet-stream' ?
      new Response(null, { status: 302, headers: location ? { location } : {} }) : undefined;
    await assert.rejects(store.put(SCOPE, 'proof', null, r, BYTES), { code: 'asset_redirect_rejected' });
    assert.equal(f.calls.filter(call => call.url.startsWith('https://release-assets.githubusercontent.com/')).length, 0);
  }
  const f = fixture(), store = f.store(), r = await store.createRelease(SCOPE);
  f.override = url => url === CDN ? new Response(null, { status: 302, headers: { location: 'https://unexpected.invalid' } }) : undefined;
  await assert.rejects(store.put(SCOPE, 'proof', null, r, BYTES), { code: 'asset_download_invalid' });
  assert.equal(f.calls.filter(call => call.url === CDN).length, 1);
});
test('binary content length, stream overrun/truncation, encoding and hash fail closed', async () => {
  for (const [bytes, headers, code] of [
    [BYTES, { 'content-length': '999' }, 'asset_download_length_invalid'],
    [Buffer.alloc(BYTES.length + 1), {}, 'asset_download_incomplete'],
    [BYTES.subarray(0, 1), {}, 'asset_download_digest_mismatch'],
    [Buffer.alloc(BYTES.length), {}, 'asset_download_digest_mismatch'],
    [BYTES, { 'content-encoding': 'gzip' }, 'asset_download_encoding_invalid'],
    [BYTES, { 'content-type': 'application/json' }, 'asset_download_invalid']
  ]) {
    const f = fixture(), store = f.store(), r = await store.createRelease(SCOPE);
    f.override = url => url === CDN ? new Response(bytes, { headers: { 'content-type': 'application/octet-stream', ...headers } }) : undefined;
    await assert.rejects(store.put(SCOPE, 'proof', null, r, BYTES), { code });
    assert.equal(f.posts().length, 2);
  }
});
test('restored receipt mismatch or release drift fails without writes', async () => {
  const f = fixture(), store = f.store(), r = await store.createRelease(SCOPE);
  const receipt = await store.put(SCOPE, 'proof', null, r, BYTES);
  for (const patch of [{ name: '../a.bin' }, { size: 0 }, { sha256: 'x' }, { releaseId: '51' }])
    await assert.rejects(f.store().get(SCOPE, 'proof', null, { ...receipt, ...patch }));
  f.releases[0].draft = false;
  await assert.rejects(f.store().get(SCOPE, 'proof', null, receipt), { code: 'asset_release_invalid' });
  assert.equal(f.posts().length, 2);
});
test('prior successful small proof and trusted exact staging source are mandatory before private access', async () => {
  const f = fixture();
  assert.equal(await runLargeEvidenceProof({ env: context, fetcher: f.fetcher, now: NOW }), true);
  assert.equal(f.saved().length, 1024 * 1024 + 17);
  assert.equal(FICTIONAL_SHA256, 'f4bf9b8dec6e3e28b2ec33266145d244fe97a6bce1ec054ace053bab67d2ef9a');
  assert.equal(digest(f.saved()), FICTIONAL_SHA256);
  for (const patch of [{ id: 16 }, { workflow_id: 1 }, { head_sha: '0'.repeat(40) }, { conclusion: 'failure' }, { run_attempt: 2 }, { path: 'other.yml' }, { head_branch: 'other' },
    { updated_at: '2026-11-01T00:00:00Z' }, { repository: { full_name: 'other/tallyman' } }]) {
    const g = fixture(); Object.assign(g.prior, patch);
    await assert.rejects(runLargeEvidenceProof({ env: context, fetcher: g.fetcher, now: NOW }), { code: 'small_evidence_proof_unverified' });
    assert.equal(g.posts().length, 0);
    assert.ok(g.calls.every(call => call.url.startsWith(PUB)));
  }
  for (const patch of [{ GITHUB_EVENT_NAME: 'push' }, { GITHUB_RUN_ATTEMPT: '2' }, { GITHUB_WORKFLOW_REF: 'other' }, { GITHUB_JOB: 'other' }]) {
    const g = fixture();
    await assert.rejects(runLargeEvidenceProof({ env: { ...context, ...patch }, fetcher: g.fetcher, now: NOW }));
    assert.equal(g.calls.length, 0);
  }
  for (const change of [f => { f.job.conclusion = 'skipped'; },
    f => { f.job.steps[0].conclusion = 'skipped'; }, f => { f.job.head_sha = '0'.repeat(40); },
    f => { f.job.completed_at = '2026-11-01T00:00:00Z'; }, f => { f.workflow.id = 1; },
    f => { f.blobs['.github/workflows/evidence-proof.yml'] = '0'.repeat(40); },
    f => { f.blobs['scripts/gates/evidence-proof.mjs'] = '0'.repeat(40); }]) {
    const bad = fixture(); change(bad);
    await assert.rejects(runLargeEvidenceProof({ env: context, fetcher: bad.fetcher, now: NOW }), { code: 'small_evidence_proof_unverified' });
    assert.ok(bad.calls.every(call => call.url.startsWith(PUB)));
  }
  const g = fixture(); g.publicMain.commit.sha = '0'.repeat(40);
  await assert.rejects(runLargeEvidenceProof({ env: context, fetcher: g.fetcher, now: NOW }), { code: 'evidence_assets_proof_source_not_current_main' });
  assert.equal(g.posts().length, 0);
});
test('workflow is manual fixed staging only, no provider/Cloudflare/production credentials or public writes', async () => {
  const source = await readFile(new URL('../../.github/workflows/evidence-assets-proof.yml', import.meta.url), 'utf8');
  assert.match(source, /workflow_dispatch:/); assert.match(source, /environment: staging/);
  assert.match(source, /group: tallyman-cloudflare/); assert.match(source, /actions: read/);
  assert.doesNotMatch(source, /pull_request:|push:|schedule:|inputs:|contents: write|upload-artifact|CLOUDFLARE_|ACCESS_SERVICE|DATAFORSEO/);
  assert.deepEqual([...source.matchAll(/secrets\.([A-Z_]+)/g)].map(match => match[1]), ['TALLYMAN_GATE_EVIDENCE_TOKEN', 'TALLYMAN_GATE_EVIDENCE_PROOF_PIN']);
});

test('ambiguous write consumes attempt on same adapter even if no remote result was observed', async () => {
  const f = fixture(), store = f.store();
  f.override = (url, opts) => { if (opts.method === 'POST') throw new DOMException('timeout', 'TimeoutError'); };
  await assert.rejects(store.createRelease(SCOPE), { code: 'asset_write_ambiguous' });
  await assert.rejects(store.createRelease(SCOPE), { code: 'asset_release_attempted' });
  assert.equal(f.posts().length, 1);
  const g = fixture(), client = g.store(), receipt = await client.createRelease(SCOPE);
  g.override = f.override;
  await assert.rejects(client.put(SCOPE, 'proof', null, receipt, BYTES), { code: 'asset_write_ambiguous' });
  await assert.rejects(client.put(SCOPE, 'proof', null, receipt, BYTES), { code: 'asset_upload_attempted' });
  assert.equal(g.posts().length, 2);
});
test('malformed and oversized metadata, permission denial and redirected API metadata stop pre-write', async () => {
  for (const response of [new Response('bad-json'), new Response('x'.repeat(1024 * 1024 + 1)),
    new Response(null, { status: 403 }), new Response(null, { status: 302, headers: { location: CDN } })]) {
    const f = fixture(); f.override = url => url === ROOT ? response : undefined;
    await assert.rejects(f.store().createRelease(SCOPE));
    assert.equal(f.posts().length, 0);
  }
});

test('explicit expected identity must contain both positive numeric IDs and is retained independently of receipt', async () => {
  const f = fixture();
  for (const expectedIdentity of [null, {}, { repositoryId: 402 }, { repositoryId: '402', ownerId: 871 },
    { repositoryId: 402, ownerId: 0 }])
    assert.throws(() => f.store({ expectedIdentity }), { code: 'asset_expected_identity_invalid' });
  assert.equal(f.calls.length, 0);
  const pin = { repositoryId: 402, ownerId: 871 };
  const store = f.store({ expectedIdentity: pin });
  pin.repositoryId = 999; // caller mutation cannot change independent pin
  const receipt = await store.createRelease(SCOPE);
  assert.equal(receipt.repositoryId, 402);
  const before = f.calls.length;
  await assert.rejects(store.put(SCOPE, 'proof', null, { ...receipt, repositoryId: 999 }, BYTES), { code: 'asset_repository_changed' });
  assert.equal(f.calls.length, before);
  assert.equal(f.posts().length, 1);
  const g = fixture(); g.repo.id = 999;
  await assert.rejects(g.store({ expectedIdentity: { repositoryId: 402, ownerId: 871 } }).createRelease(SCOPE),
    { code: 'asset_repository_changed' });
  assert.equal(g.posts().length, 0);
});
test('a receipt matching a re-created repository cannot replace already observed identity before upload or restore', async () => {
  const f = fixture(), store = f.store(), release = await store.createRelease(SCOPE);
  const receipt = await store.put(SCOPE, 'proof', null, release, BYTES);
  f.repo.id = 999;
  f.repo.owner.id = 9999;
  const before = f.calls.length;
  const conflicting = { ...receipt, repositoryId: f.repo.id, ownerId: f.repo.owner.id };
  await assert.rejects(store.put(SCOPE, 'proof', null, conflicting, BYTES), { code: 'asset_repository_changed' });
  await assert.rejects(store.get(SCOPE, 'proof', null, conflicting), { code: 'asset_repository_changed' });
  assert.equal(f.calls.length, before);
  const g = fixture(), client = g.store(), initial = await client.createRelease(SCOPE);
  g.repo.id = 999;
  const next = g.calls.length;
  await assert.rejects(client.put(SCOPE, 'proof', null, { ...initial, repositoryId: 999 }, BYTES), { code: 'asset_repository_changed' });
  assert.equal(g.calls.length, next);
  assert.equal(g.posts().length, 1);
});

test('small proof pin verifies exact named run and immutable fictional bytes without any writes/latest selection', async () => {
  const f = fixture();
  const result = await verifyPinnedSmallProof({ pin: JSON.stringify(pin, null, 2), ghToken: GH, evidenceToken: TOKEN,
    fetcher: f.fetcher, now: NOW, sourceCommit: PUBLIC_SHA });
  assert.deepEqual(result, { repositoryId: 402, ownerId: 871, runId: '15', runAttempt: 1,
    headSha: PUBLIC_SHA, creationCommit: CREATION, sourceCommit: PUBLIC_SHA });
  assert.ok(Object.isFrozen(result));
  assert.ok(f.calls.every(call => call.method === 'GET'));
  assert.ok(!f.calls.some(call => call.url.includes('/runs?')));
  assert.deepEqual(f.calls.filter(call => call.url.includes('/contents/' + SMALL_PATH)).map(call => call.url),
    [ROOT + '/contents/' + SMALL_PATH + '?ref=' + CREATION, ROOT + '/contents/' + SMALL_PATH + '?ref=main']);
});
test('malformed pin, arbitrary path/id, duplicate keys and noncanonical proof metadata fail before network', async () => {
  const f = fixture();
  for (const raw of [undefined, '', 'null', '[]', 'x'.repeat(4097),
    JSON.stringify({ ...pin, extra: 'https://other.invalid' }), JSON.stringify({ ...pin, runId: '01' }),
    JSON.stringify({ ...pin, runId: '15?run=16' }), JSON.stringify({ ...pin, runAttempt: 2 }),
    JSON.stringify({ ...pin, repositoryId: '402' }), JSON.stringify({ ...pin, ownerId: 0 }),
    JSON.stringify({ ...pin, headSha: 'x' }), JSON.stringify({ ...pin, creationCommit: '../other' }),
    JSON.stringify({ ...pin, size: 61 }), JSON.stringify({ ...pin, blobSha: '0'.repeat(40) }),
    JSON.stringify({ ...pin, sha256: '0'.repeat(64) }),
    JSON.stringify(pin).replace('"schemaVersion":1', '"schemaVersion":1,"schemaVersion":1')]) {
    await assert.rejects(verifyPinnedSmallProof({ pin: raw, ghToken: GH, evidenceToken: TOKEN,
      fetcher: f.fetcher, now: NOW, sourceCommit: PUBLIC_SHA }), { code: 'small_evidence_pin_invalid' });
  }
  assert.equal(f.calls.length, 0);
});
test('pinned small proof source allows exact #27 protection blob and rejects arbitrary historical source', async () => {
  const f = fixture(); f.blobs['scripts/release/protection.mjs'] = 'a80e5e449a9bdf6104f15dee3fce962e095d27b2';
  await verifyPinnedSmallProof({ pin: JSON.stringify(pin), ghToken: GH, evidenceToken: TOKEN,
    fetcher: f.fetcher, now: NOW, sourceCommit: PUBLIC_SHA });
  // Distinguish a historical prior head from the current reviewed head.
  const g = fixture(), prior = '5'.repeat(40);
  g.prior.head_sha = prior; g.job.head_sha = prior;
  g.override = url => url.includes('/contents/scripts/release/protection.mjs?ref=') && url.endsWith(prior) ?
    Response.json({ type: 'file', path: 'scripts/release/protection.mjs', sha: '0'.repeat(40) }) : undefined;
  await assert.rejects(verifyPinnedSmallProof({ pin: JSON.stringify({ ...pin, headSha: prior }),
    ghToken: GH, evidenceToken: TOKEN, fetcher: g.fetcher, now: NOW, sourceCommit: PUBLIC_SHA }),
  { code: 'small_evidence_proof_unverified' });
  assert.ok(g.calls.every(call => call.url.startsWith(PUB)));
});
test('small retained content wrong pin identity/bytes or redirected/denied read blocks large proof before create', async () => {
  for (const change of [
    f => { f.repo.id = 999; }, f => { f.repo.owner.id = 999; }, f => { f.repo.private = false; },
    f => { f.override = url => url.includes('/contents/' + SMALL_PATH) ? new Response(null, { status: 403 }) : undefined; },
    f => { f.override = url => url.includes('/contents/' + SMALL_PATH) ? new Response(null, { status: 302, headers: { location: CDN } }) : undefined; },
    f => { f.override = url => url.includes('/contents/' + SMALL_PATH + '?ref=main') ?
      Response.json({ type: 'file', name: SMALL_NAME, path: SMALL_PATH, size: SMALL_PROOF_SIZE,
        sha: SMALL_PROOF_BLOB_SHA, encoding: 'base64', content: Buffer.alloc(SMALL_PROOF_SIZE).toString('base64') }) : undefined; },
    f => { f.override = url => url.includes('/contents/' + SMALL_PATH + '?ref=' + CREATION) ?
      new Response(null, { status: 404 }) : undefined; }
  ]) {
    const f = fixture(); change(f);
    await assert.rejects(runLargeEvidenceProof({ env: context, fetcher: f.fetcher, now: NOW }),
      { code: 'small_evidence_retained_proof_unverified' });
    assert.equal(f.posts().length, 0);
    assert.ok(f.calls.every(call => call.method === 'GET'));
    assert.ok(!f.calls.some(call => call.url.startsWith(UP) || call.url === CDN));
  }
});
test('wrong run pin is not substituted with unrelated latest run; exact public denial cannot reach private', async () => {
  const f = fixture(); f.override = url => url.endsWith('/actions/runs/16') ? new Response(null, { status: 404 }) : undefined;
  await assert.rejects(verifyPinnedSmallProof({ pin: JSON.stringify({ ...pin, runId: '16' }), ghToken: GH,
    evidenceToken: TOKEN, fetcher: f.fetcher, now: NOW, sourceCommit: PUBLIC_SHA }), { code: 'small_evidence_proof_unverified' });
  assert.ok(f.calls.every(call => call.url.startsWith(PUB) && call.method === 'GET'));
  assert.ok(f.calls.some(call => call.url.endsWith('/actions/runs/16')));
  assert.ok(!f.calls.some(call => call.url.includes('/runs?') || call.url.endsWith('/actions/runs/15')));
  const g = fixture(); g.override = url => url.endsWith('/actions/runs/15') ?
    new Response(null, { status: 302, headers: { location: CDN } }) : undefined;
  await assert.rejects(verifyPinnedSmallProof({ pin: JSON.stringify(pin), ghToken: GH, evidenceToken: TOKEN,
    fetcher: g.fetcher, now: NOW, sourceCommit: PUBLIC_SHA }), { code: 'small_evidence_proof_unverified' });
  assert.ok(g.calls.every(call => call.url.startsWith(PUB) && call.method === 'GET'));
});
test('source main moving during retained-proof readback stops before large draft create', async () => {
  const f = fixture();
  f.override = url => {
    if (url.includes('/contents/' + SMALL_PATH + '?ref=main')) f.publicMain.commit.sha = '0'.repeat(40);
  };
  await assert.rejects(runLargeEvidenceProof({ env: context, fetcher: f.fetcher, now: NOW }),
    { code: 'small_evidence_proof_unverified' });
  assert.equal(f.posts().length, 0);
});
