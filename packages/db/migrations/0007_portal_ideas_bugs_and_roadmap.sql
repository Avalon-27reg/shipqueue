-- Wave 2 Phase 1: Portal ideas, bugs, voting, roadmap visibility, and notifications
-- Strictly additive expand-only transactional DDL.

ALTER TABLE projects
  ADD COLUMN IF NOT EXISTS queue_mode TEXT NOT NULL DEFAULT 'runner'
    CONSTRAINT projects_queue_mode_check CHECK (queue_mode IN ('runner', 'manual')),
  ADD COLUMN IF NOT EXISTS portal_access_mode TEXT NOT NULL DEFAULT 'disabled'
    CONSTRAINT projects_portal_access_mode_check CHECK (portal_access_mode IN ('disabled', 'public', 'team_bridge')),
  ADD COLUMN IF NOT EXISTS portal_team_code_hash TEXT,
  ADD COLUMN IF NOT EXISTS portal_auto_publish_cards BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS portal_tagline TEXT;

ALTER TABLE packages
  ADD COLUMN IF NOT EXISTS draft_public_title TEXT,
  ADD COLUMN IF NOT EXISTS draft_public_summary TEXT,
  ADD COLUMN IF NOT EXISTS published_public_title TEXT,
  ADD COLUMN IF NOT EXISTS published_public_summary TEXT,
  ADD COLUMN IF NOT EXISTS published_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS shipped_at TIMESTAMPTZ;

CREATE TABLE IF NOT EXISTS portal_item_counters (
  project_id UUID PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
  last_no INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS project_portal_secrets (
  project_id UUID PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
  bridge_secret TEXT NOT NULL,
  rotated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS portal_consumed_tickets (
  jti_hash TEXT PRIMARY KEY,
  expires_at TIMESTAMPTZ NOT NULL
);

CREATE INDEX IF NOT EXISTS portal_consumed_tickets_expires_at_idx
  ON portal_consumed_tickets (expires_at);

CREATE TABLE IF NOT EXISTS portal_rate_buckets (
  bucket_key TEXT PRIMARY KEY,
  hits INTEGER NOT NULL DEFAULT 0,
  bytes_total BIGINT NOT NULL DEFAULT 0,
  expires_at TIMESTAMPTZ NOT NULL
);

CREATE INDEX IF NOT EXISTS portal_rate_buckets_expires_at_idx
  ON portal_rate_buckets (expires_at);

CREATE TABLE IF NOT EXISTS portal_items (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  public_number INTEGER NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('idea', 'bug')),
  title TEXT NOT NULL CHECK (char_length(title) <= 160),
  body TEXT NOT NULL CHECK (char_length(body) <= 4000),
  source_screen TEXT,
  source_version TEXT,
  severity TEXT CHECK (severity IS NULL OR severity IN ('blocker', 'normal', 'minor')),
  visibility TEXT NOT NULL CHECK (visibility IN ('public', 'owner_only')),
  moderation_status TEXT NOT NULL CHECK (
    moderation_status IN (
      'pending_triage',
      'approved_public',
      'owner_only_accepted',
      'linked_to_queue',
      'shipped',
      'duplicate',
      'declined'
    )
  ),
  decision_note TEXT,
  duplicate_of_item_id UUID REFERENCES portal_items(id) ON DELETE SET NULL,
  linked_package_id UUID REFERENCES packages(id) ON DELETE SET NULL,
  author_voter_hash TEXT NOT NULL,
  author_display_label TEXT,
  votes_count INTEGER NOT NULL DEFAULT 1,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (project_id, public_number),
  CHECK (duplicate_of_item_id IS NULL OR duplicate_of_item_id <> id),
  CHECK (
    moderation_status <> 'declined'
    OR char_length(btrim(coalesce(decision_note, ''))) >= 10
  )
);

CREATE INDEX IF NOT EXISTS portal_items_project_kind_status_votes_idx
  ON portal_items (project_id, kind, moderation_status, votes_count DESC, id DESC);

CREATE INDEX IF NOT EXISTS portal_items_project_kind_status_created_idx
  ON portal_items (project_id, kind, moderation_status, created_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS portal_items_project_author_created_idx
  ON portal_items (project_id, author_voter_hash, created_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS portal_items_linked_package_idx
  ON portal_items (linked_package_id)
  WHERE linked_package_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS portal_items_duplicate_of_idx
  ON portal_items (duplicate_of_item_id)
  WHERE duplicate_of_item_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS portal_votes (
  item_id UUID NOT NULL REFERENCES portal_items(id) ON DELETE CASCADE,
  voter_hash TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (item_id, voter_hash)
);

CREATE TABLE IF NOT EXISTS portal_attachments (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  item_id UUID NOT NULL REFERENCES portal_items(id) ON DELETE CASCADE,
  mime_type TEXT NOT NULL CHECK (mime_type IN ('image/png', 'image/jpeg', 'image/webp')),
  size_bytes INTEGER NOT NULL CHECK (size_bytes > 0 AND size_bytes <= 3145728),
  sha256 TEXT NOT NULL,
  content_bytes BYTEA NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS portal_attachments_item_id_idx
  ON portal_attachments (item_id);

CREATE TABLE IF NOT EXISTS portal_subscriptions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  voter_hash TEXT NOT NULL UNIQUE,
  telegram_link_token_hash TEXT UNIQUE,
  telegram_link_token_expires_at TIMESTAMPTZ,
  telegram_chat_id TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  linked_at TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS portal_notifications (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  item_id UUID REFERENCES portal_items(id) ON DELETE CASCADE,
  target_kind TEXT NOT NULL CHECK (target_kind IN ('owner_telegram', 'subscriber_telegram')),
  target_ref TEXT NOT NULL,
  event_kind TEXT NOT NULL,
  message_text TEXT NOT NULL,
  dedup_key TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'sending', 'sent', 'failed')),
  attempts INTEGER NOT NULL DEFAULT 0,
  lease_expires_at TIMESTAMPTZ,
  last_error TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  sent_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS portal_notifications_dispatch_idx
  ON portal_notifications (status, lease_expires_at, created_at ASC);
