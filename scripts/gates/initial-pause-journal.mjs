// Source-only journal for the one-time omitted-metadata pause. No CLI,
// workflow, discovery, remote effect, resume, or recovery entrypoint.
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { validateManifest } from '../infra/reconcile.mjs';
import { createEvidenceStore } from './evidence-store.mjs';
import { isVerifiedSmallProof } from './small-evidence-pin.mjs';
import { gateError } from './private-files.mjs';

const check = (value, code) => { if (!value) gateError(code); };
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const exact = (o, keys) => object(o) && Object.keys(o).length === keys.length && keys.every(key => Object.hasOwn(o, key));
const match = (value, pattern) => typeof value === 'string' && pattern.test(value);
const id = value => Number.isSafeInteger(value) && value > 0;
const second = value => Number.isSafeInteger(value) && value >= 0;
const INTENT = 'initial-queue-pause/intent.json', RESULT = 'initial-queue-pause/result.json';
const OPERATION = 'set_staging_fixture_queue_delivery';
const keys = ['schemaVersion','operation','state','createdAt','target','beforePaused','requestedPaused','changed',
  'stableConfig','workerVersion','quiescenceVerified'];
const json = value => Buffer.from(JSON.stringify(value, null, 2) + '\n');
const brandedJournals = new WeakSet(), journalSources = new WeakMap();
export const isInitialQueuePauseJournal = (value, sourceCommit) => brandedJournals.has(value) &&
  (sourceCommit === undefined || journalSources.get(value) === sourceCommit);

function sourceIdentity(source) {
  check(exact(source, ['commit','runId','runAttempt','artifactDigest','versionId']) &&
    match(source.commit, /^[a-f0-9]{40}$(?![\s\S])/) &&
    match(source.runId, /^[1-9][0-9]{0,19}$(?![\s\S])/) &&
    match(source.runAttempt, /^[1-9][0-9]{0,9}$(?![\s\S])/) &&
    match(source.artifactDigest, /^[a-f0-9]{64}$(?![\s\S])/) &&
    match(source.versionId, /^[A-Za-z0-9-]{8,128}$(?![\s\S])/), 'initial_pause_source_invalid');
  return structuredClone(source);
}

function targetIdentity(state, accountId) {
  check(match(accountId, /^[a-f0-9]{32}$(?![\s\S])/), 'initial_pause_target_invalid');
  const owned = structuredClone(state);
  validateManifest(owned, 'staging');
  check(owned.ownership.workerCreated && owned.queue.id && owned.database.id && owned.domain.id &&
    owned.access.applicationId && owned.access.policyId && owned.access.servicePolicyId &&
    owned.access.audience && owned.access.issuer, 'initial_pause_target_invalid');
  return { accountId, environment: 'staging', workerName: owned.workerName, queueId: owned.queue.id };
}

function validIntent(record, target, source) {
  check(exact(record, keys) && record.schemaVersion === 1 && record.operation === OPERATION && record.state === 'intent' &&
    record.beforePaused === null && record.requestedPaused === true && record.changed === true &&
    second(record.createdAt) && record.workerVersion === source.versionId && record.quiescenceVerified === false &&
    isDeepStrictEqual(record.target, target) && object(record.stableConfig) &&
    record.stableConfig.schemaVersion === 1 && isDeepStrictEqual(record.stableConfig.target, target),
    'initial_pause_intent_invalid');
}

/**
 * Each caller requires an independently verified private-storage proof and a
 * passed original staging release. Only a real verifier-branded proof for the
 * exact source is admitted; the protected runner still proves release lineage.
 * The stable target-based namespace is deliberately independent of run ID,
 * source commit, local directory and review attempt: a later source release
 * cannot hide a previous ambiguous initialization by choosing a new path.
 * Git history is not administrator-proof. A future protected runner must
 * verify private visibility/access, exact proof identity, and serialized
 * stage/source/Cloudflare preconditions before constructing this journal.
 */
export function createInitialQueuePauseJournal({ state, accountId, source, verifiedProof, token, fetcher = fetch, verifyBeforeEffect }) {
  const target = targetIdentity(state, accountId), release = sourceIdentity(source);
  check(isVerifiedSmallProof(verifiedProof) && verifiedProof.sourceCommit === release.commit &&
    id(verifiedProof.repositoryId) && id(verifiedProof.ownerId), 'initial_pause_repository_pin_required');
  check(typeof verifyBeforeEffect === 'function', 'initial_pause_verifier_invalid');
  const pinned = { repositoryId:verifiedProof.repositoryId, ownerId:verifiedProof.ownerId };
  const scope = 'cohort-' + createHash('sha256').update(JSON.stringify(target)).digest('hex').slice(0,32);
  const client = () => createEvidenceStore({ token, fetcher, expectedIdentity: pinned });
  // These in-memory states are not cross-run authority. The fixed remote
  // create-only slots are the durable no-replay barrier.
  let stage = 'new', intent, intentReceipt, intentBytes;
  const envelope = (phase, record, related = {}) => json({
    schemaVersion: 1, operation: 'initial_staging_queue_pause', phase, source: release, target, record, ...related
  });
  async function persist(name, bytes) {
    const receipt = await client().put(scope, name, bytes);
    check((await client().get(scope, name, receipt)).equals(bytes), 'initial_pause_receipt_mismatch');
    return receipt;
  }
  const journal = Object.freeze({
    async recordIntent(record) {
      check(stage === 'new', 'initial_pause_journal_already_attempted');
      stage = 'intent_attempted';
      intent = structuredClone(record);
      validIntent(intent, target, release);
      // A result without its corresponding intent is a conflict, never a
      // license to reconstruct or perform an effect.
      await client().requireAbsent(scope, RESULT);
      intentBytes = envelope('intent', intent);
      intentReceipt = await persist(INTENT, intentBytes);
      // Recheck result after the durable intent, not just before claiming.
      // An orphan appearing during write/readback cannot authorize an effect.
      await client().requireAbsent(scope, RESULT);
      await verifyBeforeEffect({ source: structuredClone(release), target: structuredClone(target),
        intentReceipt: structuredClone(intentReceipt) });
      await client().requireAbsent(scope, RESULT);
      stage = 'intent_verified';
    },
    async recordResult(record) {
      check(stage === 'intent_verified', 'initial_pause_journal_intent_unverified');
      stage = 'result_attempted';
      const result = structuredClone(record);
      check(exact(result, [...keys,'completedAt','currentPaused']) && result.state === 'configured' &&
        result.currentPaused === true && second(result.completedAt) && result.completedAt >= intent.createdAt,
        'initial_pause_result_invalid');
      const comparable = { ...result, state: 'intent' };
      delete comparable.completedAt; delete comparable.currentPaused;
      check(isDeepStrictEqual(comparable, intent), 'initial_pause_result_mismatch');
      // Revalidate original receipt at its commit and current main, then
      // link it explicitly in the create-only result.
      check((await client().get(scope, INTENT, intentReceipt)).equals(intentBytes), 'initial_pause_receipt_mismatch');
      await persist(RESULT, envelope('result', result, { intentReceipt }));
      stage = 'result_verified';
    }
  });
  brandedJournals.add(journal); journalSources.set(journal, release.commit);
  return journal;
}
