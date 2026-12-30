# ShipQueue

Open-source (MIT), self-hosted autonomous multi-model development harness and delivery queue.

ShipQueue turns structured implementation plans into verified, owner-approved production releases while enforcing cross-family model review (Zarubin separation), deterministic pre-merge checks, isolated git worktrees, and strict separation between the web control plane and local execution privileges.

## Architecture

ShipQueue separates the web control plane (**Contour A**) from the local execution daemon (**Contour B**):

- `apps/web`: Next.js 15 + React 19 control plane, `/admin` owner dashboard, and state API (never stores local `repo_path`, shell commands, or runner secrets).
- `apps/runner`: Local Node.js/TypeScript daemon (`shipqueue` CLI) executing isolated git worktrees, multi-model routing, verification gates, staging deploys, and owner-approved production releases.
- `packages/db`: PostgreSQL 16 + Drizzle ORM schema, SQL migrations, and transactional lock/event operations.
- `packages/contracts`: Shared state machine, DAG validator, strict Zod schemas (`audit`, `premerge`, `import-packages`), fail-closed SQL DDL allowlist, Self-Improve path allowlist, and allowlist public DTO serializers.

## Quick Start

### 1. Install dependencies & start PostgreSQL

```bash
pnpm install
docker compose up -d postgres
pnpm db:migrate
```

### 2. Build the monorepo

```bash
pnpm build
```

### 3. Generate the `/admin` password hash

```bash
node apps/runner/dist/cli.js admin hash-password
# Or pass via stdin / env:
printf '%s' 'your-strong-password' | node apps/runner/dist/cli.js admin hash-password
```

Store the printed `scrypt$<salt>$<hash>` string in `SHIPQUEUE_ADMIN_PASSWORD_HASH` for `apps/web`, alongside `DATABASE_URL` and bearer tokens (`SHIPQUEUE_RUNNER_TOKEN`, `SHIPQUEUE_CLI_TOKEN`, and optional `SHIPQUEUE_BRIDGE_TOKEN`).

### 4. Start Contour A (`apps/web`) and Contour B (`apps/runner`)

```bash
# Start web control plane (or via docker compose up -d)
pnpm --filter @shipqueue/web start
curl -fsS http://127.0.0.1:3200/api/health

# Create trusted runner config outside any repository (0600 permissions required)
mkdir -p ~/.config/shipqueue && chmod 0700 ~/.config/shipqueue
cp shipqueue.config.example.yaml ~/.config/shipqueue/config.yaml
chmod 0600 ~/.config/shipqueue/config.yaml

# Start the local runner daemon
SHIPQUEUE_RUNNER_TOKEN="your-runner-token" \
  node apps/runner/dist/cli.js daemon --config ~/.config/shipqueue/config.yaml
```

### 5. Register a project and import packages

```bash
export SHIPQUEUE_API_URL="http://127.0.0.1:3200"
export SHIPQUEUE_CLI_TOKEN="your-cli-token"

# Register project metadata in Contour A (no local paths or commands)
node apps/runner/dist/cli.js project register \
  --slug acme-app \
  --name "Acme App" \
  --stage-url-template "https://stage.acme-app.example.com"

# Import an ordered package DAG (POST /api/cli/packages/import)
node apps/runner/dist/cli.js import-packages packages/contracts/fixtures/packages-sample.json

# Cancel a queued/draft package without an active run (unlinks any portal items)
node apps/runner/dist/cli.js package cancel --project acme-app --key p1-feature

# Mint a single-use bridge ticket for a closed team_bridge portal (--ttl: 10-300 seconds)
node apps/runner/dist/cli.js portal mint-ticket --project acme-app --uid user_42 --role Manager --ttl 300
```

Open `http://127.0.0.1:3200/admin` to monitor runs, provider quotas, staging screenshots, portal triage, and release approvals.

## Multi-Model Router & Parallel Execution

ShipQueue schedules work across named `provider_pools` (`1 pool = 1 quota`) with automatic tier escalation, quota-aware failover, parallel file-scope isolation, and strict cross-family review separation:

```mermaid
flowchart TD
    Q["QUEUED package"] --> Claim["Daemon claims up to max_concurrent_runs"]
    Claim --> Scope{"Audit scope overlaps active run?\n(excluding shared_merge_files)"}
    Scope -- "Yes" --> WS["WAITING_SCOPE\n(auto-resumes when conflict clears)"]
    Scope -- "No" --> Impl["ModelRouter.selectForRole(implement)"]

    subgraph Router["Multi-Model Router (provider_pools: 1 pool = 1 quota)"]
        Impl --> T2["Tier 2: standard\n(priority cloud pools or eligible local_fallback)"]
        T2 -->|"diff > 500 lines OR auth/billing/migrations\nOR >= escalation_after_failures"| T3["Tier 3: complex\n(cloud complex model only; no local_fallback)"]
        T2 --> PoolSem["PoolSemaphore\n(per-pool max_concurrency)"]
        T3 --> PoolSem
        PoolSem --> Exec["Execute & record executor_families"]
    end

    Exec -->|"429 / quota limit on all eligible pools"| WIP["git commit WIP checkpoint\n-> WAITING_QUOTA (quota_origin_status + resume_at)"]
    WIP -->|"QuotaManager probe recovers pool\n-> /api/runner/providers/wake-waiting-quota"| Claim

    Exec --> Verify["VERIFYING\nBuildSemaphore (max_concurrent_builds=1)"]
    Verify --> T4["Tier 4: PREMERGE & REVIEW\nIndependent cloud pools NOT in executor_families\n(min >= 1, preferred 2 distinct families)"]
    T4 --> FG["Deterministic scripts/floor-guard.mjs\n+ AND-merge of reviewer verdicts"]
    FG --> Stage["STAGING -> AWAITING_ACCEPTANCE"]
```

Key guarantees:
- **Strict Zarubin separation by model family**: `resolveModelFamily()` resolves the underlying provider family from the actual model ID (not the CLI wrapper name), records every `executor_families` entry that touched the branch, and selects independent cloud (`!local_fallback`) reviewers strictly outside `executor_families` (`min_independent_review_families >= 1`, `preferred_review_families: 2` in parallel).
- **WIP commit + `WAITING_QUOTA` auto-return**: If all eligible pools enter cooldown or exhaustion, the harness commits dirty worktree state (`wip(shipqueue): checkpoint before quota wait`), transitions to `WAITING_QUOTA` with `quota_origin_status` and `resume_at`, and automatically returns runs to their origin state once `QuotaManager` probes confirm pool recovery.
- **Parallel safety & automatic merge conflict resolution**: `max_concurrent_runs` (default `2`) runs independent packages concurrently while `WAITING_SCOPE` pauses overlapping file scopes, `shared_merge_files` + `shared_merge_regenerate_cmds` handle shared generated files cleanly on rebase, `auto_resolve_conflicts` (default `true`) automatically reconciles non-shared merge conflicts and migration sequence collisions against moved `base_ref` on a Tier 3 `complex` cloud executor (recording `executor_families`, enforcing verification gates, and auto-healing pre-existing `CONFLICT_BLOCKED` runs once per `(head_commit_sha, base_ref_sha)` pair), `BuildSemaphore` (`max_concurrent_builds`, default `1`) serializes heavy builds/verifications, and `PoolSemaphore` caps concurrent invocations per provider pool.

## Owner Web Dashboard (`/admin`)

The built-in `/admin` interface gives the project owner full operational visibility and control without exposing runner credentials:

![ShipQueue /admin owner acceptance checklist](./docs/assets/admin-acceptance.png)

![ShipQueue /admin project queue and infrastructure panels](./docs/assets/admin-board.png)

- **Owner-first action queue & interactive acceptance checklist**: Packages requiring owner review surface at the top with a plain-language summary (`human_summary`) and step-by-step verification items (`check_steps`) linking directly to staging screens; marking an issue turns the decision action into a structured revision request (`REVISION_QUEUED`).
- **Smart `auto_ship_safe` & track-level `auto_ship_patterns` policies**: Configurable live per project in `/admin` (`POST /api/admin/projects/auto-ship`, backed by `system_state`) or via `config.yaml` defaults (`auto_ship_packages`). Supports manual acceptance, internal-only `auto_ship_safe`, wildcard track masks (`auto_ship_patterns`), or project-wide `auto_ship_all` (with optional automatic expand SQL migration approval), while always enforcing independent cross-family PREMERGE, `floor_guard`, staging verification, `protected_paths`, and manual 2-step confirmation on `destructive_gate` or contract DDL.
- **Autonomous staging & production self-healing (`ShipSelfHealer`)**: Transient ship-lock and pre-deploy network/git obstacles automatically retry with bounded backoff (`ship_auto_retry`); deterministic staging, preflight, non-additive SQL (on non-destructive packages), and rolled-back transactional migration failures automatically enqueue redacted diagnostic feedback into `REVISION_QUEUED` for AI self-healing and full cross-family re-verification; post-deploy verification failures after `DEPLOY_START=1` execute `trusted_scripts.rollback_cmd` when rollback-compatible before queueing an AI fix.
- **Project queue & 7-column Kanban board**: Compact per-project package list with a toggleable 7-column Kanban view (Queue, Audit, In Progress, Verify / Premerge, Stage / Acceptance, Shipped, Attention / Paused) refreshed every 3 seconds with incremental event streaming.
- **Provider pools & quotas**: Real-time pool status (`healthy`, `cooldown`, `exhausted`, `disabled`), 5-hour and weekly remaining quota percentages, cooldown countdowns, manual probe trigger, and per-pool enable/disable toggles.
- **Run detail & 2-step `destructive_gate` confirmation**: Collapsible technical timeline (phase model, input/output tokens, duration, commit SHA, desktop & mobile staging PNG screenshots, 4-point PREMERGE evidence + `floor_guard` exit code) and server-issued cryptographic `confirm_nonce` tied to `head_commit_sha` for destructive or contract-migration releases.
- **Mobile owner controls (`/admin` & Telegram Bot)**:
  - **Human-guided `external_gates` & dependency-aware urgency**: `external_gates` accept both plain strings and structured objects (`{ label, description, default_decision, options }`). ShipQueue computes `waiting_on_keys` and `is_blocking_now` from the `package_dependencies` DAG so `/admin` and Telegram push cards surface only questions blocking the queue right now, while downstream questions stay calmly tucked away until upstream dependencies reach `SHIPPED` (viewable anytime via `/gates all` or the collapsed future section on `/admin`).
  - **1-click recommendations, option chips & editable gate decisions**: Closing a gate without custom text automatically applies its redacted `default_decision` into `resolution_note` (so `HarnessRunner` injects concrete guidance into `AUDITING`, `EXECUTING`, `REVIEW`, and `PREMERGE` prompts), owners can pick numbered options (`1`, `2`, `3`) in Telegram or 1-click option buttons on `/admin`, and already-satisfied gate decisions can be updated before execution.
  - **Durable global queue pause (`queue_paused`)**: Toggleable from the `/admin` header (`POST /api/admin/queue/pause`), CLI (`POST /api/cli/queue/pause`), or Telegram (`/pause [reason]` and `/resume`), halting new queue claims indefinitely without interrupting an already-running `SHIPPING` release.
  - **Telegram mobile commands**: `/status`, `/pending`, `/gates` (plus `/gates all`), `/pause`, `/resume`, `/cancel`, and `/help` (registered automatically via `setMyCommands`), plus targeted `AWAITING_OWNER_INPUT` replies and textual gate closures within Telegram's 64-byte callback limit.
- **Incidents tab**: Live view of the Self-Improve incident queue (`open`, `fix_in_progress`, `ready_for_approval`, `applied`, `rolled_back`, `ignored`) with linked auto-fix packages and one-click ignore controls.
- **Portal triage tab**: Create projects (`+ Project`), configure `queue_mode` (`runner` or `manual`), `portal_access_mode` (`disabled`, `public`, `team_bridge`), and `portal_auto_publish_cards`, issue or rotate one-time-visible `bridge_secret` keys, filter bug reports by severity (`blocker` / `normal` / `minor`), triage submissions (`approve_public`, `accept_private_bug`, `decline`, `mark_duplicate`, `link_to_package`, `promote_to_package`, `mark_item_shipped`), curate public roadmap cards, and monitor notification delivery and the `1 GiB` attachment storage budget.

## Product Portal (`/p/[slug]`) & Menu Integration

Every ShipQueue project — whether automated (`queue_mode = 'runner'`) or tracked manually (`queue_mode = 'manual'`) — can enable an editorial feedback portal and live delivery roadmap at `/p/<slug>`:

- **Live queue (`Now / Next / Done / Paused`)**: Publishes owner-approved roadmap titles/summaries with deterministic queue positions (`priority_score DESC, created_at ASC, key ASC`), confirmed `shipped_at` dates, and neutral dependency badges while hiding internal `auto-incident-*` packages, `plan_path` values, and unpublished drafts.
- **Ideas, voting & private bug reports**: Users submit ideas or bugs (with `blocker`/`normal`/`minor` severity and up to 3 structurally sanitized PNG/JPEG/WebP screenshots), upvote public ideas, and track their own submissions. Bugs default to `owner_only` visibility and `PiiGuard` prevents accidental submission of raw phone numbers, emails, SNILS, or passport numbers (with 1-click masking).
- **Verified "Shipped" notifications**: Users can link Telegram notifications via a 30-minute one-time `/start sub_<token>` command in the **My submissions** tab; the runner daemon dispatches deduplicated "Shipped" notifications only after a confirmed release (`SHIPPED` + verified self-update).
- **Drop-in menu integration**: Connect an **"Ideas & Bugs"** menu item from Next.js App Router, a static SPA, Python/Flask, or a Telegram bot using signed single-use `sq_ticket` tokens (`HMAC-SHA256`, `TTL <= 300s`). See [docs/portal-menu.md](./docs/portal-menu.md).

## Self-Improve Contour

ShipQueue includes an opt-in self-healing contour (`self_improve.enabled: false` and `self_improve.auto_apply: false` by default) for recurring harness parser or quota-pattern failures:

- Repeated redacted incidents (meeting `incident_threshold`, subject to an atomic UTC daily quota and 72-hour rollback cooldown) enqueue an `auto-incident-*` inline-plan package against the `shipqueue` project.
- **Fail-closed allowlist**: Self-Improve runs may modify only `apps/runner/src/adapters/json-extract.ts` and `apps/runner/src/engine/quota-patterns.ts`, and may add only new `*.test.ts` files directly in `apps/runner/src/adapters/__tests__/` or `apps/runner/src/engine/__tests__/`. Symlinks (`120000`), submodules (`160000`), or any out-of-allowlist path terminate immediately as `CANCELLED` (`SELF_IMPROVE_OUT_OF_ALLOWLIST`) with `approve_protected_paths` disabled.
- **Canary & durable symlink self-update**: Staging verifies changes in an ephemeral Docker canary; shipping persists `pending_self_update` atomically in `system_state`, coordinates `draining` mode, switches release symlinks via `post_ship_cmd`, verifies the new SHA/boot ID, and rolls back automatically on failure.

## Verification Commands

```bash
pnpm typecheck
pnpm lint
pnpm build
SHIPQUEUE_TEST_DATABASE_URL="postgres://shipqueue_test:shipqueue_test_pw@127.0.0.1:55434/shipqueue_test" pnpm test
node scripts/floor-guard.mjs
pnpm check:oss-hygiene --full-history
```

> Database integration tests fail closed unless `SHIPQUEUE_TEST_DATABASE_URL` points to an isolated PostgreSQL instance (never port `5434` or production `DATABASE_URL`). You can also run `pnpm test:isolated`.

## ShipSense Ecosystem

ShipQueue is the autonomous multi-model delivery harness and release queue in the open-source ShipSense product line:

| Product | Focus | Status |
|---|---|---|
| **[ShipSense](https://github.com/Avalon-27reg/shipsense)** | Zero-dependency guarded engineering toolkit (19 cross-agent skills, 66 field rules, and mechanical pre-merge guards) | Live (MIT) |
| **[ShipBench](https://github.com/Avalon-27reg/ship-bench)** | Two-tier TypeScript benchmark comparing local and cloud coding models with hidden tests, Playwright verification, and visual before/after scorecards | Live (MIT) |
| **[Founder-Mastery](https://github.com/Avalon-27reg/founder-mastery)** | Non-code founder advisory board (copywriting, GEO/AI search visibility, management, HR, service operations, financial analysis) and client handover dossier pack | Live (MIT) |
| **[ShipGraphic](https://github.com/Avalon-27reg/shipgraphic)** | Deterministic vector SVG, HTML, and PNG infographic generator driven from a compact text DSL | Live (MIT) |
| **[Local-Agent-Kit](https://github.com/Avalon-27reg/local-agent-kit)** | Infrastructure bridges for local vLLM/Qwen coding agents (multimodal image relay, header proxy, and mobile voice/thread Telegram remote) | Live (MIT) |

## Documentation

- [docs/portal-menu.md](./docs/portal-menu.md) — Canonical guide and 4 templates (Next.js App Router, static SPA, Python/Flask, Telegram bot) for wiring an "Ideas & Bugs" menu entry to `/p/[slug]`.
- [docs/adapters.md](./docs/adapters.md) — AI agent adapters (`agy`, `opencode`, `codex`, `claude`), `provider_pools`, and trusted shell adapter (`SHIPQUEUE_OUTPUT`) contracts.
- [docs/security.md](./docs/security.md) — Isolation boundaries, OS `sandbox_user`, `/admin` auth/CSRF/artifact hardening, Self-Improve controls, and `/p/[slug]` portal security.
- [docs/schema-roadmap.md](./docs/schema-roadmap.md) — Incremental PostgreSQL schema evolution across waves (including Wave 2 migration `0007`).
- [CONTRIBUTING.md](./CONTRIBUTING.md) — TDD workflow, isolated DB tests, floor-guard, OSS hygiene, and PR guidelines.
- [THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md) — Dependency license policy and third-party attributions.
- [shipqueue.config.example.yaml](./shipqueue.config.example.yaml) — Annotated trusted runner configuration template (keep real configs outside git with `0600` permissions).
- [examples/acme-app/.shipqueue/WORKFLOW.md](./examples/acme-app/.shipqueue/WORKFLOW.md) — Example declarative repository workflow context.

## License

MIT. See [LICENSE](./LICENSE).
