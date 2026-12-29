-- Design contract, not an applied production migration. Timestamps: UTC epoch seconds.
PRAGMA foreign_keys = ON;

CREATE TABLE businesses (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0, 1))
);

CREATE TABLE configs (
  id TEXT PRIMARY KEY,
  business_id TEXT NOT NULL REFERENCES businesses(id),
  revision INTEGER NOT NULL CHECK (revision > 0),
  config_json TEXT NOT NULL CHECK (json_valid(config_json)),
  source_commit TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  UNIQUE (business_id, revision),
  UNIQUE (id, business_id)
);

CREATE TABLE keywords (
  id TEXT PRIMARY KEY,
  config_id TEXT NOT NULL REFERENCES configs(id),
  term TEXT NOT NULL CHECK (length(term) BETWEEN 1 AND 100),
  series_key TEXT NOT NULL,
  UNIQUE (config_id, term),
  UNIQUE (id, config_id)
);

CREATE TABLE grid_points (
  config_id TEXT NOT NULL REFERENCES configs(id),
  point_index INTEGER NOT NULL CHECK (point_index BETWEEN 0 AND 80),
  row_index INTEGER NOT NULL,
  column_index INTEGER NOT NULL,
  latitude REAL NOT NULL CHECK (latitude BETWEEN -85 AND 85),
  longitude REAL NOT NULL CHECK (longitude BETWEEN -180 AND 180),
  PRIMARY KEY (config_id, point_index)
);

-- Measurement definitions are append-only. Rename display names on businesses instead.
CREATE TRIGGER config_no_update BEFORE UPDATE ON configs
BEGIN SELECT RAISE(ABORT, 'config_immutable'); END;
CREATE TRIGGER keyword_no_update BEFORE UPDATE ON keywords
BEGIN SELECT RAISE(ABORT, 'keyword_immutable'); END;
CREATE TRIGGER point_no_update BEFORE UPDATE ON grid_points
BEGIN SELECT RAISE(ABORT, 'point_immutable'); END;

CREATE TABLE schedules (
  business_id TEXT PRIMARY KEY REFERENCES businesses(id),
  active_config_id TEXT NOT NULL,
  timezone TEXT NOT NULL DEFAULT 'Pacific/Auckland',
  next_slot TEXT NOT NULL,
  next_due_at INTEGER NOT NULL,
  FOREIGN KEY (active_config_id, business_id) REFERENCES configs(id, business_id)
);
CREATE INDEX schedules_due ON schedules(next_due_at);

CREATE TABLE monthly_budgets (
  month TEXT PRIMARY KEY CHECK (length(month) = 7),
  cap_microusd INTEGER NOT NULL CHECK (cap_microusd >= 0),
  policy_revision TEXT NOT NULL
);

-- Development is a cumulative project allowance, not a monthly reset.
CREATE TABLE spending_phases (
  id TEXT PRIMARY KEY CHECK (id IN ('development','production')),
  cumulative_cap_microusd INTEGER CHECK (cumulative_cap_microusd >= 0),
  enabled INTEGER NOT NULL CHECK (enabled IN (0, 1))
);
INSERT INTO spending_phases VALUES ('development', 1000000, 1);
INSERT INTO spending_phases VALUES ('production', NULL, 0);

-- Reservations remain charged against admission capacity, even for ambiguous jobs.
CREATE TABLE scans (
  id TEXT PRIMARY KEY,
  business_id TEXT NOT NULL REFERENCES businesses(id),
  config_id TEXT NOT NULL,
  schedule_slot TEXT NOT NULL,
  scheduled_at INTEGER NOT NULL,
  budget_month TEXT NOT NULL REFERENCES monthly_budgets(month),
  spend_phase TEXT NOT NULL DEFAULT 'development' REFERENCES spending_phases(id),
  expected_jobs INTEGER NOT NULL CHECK (expected_jobs BETWEEN 1 AND 245),
  unit_reservation_microusd INTEGER NOT NULL CHECK (unit_reservation_microusd > 0),
  reserved_microusd INTEGER NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('planned','running','complete','partial','cancelled')),
  created_at INTEGER NOT NULL,
  deadline_at INTEGER NOT NULL,
  finished_at INTEGER,
  CHECK (reserved_microusd = expected_jobs * unit_reservation_microusd),
  CHECK (deadline_at > scheduled_at),
  UNIQUE (business_id, schedule_slot),
  UNIQUE (id, config_id),
  FOREIGN KEY (config_id, business_id) REFERENCES configs(id, business_id)
);
CREATE INDEX scans_history ON scans(business_id, scheduled_at DESC, id);
CREATE INDEX scans_month ON scans(budget_month);
CREATE INDEX scans_phase ON scans(spend_phase);
CREATE TRIGGER reserve_phase_budget BEFORE INSERT ON scans
BEGIN
  SELECT CASE WHEN COALESCE((SELECT enabled FROM spending_phases WHERE id = NEW.spend_phase), 0) <> 1
    THEN RAISE(ABORT, 'spending_phase_disabled') END;
  SELECT CASE WHEN
    NEW.reserved_microusd + COALESCE((SELECT SUM(reserved_microusd) FROM scans
      WHERE spend_phase = NEW.spend_phase), 0)
    > (SELECT cumulative_cap_microusd FROM spending_phases WHERE id = NEW.spend_phase)
    THEN RAISE(ABORT, 'phase_budget_exceeded') END;
END;
CREATE TRIGGER reserve_scan_budget BEFORE INSERT ON scans
BEGIN
  SELECT CASE WHEN
    NEW.reserved_microusd + COALESCE((SELECT SUM(reserved_microusd) FROM scans
      WHERE budget_month = NEW.budget_month), 0)
    > COALESCE((SELECT cap_microusd FROM monthly_budgets WHERE month = NEW.budget_month), -1)
  THEN RAISE(ABORT, 'monthly_budget_exceeded') END;
END;
CREATE TRIGGER freeze_scan_reservation
BEFORE UPDATE OF budget_month, spend_phase, reserved_microusd, expected_jobs, unit_reservation_microusd ON scans
BEGIN
  SELECT RAISE(ABORT, 'scan_reservation_immutable');
END;

CREATE TABLE jobs (
  id TEXT PRIMARY KEY,
  scan_id TEXT NOT NULL,
  config_id TEXT NOT NULL,
  keyword_id TEXT NOT NULL,
  point_index INTEGER NOT NULL,
  state TEXT NOT NULL DEFAULT 'pending'
    CHECK (state IN ('pending','claimed','request_started','succeeded','failed','unknown','cancelled')),
  claim_token TEXT,
  lease_until INTEGER,
  last_enqueued_at INTEGER,
  started_at INTEGER,
  finished_at INTEGER,
  paid_attempts INTEGER NOT NULL DEFAULT 0 CHECK (paid_attempts BETWEEN 0 AND 1),
  outcome TEXT CHECK (outcome IN ('ranked','not_found')),
  rank INTEGER CHECK (rank BETWEEN 1 AND 20),
  observed_at INTEGER,
  provider_task_id TEXT,
  provider_cost_microusd INTEGER CHECK (provider_cost_microusd >= 0),
  error_code TEXT,
  CHECK ((state = 'succeeded' AND outcome IS NOT NULL AND observed_at IS NOT NULL AND paid_attempts = 1 AND
    ((outcome = 'ranked' AND rank IS NOT NULL) OR (outcome = 'not_found' AND rank IS NULL)))
    OR (state <> 'succeeded' AND outcome IS NULL AND rank IS NULL)),
  CHECK (state NOT IN ('request_started','unknown') OR (paid_attempts = 1 AND started_at IS NOT NULL)),
  CHECK (state NOT IN ('pending','claimed') OR paid_attempts = 0),
  UNIQUE (scan_id, keyword_id, point_index),
  FOREIGN KEY (scan_id, config_id) REFERENCES scans(id, config_id),
  FOREIGN KEY (keyword_id, config_id) REFERENCES keywords(id, config_id),
  FOREIGN KEY (config_id, point_index) REFERENCES grid_points(config_id, point_index)
);
CREATE INDEX jobs_dispatch ON jobs(state, last_enqueued_at, id);
CREATE INDEX jobs_leases ON jobs(state, lease_until, id);
CREATE INDEX jobs_grid ON jobs(scan_id, keyword_id, point_index);
CREATE INDEX jobs_started ON jobs(started_at);

-- Once a paid attempt starts, the job cannot become eligible for another submission.
CREATE TRIGGER prevent_paid_replay BEFORE UPDATE OF state, paid_attempts ON jobs
WHEN OLD.paid_attempts = 1 AND
  (NEW.paid_attempts <> 1 OR NEW.state IN ('pending','claimed'))
BEGIN
  SELECT RAISE(ABORT, 'paid_replay_forbidden');
END;

CREATE TABLE scan_summaries (
  scan_id TEXT NOT NULL REFERENCES scans(id),
  keyword_id TEXT NOT NULL REFERENCES keywords(id),
  expected_count INTEGER NOT NULL CHECK (expected_count > 0),
  measured_count INTEGER NOT NULL CHECK (measured_count BETWEEN 0 AND expected_count),
  rank_score_sum INTEGER NOT NULL CHECK (rank_score_sum >= 0),
  top3_count INTEGER NOT NULL CHECK (top3_count BETWEEN 0 AND measured_count),
  top10_count INTEGER NOT NULL CHECK (top10_count BETWEEN top3_count AND measured_count),
  finalized_at INTEGER NOT NULL,
  PRIMARY KEY (scan_id, keyword_id)
);

-- Ensure a summary describes a keyword from the scan's immutable configuration.
CREATE TRIGGER summary_config_insert BEFORE INSERT ON scan_summaries
WHEN NOT EXISTS (SELECT 1 FROM scans s JOIN keywords k ON k.config_id = s.config_id
  WHERE s.id = NEW.scan_id AND k.id = NEW.keyword_id)
BEGIN
  SELECT RAISE(ABORT, 'summary_config_mismatch');
END;
CREATE TRIGGER summary_config_update BEFORE UPDATE OF scan_id, keyword_id ON scan_summaries
WHEN NOT EXISTS (SELECT 1 FROM scans s JOIN keywords k ON k.config_id = s.config_id
  WHERE s.id = NEW.scan_id AND k.id = NEW.keyword_id)
BEGIN
  SELECT RAISE(ABORT, 'summary_config_mismatch');
END;

CREATE TABLE operational_control (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  scans_paused INTEGER NOT NULL DEFAULT 1 CHECK (scans_paused IN (0, 1)),
  reason TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
INSERT INTO operational_control VALUES (1, 1, 'Not activated', 0);

CREATE TABLE audit_events (
  id TEXT PRIMARY KEY,
  event_type TEXT NOT NULL,
  subject_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  details_json TEXT NOT NULL CHECK (json_valid(details_json))
);
CREATE INDEX audit_created ON audit_events(created_at);
CREATE INDEX audit_subject_type ON audit_events(subject_id, event_type, created_at);
