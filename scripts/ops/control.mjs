// Trusted operator tool. No command invokes the ranking provider or retries a Cloudflare mutation.
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { CPU_RECORD_ID, parseCpuSignal, sameUsageTarget, USAGE_MAX_BYTES } from '../../src/worker/usage.ts';
import { verifyInheritanceSource } from './worker-version.mjs';
import { retentionPreviewQuery } from '../../src/worker/retention.ts';

export class OperationError extends Error {
  constructor(code) { super(code); this.name = 'OperationError'; this.code = code; }
}
const requireValue = (condition, code) => { if (!condition) throw new OperationError(code); };
const category = (value) => typeof value === 'string' && /^[a-z0-9_]{1,80}$/.test(value);
const identifier = (value) => typeof value === 'string' && /^[A-Za-z0-9:_-]{1,160}$/.test(value);
const integer = (value) => Number.isSafeInteger(value) && value >= 0;
const digest = (payload) => createHash('sha256').update(JSON.stringify(payload)).digest('hex');

export function validateCheckpoint(checkpoint, manifest) {
  requireValue(checkpoint && checkpoint.version === 1 && checkpoint.digest === digest(checkpoint.payload), 'invalid_checkpoint');
  const p = checkpoint.payload;
  requireValue(p.environment === manifest.environment && p.databaseId === manifest.database.id && p.workerName === manifest.workerName, 'checkpoint_scope_mismatch');
  requireValue(identifier(p.recoveryId) && integer(p.capturedAt) && Array.isArray(p.totals) && Array.isArray(p.policies) && Array.isArray(p.evidence) && Array.isArray(p.slots), 'invalid_checkpoint');
  requireValue(p.totals.length <= 1000 && p.policies.length <= 1000 && p.evidence.length <= 5000 && p.slots.length <= 10000, 'checkpoint_too_large');
  for (const row of p.totals) requireValue(['month', 'phase'].includes(row.kind) &&
    (row.kind === 'month' ? /^\d{4}-(0[1-9]|1[0-2])$/.test(row.group_key) : ['development', 'production'].includes(row.group_key)) && integer(row.reserved_microusd), 'invalid_checkpoint_accounting');
  for (const row of p.policies) requireValue(/^\d{4}-(0[1-9]|1[0-2])$/.test(row.month) && integer(row.cap_microusd) && row.cap_microusd <= 5_000_000 && typeof row.policy_revision === 'string', 'invalid_checkpoint_policy');
  requireValue(integer(p.developmentCap) && p.developmentCap <= 1_000_000, 'invalid_checkpoint_policy');
  for (const row of p.slots) requireValue(identifier(row.business_id) && typeof row.schedule_slot === 'string' && row.schedule_slot.length <= 180, 'invalid_checkpoint_slot');
  for (const row of p.evidence) requireValue(typeof row.id === 'string' && row.id.length <= 512 && identifier(row.scan_id) && integer(row.started_at)
    && ['request_started', 'succeeded', 'failed', 'unknown'].includes(row.state)
    && (row.provider_task_id === null || (typeof row.provider_task_id === 'string' && row.provider_task_id.length <= 200)), 'invalid_checkpoint_evidence');
  return p;
}
function nextWeeklySlot(after) {
  const fmt = new Intl.DateTimeFormat('en-NZ', { timeZone: 'Pacific/Auckland', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' });
  const parts = (at) => Object.fromEntries(fmt.formatToParts(new Date(at * 1000)).filter(p => p.type !== 'literal').map(p => [p.type, Number(p.value)]));
  const local = parts(after); const date = new Date(Date.UTC(local.year, local.month - 1, local.day));
  date.setUTCDate(date.getUTCDate() + (3 - date.getUTCDay() + 7) % 7);
  for (let week = 0; week < 2; week++) {
    const wall = Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate(), 12) / 1000;
    let candidate = wall;
    for (let attempt = 0; attempt < 3; attempt++) {
      const p = parts(candidate); const difference = wall - Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) / 1000;
      candidate += difference; if (!difference) break;
    }
    if (candidate > after) return { slot: date.toISOString().slice(0, 10), dueAt: candidate };
    date.setUTCDate(date.getUTCDate() + 7);
  }
  throw new OperationError('schedule_unavailable');
}

export class RemoteOperations {
  constructor({ api, accountId, manifest, now = () => Math.floor(Date.now() / 1000) }) {
    requireValue(/^[a-f0-9]{32}$/i.test(accountId) && manifest.database.id, 'missing_protected_target');
    this.api = api; this.manifest = manifest; this.now = now;
    this.database = `/accounts/${accountId}/d1/database/${manifest.database.id}`;
    this.worker = `/accounts/${accountId}/workers/scripts/${manifest.workerName}`;
  }
  async query(sql, params = []) {
    const result = await this.api.write('POST', `${this.database}/query`, { sql, params });
    requireValue(Array.isArray(result) && result.length > 0 && result.every(r => r.success === true), 'd1_operation_failed');
    return result[0].results ?? [];
  }
  async batch(batch) {
    const result = await this.api.write('POST', `${this.database}/query`, { batch });
    requireValue(Array.isArray(result) && result.length === batch.length && result.every(r => r.success === true), 'd1_operation_failed');
    return result;
  }
  async bindings() {
    const settings = await this.api.get(`${this.worker}/settings`);
    requireValue(Array.isArray(settings.bindings), 'worker_binding_unavailable');
    const binding = (name) => settings.bindings.find(b => b.name === name);
    requireValue(binding('DB')?.type === 'd1' && binding('DB')?.id === this.manifest.database.id && binding('ENVIRONMENT')?.text === this.manifest.environment, 'worker_target_mismatch');
    requireValue(new Set(settings.bindings.map(b => b.name)).size === settings.bindings.length && settings.bindings.every(b => typeof b.name === 'string'), 'worker_binding_unavailable');
    return settings;
  }
  async recoveryLock() {
    const settings = await this.bindings();
    const lock = settings.bindings.find(b => b.name === 'RECOVERY_LOCK');
    requireValue(!lock || (lock.type === 'plain_text' && typeof lock.text === 'string'), 'recovery_lock_unavailable');
    return lock?.text === '' || lock === undefined ? 'clear' : lock.text;
  }
  async setRecoveryLock(value) {
    requireValue(typeof value === 'string' && value.length <= 240, 'invalid_recovery_lock');
    const settings = await this.bindings();
    requireValue(settings.bindings.find(b => b.name === 'SCANS_ENABLED')?.text === 'false', 'recovery_requires_hard_stop');
    await verifyInheritanceSource(this.api, this.worker, settings.bindings);
    if (settings.bindings.some(b => b.name === 'RECOVERY_LOCK' && b.type === 'plain_text' && b.text === value)) return;
    const bindings = settings.bindings.filter(b => b.name !== 'RECOVERY_LOCK').map(b => ({ name: b.name, type: 'inherit' }));
    bindings.push({ name: 'RECOVERY_LOCK', type: 'plain_text', text: value });
    const form = new FormData();
    form.set('settings', new Blob([JSON.stringify({ bindings })], { type: 'application/json' }));
    await this.api.write('PATCH', `${this.worker}/settings`, form);
    await verifyInheritanceSource(this.api, this.worker, [...settings.bindings.filter(b => b.name !== 'RECOVERY_LOCK'),
      { name: 'RECOVERY_LOCK', type: 'plain_text', text: value }]);
    requireValue(await this.recoveryLock() === value, 'recovery_lock_not_confirmed');
  }
  async requireRecoveryLock(checkpoint) {
    requireValue(await this.recoveryLock() === `${checkpoint.payload.recoveryId}:${checkpoint.digest}`, 'recovery_lock_mismatch');
  }
  async hardSwitch(enabled) {
    const settings = await this.bindings();
    if (enabled) requireValue(!settings.bindings.some(b => b.name === 'RECOVERY_LOCK' && (b.type !== 'plain_text' || !['', 'clear'].includes(b.text))), 'recovery_lock_active');
    const current = settings.bindings.find(b => b.name === 'SCANS_ENABLED');
    requireValue(current?.type === 'plain_text' && ['true', 'false'].includes(current.text), 'scan_switch_unavailable');
    await verifyInheritanceSource(this.api, this.worker, settings.bindings);
    if (current.text !== String(enabled)) {
      const form = new FormData();
      form.set('settings', new Blob([JSON.stringify({ bindings: settings.bindings.map(b => b.name === 'SCANS_ENABLED'
        ? { name: b.name, type: 'plain_text', text: String(enabled) } : { name: b.name, type: 'inherit' }) })], { type: 'application/json' }));
      await this.api.write('PATCH', `${this.worker}/settings`, form);
      await verifyInheritanceSource(this.api, this.worker, settings.bindings.map(b => b.name === 'SCANS_ENABLED'
        ? { name: b.name, type: 'plain_text', text: String(enabled) } : b));
    }
    const verified = await this.bindings();
    requireValue(verified.bindings.find(b => b.name === 'SCANS_ENABLED')?.text === String(enabled), 'scan_switch_not_confirmed');
  }
  async pause(reason = 'owner_pause') {
    requireValue(category(reason), 'invalid_pause_category');
    let incomplete = false;
    try { await this.hardSwitch(false); } catch { incomplete = true; }
    try {
      const rows = await this.query("UPDATE operational_control SET scans_paused=1,reason=?,updated_at=? WHERE id=1 RETURNING scans_paused", [reason, this.now()]);
      requireValue(rows[0]?.scans_paused === 1, 'pause_not_confirmed');
    } catch { incomplete = true; }
    requireValue(!incomplete, 'pause_incomplete_keep_stopped');
  }
  async resume({ phase, approvalId, acknowledgeAlerts }) {
    requireValue(['development', 'production'].includes(phase) && identifier(approvalId) && acknowledgeAlerts === true, 'explicit_resume_review_required');
    requireValue(await this.recoveryLock() === 'clear', 'recovery_lock_active');
    const event = phase === 'production' ? 'release_approved' : 'calibration_approved';
    const rows = await this.query(`SELECT p.enabled,r.active FROM spending_phases p CROSS JOIN recovery_control r
      WHERE p.id=? AND r.id=1 AND EXISTS(SELECT 1 FROM audit_events WHERE event_type=? AND subject_id=?)`, [phase, event, approvalId]);
    requireValue(rows[0]?.enabled === 1 && rows[0]?.active === 0, 'resume_phase_or_release_not_approved');
    const cpuRow = (await this.query('SELECT details_json FROM audit_events WHERE id=?', [CPU_RECORD_ID]))[0];
    const cpuBefore = cpuRow?.details_json ?? null;
    if (cpuBefore !== null) {
      let signal;
      try {
        requireValue(typeof cpuBefore === 'string' && cpuBefore.length <= USAGE_MAX_BYTES, 'cpu_signal_invalid');
        signal = parseCpuSignal(JSON.parse(cpuBefore), this.now());
      } catch { throw new OperationError('cpu_signal_invalid'); }
      requireValue(sameUsageTarget(signal, { environment: this.manifest.environment, databaseId: this.manifest.database.id,
        workerName: this.manifest.workerName, queueId: this.manifest.queue?.id }), 'cpu_signal_target_mismatch');
      requireValue(signal.reviewedAt !== null, 'cpu_review_required');
    }
    // Hard switch first while durable pause remains active; any failure leaves collection stopped.
    await this.query("UPDATE operational_control SET scans_paused=1,reason='resume_preparation',updated_at=? WHERE id=1", [this.now()]);
    await this.hardSwitch(true);
    const resumed = await this.query(`UPDATE operational_control SET scans_paused=0,reason='owner_reviewed_resume',updated_at=? WHERE id=1
      AND EXISTS(SELECT 1 FROM recovery_control WHERE id=1 AND active=0)
      AND EXISTS(SELECT 1 FROM spending_phases WHERE id=? AND enabled=1)
      AND (SELECT details_json FROM audit_events WHERE id=?) IS ?
      AND EXISTS(SELECT 1 FROM audit_events WHERE event_type=? AND subject_id=?) RETURNING scans_paused`, [this.now(), phase, CPU_RECORD_ID, cpuBefore, event, approvalId]);
    requireValue(resumed[0]?.scans_paused === 0, 'resume_not_confirmed_keep_stopped');
  }
  async status() {
    const rows = await this.query(`SELECT c.scans_paused,r.active AS recovery_active,r.blocked_before,
      (SELECT COUNT(*) FROM jobs WHERE state='unknown') AS unknown_jobs,
      (SELECT COUNT(*) FROM recovery_evidence WHERE review_state='unreviewed') AS unreviewed_recovery_jobs,
      (SELECT COUNT(*) FROM scans WHERE state IN ('planned','running') AND scheduled_at<?) AS overdue_scans,
      (SELECT created_at FROM audit_events WHERE subject_id='dispatcher' AND event_type='dispatcher_heartbeat' ORDER BY created_at DESC LIMIT 1) AS heartbeat
      FROM operational_control c JOIN recovery_control r ON r.id=c.id WHERE c.id=1`, [this.now() - 21600]);
    requireValue(rows.length === 1, 'status_unavailable');
    return rows[0];
  }
  async retentionPreview() {
    const now = this.now();
    const { sql, params, cutoffs } = retentionPreviewQuery(now);
    const rows = await this.query(sql, params);
    requireValue(rows.length === 1 && [0, 1].includes(rows[0]?.recovery_active), 'retention_preview_unavailable');
    const row = rows[0];
    const range = (key, limit, cutoff) => {
      const count = row[`${key}_count`], from = row[`${key}_from`], to = row[`${key}_to`];
      requireValue(integer(count) && count <= limit &&
        (count === 0 ? from === null && to === null : integer(from) && integer(to) && from <= to && to < cutoff) &&
        (!row.recovery_active || count === 0), 'retention_preview_invalid');
      return { count, from: from === null ? null : new Date(from * 1000).toISOString(), to: to === null ? null : new Date(to * 1000).toISOString() };
    };
    return { observedAt: new Date(now * 1000).toISOString(), recoveryActive: row.recovery_active === 1,
      jobsByScanDate: range('jobs', 25, cutoffs.detail), summariesByScanDate: range('summaries', 25, cutoffs.detail), auditByEventDate: range('audit', 100, cutoffs.audit) };
  }
  async unknownPage(cursor = '') {
    requireValue(cursor === '' || (typeof cursor === 'string' && cursor.length <= 512), 'invalid_cursor');
    return this.query("SELECT id,scan_id,state,started_at,provider_task_id,error_code FROM jobs WHERE state='unknown' AND id>? ORDER BY id LIMIT 100", [cursor]);
  }
  async prepareRecovery() {
    await this.pause('recovery_preparation');
    const now = this.now();
    const active = await this.query("SELECT COUNT(*) AS n FROM jobs WHERE state='request_started' AND started_at>?", [now - 120]);
    requireValue(active[0]?.n === 0, 'inflight_requests_wait_before_checkpoint');
    requireValue(await this.recoveryLock() === 'clear', 'existing_recovery_requires_checkpoint');
    const recoveryId = randomUUID();
    await this.setRecoveryLock(`${recoveryId}:preparing`);
    await this.query('UPDATE recovery_control SET active=1,recovery_id=?,updated_at=? WHERE id=1', [recoveryId, now]);
    const totals = await this.query(`SELECT kind,group_key,SUM(amount) AS reserved_microusd FROM (
      SELECT 'month' AS kind,budget_month AS group_key,SUM(reserved_microusd) AS amount FROM scans GROUP BY budget_month
      UNION ALL SELECT 'phase',spend_phase,SUM(reserved_microusd) FROM scans GROUP BY spend_phase
      UNION ALL SELECT kind,group_key,amount_microusd FROM recovery_reservations) GROUP BY kind,group_key ORDER BY kind,group_key LIMIT 1001`);
    const policies = await this.query('SELECT month,cap_microusd,policy_revision FROM monthly_budgets ORDER BY month LIMIT 1001');
    const phase = await this.query("SELECT cumulative_cap_microusd FROM spending_phases WHERE id='development'");
    const observed = await this.query(`SELECT id,scan_id,state,started_at,provider_task_id FROM jobs WHERE paid_attempts=1
      AND (started_at>=? OR state IN ('request_started','unknown'))
      UNION ALL SELECT job_id AS id,scan_id,prior_state AS state,started_at,provider_task_id FROM recovery_evidence
      ORDER BY id LIMIT 5001`, [now - 7 * 86400]);
    const seen = new Map();
    for (const row of observed) {
      const prior = seen.get(row.id);
      requireValue(!prior || !prior.provider_task_id || !row.provider_task_id || prior.provider_task_id === row.provider_task_id, 'conflicting_recovery_evidence');
      if (!prior || (!prior.provider_task_id && row.provider_task_id)) seen.set(row.id, row);
    }
    requireValue(observed.length <= 5000, 'checkpoint_too_large');
    const evidence = [...seen.values()];
    const slots = await this.query(`SELECT business_id,schedule_slot FROM scans UNION SELECT business_id,schedule_slot FROM recovery_slots ORDER BY business_id,schedule_slot LIMIT 10001`);
    const payload = { recoveryId, environment: this.manifest.environment, databaseId: this.manifest.database.id, workerName: this.manifest.workerName,
      capturedAt: now, totals, policies, developmentCap: phase[0]?.cumulative_cap_microusd, evidence, slots };
    const checkpoint = { version: 1, payload, digest: digest(payload) };
    validateCheckpoint(checkpoint, this.manifest);
    await this.query('UPDATE recovery_control SET checkpoint_digest=? WHERE id=1 AND recovery_id=?', [checkpoint.digest, recoveryId]);
    await this.setRecoveryLock(`${recoveryId}:${checkpoint.digest}`);
    return checkpoint;
  }
  async restore(checkpoint, { timestamp, checkpointRetained, quiescenceVerified }) {
    const p = validateCheckpoint(checkpoint, this.manifest);
    requireValue(checkpointRetained === true, 'durable_checkpoint_copy_required');
    requireValue(quiescenceVerified === true, 'background_quiescence_review_required');
    const target = Math.floor(Date.parse(timestamp) / 1000);
    requireValue(integer(target) && target >= this.now() - 7 * 86400 && target <= p.capturedAt && target <= this.now(), 'restore_outside_seven_day_window');
    await this.pause('recovery_restore');
    await this.requireRecoveryLock(checkpoint);
    // Restoring D1 can restore active=0. Invocations carrying pre-lock bindings
    // must have ended before that interval; the owner verifies their quiescence.
    // Current inventories alone cannot prove that an older invocation finished.
    const schedulesResult = await this.api.get(`${this.worker}/schedules`);
    const schedules = schedulesResult.schedules ?? schedulesResult;
    requireValue(Array.isArray(schedules) && schedules.length === 0, 'recovery_cron_must_be_disabled');
    requireValue(this.manifest.queue?.id && this.manifest.queue?.name, 'recovery_queue_target_missing');
    const account = this.worker.split('/workers/')[0];
    const queue = await this.api.get(`${account}/queues/${this.manifest.queue.id}`);
    requireValue(queue.queue_id === this.manifest.queue.id && queue.queue_name === this.manifest.queue.name &&
      queue.settings?.delivery_paused === true, 'recovery_queue_delivery_must_be_paused');
    const inflight = await this.query(`SELECT COUNT(*) AS n FROM jobs
      WHERE (state='claimed' AND lease_until>?) OR (state='request_started' AND started_at>?)`, [this.now(), this.now() - 120]);
    requireValue(inflight[0]?.n === 0, 'inflight_requests_wait_before_restore');
    // This mutation is NEVER automatically retried, even if its response is lost.
    await this.api.request('POST', `${this.database}/time_travel/restore`, undefined, { timestamp: new Date(target * 1000).toISOString() });
    await this.pause('recovery_restored_keep_stopped');
    return { restored: true, collectionPaused: true, requiresBarrier: true };
  }
  async inspectRecovery(checkpoint) {
    validateCheckpoint(checkpoint, this.manifest);
    await this.pause('recovery_inspection');
    await this.requireRecoveryLock(checkpoint);
    return {
      integrity: await this.query('PRAGMA quick_check'),
      foreignKeys: await this.query('PRAGMA foreign_key_check'),
      schema: await this.query("SELECT name FROM sqlite_master WHERE type='table' AND name IN ('recovery_control','recovery_reservations','recovery_evidence','recovery_slots') ORDER BY name"),
    };
  }
  async applyRecoveryBarrier(checkpoint) {
    const p = validateCheckpoint(checkpoint, this.manifest);
    await this.pause('recovery_barrier');
    await this.requireRecoveryLock(checkpoint);
    const schema = await this.query("SELECT name FROM sqlite_master WHERE type='table' AND name IN ('recovery_control','recovery_reservations','recovery_evidence','recovery_slots')");
    if (!schema.length) {
      const sql = readFileSync(fileURLToPath(new URL('../../migrations/0003_recovery_controls.sql', import.meta.url)), 'utf8');
      await this.query(sql);
    } else requireValue(schema.length === 4, 'partial_recovery_schema_requires_review');
    await this.query('UPDATE recovery_control SET active=1,recovery_id=?,blocked_before=MAX(blocked_before,?),checkpoint_digest=?,updated_at=? WHERE id=1', [p.recoveryId, p.capturedAt, checkpoint.digest, this.now()]);
    for (const policy of p.policies) await this.query(`INSERT INTO monthly_budgets(month,cap_microusd,policy_revision) VALUES(?,?,?)
      ON CONFLICT(month) DO UPDATE SET cap_microusd=MIN(cap_microusd,excluded.cap_microusd)`, [policy.month, policy.cap_microusd, policy.policy_revision]);
    await this.query("UPDATE spending_phases SET cumulative_cap_microusd=MIN(cumulative_cap_microusd,?) WHERE id='development'", [p.developmentCap]);
    for (const total of p.totals) {
      const groupColumn = total.kind === 'month' ? 'budget_month' : 'spend_phase';
      await this.query(`INSERT INTO recovery_reservations(recovery_id,kind,group_key,amount_microusd,captured_at)
        SELECT ?,?,?,MAX(0,? - COALESCE((SELECT SUM(reserved_microusd) FROM scans WHERE ${groupColumn}=?),0)
          - COALESCE((SELECT SUM(amount_microusd) FROM recovery_reservations WHERE kind=? AND group_key=?),0)),?
        WHERE NOT EXISTS(SELECT 1 FROM recovery_reservations WHERE recovery_id=? AND kind=? AND group_key=?)`,
      [p.recoveryId, total.kind, total.group_key, total.reserved_microusd, total.group_key, total.kind, total.group_key, p.capturedAt, p.recoveryId, total.kind, total.group_key]);
    }
    for (let offset = 0; offset < p.slots.length; offset += 25) {
      await this.batch(p.slots.slice(offset, offset + 25).map(slot => ({ sql: 'INSERT INTO recovery_slots(business_id,schedule_slot,recovery_id) VALUES(?,?,?) ON CONFLICT(business_id,schedule_slot) DO NOTHING', params: [slot.business_id, slot.schedule_slot, p.recoveryId] })));
    }
    for (let offset = 0; offset < p.evidence.length; offset += 25) {
      await this.batch(p.evidence.slice(offset, offset + 25).map(e => ({ sql: `INSERT INTO recovery_evidence(recovery_id,job_id,scan_id,prior_state,started_at,provider_task_id)
        VALUES(?,?,?,?,?,?) ON CONFLICT(recovery_id,job_id) DO NOTHING`, params: [p.recoveryId, e.id, e.scan_id, e.state, e.started_at, e.provider_task_id] })));
    }
    // Frozen old slots are never eligible after recovery. Lost outcomes remain explicit evidence.
    await this.query(`UPDATE jobs SET state='cancelled',finished_at=?,error_code='recovery_blocked_slot' WHERE state IN ('pending','claimed') AND paid_attempts=0
      AND scan_id IN(SELECT id FROM scans WHERE scheduled_at<=?)`, [this.now(), p.capturedAt]);
    await this.query(`UPDATE jobs SET state='unknown',finished_at=?,error_code='recovery_paid_intent' WHERE state='request_started'
      AND scan_id IN(SELECT id FROM scans WHERE scheduled_at<=?)`, [this.now(), p.capturedAt]);
    const next = nextWeeklySlot(Math.max(this.now(), p.capturedAt));
    await this.query('UPDATE schedules SET next_slot=?,next_due_at=? WHERE next_due_at<=?', [next.slot, next.dueAt, p.capturedAt]);
    return { barrierApplied: true, collectionPaused: true, evidenceCount: p.evidence.length };
  }
  async completeRecovery(checkpoint, reviewed) {
    const p = validateCheckpoint(checkpoint, this.manifest);
    requireValue(reviewed === true, 'explicit_recovery_review_required');
    await this.pause('recovery_review');
    await this.requireRecoveryLock(checkpoint);
    const barrier = await this.query('SELECT * FROM recovery_control WHERE id=1');
    requireValue(barrier[0]?.recovery_id === p.recoveryId && barrier[0]?.blocked_before >= p.capturedAt && barrier[0]?.checkpoint_digest === checkpoint.digest, 'recovery_barrier_not_verified');
    const fk = await this.query('PRAGMA foreign_key_check');
    const integrity = await this.query('PRAGMA quick_check');
    requireValue(!fk.length && integrity.length === 1 && Object.values(integrity[0])[0] === 'ok', 'recovery_integrity_failed');
    for (const total of p.totals) {
      const column = total.kind === 'month' ? 'budget_month' : 'spend_phase';
      const rows = await this.query(`SELECT COALESCE((SELECT SUM(reserved_microusd) FROM scans WHERE ${column}=?),0)
        +COALESCE((SELECT SUM(amount_microusd) FROM recovery_reservations WHERE kind=? AND group_key=?),0) AS amount`, [total.group_key, total.kind, total.group_key]);
      requireValue(rows[0]?.amount >= total.reserved_microusd, 'recovery_accounting_incomplete');
    }
    for (const slot of p.slots) {
      const held = await this.query('SELECT 1 AS held FROM recovery_slots WHERE business_id=? AND schedule_slot=?', [slot.business_id, slot.schedule_slot]);
      requireValue(held[0]?.held === 1, 'recovery_slots_incomplete');
    }
    const evidence = await this.query('SELECT COUNT(*) AS n FROM recovery_evidence WHERE recovery_id=?', [p.recoveryId]);
    requireValue(evidence[0]?.n === p.evidence.length, 'recovery_evidence_incomplete');
    const old = await this.query("SELECT COUNT(*) AS n FROM jobs j JOIN scans s ON s.id=j.scan_id WHERE s.scheduled_at<=? AND j.state IN ('pending','claimed','request_started')", [p.capturedAt]);
    requireValue(old[0]?.n === 0, 'old_dispatchable_work_remains');
    await this.batch([
      { sql: "UPDATE recovery_evidence SET review_state='reviewed_unknown' WHERE recovery_id=? AND review_state='unreviewed'", params: [p.recoveryId] },
      { sql: "INSERT INTO audit_events VALUES(?,'recovery_reviewed',?,?,'{}') ON CONFLICT(id) DO NOTHING", params: [`recovery-reviewed:${p.recoveryId}`, p.recoveryId, this.now()] },
      { sql: 'UPDATE recovery_control SET active=0,updated_at=? WHERE id=1 AND recovery_id=? AND checkpoint_digest=?', params: [this.now(), p.recoveryId, checkpoint.digest] },
    ]);
    const completed = await this.query('SELECT active FROM recovery_control WHERE id=1 AND recovery_id=? AND checkpoint_digest=?', [p.recoveryId, checkpoint.digest]);
    requireValue(completed[0]?.active === 0, 'recovery_completion_not_confirmed');
    await this.setRecoveryLock('clear');
    return { reviewed: true, collectionPaused: true, oldSlotsBlocked: true };
  }
}
