-- Phase 3: Self-Improve system_incidents, self_improve_daily_quota, system_state,
-- packages.inline_plan_md, and runners version/reconcile metadata

CREATE TABLE system_incidents (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  signature TEXT NOT NULL UNIQUE,
  category TEXT NOT NULL CHECK (
    category IN (
      'adapter_parse',
      'quota_pattern',
      'git_worktree',
      'runner_crash',
      'circuit_breaker',
      'deploy_contract',
      'other'
    )
  ),
  status TEXT NOT NULL CHECK (
    status IN (
      'open',
      'fix_in_progress',
      'ready_for_approval',
      'applied',
      'rolled_back',
      'ignored'
    )
  ),
  occurrences INTEGER NOT NULL DEFAULT 1,
  first_seen_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_seen_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  sample_run_id UUID REFERENCES runs(id) ON DELETE SET NULL,
  redacted_context_json JSONB,
  fix_package_id UUID REFERENCES packages(id) ON DELETE SET NULL,
  fix_run_id UUID REFERENCES runs(id) ON DELETE SET NULL,
  cooldown_until TIMESTAMPTZ,
  resolution_note TEXT
);

CREATE UNIQUE INDEX system_incidents_fix_package_uniq
  ON system_incidents (fix_package_id)
  WHERE fix_package_id IS NOT NULL;

CREATE INDEX system_incidents_last_seen_idx
  ON system_incidents (last_seen_at DESC);

CREATE TABLE self_improve_daily_quota (
  day_utc DATE PRIMARY KEY,
  count INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE system_state (
  key TEXT PRIMARY KEY,
  value_json JSONB NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

ALTER TABLE packages
  ADD COLUMN inline_plan_md TEXT;

ALTER TABLE runners
  ADD COLUMN git_sha TEXT,
  ADD COLUMN boot_id TEXT,
  ADD COLUMN last_reconcile_ok_at TIMESTAMPTZ;
