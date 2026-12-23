-- Phase 2: admin_sessions CSRF/revocation columns and run_artifacts table

TRUNCATE admin_sessions;

ALTER TABLE admin_sessions
  ADD COLUMN csrf_token_hash TEXT NOT NULL,
  ADD COLUMN revoked_at TIMESTAMPTZ,
  ADD COLUMN last_seen_at TIMESTAMPTZ;

CREATE INDEX IF NOT EXISTS admin_sessions_expires_at_idx
  ON admin_sessions (expires_at);

CREATE TABLE run_artifacts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  run_id UUID NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('screenshot_desktop', 'screenshot_mobile')),
  mime_type TEXT NOT NULL CHECK (mime_type = 'image/png'),
  size_bytes INTEGER NOT NULL CHECK (size_bytes > 0 AND size_bytes <= 5242880),
  content_bytes BYTEA NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX run_artifacts_run_id_idx
  ON run_artifacts (run_id, created_at DESC);
