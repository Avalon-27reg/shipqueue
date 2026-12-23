-- ShipQueue Wave 1 Phase 1A: provider_health, WAITING_QUOTA / WAITING_SCOPE, multimodel & scope columns

CREATE TABLE provider_health (
  pool_id TEXT PRIMARY KEY,
  adapter TEXT NOT NULL,
  family TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('healthy', 'cooldown', 'exhausted', 'disabled')),
  cooldown_until TIMESTAMPTZ,
  remaining_5h_pct INTEGER,
  remaining_weekly_pct INTEGER,
  consecutive_failures INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  last_probe_at TIMESTAMPTZ,
  probe_requested_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

ALTER TABLE packages DROP CONSTRAINT IF EXISTS packages_status_check;
ALTER TABLE packages ADD CONSTRAINT packages_status_check CHECK (status IN (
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
  'CANCELLED',
  'WAITING_QUOTA',
  'WAITING_SCOPE'
));

ALTER TABLE runs DROP CONSTRAINT IF EXISTS runs_status_check;
ALTER TABLE runs ADD CONSTRAINT runs_status_check CHECK (status IN (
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
  'CANCELLED',
  'WAITING_QUOTA',
  'WAITING_SCOPE'
));

ALTER TABLE runs
  ADD COLUMN quota_origin_status TEXT,
  ADD COLUMN resume_at TIMESTAMPTZ,
  ADD COLUMN active_pool_id TEXT,
  ADD COLUMN active_model TEXT,
  ADD COLUMN executor_families_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN scope_files_json JSONB,
  ADD COLUMN tier TEXT NOT NULL DEFAULT 'standard' CHECK (tier IN ('standard', 'complex')),
  ADD COLUMN local_eligible BOOLEAN NOT NULL DEFAULT false;
