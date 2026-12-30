// Large private evidence building block. No deployed gate uses this yet.
import { createHash } from 'node:crypto';
import { gateError } from './private-files.mjs';

const REPOSITORY = 'niobium-nz/tallyman.evidence';
const API = `https://api.github.com/repos/${REPOSITORY}`;
const UPLOAD = `https://uploads.github.com/repos/${REPOSITORY}`;
const CDN = 'https://release-assets.githubusercontent.com';
const TYPE = 'application/octet-stream';
const META_LIMIT = 1024 * 1024;
const MiB = 1024 * 1024;
export const LARGE_LIMITS = Object.freeze({ archive: 100 * MiB, telemetry: 32 * MiB, record: 8 * MiB, proof: 2 * MiB });
const SHA = /^[a-f0-9]{40}$(?![\s\S])/;
const DIGEST = /^[a-f0-9]{64}$(?![\s\S])/;
const positiveId = value => Number.isSafeInteger(value) && value > 0;
const validSha = value => typeof value === 'string' && SHA.test(value);
const validDigest = value => typeof value === 'string' && DIGEST.test(value);
const fail = (condition, code) => { if (!condition) gateError(code); };
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const tagFor = scope => {
  fail(typeof scope === 'string' && /^(?:proof-[1-9][0-9]{0,19}|cohort-[a-f0-9]{32})$(?![\s\S])/.test(scope),
    'asset_scope_invalid');
  return `tallyman-evidence-v1-${scope}`;
};
const bodyFor = 'Private Tallyman staging evidence; draft, never publish.';
function assetName(scope, kind, key) {
  tagFor(scope);
  if (scope.startsWith('proof-')) {
    fail(kind === 'proof' && key === null, 'asset_name_invalid');
    return 'fictional-storage-proof.bin';
  }
  if (kind === 'archive' && key === null) return 'sealed-release.bin';
  if (kind === 'telemetry' && validDigest(key)) return `telemetry-${key}.bin`;
  if (kind === 'record' && validDigest(key)) return `evidence-record-${key}.bin`;
  gateError('asset_name_invalid');
}
function matchesIdentity(observed, expected) {
  return !expected || (observed.repositoryId === expected.repositoryId && observed.ownerId === expected.ownerId);
}
function checkIdentity(value, expected) {
  fail(value?.name === 'tallyman.evidence' && value.full_name === REPOSITORY &&
    value.owner?.login === 'niobium-nz' && value.owner.type === 'User' &&
    positiveId(value.id) && positiveId(value.owner.id) && value.private === true && value.visibility === 'private' &&
    value.default_branch === 'main' && value.fork === false && value.archived === false && value.disabled === false,
  'asset_repository_invalid');
  const identity = { repositoryId: value.id, ownerId: value.owner.id };
  fail(matchesIdentity(identity, expected), 'asset_repository_changed');
  return identity;
}
function checkReleaseReceipt(scope, receipt) {
  fail(receipt?.tag === tagFor(scope) && positiveId(receipt.releaseId) && positiveId(receipt.repositoryId) &&
    positiveId(receipt.ownerId) && validSha(receipt.targetCommit), 'asset_release_receipt_invalid');
}
function checkRelease(scope, value, receipt) {
  const tag = tagFor(scope);
  fail(value?.id === receipt.releaseId && value.tag_name === tag && value.name === tag &&
    value.body === bodyFor && value.target_commitish === receipt.targetCommit &&
    value.draft === true && value.prerelease === false && value.published_at === null &&
    value.immutable === false && value.author?.login === 'niobium-nz' && value.author.id === receipt.ownerId &&
    value.url === `${API}/releases/${receipt.releaseId}` &&
    value.upload_url === `${UPLOAD}/releases/${receipt.releaseId}/assets{?name,label}`,
    'asset_release_invalid');
}
function checkAsset(value, expected, receipt) {
  fail(positiveId(value?.id) && (!receipt || value.id === receipt.assetId) &&
    value.name === expected.name && value.state === 'uploaded' && value.content_type === TYPE &&
    value.size === expected.size && value.digest === `sha256:${expected.sha256}` &&
    value.url === `${API}/releases/assets/${value.id}` &&
    value.uploader?.login === 'niobium-nz' && value.uploader.id === expected.ownerId,
    'asset_metadata_mismatch');
}
function checkAssetReceipt(scope, kind, key, receipt) {
  checkReleaseReceipt(scope, receipt);
  fail(receipt.name === assetName(scope, kind, key) && positiveId(receipt.assetId) &&
    validDigest(receipt.sha256) && (!['telemetry', 'record'].includes(kind) || receipt.sha256 === key) &&
    Number.isSafeInteger(receipt.size) && receipt.size > 0 && receipt.size <= LARGE_LIMITS[kind],
    'asset_receipt_invalid');
}
async function boundedJson(response) {
  try {
    const size = response.headers.get('content-length');
    if (size !== null && (!/^\d+$/.test(size) || Number(size) > META_LIMIT)) gateError('asset_metadata_invalid');
    const chunks = []; let total = 0;
    for await (const chunk of response.body) {
      total += chunk.length;
      if (total > META_LIMIT) gateError('asset_metadata_invalid');
      chunks.push(Buffer.from(chunk));
    }
    return JSON.parse(Buffer.concat(chunks));
  } catch { gateError('asset_metadata_invalid'); }
}
async function boundedBinary(response, expected) {
  fail(response.status === 200 && response.headers.get('content-type') === TYPE,
    'asset_download_invalid');
  const length = response.headers.get('content-length');
  fail(length === null || (/^\d+$/.test(length) && Number(length) === expected.size),
    'asset_download_length_invalid');
  const encoding = response.headers.get('content-encoding');
  fail(encoding === null || encoding === 'identity', 'asset_download_encoding_invalid');
  const bytes = Buffer.alloc(expected.size), digest = createHash('sha256');
  let cursor = 0;
  try {
    for await (const chunk of response.body) {
      if (cursor + chunk.length > expected.size) gateError('asset_download_length_invalid');
      digest.update(chunk);
      bytes.set(chunk, cursor);
      cursor += chunk.length;
    }
  } catch { gateError('asset_download_incomplete'); }
  fail(cursor === expected.size && digest.digest('hex') === expected.sha256, 'asset_download_digest_mismatch');
  return bytes;
}
function approvedLocation(location) {
  fail(typeof location === 'string' && location.length > 0 && location.length <= 16384 &&
    !/[\x00-\x20\x7f]/.test(location), 'asset_redirect_rejected');
  let url;
  try { url = new URL(location); } catch { gateError('asset_redirect_rejected'); }
  fail(url.origin === CDN && url.username === '' && url.password === '' && url.hash === '' && url.pathname !== '/',
    'asset_redirect_rejected');
  return url.href;
}

// Requires a protected caller. Fixed repository and endpoint construction;
// no CLI, arbitrary hosts, discovery or provider access. One in-flight op.
export function createLargeEvidenceStore({ token, fetcher = fetch, expectedIdentity }) {
  fail(typeof token === 'string' && token.length > 0, 'asset_input_missing');
  fail(expectedIdentity === undefined || (positiveId(expectedIdentity?.repositoryId) && positiveId(expectedIdentity?.ownerId)),
    'asset_expected_identity_invalid');
  const pinned = expectedIdentity === undefined ? undefined :
    Object.freeze({ repositoryId: expectedIdentity.repositoryId, ownerId: expectedIdentity.ownerId });
  let identity = pinned, busy = false;
  const releaseAttempts = new Set(), assetAttempts = new Set();
  async function exclusive(operation) {
    fail(!busy, 'asset_operation_in_progress');
    busy = true;
    try { return await operation(); } finally { busy = false; }
  }
  async function request(url, { method = 'GET', body, binary = false, redirect = 'error', cdn = false, timeout = 15000 } = {}) {
    let response;
    try {
      response = await fetcher(url, { method, redirect, credentials: 'omit', referrerPolicy: 'no-referrer',
        signal: AbortSignal.timeout(timeout),
        headers: cdn ? { Accept: TYPE } : {
          Authorization: `Bearer ${token}`, Accept: binary ? TYPE : 'application/vnd.github+json',
          'X-GitHub-Api-Version': '2022-11-28',
          ...(body === undefined ? {} : { 'Content-Type': Buffer.isBuffer(body) ? TYPE : 'application/json' })
        },
        ...(body === undefined ? {} : { body: Buffer.isBuffer(body) ? body : JSON.stringify(body) })
      });
    } catch { gateError(method === 'POST' ? 'asset_write_ambiguous' : 'asset_access_failed'); }
    fail(response && response.redirected !== true, method === 'POST' ? 'asset_write_ambiguous' : 'asset_access_failed');
    return response;
  }
  function verifyPin(expected) {
    // An explicit later receipt must never replace the identity already
    // established by the caller or observed by this adapter. Reject before
    // any network access if those independent pins disagree.
    fail(!expected || (matchesIdentity(expected, identity) && matchesIdentity(expected, pinned)), 'asset_repository_changed');
  }
  async function verifyRepository(expected = identity) {
    verifyPin(expected);
    const response = await request(API);
    fail(response.status === 200, 'asset_repository_unavailable');
    const observed = checkIdentity(await boundedJson(response), expected);
    fail(matchesIdentity(observed, identity) && matchesIdentity(observed, pinned), 'asset_repository_changed');
    identity = Object.freeze(observed);
    return identity;
  }
  async function json(suffix, expected, statuses = [200]) {
    await verifyRepository(expected);
    const response = await request(API + suffix);
    fail(statuses.includes(response.status), 'asset_read_failed');
    return { response, value: response.status === 200 ? await boundedJson(response) : null };
  }
  async function verifyMainNoWorkflows(expected) {
    const { value } = await json('/branches/main', expected);
    fail(value?.name === 'main' && validSha(value.commit?.sha) && validSha(value.commit?.commit?.tree?.sha), 'asset_main_invalid');
    const { value: tree } = await json(`/git/trees/${value.commit.commit.tree.sha}?recursive=1`, expected);
    fail(tree?.sha === value.commit.commit.tree.sha && tree.truncated === false &&
      Array.isArray(tree.tree) && tree.tree.length <= 10000 &&
      tree.tree.every(item => typeof item?.path === 'string' && item.path.length > 0 &&
        !/^\.github\/workflows(?:\/|$)/i.test(item.path)), 'asset_workflow_absence_unverified');
    return value.commit.sha;
  }
  async function releases(expected) {
    const { response, value } = await json('/releases?per_page=100', expected);
    fail(!response.headers.has('link') && Array.isArray(value) && value.length < 100 &&
      value.every(item => positiveId(item?.id) && typeof item.tag_name === 'string') &&
      new Set(value.map(item => item.id)).size === value.length, 'asset_release_inventory_incomplete');
    return value;
  }
  async function release(scope, receipt) {
    checkReleaseReceipt(scope, receipt);
    const { value } = await json(`/releases/${receipt.releaseId}`, receipt);
    checkRelease(scope, value, receipt);
  }
  async function assets(receipt) {
    const { response, value } = await json(`/releases/${receipt.releaseId}/assets?per_page=100`, receipt);
    fail(!response.headers.has('link') && Array.isArray(value) && value.length < 100 &&
      value.every(item => positiveId(item?.id) && typeof item.name === 'string') &&
      new Set(value.map(item => item.id)).size === value.length &&
      new Set(value.map(item => item.name)).size === value.length, 'asset_inventory_incomplete');
    return value;
  }
  async function verifyAsset(scope, receipt) {
    await release(scope, receipt);
    const found = (await assets(receipt)).filter(item => item.name === receipt.name);
    fail(found.length === 1, 'asset_inventory_mismatch');
    checkAsset(found[0], receipt, receipt);
    const { value } = await json(`/releases/assets/${receipt.assetId}`, receipt);
    checkAsset(value, receipt, receipt);
  }
  async function download(scope, receipt) {
    await verifyAsset(scope, receipt);
    await verifyRepository(receipt);
    let response = await request(`${API}/releases/assets/${receipt.assetId}`,
      { binary: true, redirect: 'manual', timeout: 120000 });
    if (response.status === 302) {
      const location = approvedLocation(response.headers.get('location'));
      // Separate request; no Authorization, Cookie, referer or inherited
      // GitHub API headers. Do not follow further redirects.
      await verifyRepository(receipt);
      response = await request(location, { cdn: true, timeout: 120000 });
    }
    const bytes = await boundedBinary(response, receipt);
    await verifyAsset(scope, receipt);
    await verifyRepository(receipt);
    return bytes;
  }
  return {
    async createRelease(scope) { return exclusive(async () => {
      const tag = tagFor(scope);
      fail(!releaseAttempts.has(tag), 'asset_release_attempted');
      const initial = await verifyRepository();
      const targetCommit = await verifyMainNoWorkflows(initial);
      fail(!(await releases(initial)).some(item => item.tag_name === tag), 'asset_release_exists');
      const { response } = await json(`/git/ref/tags/${tag}`, initial, [200, 404]);
      fail(response.status === 404, 'asset_release_tag_exists');
      fail(await verifyMainNoWorkflows(initial) === targetCommit, 'asset_main_changed');
      await verifyRepository(initial);
      releaseAttempts.add(tag);
      const created = await request(API + '/releases', { method: 'POST', body: {
        tag_name: tag, target_commitish: targetCommit, name: tag, body: bodyFor,
        draft: true, prerelease: false, generate_release_notes: false, make_latest: 'false'
      } });
      fail(created.status === 201, 'asset_release_create_unverified');
      const value = await boundedJson(created);
      const receipt = { ...initial, tag, targetCommit, releaseId: value?.id };
      checkReleaseReceipt(scope, receipt);
      checkRelease(scope, value, receipt);
      await release(scope, receipt);
      const exact = (await releases(receipt)).filter(item => item.tag_name === tag);
      fail(exact.length === 1 && exact[0].id === receipt.releaseId, 'asset_release_inventory_mismatch');
      fail((await assets(receipt)).length === 0, 'asset_release_not_empty');
      await verifyRepository(receipt);
      return receipt;
    }); },
    async put(scope, kind, key, receipt, input) { return exclusive(async () => {
      checkReleaseReceipt(scope, receipt);
      verifyPin(receipt);
      receipt = { ...receipt };
      const name = assetName(scope, kind, key);
      const attempt = String(receipt.releaseId) + '/' + name;
      fail(!assetAttempts.has(attempt), 'asset_upload_attempted');
      fail(Buffer.isBuffer(input) && input.length > 0 && input.length <= LARGE_LIMITS[kind], 'asset_size_invalid');
      const bytes = Buffer.from(input);
      const expected = { ...receipt, name, size: bytes.length, sha256: hash(bytes) };
      fail(!['telemetry', 'record'].includes(kind) || expected.sha256 === key, 'asset_input_digest_mismatch');
      await release(scope, receipt);
      await verifyMainNoWorkflows(receipt);
      fail(!(await assets(receipt)).some(item => item.name === name), 'asset_already_exists');
      await release(scope, receipt);
      await verifyRepository(receipt);
      assetAttempts.add(attempt);
      const uploaded = await request(`${UPLOAD}/releases/${receipt.releaseId}/assets?name=${name}`,
        { method: 'POST', body: bytes, timeout: 120000 });
      fail(uploaded.status === 201, 'asset_upload_unverified');
      const value = await boundedJson(uploaded);
      checkAsset(value, expected);
      const result = { ...expected, assetId: value.id };
      checkAssetReceipt(scope, kind, key, result);
      await download(scope, result);
      return result;
    }); },
    async get(scope, kind, key, receipt) { return exclusive(async () => {
      checkAssetReceipt(scope, kind, key, receipt);
      verifyPin(receipt);
      return await download(scope, { ...receipt });
    }); }
  };
}
