import type { D1Database, D1PreparedStatement, D1Result } from '@cloudflare/workers-types';
import { claimJobStatement } from './claim';
import { expiredClaimRecoveryStatements } from './claim-recovery';
import { LOST_HINT_ARM_EVENT, LOST_HINT_DROP_EVENT, LOST_HINT_ACK_EVENT, LOST_HINT_CLAIM_GUARD,
  lostHintArmId, lostHintDropId, lostHintAckId, parseLostHintArm, publicationIdValid,
  type LostHintRecord, type LostHintDrop, type LostHintAck } from './lost-hint';
import {
  APPLICATION_MONTHLY_CAP_MICROUSD, DEVELOPMENT_CAP_MICROUSD, MAX_DAILY_PAID_ATTEMPTS,
  prepareConfig, type PreparedConfig, type TrackerConfig,
} from './config';

export type SpendPhase = 'development' | 'production';
export type JobState = 'pending' | 'claimed' | 'request_started' | 'succeeded' | 'failed' | 'unknown' | 'cancelled';
export interface JobRow {
  id: string; scan_id: string; config_id: string; keyword_id: string; point_index: number; state: JobState;
  claim_token: string | null; lease_until: number | null; last_enqueued_at: number | null;
  started_at: number | null; finished_at: number | null; paid_attempts: 0 | 1;
  outcome: 'ranked' | 'not_found' | null; rank: number | null; observed_at: number | null;
  provider_task_id: string | null; provider_cost_microusd: number | null; error_code: string | null;
}
export interface ScanRow {
  id: string; business_id: string; config_id: string; schedule_slot: string; scheduled_at: number;
  budget_month: string; spend_phase: SpendPhase; expected_jobs: number; unit_reservation_microusd: number;
  reserved_microusd: number; state: 'planned' | 'running' | 'complete' | 'partial' | 'cancelled';
  created_at: number; deadline_at: number; finished_at: number | null;
}
export interface AdmissionInput {
  id: string; businessId: string; configId: string; phase: SpendPhase; now: number;
  scheduledAt: number; scheduleSlot: string; hardEnabled: boolean;
  mode: { kind: 'scheduled'; nextSlot: string; nextDueAt: number } | { kind: 'calibration'; approvalId: string; budgetMonth: string };
}
export type AdmissionResult = { admitted: true; scan: ScanRow } |
  { admitted: false; reason: 'duplicate' | 'paused_or_ineligible' | 'monthly_budget_exceeded' | 'phase_budget_exceeded' | 'spending_phase_disabled'; scan?: ScanRow };
export type StoredOutcome = (
  | { state: 'succeeded'; outcome: 'ranked'; rank: number; observedAt: number; providerTaskId: string; providerCostMicrousd?: number }
  | { state: 'succeeded'; outcome: 'not_found'; observedAt: number; providerTaskId: string; providerCostMicrousd?: number }
  | { state: 'failed' | 'unknown'; errorCode: string; providerTaskId?: string; providerCostMicrousd?: number }
) & { pauseReason?: string };

const success = (result: D1Result): boolean => result.success && result.meta.changes > 0;
const RECOVERY_INACTIVE = 'EXISTS(SELECT 1 FROM recovery_control WHERE id=1 AND active=0)';
function timestamp(value: number, label = 'timestamp'): void {
  if (!Number.isSafeInteger(value) || value < 0) throw new Error(`Invalid ${label}`);
}
function identifier(value: string, label = 'identifier'): void {
  if (!/^[A-Za-z0-9:_-]{1,160}$/u.test(value)) throw new Error(`Invalid ${label}`);
}
function dateSlot(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/u.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00Z`);
  return Number.isFinite(parsed.valueOf()) && parsed.toISOString().slice(0, 10) === value;
}
function localDateParts(epoch: number): Record<string, string> {
  const formatter = new Intl.DateTimeFormat('en-NZ', { timeZone: 'Pacific/Auckland', year: 'numeric', month: '2-digit',
    day: '2-digit', weekday: 'long', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
  return Object.fromEntries(formatter.formatToParts(new Date(epoch * 1000)).map(({ type, value }) => [type, value]));
}
function matchesWeeklySlot(epoch: number, slot: string): boolean {
  const parts = localDateParts(epoch);
  return epoch % 60 === 0 && parts.weekday === 'Wednesday' && parts.hour === '12' && parts.minute === '00' &&
    `${parts.year}-${parts.month}-${parts.day}` === slot;
}
/** Parameterized D1 writes. Every network-bound spending decision must follow startPaidAttempt. */
export class TallymanRepository {
  constructor(readonly db: D1Database) {}
  private statement(sql: string, values: unknown[] = []): D1PreparedStatement {
    return this.db.prepare(sql).bind(...values);
  }
  async importConfig(value: unknown, metadata: { id: string; revision: number; sourceCommit: string; createdAt: number }): Promise<PreparedConfig> {
    const prepared = await prepareConfig(value, metadata);
    const serialized = JSON.stringify(prepared.config);
    const findExisting = () => this.statement('SELECT config_json,source_commit,revision FROM configs WHERE id=?', [prepared.id])
      .first<{ config_json: string; source_commit: string; revision: number }>();
    const isSame = (existing: { config_json: string; source_commit: string; revision: number }): boolean =>
      existing.config_json === serialized && existing.source_commit === prepared.sourceCommit && existing.revision === prepared.revision;
    const existing = await findExisting();
    if (existing) {
      if (!isSame(existing)) throw new Error('config_id_conflict');
      return prepared;
    }
    try {
      await this.db.batch([
        this.statement('INSERT INTO businesses(id,name,enabled) VALUES (?,?,0) ON CONFLICT(id) DO UPDATE SET name=excluded.name', [prepared.config.business.id, prepared.config.business.name]),
        this.statement('INSERT INTO configs(id,business_id,revision,config_json,source_commit,created_at) VALUES (?,?,?,?,?,?)',
          [prepared.id, prepared.config.business.id, prepared.revision, serialized, prepared.sourceCommit, prepared.createdAt]),
        this.statement(`INSERT INTO keywords(id,config_id,term,series_key)
          SELECT json_extract(value,'$.id'),?,json_extract(value,'$.term'),json_extract(value,'$.seriesKey') FROM json_each(?)`,
          [prepared.id, JSON.stringify(prepared.keywords)]),
        this.statement(`INSERT INTO grid_points(config_id,point_index,row_index,column_index,latitude,longitude)
          SELECT ?,json_extract(value,'$.pointIndex'),json_extract(value,'$.row'),json_extract(value,'$.column'),
          json_extract(value,'$.latitude'),json_extract(value,'$.longitude') FROM json_each(?)`, [prepared.id, JSON.stringify(prepared.points)]),
        this.statement('INSERT INTO audit_events VALUES (?,?,?,?,?)',
          [`config:${prepared.id}`, 'config_imported', prepared.id, prepared.createdAt, JSON.stringify({ sourceCommit: prepared.sourceCommit, revision: prepared.revision, points: prepared.points.length, jobs: prepared.expectedJobs })]),
      ]);
    } catch (error) {
      const concurrent = await findExisting();
      if (!concurrent || !isSame(concurrent)) throw error;
    }
    return prepared;
  }
  /** Activates a revision for a future slot; never catches up old scheduled work. Does not enable spending. */
  async activateConfig(input: { businessId: string; configId: string; nextSlot: string; nextDueAt: number; now: number }): Promise<void> {
    if (!dateSlot(input.nextSlot)) throw new Error('invalid_next_slot');
    timestamp(input.now); timestamp(input.nextDueAt);
    if (input.nextDueAt <= input.now) throw new Error('activation_requires_future_slot');
    if (!matchesWeeklySlot(input.nextDueAt, input.nextSlot)) throw new Error('slot_time_mismatch');
    const result = await this.statement(`INSERT INTO schedules(business_id,active_config_id,timezone,next_slot,next_due_at)
      SELECT business_id,id,'Pacific/Auckland',?,? FROM configs WHERE id=? AND business_id=? AND ${RECOVERY_INACTIVE}
      ON CONFLICT(business_id) DO UPDATE SET active_config_id=excluded.active_config_id,timezone=excluded.timezone,
        next_slot=excluded.next_slot,next_due_at=excluded.next_due_at WHERE ${RECOVERY_INACTIVE}`,
    [input.nextSlot, input.nextDueAt, input.configId, input.businessId]).run();
    if (!success(result)) throw new Error('configuration_not_found');
  }
  async setPaused(paused: boolean, reason: string, now: number): Promise<void> {
    timestamp(now);
    if (!reason || reason.length > 200) throw new Error('invalid_pause_reason');
    await this.db.batch([
      this.statement('UPDATE operational_control SET scans_paused=?,reason=?,updated_at=? WHERE id=1', [paused ? 1 : 0, reason, now]),
      this.statement('INSERT INTO audit_events VALUES (?,?,?,?,?)', [crypto.randomUUID(), paused ? 'collection_paused' : 'collection_resumed', 'control', now, JSON.stringify({ reason })]),
    ]);
  }
  async setBusinessEnabled(businessId: string, enabled: boolean, now: number): Promise<void> {
    identifier(businessId); timestamp(now);
    await this.db.batch([
      this.statement('UPDATE businesses SET enabled=? WHERE id=?', [enabled ? 1 : 0, businessId]),
      this.statement('INSERT INTO audit_events VALUES (?,?,?,?,?)', [crypto.randomUUID(), 'business_enabled_changed', businessId, now, JSON.stringify({ enabled })]),
    ]);
  }
  async findScan(businessId: string, slot: string): Promise<ScanRow | null> {
    return this.statement('SELECT * FROM scans WHERE business_id=? AND schedule_slot=?', [businessId, slot]).first<ScanRow>();
  }
  async getScan(id: string): Promise<ScanRow | null> {
    return this.statement('SELECT * FROM scans WHERE id=?', [id]).first<ScanRow>();
  }
  async admitScan(input: AdmissionInput, beforeOperation: () => void = () => {}): Promise<AdmissionResult> {
    identifier(input.id); identifier(input.businessId); identifier(input.configId);
    timestamp(input.now); timestamp(input.scheduledAt);
    if (input.phase !== 'development' && input.phase !== 'production') throw new Error('explicit_spending_phase_required');
    if (!input.hardEnabled) return { admitted: false, reason: 'paused_or_ineligible' };
    let month: string;
    let scheduleCondition: string;
    let scheduleValues: unknown[];
    if (input.mode.kind === 'scheduled') {
      if (!dateSlot(input.scheduleSlot) || !dateSlot(input.mode.nextSlot)) throw new Error('invalid_schedule_slot');
      timestamp(input.mode.nextDueAt);
      if (input.mode.nextDueAt <= input.now) throw new Error('next_schedule_must_be_future');
      if (!matchesWeeklySlot(input.scheduledAt, input.scheduleSlot) || !matchesWeeklySlot(input.mode.nextDueAt, input.mode.nextSlot)) throw new Error('slot_time_mismatch');
      month = input.scheduleSlot.slice(0, 7);
      scheduleCondition = 'EXISTS (SELECT 1 FROM schedules q WHERE q.business_id=c.business_id AND q.active_config_id=c.id AND q.next_slot=? AND q.next_due_at=?)';
      scheduleValues = [input.scheduleSlot, input.scheduledAt];
    } else {
      identifier(input.mode.approvalId, 'approval ID');
      if (input.phase !== 'development' || input.scheduleSlot !== `manual:${input.mode.approvalId}`) throw new Error('invalid_calibration_scope');
      month = input.mode.budgetMonth;
      const local = localDateParts(input.scheduledAt);
      if (month !== `${local.year}-${local.month}`) throw new Error('calibration_month_mismatch');
      scheduleCondition = `NOT EXISTS (SELECT 1 FROM schedules q WHERE q.business_id=c.business_id)
        AND (SELECT COUNT(*) FROM keywords WHERE config_id=c.id)=1 AND (SELECT COUNT(*) FROM grid_points WHERE config_id=c.id)<=3`;
      scheduleValues = [];
    }
    if (!/^\d{4}-(0[1-9]|1[0-2])$/u.test(month)) throw new Error('invalid_budget_month');
    if (input.scheduledAt > input.now || input.now >= input.scheduledAt + 86400) return { admitted: false, reason: 'paused_or_ineligible' };
    beforeOperation();
    const existing = await this.findScan(input.businessId, input.scheduleSlot);
    if (existing) return { admitted: false, reason: 'duplicate', scan: existing };
    beforeOperation();
    const batch = [
      this.statement(`INSERT INTO monthly_budgets(month,cap_microusd,policy_revision)
        SELECT ?,MIN(json_extract(config_json,'$.limits.monthlyBudgetMicrousd'),?),source_commit FROM configs WHERE id=? AND ${RECOVERY_INACTIVE}
        ON CONFLICT(month) DO UPDATE SET cap_microusd=MIN(monthly_budgets.cap_microusd,excluded.cap_microusd)
        WHERE ${RECOVERY_INACTIVE}`, [month, APPLICATION_MONTHLY_CAP_MICROUSD, input.configId]),
      this.statement(`UPDATE spending_phases SET cumulative_cap_microusd=MIN(cumulative_cap_microusd,?,
        COALESCE((SELECT json_extract(config_json,'$.limits.developmentPhaseBudgetMicrousd') FROM configs WHERE id=?),?)) WHERE id='development' AND ${RECOVERY_INACTIVE}`,
      [DEVELOPMENT_CAP_MICROUSD, input.configId, DEVELOPMENT_CAP_MICROUSD]),
      this.statement(`INSERT INTO scans(id,business_id,config_id,schedule_slot,scheduled_at,budget_month,spend_phase,
        expected_jobs,unit_reservation_microusd,reserved_microusd,state,created_at,deadline_at)
        SELECT ?,c.business_id,c.id,?,?,?,?,(SELECT COUNT(*) FROM keywords WHERE config_id=c.id)*(SELECT COUNT(*) FROM grid_points WHERE config_id=c.id),
        2500,(SELECT COUNT(*) FROM keywords WHERE config_id=c.id)*(SELECT COUNT(*) FROM grid_points WHERE config_id=c.id)*2500,'planned',?,?
        FROM configs c JOIN businesses b ON b.id=c.business_id WHERE c.id=? AND c.business_id=? AND b.enabled=1
        AND EXISTS (SELECT 1 FROM operational_control WHERE id=1 AND scans_paused=0) AND ${RECOVERY_INACTIVE} AND ${scheduleCondition}`,
      [input.id, input.scheduleSlot, input.scheduledAt, month, input.phase, input.now, input.scheduledAt + 86400, input.configId, input.businessId, ...scheduleValues]),
      this.statement(`INSERT INTO jobs(id,scan_id,config_id,keyword_id,point_index)
        SELECT s.id||':'||k.id||':'||p.point_index,s.id,s.config_id,k.id,p.point_index FROM scans s
        JOIN keywords k ON k.config_id=s.config_id JOIN grid_points p ON p.config_id=s.config_id WHERE s.id=? AND ${RECOVERY_INACTIVE}`, [input.id]),
    ];
    if (input.mode.kind === 'scheduled') batch.push(this.statement(`UPDATE schedules SET next_slot=?,next_due_at=?
      WHERE business_id=? AND next_slot=? AND EXISTS(SELECT 1 FROM scans WHERE id=?) AND ${RECOVERY_INACTIVE}`,
    [input.mode.nextSlot, input.mode.nextDueAt, input.businessId, input.scheduleSlot, input.id]));
    try {
      beforeOperation();
      const results = await this.db.batch(batch);
      if (!success(results[2]!)) return { admitted: false, reason: 'paused_or_ineligible' };
      beforeOperation();
      const scan = await this.getScan(input.id);
      if (!scan) throw new Error('admission_result_unavailable');
      return { admitted: true, scan };
    } catch (error) {
      beforeOperation();
      const concurrent = await this.findScan(input.businessId, input.scheduleSlot);
      if (concurrent) return { admitted: false, reason: 'duplicate', scan: concurrent };
      const message = String(error);
      for (const reason of ['monthly_budget_exceeded', 'phase_budget_exceeded', 'spending_phase_disabled'] as const) {
        if (message.includes(reason)) return { admitted: false, reason };
      }
      throw error;
    }
  }
  async getJob(id: string): Promise<JobRow | null> {
    return this.statement('SELECT * FROM jobs WHERE id=?', [id]).first<JobRow>();
  }
  async claimJob(id: string, token: string, now: number): Promise<JobRow | null> {
    const { sql, params } = claimJobStatement({ id, token, now });
    return this.statement(sql, params).first<JobRow>();
  }
  /** Staging consumer guard is part of the claim write, so a concurrent arm cannot be bypassed. */
  async claimPublishedJob(id: string, token: string, now: number, publicationId: string | null): Promise<JobRow | null> {
    if (publicationId !== null && !publicationIdValid(publicationId)) throw new Error('invalid_publication_id');
    const { sql, params } = claimJobStatement({ id, token, now });
    return this.statement(sql.replace(' RETURNING *', ` AND ${LOST_HINT_CLAIM_GUARD} RETURNING *`),
      [...params, publicationId, publicationId, publicationId]).first<JobRow>();
  }
  async getLostHintArm(jobId: string): Promise<LostHintRecord | null> {
    const rows = await this.statement(`SELECT id,subject_id,details_json FROM audit_events
      WHERE event_type=? AND json_extract(details_json,'$.jobId')=? LIMIT 2`, [LOST_HINT_ARM_EVENT, jobId])
      .all<{ id: string; subject_id: string; details_json: string }>();
    if (!rows.results.length) return null;
    if (rows.results.length !== 1) throw new Error('ambiguous_lost_hint_arm');
    const row = rows.results[0]!;
    const arm = parseLostHintArm(JSON.parse(row.details_json));
    if (row.id !== lostHintArmId(arm.preparedApprovalId) || row.subject_id !== arm.preparedApprovalId || arm.jobId !== jobId)
      throw new Error('invalid_lost_hint_arm');
    return { id: row.id, raw: row.details_json, arm };
  }
  /** Intent is durable before ack; its unique key elects one owner without changing the job. */
  async beginLostHintDrop(record: LostHintRecord, deliveryId: string, token: string, now: number): Promise<LostHintDrop | null> {
    timestamp(now);
    if (!publicationIdValid(deliveryId) || !publicationIdValid(token)) throw new Error('invalid_lost_hint_delivery');
    const arm = parseLostHintArm(record.arm), id = lostHintDropId(record.id);
    const drop: LostHintDrop = { schemaVersion: 1, armId: record.id, publicationId: arm.publicationId, deliveryId, token, attemptedAt: now };
    const result = await this.statement(`INSERT INTO audit_events(id,event_type,subject_id,created_at,details_json)
      SELECT ?,?,j.id,?,? FROM jobs j JOIN scans s ON s.id=j.scan_id JOIN businesses b ON b.id=s.business_id
      JOIN spending_phases f ON f.id=s.spend_phase
      WHERE j.id=? AND j.scan_id=? AND j.state='pending' AND j.paid_attempts=0 AND j.claim_token IS NULL AND j.lease_until IS NULL
      AND s.deadline_at>? AND b.enabled=1 AND f.enabled=1 AND s.spend_phase='development'
      AND ?>=? AND ?<? AND EXISTS(SELECT 1 FROM operational_control WHERE id=1 AND scans_paused=0) AND ${RECOVERY_INACTIVE}
      AND EXISTS(SELECT 1 FROM audit_events WHERE id=? AND event_type=? AND subject_id=? AND details_json=?)
      AND EXISTS(SELECT 1 FROM audit_events WHERE id=? AND event_type='queue_publication' AND subject_id=j.id AND created_at=?
        AND json_extract(details_json,'$.estimatedOps')=3 AND json_extract(details_json,'$.status')='published')
      AND EXISTS(SELECT 1 FROM audit_events WHERE id=? AND event_type='queue_delivery' AND subject_id=j.id
        AND json_extract(details_json,'$.estimatedOps')=2 AND json_extract(details_json,'$.publicationId')=?)
      ON CONFLICT(id) DO NOTHING`, [id, LOST_HINT_DROP_EVENT, now, JSON.stringify(drop), arm.jobId, arm.scanId,
      now, now, arm.armedAt, now, arm.until, record.id, LOST_HINT_ARM_EVENT, arm.preparedApprovalId, record.raw,
      arm.publicationId, arm.publishedAt, deliveryId, arm.publicationId]).run();
    return success(result) ? drop : null;
  }
  /** Called only after ack returned. Missing this guarded pending-state observation means no drop proof. */
  async recordLostHintAck(record: LostHintRecord, drop: LostHintDrop, now: number): Promise<boolean> {
    timestamp(now);
    const ack: LostHintAck = { schemaVersion: 1, armId: record.id, dropId: lostHintDropId(record.id),
      publicationId: drop.publicationId, deliveryId: drop.deliveryId, token: drop.token, ackedAt: now };
    const result = await this.statement(`INSERT INTO audit_events(id,event_type,subject_id,created_at,details_json)
      SELECT ?,?,j.id,?,? FROM jobs j JOIN scans s ON s.id=j.scan_id WHERE j.id=? AND j.scan_id=?
      AND j.state='pending' AND j.paid_attempts=0 AND j.claim_token IS NULL AND j.lease_until IS NULL
      AND s.deadline_at>? AND ?>=? AND ?<? AND ${RECOVERY_INACTIVE}
      AND EXISTS(SELECT 1 FROM operational_control WHERE id=1 AND scans_paused=0)
      AND EXISTS(SELECT 1 FROM audit_events WHERE id=? AND event_type=? AND subject_id=j.id AND details_json=?)
      AND EXISTS(SELECT 1 FROM audit_events WHERE id=? AND event_type=? AND subject_id=? AND details_json=?)
      ON CONFLICT(id) DO NOTHING`, [lostHintAckId(record.id), LOST_HINT_ACK_EVENT, now, JSON.stringify(ack), record.arm.jobId, record.arm.scanId,
      now, now, drop.attemptedAt, now, record.arm.until, ack.dropId, LOST_HINT_DROP_EVENT, JSON.stringify(drop),
      record.id, LOST_HINT_ARM_EVENT, record.arm.preparedApprovalId, record.raw]).run();
    return success(result);
  }
  async startPaidAttempt(id: string, token: string, now: number, hardEnabled: boolean): Promise<JobRow | null> {
    timestamp(now);
    if (!hardEnabled) return null;
    const day = Math.floor(now / 86400) * 86400;
    // The indexed count and conditional state update execute in one D1 write statement.
    return this.statement(`UPDATE jobs SET state='request_started',paid_attempts=1,started_at=?,lease_until=?
      WHERE id=? AND state='claimed' AND claim_token=? AND lease_until>? AND paid_attempts=0
      AND EXISTS(SELECT 1 FROM operational_control WHERE id=1 AND scans_paused=0)
      AND ${RECOVERY_INACTIVE}
      AND EXISTS(SELECT 1 FROM scans s JOIN businesses b ON b.id=s.business_id JOIN spending_phases p ON p.id=s.spend_phase
        WHERE s.id=jobs.scan_id AND s.deadline_at>? AND b.enabled=1 AND p.enabled=1
        AND s.reserved_microusd=s.expected_jobs*s.unit_reservation_microusd)
      AND (SELECT COUNT(*) FROM (
        SELECT id FROM jobs WHERE paid_attempts=1 AND started_at>=? AND started_at<?
        UNION SELECT job_id FROM recovery_evidence WHERE started_at>=? AND started_at<?))<? RETURNING *`,
    [now, now + 120, id, token, now, now, day, day + 86400, day, day + 86400, MAX_DAILY_PAID_ATTEMPTS]).first<JobRow>();
  }
  async loadJobInput(id: string): Promise<{ job: JobRow; config: TrackerConfig; keyword: string; latitude: number; longitude: number } | null> {
    const row = await this.statement(`SELECT j.*,c.config_json,k.term,p.latitude,p.longitude FROM jobs j
      JOIN configs c ON c.id=j.config_id JOIN keywords k ON k.id=j.keyword_id AND k.config_id=j.config_id
      JOIN grid_points p ON p.config_id=j.config_id AND p.point_index=j.point_index WHERE j.id=?`, [id])
      .first<JobRow & { config_json: string; term: string; latitude: number; longitude: number }>();
    if (!row) return null;
    const { config_json, term, latitude, longitude, ...job } = row;
    return { job, config: JSON.parse(config_json) as TrackerConfig, keyword: term, latitude, longitude };
  }
  async recordOutcome(id: string, token: string, result: StoredOutcome, now: number): Promise<boolean> {
    timestamp(now);
    if (result.state === 'succeeded') {
      timestamp(result.observedAt);
      if (!result.providerTaskId || result.providerTaskId.length > 200) throw new Error('invalid_provider_task_id');
      if (result.outcome === 'ranked' && (!Number.isInteger(result.rank) || result.rank < 1 || result.rank > 20)) throw new Error('invalid_rank');
    } else if (!/^[a-z0-9_]{1,80}$/u.test(result.errorCode)) throw new Error('invalid_error_code');
    if (result.pauseReason !== undefined && !/^[a-z0-9_]{1,80}$/u.test(result.pauseReason)) throw new Error('invalid_pause_category');
    const cost = result.providerCostMicrousd ?? null;
    if (cost !== null && (!Number.isSafeInteger(cost) || cost < 0)) throw new Error('invalid_provider_cost');
    const measured = result.state === 'succeeded';
    const statements = [this.statement(`UPDATE jobs SET state=?,outcome=?,rank=?,observed_at=?,provider_task_id=?,
      provider_cost_microusd=?,error_code=?,finished_at=? WHERE id=? AND claim_token=? AND paid_attempts=1
      AND state IN ('request_started','unknown') AND ${RECOVERY_INACTIVE}`,
    [result.state, measured ? result.outcome : null, measured && result.outcome === 'ranked' ? result.rank : null,
      measured ? result.observedAt : null, result.providerTaskId ?? null, cost, measured ? null : result.errorCode, now, id, token])];
    if (result.pauseReason) statements.push(this.statement(`UPDATE operational_control SET scans_paused=1,reason=?,updated_at=?
      WHERE id=1 AND ${RECOVERY_INACTIVE} AND EXISTS(SELECT 1 FROM jobs WHERE id=? AND claim_token=? AND paid_attempts=1
        AND state=? AND finished_at=? AND error_code IS ? AND provider_task_id IS ?)`,
    [result.pauseReason, now, id, token, result.state, now, measured ? null : result.errorCode, result.providerTaskId ?? null]));
    if (cost !== null) statements.push(this.statement(`UPDATE operational_control SET scans_paused=1,reason='Unexpected provider cost',updated_at=?
      WHERE id=1 AND ${RECOVERY_INACTIVE} AND EXISTS(SELECT 1 FROM jobs j JOIN scans s ON s.id=j.scan_id WHERE j.id=? AND j.provider_cost_microusd>s.unit_reservation_microusd)`, [now, id]));
    // If this is a late result for an already finalized scan, rebuild its summaries and
    // completion state in the same batch. Nothing becomes visible halfway through reconciliation.
    statements.push(...this.finalizationStatements('(SELECT scan_id FROM jobs WHERE id=?)', id, now));
    const results = await this.db.batch(statements);
    return success(results[0]!);
  }
  private finalizationStatements(scanExpression: string, id: string, now: number): D1PreparedStatement[] {
    const terminal = `${RECOVERY_INACTIVE} AND NOT EXISTS(SELECT 1 FROM jobs open WHERE open.scan_id=s.id AND open.state IN ('pending','claimed','request_started'))
      AND (SELECT COUNT(*) FROM jobs all_jobs WHERE all_jobs.scan_id=s.id)=s.expected_jobs`;
    return [
      this.statement(`INSERT INTO scan_summaries(scan_id,keyword_id,expected_count,measured_count,rank_score_sum,top3_count,top10_count,finalized_at)
        SELECT j.scan_id,j.keyword_id,COUNT(*),SUM(CASE WHEN j.state='succeeded' THEN 1 ELSE 0 END),
        SUM(CASE WHEN j.state='succeeded' AND j.outcome='ranked' THEN j.rank WHEN j.state='succeeded' AND j.outcome='not_found' THEN 21 ELSE 0 END),
        SUM(CASE WHEN j.state='succeeded' AND j.rank<=3 THEN 1 ELSE 0 END),
        SUM(CASE WHEN j.state='succeeded' AND j.rank<=10 THEN 1 ELSE 0 END),?
        FROM jobs j JOIN scans s ON s.id=j.scan_id WHERE s.id=${scanExpression} AND ${terminal} GROUP BY j.scan_id,j.keyword_id
        ON CONFLICT(scan_id,keyword_id) DO UPDATE SET expected_count=excluded.expected_count,measured_count=excluded.measured_count,
        rank_score_sum=excluded.rank_score_sum,top3_count=excluded.top3_count,top10_count=excluded.top10_count,finalized_at=excluded.finalized_at`, [now, id]),
      this.statement(`UPDATE scans AS s SET state=CASE
        WHEN NOT EXISTS(SELECT 1 FROM jobs j WHERE j.scan_id=s.id AND j.state<>'succeeded') THEN 'complete'
        WHEN NOT EXISTS(SELECT 1 FROM jobs j WHERE j.scan_id=s.id AND j.state<>'cancelled') THEN 'cancelled'
        ELSE 'partial' END,finished_at=? WHERE s.id=${scanExpression} AND ${terminal}`, [now, id]),
    ];
  }
  async finalizeScan(id: string, now: number): Promise<void> {
    timestamp(now);
    await this.db.batch(this.finalizationStatements('?', id, now));
  }
  /** Audit and reset the same expired unpaid claims atomically. Paid intents retain their token and become unknown. */
  async recoverExpiredClaims(now: number, limit = 25): Promise<{ unpaidRecovered: number; paidUnknown: number }> {
    const results = await this.db.batch(expiredClaimRecoveryStatements(now, limit).map(({ sql, params }) => this.statement(sql, params)));
    return { unpaidRecovered: results[1]!.meta.changes, paidUnknown: results[2]!.meta.changes };
  }
}
