# ShipQueue Schema Roadmap

ShipQueue evolves its PostgreSQL schema incrementally so each wave contains zero dead columns or speculative tables.

## Wave 1 (`migrations/0001_initial_wave1.sql`)

Wave 1 establishes the core autonomous harness and owner-acceptance schema:

- `projects`: project registry, `active_staging_run_id` lock reference, and transactional `last_event_seq` counter (never stores local `repo_path`, shell commands, or secrets).
- `packages`, `package_dependencies`, `external_gates`: ordered DAG queue with explicit external text gates and destructive-change flags.
- `runners`, `admin_sessions`: hashed Bearer tokens and owner web session storage.
- `runs`, `run_phases`, `step_checkpoints`, `revision_drafts`: execution lifecycle, partial unique indexes enforcing one active run per package and one shipping run per project, crash recovery checkpoints, and persistent revision feedback drafts.
- `run_events`: strictly monotonic per-project event log sequenced via `SELECT ... FOR UPDATE` on `projects.last_event_seq`.
- `owner_decisions`: idempotent audit trail of owner approvals keyed by `idempotency_key`.

## Wave 2 (Future Migration)

Public and internal product portals (`/p/<slug>`) will be introduced in a dedicated migration:

- Portal access controls (`disabled`, `public`, `internal_sso`), draft vs published snapshots, idea categories, moderated ideas, votes, attachments, and deduplicated notifications.

## Wave 3 (Future Migration)

Spec-first priority boost and billing integrations will be added in a subsequent migration after legal and fiscal review:

- Per-project billing profiles, fixed fast-track boost orders, FIFO fast-track scheduling metadata, and idempotent payment webhook verification records.
