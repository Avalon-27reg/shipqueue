# ShipQueue Schema Roadmap

ShipQueue evolves its PostgreSQL schema incrementally so each wave contains zero dead columns or speculative tables.

## Wave 1 (`migrations/0001_initial_wave1.sql` – `0006b_kanban_outcome_summary.sql`)

Wave 1 establishes the core autonomous harness, multi-model routing, `/admin` dashboard, Self-Improve contour, and mobile owner controls:

- `projects`: project registry, `active_staging_run_id` lock reference, and transactional `last_event_seq` counter (never stores local `repo_path`, shell commands, or secrets).
- `packages`, `package_dependencies`, `external_gates`: ordered DAG queue with structured external gates (`description`, `default_decision`, `options_json`, `resolution_note`), destructive-change flags, inline plans (`inline_plan_md`), and plain-language `outcome_summary`.
- `runners`, `admin_sessions`, `run_artifacts`: hashed Bearer tokens, revocable CSRF-bound owner web sessions, and staging screenshot artifacts (`<= 5 MiB` PNG).
- `runs`, `run_phases`, `step_checkpoints`, `revision_drafts`, `provider_health`: execution lifecycle (26 states including `WAITING_QUOTA` and `WAITING_SCOPE`), per-pool quota/health tracking, partial unique indexes enforcing one active run per package and one shipping run per project, crash recovery checkpoints, and persistent revision feedback drafts.
- `system_incidents`, `self_improve_daily_quota`, `system_state`: redacted Self-Improve incident queue, atomic UTC daily quota, durable `pending_self_update` / `draining` / `queue_paused` / `auto_ship` state.
- `run_events`: strictly monotonic per-project event log sequenced via `SELECT ... FOR NO KEY UPDATE` on `projects.last_event_seq` (upgraded from `FOR UPDATE` in Wave 2 so concurrent child FK inserts never wait on runner transactions).
- `owner_decisions`: idempotent audit trail of owner approvals keyed by `idempotency_key`.

## Wave 2 (`migrations/0007_portal_ideas_bugs_and_roadmap.sql` — Implemented)

Wave 2 adds the public and closed-team product portal (`/p/[slug]`), owner triage, manual queue mode, and deduplicated subscriber notifications using strictly additive expand-only transactional DDL (zero `UPDATE`, `DELETE`, `DROP`, or `ALTER COLUMN` statements; passes `classifySqlMigrations` in `packages/contracts/src/ddl-allowlist.ts`):

- `projects` additions: `queue_mode` (`runner` | `manual`), `portal_access_mode` (`disabled` | `public` | `team_bridge`), `portal_team_code_hash`, `portal_auto_publish_cards`, `portal_tagline`.
- `packages` additions: `draft_public_title`, `draft_public_summary`, `published_public_title`, `published_public_summary`, `published_at`, `shipped_at`.
- `portal_item_counters`: isolated per-project `#1, #2...` sequence counter (`FOR UPDATE` on this table only, zero contention with runner locks on `projects`).
- `project_portal_secrets`: isolated per-project `bridge_secret` and `rotated_at` (excluded from public project DTOs).
- `portal_consumed_tickets`: single-use `sq_ticket` replay table (`jti_hash` PK, `expires_at` index).
- `portal_rate_buckets`: persistent sliding-window hit and upload-byte counters (`bucket_key` PK, `expires_at` index).
- `portal_items`, `portal_votes`, `portal_attachments`: moderated ideas and bugs (with DB constraints for title/body length, non-self duplicate links, `>= 10`-char decline notes, allowed MIME types `image/png|jpeg|webp`, and `<= 3 MiB` attachment size), deduplicated votes, and sanitized binary screenshots.
- `portal_subscriptions`, `portal_notifications`: one-time Telegram link tokens (30-min TTL, cleared on link) and a leased, `dedup_key`-deduplicated notification queue for owner alerts and subscriber "Shipped" updates.

## Wave 3 (Future Migration)

Spec-first priority boost and billing integrations will be added in a subsequent migration after legal and fiscal review:

- Per-project billing profiles, fixed fast-track boost orders, FIFO fast-track scheduling metadata, and idempotent payment webhook verification records.
