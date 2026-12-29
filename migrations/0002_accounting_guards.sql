-- Additional invariant enforcement; preserves rows from the initial schema.
-- Accounting tombstones are permanent. Cleanup may remove eligible job detail, never reservations.
CREATE TRIGGER scan_no_delete BEFORE DELETE ON scans
BEGIN SELECT RAISE(ABORT, 'scan_accounting_permanent'); END;
CREATE TRIGGER freeze_scan_identity
BEFORE UPDATE OF id, business_id, config_id, schedule_slot, scheduled_at, created_at, deadline_at ON scans
BEGIN SELECT RAISE(ABORT, 'scan_identity_immutable'); END;
CREATE TRIGGER phase_no_delete BEFORE DELETE ON spending_phases
BEGIN SELECT RAISE(ABORT, 'phase_accounting_permanent'); END;
CREATE TRIGGER protect_development_ceiling BEFORE UPDATE OF cumulative_cap_microusd ON spending_phases
WHEN OLD.id = 'development' AND (NEW.cumulative_cap_microusd IS NULL OR NEW.cumulative_cap_microusd > 1000000)
BEGIN SELECT RAISE(ABORT, 'development_ceiling_exceeded'); END;
CREATE TRIGGER protect_monthly_ceiling_insert BEFORE INSERT ON monthly_budgets
WHEN NEW.cap_microusd > 5000000
BEGIN SELECT RAISE(ABORT, 'application_monthly_ceiling_exceeded'); END;
CREATE TRIGGER protect_monthly_ceiling_update BEFORE UPDATE OF cap_microusd ON monthly_budgets
WHEN NEW.cap_microusd > 5000000
BEGIN SELECT RAISE(ABORT, 'application_monthly_ceiling_exceeded'); END;
CREATE TRIGGER budget_no_delete BEFORE DELETE ON monthly_budgets
BEGIN SELECT RAISE(ABORT, 'budget_accounting_permanent'); END;
CREATE TRIGGER scan_daily_attempt_guard BEFORE UPDATE OF paid_attempts ON jobs
WHEN NEW.paid_attempts = 1 AND OLD.paid_attempts = 0
BEGIN
  SELECT CASE WHEN NEW.started_at IS NULL THEN RAISE(ABORT, 'paid_intent_requires_timestamp') END;
  SELECT CASE WHEN (SELECT COUNT(*) FROM jobs WHERE paid_attempts = 1
    AND started_at >= (NEW.started_at / 86400) * 86400
    AND started_at < (NEW.started_at / 86400 + 1) * 86400) >= 245
    THEN RAISE(ABORT, 'daily_attempt_ceiling_exceeded') END;
END;
-- New jobs always begin unspent; dispatch authority is obtained by a conditional UPDATE.
CREATE TRIGGER job_initial_state BEFORE INSERT ON jobs
WHEN NEW.paid_attempts <> 0 OR NEW.state <> 'pending'
BEGIN SELECT RAISE(ABORT, 'job_must_start_pending'); END;
CREATE TRIGGER protect_paid_evidence BEFORE DELETE ON jobs
WHEN OLD.state IN ('request_started','unknown') OR
  (OLD.paid_attempts = 1 AND OLD.started_at >= CAST(strftime('%s','now','start of day') AS INTEGER))
BEGIN SELECT RAISE(ABORT, 'paid_evidence_retained'); END;
CREATE TRIGGER freeze_job_identity BEFORE UPDATE OF id, scan_id, config_id, keyword_id, point_index ON jobs
BEGIN SELECT RAISE(ABORT, 'job_identity_immutable'); END;
CREATE TRIGGER config_no_delete BEFORE DELETE ON configs
BEGIN SELECT RAISE(ABORT, 'config_immutable'); END;
CREATE TRIGGER keyword_no_delete BEFORE DELETE ON keywords
BEGIN SELECT RAISE(ABORT, 'keyword_immutable'); END;
CREATE TRIGGER point_no_delete BEFORE DELETE ON grid_points
BEGIN SELECT RAISE(ABORT, 'point_immutable'); END;
