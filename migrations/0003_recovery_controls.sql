-- Incident recovery metadata is separate from ranking detail and never creates provider work.
CREATE TABLE recovery_control (
  id INTEGER PRIMARY KEY CHECK (id=1),
  active INTEGER NOT NULL DEFAULT 0 CHECK (active IN (0,1)),
  recovery_id TEXT,
  blocked_before INTEGER NOT NULL DEFAULT 0 CHECK (blocked_before>=0),
  checkpoint_digest TEXT,
  updated_at INTEGER NOT NULL DEFAULT 0
);
INSERT INTO recovery_control(id) VALUES(1);
CREATE TRIGGER recovery_barrier_monotonic BEFORE UPDATE OF blocked_before ON recovery_control
WHEN NEW.blocked_before < OLD.blocked_before
BEGIN SELECT RAISE(ABORT,'recovery_barrier_cannot_decrease'); END;
CREATE TRIGGER recovery_control_no_delete BEFORE DELETE ON recovery_control
BEGIN SELECT RAISE(ABORT,'recovery_control_permanent'); END;

-- Additional held amounts restore accounting lost by Time Travel; amounts cannot be refunded.
CREATE TABLE recovery_reservations (
  recovery_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('month','phase')),
  group_key TEXT NOT NULL,
  amount_microusd INTEGER NOT NULL CHECK (amount_microusd>=0),
  captured_at INTEGER NOT NULL,
  PRIMARY KEY(recovery_id,kind,group_key)
);
CREATE INDEX recovery_reservations_group ON recovery_reservations(kind,group_key);
CREATE TRIGGER recovery_reservation_no_update BEFORE UPDATE ON recovery_reservations
BEGIN SELECT RAISE(ABORT,'recovery_reservation_immutable'); END;
CREATE TRIGGER recovery_reservation_no_delete BEFORE DELETE ON recovery_reservations
BEGIN SELECT RAISE(ABORT,'recovery_reservation_permanent'); END;

CREATE TABLE recovery_evidence (
  recovery_id TEXT NOT NULL,
  job_id TEXT NOT NULL,
  scan_id TEXT NOT NULL,
  prior_state TEXT NOT NULL,
  started_at INTEGER NOT NULL,
  provider_task_id TEXT,
  review_state TEXT NOT NULL DEFAULT 'unreviewed' CHECK (review_state IN ('unreviewed','reviewed_unknown','reviewed_known')),
  PRIMARY KEY(recovery_id,job_id)
);
CREATE INDEX recovery_evidence_started ON recovery_evidence(started_at,job_id);
CREATE TRIGGER recovery_evidence_immutable BEFORE UPDATE OF recovery_id,job_id,scan_id,prior_state,started_at,provider_task_id ON recovery_evidence
BEGIN SELECT RAISE(ABORT,'recovery_evidence_immutable'); END;
CREATE TRIGGER recovery_evidence_no_delete BEFORE DELETE ON recovery_evidence
BEGIN SELECT RAISE(ABORT,'recovery_evidence_permanent'); END;

CREATE TABLE recovery_slots (
  business_id TEXT NOT NULL,
  schedule_slot TEXT NOT NULL,
  recovery_id TEXT NOT NULL,
  PRIMARY KEY(business_id,schedule_slot)
);
CREATE TRIGGER recovery_slot_no_delete BEFORE DELETE ON recovery_slots
BEGIN SELECT RAISE(ABORT,'recovery_slot_permanent'); END;
CREATE TRIGGER recovery_slot_no_update BEFORE UPDATE ON recovery_slots
BEGIN SELECT RAISE(ABORT,'recovery_slot_immutable'); END;

CREATE TRIGGER recovery_scan_guard BEFORE INSERT ON scans
BEGIN
  SELECT CASE WHEN COALESCE((SELECT active FROM recovery_control WHERE id=1),1)<>0
    OR NEW.scheduled_at<=COALESCE((SELECT blocked_before FROM recovery_control WHERE id=1),0)
    OR EXISTS(SELECT 1 FROM recovery_slots WHERE business_id=NEW.business_id AND schedule_slot=NEW.schedule_slot)
    THEN RAISE(ABORT,'recovery_barrier_active') END;
  SELECT CASE WHEN NEW.reserved_microusd + COALESCE((SELECT SUM(reserved_microusd) FROM scans WHERE budget_month=NEW.budget_month),0)
    + COALESCE((SELECT SUM(amount_microusd) FROM recovery_reservations WHERE kind='month' AND group_key=NEW.budget_month),0)
    > COALESCE((SELECT cap_microusd FROM monthly_budgets WHERE month=NEW.budget_month),-1)
    THEN RAISE(ABORT,'monthly_budget_exceeded') END;
  SELECT CASE WHEN NEW.reserved_microusd + COALESCE((SELECT SUM(reserved_microusd) FROM scans WHERE spend_phase=NEW.spend_phase),0)
    + COALESCE((SELECT SUM(amount_microusd) FROM recovery_reservations WHERE kind='phase' AND group_key=NEW.spend_phase),0)
    > (SELECT cumulative_cap_microusd FROM spending_phases WHERE id=NEW.spend_phase)
    THEN RAISE(ABORT,'phase_budget_exceeded') END;
END;
CREATE TRIGGER recovery_paid_intent_guard BEFORE UPDATE OF paid_attempts ON jobs
WHEN NEW.paid_attempts=1 AND OLD.paid_attempts=0
BEGIN
  SELECT CASE WHEN COALESCE((SELECT active FROM recovery_control WHERE id=1),1)<>0
    OR EXISTS(SELECT 1 FROM scans s WHERE s.id=NEW.scan_id AND s.scheduled_at<=(SELECT blocked_before FROM recovery_control WHERE id=1))
    THEN RAISE(ABORT,'recovery_barrier_active') END;
  -- Time Travel can remove today's jobs. Count their preserved intent exactly once.
  SELECT CASE WHEN (SELECT COUNT(*) FROM (
    SELECT id FROM jobs WHERE paid_attempts=1
      AND started_at >= (NEW.started_at / 86400) * 86400
      AND started_at < (NEW.started_at / 86400 + 1) * 86400
    UNION SELECT job_id FROM recovery_evidence
      WHERE started_at >= (NEW.started_at / 86400) * 86400
      AND started_at < (NEW.started_at / 86400 + 1) * 86400)) >= 245
    THEN RAISE(ABORT,'daily_attempt_ceiling_exceeded') END;
  SELECT CASE WHEN EXISTS(SELECT 1 FROM recovery_evidence WHERE job_id=NEW.id)
    THEN RAISE(ABORT,'paid_replay_forbidden') END;
END;
CREATE INDEX scans_retention ON scans(scheduled_at,id);
CREATE INDEX audit_type_created ON audit_events(event_type,created_at,id);

-- A durable intent's day cannot move after accounting it against the daily ceiling.
CREATE TRIGGER freeze_paid_started_at BEFORE UPDATE OF started_at ON jobs
WHEN OLD.paid_attempts=1 AND NEW.started_at IS NOT OLD.started_at
BEGIN SELECT RAISE(ABORT,'paid_intent_timestamp_immutable'); END;
