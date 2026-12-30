// Source-only building block for a trusted private evidence sink.
// No existing gate entrypoint invokes it. No discovery or caller-controlled URL.
import { createHash } from 'node:crypto';
import { gateError } from './private-files.mjs';

const OWNER = 'niobium-nz';
const REPOSITORY = 'tallyman.evidence';
const URL = 'https://api.github.com/repos/niobium-nz/tallyman.evidence';
const BRANCH = 'main';
export const MAX_EVIDENCE_BYTES = 512 * 1024;
// The cap includes the inline base64 representation and bounded metadata.
const MAX_RESPONSE_BYTES = 1024 * 1024;
const SHA1 = /^[a-f0-9]{40}$(?![\s\S])/;
const SHA256 = /^[a-f0-9]{64}$(?![\s\S])/;
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const blobSha = bytes => createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
const positiveId = value => Number.isSafeInteger(value) && value > 0;
const fail = (condition, code) => { if (!condition) gateError(code); };

// Immutable namespace: a run or cohort and a fixed, finite-depth logical path.
// No arbitrary URI, slash injection, dot segments, hidden files or extension
// other than JSON/BIN. The future gate runner must own the path mapping.
export function evidencePath(scope, name) {
  fail(typeof scope === 'string' && /^(?:proof-[1-9][0-9]{0,19}|cohort-[a-f0-9]{32})$(?![\s\S])/.test(scope),
    'evidence_path_invalid');
  fail(typeof name === 'string' && /^(?:[a-z0-9][a-z0-9_-]{0,63}\/){0,3}[a-z0-9][a-z0-9_-]{0,95}\.(?:json|bin)$(?![\s\S])/.test(name),
    'evidence_path_invalid');
  return `gate-evidence/v1/${scope}/${name}`;
}
async function readResponse(response) {
  let bytes = 0;
  const pieces = [];
  try {
    if (!response.body) gateError('evidence_response_invalid');
    for await (const chunk of response.body) {
      bytes += chunk.length;
      if (bytes > MAX_RESPONSE_BYTES) gateError('evidence_response_invalid');
      pieces.push(Buffer.from(chunk));
    }
    return JSON.parse(Buffer.concat(pieces));
  } catch { gateError('evidence_response_invalid'); }
}

function requireMetadata(value, path, expected) {
  fail(value?.type === 'file' && value.path === path && value.name === path.split('/').at(-1) &&
    value.size === expected.size && value.sha === expected.blobSha, 'evidence_metadata_mismatch');
}
function readContent(value, path, expected) {
  requireMetadata(value, path, expected);
  fail(value.encoding === 'base64' && typeof value.content === 'string', 'evidence_content_invalid');
  // GitHub wraps base64 in LF lines. Reject all other noncanonical encodings.
  const base64 = value.content.replaceAll('\n', '');
  const bytes = Buffer.from(base64, 'base64');
  fail(bytes.length === expected.size && bytes.length <= MAX_EVIDENCE_BYTES &&
    bytes.toString('base64') === base64 && blobSha(bytes) === expected.blobSha &&
    sha256(bytes) === expected.sha256, 'evidence_digest_mismatch');
  return bytes;
}
function checkedReceipt(receipt, path) {
  fail(receipt?.path === path && receipt.branch === BRANCH &&
    positiveId(receipt.repositoryId) && positiveId(receipt.ownerId) &&
    typeof receipt.commit === 'string' && SHA1.test(receipt.commit) &&
    typeof receipt.blobSha === 'string' && SHA1.test(receipt.blobSha) &&
    typeof receipt.sha256 === 'string' && SHA256.test(receipt.sha256) && Number.isSafeInteger(receipt.size) &&
    receipt.size > 0 && receipt.size <= MAX_EVIDENCE_BYTES, 'evidence_receipt_invalid');
}

// Every file operation revalidates exact private repository metadata. No
// redirects, download_url, raw.githubusercontent.com, release CDN or retries.
// The result is a receipt only after independent readback at both returned
// commit and current main. A timeout after PUT is ambiguous: stop, inspect.
export function createEvidenceStore({ token, fetcher = fetch, expectedIdentity }) {
  fail(typeof token === 'string' && token.length > 0, 'evidence_input_missing');
  fail(expectedIdentity === undefined || (expectedIdentity && Object.keys(expectedIdentity).length === 2 &&
    positiveId(expectedIdentity.repositoryId) && positiveId(expectedIdentity.ownerId)), 'evidence_identity_invalid');
  let identity = expectedIdentity === undefined ? undefined : { ...expectedIdentity }, busy = false;
  async function exclusive(operation) {
    fail(!busy, 'evidence_operation_in_progress');
    busy = true;
    try { return await operation(); } finally { busy = false; }
  }
  async function request(suffix, method = 'GET', body) {
    let response;
    try {
      response = await fetcher(URL + suffix, {
        method, redirect: 'error', signal: AbortSignal.timeout(15000),
        headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json',
          'X-GitHub-Api-Version': '2022-11-28', ...(body ? { 'Content-Type': 'application/json' } : {}) },
        ...(body ? { body: JSON.stringify(body) } : {})
      });
    } catch { gateError(method === 'PUT' ? 'evidence_write_ambiguous' : 'evidence_access_failed'); }
    fail(response && response.redirected !== true, method === 'PUT' ? 'evidence_write_ambiguous' : 'evidence_access_failed');
    return response;
  }
  async function verifyRepository(expectedIdentity = identity) {
    const response = await request('');
    fail(response.status === 200, 'evidence_repository_unavailable');
    const repo = await readResponse(response);
    fail(repo?.name === REPOSITORY && repo.full_name === `${OWNER}/${REPOSITORY}` && repo.owner?.login === OWNER &&
      repo.owner.type === 'User' && repo.private === true && repo.visibility === 'private' &&
      repo.fork === false && repo.archived === false && repo.disabled === false && repo.default_branch === BRANCH &&
      positiveId(repo.id) && positiveId(repo.owner.id), 'evidence_repository_invalid');
    const current = { repositoryId: repo.id, ownerId: repo.owner.id };
    fail((!identity || (identity.repositoryId === current.repositoryId && identity.ownerId === current.ownerId)) &&
      (!expectedIdentity || (expectedIdentity.repositoryId === current.repositoryId && expectedIdentity.ownerId === current.ownerId)),
      'evidence_repository_changed');
    identity = current;
    return current;
  }
  async function pathRequest(path, ref, method = 'GET', body, expectedIdentity) {
    await verifyRepository(expectedIdentity);
    return await request(`/contents/${path}${method === 'GET' ? `?ref=${ref}` : ''}`, method, body);
  }
  async function readAt(path, ref, receipt) {
    const response = await pathRequest(path, ref, 'GET', undefined, receipt);
    fail(response.status === 200, 'evidence_readback_failed');
    return readContent(await readResponse(response), path, receipt);
  }
  return {
    // Before an operation whose result path must not previously exist. This
    // proves only the API's absent response, not an absent remote effect; it
    // cannot authorize recovery, overwrite, or an ambiguous write retry.
    async requireAbsent(scope, name) { return exclusive(async () => {
      const path = evidencePath(scope, name);
      const response = await pathRequest(path, BRANCH);
      fail(response.status === 404, response.status === 200 ? 'evidence_already_exists' : 'evidence_absence_unverified');
      await verifyRepository();
      return true;
    }); },
    async put(scope, name, bytes) { return exclusive(async () => {
      const path = evidencePath(scope, name);
      fail(Buffer.isBuffer(bytes) && bytes.length > 0 && bytes.length <= MAX_EVIDENCE_BYTES, 'evidence_size_invalid');
      // Take a copy: callers cannot modify bytes while awaiting network.
      bytes = Buffer.from(bytes);
      const expected = { path, branch: BRANCH, size: bytes.length, sha256: sha256(bytes), blobSha: blobSha(bytes) };
      const existing = await pathRequest(path, BRANCH);
      // A 404 is absence only for purposes of attempting create-only PUT; it
      // is not proof of read permission. PUT/readback must still succeed.
      fail(existing.status === 404, existing.status === 200 ? 'evidence_already_exists' : 'evidence_absence_unverified');
      const response = await pathRequest(path, BRANCH, 'PUT', {
        message: 'Record immutable staging gate evidence',
        branch: BRANCH, content: bytes.toString('base64')
        // Intentionally omit sha: create only, never update.
      });
      fail(response.status === 201, 'evidence_create_not_verified');
      const created = await readResponse(response);
      requireMetadata(created?.content, path, expected);
      fail(typeof created?.commit?.sha === 'string' && SHA1.test(created.commit.sha), 'evidence_commit_invalid');
      const receipt = { ...expected, ...identity, commit: created.commit.sha };
      checkedReceipt(receipt, path);
      await readAt(path, receipt.commit, receipt);
      await readAt(path, BRANCH, receipt);
      await verifyRepository(receipt);
      return receipt;
    }); },
    async get(scope, name, receipt) { return exclusive(async () => {
      const path = evidencePath(scope, name);
      checkedReceipt(receipt, path);
      receipt = { ...receipt };
      const bytes = await readAt(path, receipt.commit, receipt);
      await readAt(path, BRANCH, receipt);
      await verifyRepository(receipt);
      return bytes;
    }); }
  };
}
