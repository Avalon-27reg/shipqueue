-- ShipQueue Wave 1 initial schema (zero dead columns)

CREATE TABLE projects (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  slug TEXT UNIQUE NOT NULL,
  name TEXT NOT NULL,
  stage_url_template TEXT,
  active_staging_run_id UUID,
  last_event_seq BIGINT NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE packages (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  key TEXT NOT NULL,
  title TEXT NOT NULL,
  plan_path TEXT NOT NULL,
  audit_path TEXT,
  status TEXT NOT NULL DEFAULT 'DRAFT' CHECK (status IN (
    'DRAFT',
    'QUEUED',
    'AUDITING',
    'AWAITING_OWNER_INPUT',
    'EXECUTING',
    'VERIFYING',
    'PREMERGE',
    'READY_FOR_STAGING',
    'STAGING',
    'AWAITING_ACCEPTANCE',
    'REVISION_QUEUED',
    'AWAITING_OWNER_MIGRATION',
    'SHIPPING',
    'SHIPPED',
    'PAUSED',
    'PAUSED_BUDGET',
    'PAUSED_RECOVERY',
    'CONFLICT_BLOCKED',
    'NEEDS_RESCOPE',
    'SHIP_LOCK_BUSY',
    'DEPLOY_UNKNOWN',
    'BLOCKED',
    'FAILED',
    'CANCELLED'
  )),
  priority_score INTEGER NOT NULL DEFAULT 0,
  destructive_gate BOOLEAN NOT NULL DEFAULT false,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (project_id, key)
);

CREATE INDEX packages_project_status_priority_idx
  ON packages (project_id, status, priority_score DESC);

CREATE TABLE package_dependencies (
  package_id UUID NOT NULL REFERENCES packages(id) ON DELETE CASCADE,
  depends_on_package_id UUID NOT NULL REFERENCES packages(id) ON DELETE CASCADE,
  PRIMARY KEY (package_id, depends_on_package_id),
  CHECK (package_id <> depends_on_package_id)
);

CREATE INDEX package_dependencies_depends_on_idx
  ON package_dependencies (depends_on_package_id);

CREATE TABLE external_gates (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  package_id UUID NOT NULL REFERENCES packages(id) ON DELETE CASCADE,
  label TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'satisfied')),
  satisfied_by TEXT,
  satisfied_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE runners (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name TEXT UNIQUE NOT NULL,
  token_hash TEXT UNIQUE NOT NULL,
  last_seen_at TIMESTAMPTZ,
  revoked_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE admin_sessions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  token_hash TEXT UNIQUE NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE runs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  package_id UUID NOT NULL REFERENCES packages(id) ON DELETE CASCADE,
  project_id UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  status TEXT NOT NULL CHECK (status IN (
    'DRAFT',
    'QUEUED',
    'AUDITING',
    'AWAITING_OWNER_INPUT',
    'EXECUTING',
    'VERIFYING',
    'PREMERGE',
    'READY_FOR_STAGING',
    'STAGING',
    'AWAITING_ACCEPTANCE',
    'REVISION_QUEUED',
    'AWAITING_OWNER_MIGRATION',
    'SHIPPING',
    'SHIPPED',
    'PAUSED',
    'PAUSED_BUDGET',
    'PAUSED_RECOVERY',
    'CONFLICT_BLOCKED',
    'NEEDS_RESCOPE',
    'SHIP_LOCK_BUSY',
    'DEPLOY_UNKNOWN',
    'BLOCKED',
    'FAILED',
    'CANCELLED'
  )),
  attempt_no INTEGER NOT NULL DEFAULT 1,
  revision_no INTEGER NOT NULL DEFAULT 0,
  runner_id UUID REFERENCES runners(id) ON DELETE SET NULL,
  lease_expires_at TIMESTAMPTZ,
  active_pgid INTEGER,
  base_trunk_sha TEXT,
  head_commit_sha TEXT,
  stage_verified_sha TEXT,
  plan_sha256 TEXT,
  stage_url TEXT,
  rollback_target_sha TEXT,
  min_compatible_rollback_sha TEXT,
  has_contract_migration BOOLEAN NOT NULL DEFAULT false,
  premerge_verdict_json JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX runs_one_active_per_package_uniq
  ON runs (package_id)
  WHERE status NOT IN ('SHIPPED', 'FAILED', 'BLOCKED', 'PAUSED', 'CANCELLED', 'NEEDS_RESCOPE');

CREATE UNIQUE INDEX runs_one_shipping_per_project_uniq
  ON runs (project_id)
  WHERE status IN ('SHIPPING', 'AWAITING_OWNER_MIGRATION', 'DEPLOY_UNKNOWN', 'SHIP_LOCK_BUSY');

ALTER TABLE projects
  ADD CONSTRAINT projects_active_staging_run_id_fkey
  FOREIGN KEY (active_staging_run_id)
  REFERENCES runs(id)
  ON DELETE SET NULL
  DEFERRABLE INITIALLY DEFERRED;

CREATE TABLE run_phases (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  run_id UUID NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  phase_index INTEGER NOT NULL,
  title TEXT NOT NULL,
  status TEXT NOT NULL,
  executor_model TEXT,
  reviewer_model TEXT,
  commit_sha TEXT,
  duration_ms INTEGER,
  input_tokens INTEGER,
  output_tokens INTEGER,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (run_id, phase_index)
);

CREATE TABLE step_checkpoints (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  run_id UUID NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  step_key TEXT NOT NULL,
  commit_sha TEXT,
  payload_json JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (run_id, step_key)
);

CREATE TABLE revision_drafts (
  run_id UUID PRIMARY KEY REFERENCES runs(id) ON DELETE CASCADE,
  chat_id TEXT NOT NULL,
  items_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE run_events (
  id BIGSERIAL PRIMARY KEY,
  run_id UUID NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  project_id UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  seq BIGINT NOT NULL,
  event_type TEXT NOT NULL,
  level TEXT NOT NULL DEFAULT 'info',
  message TEXT NOT NULL,
  payload_json JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (project_id, seq)
);

CREATE INDEX run_events_run_seq_idx
  ON run_events (run_id, seq);

CREATE TABLE owner_decisions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  run_id UUID NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  decision_type TEXT NOT NULL,
  expected_commit_sha TEXT,
  idempotency_key TEXT UNIQUE NOT NULL,
  actor TEXT NOT NULL,
  source TEXT NOT NULL,
  comment TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
