// Pure shared contract, also imported by the private Node operator tooling.
export const LOST_HINT_ARM_EVENT = 'staging_fixture_loss_probe_armed';
export const LOST_HINT_DROP_EVENT = 'staging_fixture_loss_probe_drop_intent';
export const LOST_HINT_ACK_EVENT = 'staging_fixture_loss_probe_ack_observed';
export interface LostHintArm {
  schemaVersion: 1; runId: string; stage: 'oversized'; preparedApprovalId: string; activationApprovalId: string;
  profileJournalId: string; commit: string; artifactDigest: string; bytesDigest: string; sourceVersion: string;
  activatedVersion: string; fixtureScenario: 'oversized'; jobId: string; scanId: string; publicationId: string;
  publishedAt: number; armedAt: number; until: number;
}
export interface LostHintRecord { id: string; raw: string; arm: LostHintArm }
export interface LostHintDrop {
  schemaVersion: 1; armId: string; publicationId: string; deliveryId: string; token: string; attemptedAt: number;
}
export interface LostHintAck {
  schemaVersion: 1; armId: string; dropId: string; publicationId: string; deliveryId: string; token: string; ackedAt: number;
}
export const lostHintArmId = (preparedApprovalId: string): string => `${preparedApprovalId}-loss-probe-arm`;
export const lostHintDropId = (armId: string): string => `${armId}-drop-intent`;
export const lostHintAckId = (armId: string): string => `${armId}-ack-observed`;
export const publicationIdValid = (value: unknown): value is string => typeof value === 'string' &&
  /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(value);
const uuid = (value: unknown): boolean => typeof value === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(value);
const identifier = (value: unknown, limit: number): boolean => typeof value === 'string' &&
  value.length >= 1 && value.length <= limit && /^[A-Za-z0-9:_-]+$/.test(value);
const seconds = (value: unknown): value is number => Number.isSafeInteger(value) && Number(value) > 0;
/** A malformed durable arm fails closed; no permissive fallback can release its original message. */
export function parseLostHintArm(value: unknown): LostHintArm {
  const keys = ['schemaVersion', 'runId', 'stage', 'preparedApprovalId', 'activationApprovalId', 'profileJournalId',
    'commit', 'artifactDigest', 'bytesDigest', 'sourceVersion', 'activatedVersion', 'fixtureScenario', 'jobId', 'scanId',
    'publicationId', 'publishedAt', 'armedAt', 'until'];
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length !== keys.length ||
    keys.some(key => !Object.hasOwn(value, key))) throw new Error('invalid_lost_hint_arm');
  const arm = value as LostHintArm;
  if (arm.schemaVersion !== 1 || typeof arm.runId !== 'string' || !/^[a-z0-9][a-z0-9-]{0,31}$/.test(arm.runId) || arm.stage !== 'oversized' ||
    arm.fixtureScenario !== 'oversized' || arm.preparedApprovalId !== `staging-fixture-${arm.runId}-oversized` ||
    arm.activationApprovalId !== `${arm.preparedApprovalId}-activated` ||
    arm.profileJournalId !== `staging-fixture-profile-${arm.runId}-oversized` || !/^[a-f0-9]{40}$/.test(arm.commit) ||
    !/^[a-f0-9]{64}$/.test(arm.artifactDigest) || !/^[a-f0-9]{64}$/.test(arm.bytesDigest) ||
    !uuid(arm.sourceVersion) || !uuid(arm.activatedVersion) || !identifier(arm.jobId, 512) || !identifier(arm.scanId, 160) ||
    !publicationIdValid(arm.publicationId) || !seconds(arm.publishedAt) || !seconds(arm.armedAt) || !seconds(arm.until) ||
    arm.publishedAt > arm.armedAt || arm.armedAt >= arm.until) throw new Error('invalid_lost_hint_arm');
  return arm;
}

/** Atomic consumer claim guard. Never time-limit original/legacy suppression.
 * For an armed job only a different, durably published one-hour republication can claim.
 */
export const LOST_HINT_CLAIM_GUARD = `NOT EXISTS(SELECT 1 FROM audit_events a
  WHERE a.event_type='${LOST_HINT_ARM_EVENT}' AND json_extract(a.details_json,'$.jobId')=jobs.id
  AND (? IS NULL OR json_extract(a.details_json,'$.publicationId') IS ? OR NOT EXISTS(
    SELECT 1 FROM audit_events p WHERE p.id=? AND p.event_type='queue_publication' AND p.subject_id=jobs.id
      AND json_extract(p.details_json,'$.status')='published' AND json_extract(p.details_json,'$.estimatedOps')=3
      AND p.created_at>=json_extract(a.details_json,'$.publishedAt')+3600)))`;
