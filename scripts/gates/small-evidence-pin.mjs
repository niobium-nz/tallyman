// Fixed read-only admission proof for protected staging callers.
// The pin is private metadata, not a credential or arbitrary path input.
import { createHash } from 'node:crypto';
import { createEvidenceStore, evidencePath } from './evidence-store.mjs';
import { gateError } from './private-files.mjs';

const PUBLIC = 'https://api.github.com/repos/niobium-nz/tallyman';
const SHA = /^[a-f0-9]{40}$(?![\s\S])/;
const ID = /^[1-9][0-9]{0,19}$(?![\s\S])/;
const UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$(?![\s\S])/;
const DAY = 86400000;
const NAME = 'fictional-storage-proof.json';
const BYTES = Buffer.from('{"schemaVersion":1,"fictional":true,"proof":"storage-only"}\n');
export const SMALL_PROOF_SIZE = 60;
export const SMALL_PROOF_BLOB_SHA = '6d7e17e121837643c4cfa9073dbe7c5cf2881e3c';
export const SMALL_PROOF_SHA256 = 'd0122ba06bbac876086812e3c99e5ba8272750111944fecf1d9f6bcdfa81334f';
const keys = ['schemaVersion', 'repositoryId', 'ownerId', 'runId', 'runAttempt', 'headSha',
  'creationCommit', 'blobSha', 'sha256', 'size'];
const positiveId = value => Number.isSafeInteger(value) && value > 0;
const validSha = value => typeof value === 'string' && SHA.test(value);
const validRunId = value => typeof value === 'string' && ID.test(value) && positiveId(Number(value)) && String(Number(value)) === value;
const timestamp = value => typeof value === 'string' && UTC.test(value) ? Date.parse(value) : NaN;
const verifiedProofs = new WeakSet();
export const isVerifiedSmallProof = value => verifiedProofs.has(value);
const fail = (condition, code = 'small_evidence_proof_unverified') => { if (!condition) gateError(code); };

const pinnedSmallFiles = Object.freeze({
  '.github/workflows/evidence-proof.yml': '42311aa68a8ee96947f61931325b4ce8ed0b94f1',
  'scripts/gates/evidence-proof.mjs': 'b283fac236d2b291996cc7df2605648d69b06fa2',
  'scripts/gates/private-files.mjs': 'f412b4552488a90b6f307d1a87b716bfac97e74c',
  'scripts/release/common.mjs': '981182fa0490bd03eb6b7c900af9e6b8ed186fe4'
});
const versionedSmallFiles = Object.freeze({
  'scripts/gates/evidence-store.mjs': ['704d7d28587cc0e8cc1536c4d5160a25319caef6'],
  'scripts/release/protection.mjs': [
    'a66e33c6bd97a2008bbf79e48af145c37ecf8683', // #26
    'a80e5e449a9bdf6104f15dee3fce962e095d27b2'  // #27
  ]
});

function parsePin(pin) {
  fail(typeof pin === 'string' && Buffer.byteLength(pin) <= 4096, 'small_evidence_pin_invalid');
  let value;
  try { value = JSON.parse(pin); } catch { gateError('small_evidence_pin_invalid'); }
  fail(value && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key)) &&
    value.schemaVersion === 1 && positiveId(value.repositoryId) && positiveId(value.ownerId) &&
    validRunId(value.runId) && value.runAttempt === 1 && validSha(value.headSha) && validSha(value.creationCommit) &&
    value.blobSha === SMALL_PROOF_BLOB_SHA && value.sha256 === SMALL_PROOF_SHA256 && value.size === SMALL_PROOF_SIZE,
    'small_evidence_pin_invalid');
  // All permitted scalar strings have no whitespace. Require the compact
  // parsed form to match the supplied JSON ignoring formatting whitespace;
  // duplicate keys/escaped aliases/noncanonical numbers cannot be hidden.
  fail(JSON.stringify(value) === pin.replace(/\s/g, ''), 'small_evidence_pin_invalid');
  return Object.freeze(value);
}

export async function verifyPinnedSmallProof({ pin, ghToken, evidenceToken, fetcher = fetch, now = Date.now(), sourceCommit }) {
  const approved = parsePin(pin);
  fail(typeof ghToken === 'string' && ghToken.length > 0 && typeof evidenceToken === 'string' &&
    evidenceToken.length > 0 && Number.isFinite(now) && validSha(sourceCommit));
  fail(BYTES.length === SMALL_PROOF_SIZE && createHash('sha256').update(BYTES).digest('hex') === SMALL_PROOF_SHA256 &&
    createHash('sha1').update('blob ' + BYTES.length + '\0').update(BYTES).digest('hex') === SMALL_PROOF_BLOB_SHA);
  async function get(suffix) {
    try {
      const response = await fetcher(PUBLIC + suffix, { redirect: 'error', credentials: 'omit', referrerPolicy: 'no-referrer',
        signal: AbortSignal.timeout(15000),
        headers: { Authorization: 'Bearer ' + ghToken, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28' } });
      if (response.status !== 200 || response.redirected) throw new Error();
      let total = 0; const parts = [];
      for await (const chunk of response.body) {
        total += chunk.length; if (total > 1024 * 1024) throw new Error();
        parts.push(Buffer.from(chunk));
      }
      return JSON.parse(Buffer.concat(parts));
    } catch { gateError('small_evidence_proof_unverified'); }
  }
  // Even a caller that has already checked its environment must not use an
  // arbitrary sourceCommit to approve historical source.
  const main = await get('/branches/main');
  fail(main?.name === 'main' && main.commit?.sha === sourceCommit);
  const workflow = await get('/actions/workflows/evidence-proof.yml');
  fail(positiveId(workflow?.id) && workflow.path === '.github/workflows/evidence-proof.yml' &&
    workflow.name === 'Private evidence storage proof' && workflow.state === 'active');
  const run = await get('/actions/runs/' + approved.runId);
  const ended = timestamp(run?.updated_at);
  fail(positiveId(run?.id) && String(run.id) === approved.runId && run.workflow_id === workflow.id &&
    run.path === workflow.path && run.event === 'workflow_dispatch' && run.status === 'completed' &&
    run.conclusion === 'success' && run.head_branch === 'main' && run.run_attempt === approved.runAttempt &&
    run.repository?.full_name === 'niobium-nz/tallyman' && run.head_repository?.full_name === 'niobium-nz/tallyman' &&
    run.head_sha === approved.headSha && Number.isFinite(ended) && ended <= now && now - ended <= 14 * DAY);
  const jobList = await get('/actions/runs/' + approved.runId + '/attempts/1/jobs?per_page=100');
  fail(jobList?.total_count === 1 && Array.isArray(jobList.jobs) && jobList.jobs.length === 1);
  const job = jobList.jobs[0];
  const steps = Array.isArray(job?.steps) ? job.steps.filter(step => step.name === 'Prove private evidence write and readback') : [];
  const completed = timestamp(job?.completed_at);
  fail(job?.name === 'evidence-proof' && job.run_id === run.id && (job.run_attempt === undefined || job.run_attempt === 1) &&
    job.head_sha === approved.headSha && job.head_branch === 'main' && job.status === 'completed' &&
    job.conclusion === 'success' && Number.isFinite(completed) && completed <= ended &&
    completed <= now && now - completed <= 14 * DAY && steps.length === 1 &&
    steps[0].status === 'completed' && steps[0].conclusion === 'success');
  async function blob(path, commit) {
    const meta = await get('/contents/' + path + '?ref=' + commit);
    fail(meta?.type === 'file' && meta.path === path && validSha(meta.sha));
    return meta.sha;
  }
  for (const [path, expected] of Object.entries(pinnedSmallFiles))
    fail(await blob(path, approved.headSha) === expected);
  for (const [path, baselines] of Object.entries(versionedSmallFiles)) {
    const prior = await blob(path, approved.headSha);
    fail(baselines.includes(prior) || prior === await blob(path, sourceCommit));
  }
  // No latest run selection or arbitrary path. The creation commit was
  // independently established from the exact path history when the pin was
  // issued. Verify actual retained bytes at both the commit and current main.
  const expectedIdentity = { repositoryId: approved.repositoryId, ownerId: approved.ownerId };
  const scope = 'proof-' + approved.runId;
  const receipt = {
    ...expectedIdentity, path: evidencePath(scope, NAME), branch: 'main', commit: approved.creationCommit,
    blobSha: SMALL_PROOF_BLOB_SHA, sha256: SMALL_PROOF_SHA256, size: SMALL_PROOF_SIZE
  };
  let retained;
  try {
    const store = createEvidenceStore({ token: evidenceToken, fetcher, expectedIdentity });
    retained = await store.get(scope, NAME, receipt);
  } catch { gateError('small_evidence_retained_proof_unverified'); }
  fail(retained.equals(BYTES), 'small_evidence_retained_proof_unverified');
  const finalMain = await get('/branches/main');
  fail(finalMain?.name === 'main' && finalMain.commit?.sha === sourceCommit);
  // Runtime callers keep only these exact identities in memory; no public
  // receipt or token. This is not a gate or broader durability result.
  const verified=Object.freeze({ ...expectedIdentity, runId: approved.runId, runAttempt: approved.runAttempt,
    headSha: approved.headSha, creationCommit: approved.creationCommit, sourceCommit });
  verifiedProofs.add(verified);
  return verified;
}
