# ShipQueue Adapter Contracts

ShipQueue integrates with external systems through two strictly separated adapter layers inside Contour B (`apps/runner`):

1. **AI Agent Adapters** — sandboxed CLI invocations managed through `provider_pools` and `ModelRouter`.
2. **Trusted Shell Adapters** — owner-authored, SHA-256-pinned scripts (`stage_cmd`, `migrate_cmd`, `ship_cmd`, `post_ship_cmd`) communicating over the `SHIPQUEUE_OUTPUT` file protocol.

Target repositories never define executable commands; `.shipqueue/WORKFLOW.md` is read purely as plain-text context for AI agents.

---

## 1. AI Agent Adapters & `provider_pools`

### 1.1 Built-in Agent Adapters

All agent adapters execute asynchronously inside `runInSandbox()` with an ephemeral `0700` `AGENT_HOME`, strict `SANDBOX_ENV_ALLOWLIST`, optional OS `sandbox_user`, and detached process-group cleanup (`-pgid`).

| Adapter | Capabilities | Read-only invocation | Write (`implement`) invocation | Output parser |
|---|---|---|---|---|
| `agy` | `audit`, `implement`, `review` | `agy --model <m> --mode plan --no-server --output-format json [--json-schema <s>] -p <prompt>` | `agy --model <m> --dangerously-skip-permissions --disable-slash-commands --no-server --output-format json [--json-schema <s>] -p <prompt>` | `parseAgyJsonOutput` |
| `opencode` | `audit`, `implement`, `review` | `opencode run --pure -m <m> --format json -- <prompt>` (+ optional `OPENCODE_CONFIG=<read_only_config_path>`) | `opencode run --pure -m <m> --auto --format json -- <prompt>` | `parseOpenCodeNdjson` |
| `opencode-deepseek` | `audit`, `review` (read-only alias) | Same as read-only `opencode` (default binary `opencode-deepseek`) | **Forbidden** (`AdapterCapabilityError` / rejected at config load) | `parseOpenCodeNdjson` |
| `codex` | `audit`, `implement`, `review` | `codex exec -m <m> -C <cwd> -s read-only --json -- <prompt>` | `codex exec -m <m> -C <cwd> -s workspace-write --json -- <prompt>` | `parseCodexNdjson` |
| `claude` | `audit`, `implement`, `review` | `claude -p --output-format json --permission-mode plan --model <m> -- <prompt>` | `claude -p --output-format json --model <m> -- <prompt>` | `parseClaudeJsonOutput` |

> **Important (`agy` CLI invariant):** `agy` strictly never combines `--mode plan` with `--disable-slash-commands`. Read-only calls pass `--mode plan`; write calls pass `--dangerously-skip-permissions --disable-slash-commands`.
>
> **Important (`codex` read-only sandbox prompt adaptation):** Unlike `agy`, `claude`, and `opencode` (which expose dedicated `Read`/`Glob`/`Grep` tools and forbid shell calls in read-only mode), `codex exec -s read-only` provides file inspection strictly through its kernel-enforced read-only command tool. When `sandboxMode === "read-only"`, `createCodexAdapter()` rewrites generic `Read/Glob/Grep`-only sandbox notes via `adaptCodexReadOnlyPrompt()` so Codex can run read-only file/search commands (`rg`, `cat`, `sed -n`, `find`, `ls`, `git show`, `git diff`) while writes, builds, tests, and network access remain forbidden.

### 1.2 `provider_pools` Configuration (`1 pool = 1 quota`)

Each entry in `provider_pools` represents one independent quota bucket with its own health state (`healthy`, `cooldown`, `exhausted`, `disabled`), concurrency semaphore (`PoolSemaphore`), and probe configuration.

| Field | Type | Default | Description |
|---|---|---|---|
| `id` | `string` | required | Unique pool identifier (stored in `provider_health.pool_id`). |
| `adapter` | `string` | required | Registered adapter name (`agy`, `opencode`, `codex`, `claude`, or read-only `opencode-deepseek`). |
| `family` | `string` | inferred | Optional model family override (`anthropic`, `openai`, `google`, `deepseek`, `alibaba`, `meta`, `mistral`). If omitted, derived from `models_by_tier.standard` via `resolveModelFamily()` (unwrapping wrapper names so `claude` and `agy(claude-...)` share `anthropic`). |
| `models_by_tier` | `object` | required | `{ standard: string, complex?: string, review?: string }`. `audit`/`review`/`premerge` use `review ?? standard`; `complex` implement uses `complex ?? standard`. |
| `usage_group` | `string` | — | **Required when `probe_kind: "agy_usage"`.** Exact group name in `agy usage --json` (for example `"Gemini Models"` or `"Claude and GPT models"`). |
| `binary` | `string` | adapter default | Optional path or binary name override (`$HOME` expanded). |
| `read_only_config_path` | `string` | — | Optional config file passed as `OPENCODE_CONFIG` during read-only `opencode` runs (`$HOME` expanded). |
| `env` | `Record<string, string>` | — | Static adapter config paths restricted to `ADAPTER_ENV_ALLOWLIST`: `CODEX_HOME`, `CLAUDE_CONFIG_DIR`, `OPENCODE_CONFIG_DIR`, `OPENCODE_CONFIG`, `AGY_TOKEN_FILE`, `XDG_CONFIG_HOME`. |
| `env_from_host` | `string[]` | — | Host environment variable names forwarded to the pool and automatically added to `SecretRedactor`. Strictly restricted to `HOST_SECRET_ENV_ALLOWLIST`: `LOCAL_LLM_API_KEY`, `DEEPSEEK_API_KEY`, `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `GEMINI_API_KEY`. |
| `max_concurrency` | `int >= 1` | `1` | Per-pool concurrent invocation cap enforced by `PoolSemaphore`. |
| `roles` | `string[]` | required | Non-empty subset of `["implement", "audit", "review", "premerge"]`. |
| `priority` | `int` | `50` | Lower number is preferred first (tie-broken lexicographically by `id`). |
| `reserve` | `boolean` | `priority >= 80` | Marks a cloud reserve pool excluded from the primary `implement` failover chain during Zarubin validation (`validateProviderPoolsZarubin`). Defaults to `priority >= 80` when omitted. |
| `local_fallback` | `boolean` | `false` | Marks a local/self-hosted model pool. For `implement`, eligible only on `standard` tier when `local_eligible=true` (never `complex`). When explicitly granted `audit`, `review`, or `premerge` in `roles`, serves strictly as a lowest-priority cross-family read-only fallback after all healthy cloud pools. |
| `probe_kind` | `enum` | `"none"` | `"agy_usage"` (runs `agy usage --json`, enforces `min(5h, weekly) >= min_quota_pct`), `"http_models"` (`GET probe_url` expecting HTTP `200` after cooldown), or `"none"` (recovers cooldown once `now >= cooldown_until`; `exhausted` never auto-recovers by timer). |
| `probe_url` | `URL` | — | **Required when `probe_kind: "http_models"`.** |
| `min_quota_pct` | `int 1..100` | `15` | Minimum remaining percentage across both `5h` and `weekly` buckets for `agy_usage` pools to remain/recover `healthy`. |

### 1.3 Routing & Zarubin Independence Rules

Configured under `routing`:

- `preferred_review_families` (`1..4`, default `2`): Number of distinct independent cloud model families run in parallel for `review` / `premerge`.
- `min_independent_review_families` (`1..4`, default `1`): Hard Zarubin minimum; if structurally unreachable given `executor_families`, the run blocks immediately (`NO_INDEPENDENT_REVIEWER`).
- `max_quota_wait_minutes` (default `480`): Upper bound for quota wait accounting.
- `escalation_after_failures` (default `2`): Consecutive Tier 2 (`standard`) failures before escalating to Tier 3 (`complex`). Escalation also triggers when diff exceeds `500` lines or touches sensitive paths (`auth`, `billing`, `migration`/`migrations`).

Static config validation (`validateProviderPoolsZarubin`) fails closed at daemon startup unless `provider_pools` spans at least two model families and leaves at least one independent cloud (`!local_fallback`) `review` and `premerge` family for every implement pool and for the primary implement failover chain.

> **Note (`AGY_TOKEN_FILE`):** When `AGY_TOKEN_FILE` is set in `env`, `runInSandbox()` does not expose the raw variable; instead, it symlinks the file into the ephemeral `$AGENT_HOME/.gemini/antigravity-cli/antigravity-oauth-token` so the CLI authenticates without exposing the host `$HOME`.

---

## 2. Trusted Shell Adapters (`stage_cmd`, `migrate_cmd`, `ship_cmd`, `post_ship_cmd`)

### 2.1 Security & Execution Invariants

Every script configured under `projects.<slug>.trusted_scripts` is executed via `runTrustedCommand()` with four fail-closed protections:

1. **Outside untrusted worktree:** `assertTrustedScriptOutsideWorktree()` resolves both the literal path and `fs.realpath()` and refuses execution if the script resides inside the agent's git worktree.
2. **SHA-256 pinning:** When `<script>_sha256` (64 lowercase/uppercase hex chars) is configured, the script file bytes are hashed and compared via `crypto.timingSafeEqual` immediately before spawn. Mismatches abort execution.
3. **Environment allowlist (`TRUSTED_COMMAND_ENV_ALLOWLIST`):** Only the following host environment variables are inherited (plus any `XDG_*` and `LC_*` prefixed variables):
   - `HOME`, `USER`, `LOGNAME`, `SSH_AUTH_SOCK`, `TMPDIR`, `DOCKER_HOST`, `PATH`, `LANG`, `TZ`, `TERM`, `NO_COLOR`, `NODE_ENV`, `PNPM_HOME`, `COREPACK_HOME`.
   - `SHIPQUEUE_*_TOKEN`, `TELEGRAM_BOT_TOKEN`, `DATABASE_URL`, and arbitrary process environment variables are strictly stripped.
4. **Async process-group execution:** Scripts are launched with `spawn(..., { detached: true })` (if not `+x`, invoked via `/bin/sh <script>`). Timeouts (`ship_timeout_sec` for `ship_cmd`, `30..14400` seconds, default `900`) or lease-loss `AbortSignal`s terminate the entire process group via `killProcessGroup(-pgid)`.

### 2.2 Positional Arguments & Input Environment Variables

All four commands receive two positional arguments:

- `$1`: Worktree path (`SHIPQUEUE_WORKTREE_PATH`)
- `$2`: Commit SHA (`SHIPQUEUE_HEAD_COMMIT_SHA`)

Common environment variables injected by ShipQueue:

| Variable | Passed to | Description |
|---|---|---|
| `SHIPQUEUE_OUTPUT` | All 4 commands | Absolute path to an ephemeral `0600` file (inside a `0700` temp directory) where the script writes `KEY=VALUE` outputs. |
| `SHIPQUEUE_WORKTREE_PATH` | All 4 commands | Absolute path of the isolated git worktree for this run. |
| `SHIPQUEUE_HEAD_COMMIT_SHA` | All 4 commands | Git commit SHA being staged, migrated, or shipped. |
| `SHIPQUEUE_RUN_ID` | All 4 commands | Run UUID in Contour A. |
| `SHIPQUEUE_PROJECT_SLUG` | All 4 commands | Project slug (for example `acme-app`). |
| `SHIPQUEUE_BASE_TRUNK_SHA` | `ship_cmd` | Trunk SHA recorded when the run started/rebased. |
| `SHIPQUEUE_BASE_REF` | `ship_cmd` | Configured trunk ref (for example `origin/main`). |
| `SHIPQUEUE_MIGRATIONS_APPLIED` | `ship_cmd` | Set to `"1"` if `migrate_cmd` already succeeded in this ship flow. |
| `SHIPQUEUE_API_URL` | `ship_cmd`, `post_ship_cmd` | Control plane base URL (when provided by the runner). |
| `SHIPQUEUE_MIGRATION_FILES` | `migrate_cmd` | Newline-separated list of safe transactional SQL migration paths. |
| `SHIPQUEUE_MIGRATION_NO_TX_FILES` | `migrate_cmd` | Newline-separated list of safe non-transactional SQL migration paths (see Section 2.5). |
| `SHIPQUEUE_ROLLBACK_TARGET` | `post_ship_cmd` | `ROLLBACK_TARGET` emitted by `ship_cmd` (if any). |
| `PENDING_SELF_UPDATE_SHA`, `PENDING_SELF_UPDATE_PREV_SHA`, `PENDING_SELF_UPDATE_DIR`, `SHIPQUEUE_PREV_BOOT_ID` | `post_ship_cmd` | Forwarded during self-update release verification and startup recovery. |

### 2.3 `SHIPQUEUE_OUTPUT` File Protocol

Scripts report structured results strictly by appending `KEY=VALUE` lines to `"$SHIPQUEUE_OUTPUT"`. Blank lines and `#` comment lines are ignored; keys must match `/^[A-Z0-9_]+$/i`.

> **Fail-closed rule:** ShipQueue **never** parses `stdout` for status markers. An exit code of `0` without the required `SHIPQUEUE_OUTPUT` keys is treated as failure (`BLOCKED` for staging, `DEPLOY_UNKNOWN` for migrate/ship).

| Key | Emitted by | Requirement & semantics |
|---|---|---|
| `STATUS` | `migrate_cmd`, `ship_cmd` | Must equal `ok` on exit `0`. For `ship_cmd`, emitting `STATUS=preflight_blocked` while `DEPLOY_START=0` (or unset) indicates a clean pre-deploy stop before touching production and transitions the run to `BLOCKED` (retryable directly back to `AWAITING_ACCEPTANCE`) instead of `DEPLOY_UNKNOWN`. Any other missing or non-`ok` value fails closed to `DEPLOY_UNKNOWN`. |
| `STAGE_VERIFIED_SHA` | `stage_cmd` | **Mandatory.** Must strictly equal `SHIPQUEUE_HEAD_COMMIT_SHA`; mismatch or absence transitions the run to `BLOCKED`. |
| `STAGE_URL` | `stage_cmd` | Optional staging URL (`http://` or `https://`). Falls back to project `stage_url_template`. |
| `SCREENSHOT_DESKTOP_PATH` | `stage_cmd` | Optional path to a desktop PNG screenshot (`<= 5 MiB`). If omitted, ShipQueue falls back to optional Playwright capture (`1440x900`). |
| `SCREENSHOT_MOBILE_PATH` | `stage_cmd` | Optional path to a mobile PNG screenshot (`<= 5 MiB`). If omitted, ShipQueue falls back to optional Playwright capture (`390x844`). |
| `DEPLOY_START` | `migrate_cmd`, `ship_cmd` | Write `DEPLOY_START=1` (any truthy value other than `0`/`false`/`no`) immediately before the first irreversible production mutation. Recorded on `DEPLOY_UNKNOWN` events so operators know whether production may have been touched. |
| `ROLLBACK_TARGET` | `ship_cmd` | Previous production commit SHA (7–40 hex chars) eligible as rollback target. |
| `MIN_COMPATIBLE_ROLLBACK_SHA` | `ship_cmd` | Oldest commit SHA (7–40 hex chars) compatible with the current schema/runtime. Rollback is offered only when `has_contract_migration=false` and `git merge-base --is-ancestor <min> <target>` succeeds. |
| `PENDING_SELF_UPDATE_SHA` | `ship_cmd` | Target git SHA for a ShipQueue self-update release. Must be paired with `PENDING_SELF_UPDATE_PREV_SHA` and `PENDING_SELF_UPDATE_DIR`. |
| `PENDING_SELF_UPDATE_PREV_SHA` | `ship_cmd` | Previous git SHA to restore if self-update verification fails. |
| `PENDING_SELF_UPDATE_DIR` | `ship_cmd` | Release directory path prepared for atomic symlink switching in `post_ship_cmd`. |
| `REASON` | `migrate_cmd`, `ship_cmd` | Short diagnostic reason. Must be `ship_lock_busy` alongside exit code `4`. |

### 2.4 Exit Code Semantics

| Exit Code | `stage_cmd` | `migrate_cmd` | `ship_cmd` | `post_ship_cmd` |
|---|---|---|---|---|
| `0` | Success **if** `STAGE_VERIFIED_SHA == headCommitSha`; otherwise `BLOCKED`. | Success **if** `STATUS=ok`; otherwise `DEPLOY_UNKNOWN`. | Success **if** `STATUS=ok` -> atomic `SHIPPED` + release staging lock; otherwise `DEPLOY_UNKNOWN`. | Success (no warning). |
| `3` | Pre-flight / verification failure -> `BLOCKED`. | Explicit failure -> `DEPLOY_UNKNOWN` (never auto-retried). | If `STATUS=preflight_blocked` and `DEPLOY_START=0`/unset -> `BLOCKED` (safe to retry back to `AWAITING_ACCEPTANCE`). Otherwise `DEPLOY_UNKNOWN` (never auto-retried; check `DEPLOY_START` and `REASON`). | Logged as `ship.post_ship.warning` (`SHIPPED` is never rolled back). |
| `4` | Treated as error -> `BLOCKED`. | Treated as error -> `DEPLOY_UNKNOWN`. | **If `REASON=ship_lock_busy`**: transitions to `SHIP_LOCK_BUSY` (safe to retry later). Otherwise `DEPLOY_UNKNOWN`. | Logged as `ship.post_ship.warning`. |
| `5` | Treated as error -> `BLOCKED`. | Treated as error -> `DEPLOY_UNKNOWN`. | Signals `migration_required` -> transitions to `AWAITING_OWNER_MIGRATION`. | Logged as `ship.post_ship.warning`. |
| Other non-zero / timeout / signal | `BLOCKED`. | `DEPLOY_UNKNOWN` (never auto-retried). | `DEPLOY_UNKNOWN` (never auto-retried). | Logged as `ship.post_ship.warning` (`SHIPPED` stays committed and staging lock stays released). |

### 2.5 SQL Migrations: `SHIPQUEUE_MIGRATION_FILES` vs `SHIPQUEUE_MIGRATION_NO_TX_FILES`

Before running `migrate_cmd` or `ship_cmd`, `analyzePendingMigrations()` inspects `git diff --name-status --no-renames <base_ref>...HEAD` for SQL files matching `migrations/**/*.sql` and validates them through `@shipqueue/contracts`'s fail-closed `classifySqlMigrations()`:

- Only **newly added (`A`)** SQL files can enter the safe expand flow. Modifying (`M`), deleting (`D`), or renaming (`R`) an existing migration file is rejected fail-closed as a contract migration (`has_contract_migration=true`, `destructive_gate=true`, run transitions to `BLOCKED`).
- Every statement in each new file must match one of the five additive DDL rules:
  1. `CREATE TABLE IF NOT EXISTS ... (...)` (no `AS SELECT` trailing clauses)
  2. `ALTER TABLE ... ADD [COLUMN] [IF NOT EXISTS] <col> <type> [NULL]` (single action; no `NOT NULL`, `DEFAULT`, `UNIQUE`, `PRIMARY KEY`, `FOREIGN KEY`, `CHECK`, `SERIAL`, etc.)
  3. `CREATE INDEX CONCURRENTLY ...`
  4. `ALTER TYPE ... ADD VALUE ...`
  5. `COMMENT ON ... IS ...`
- **`SHIPQUEUE_MIGRATION_FILES` (transactional):** Receives newline-separated paths of safe expand files containing rules 1, 2, 4, or 5. Your `migrate_cmd` should apply each file inside a transaction (`BEGIN ... COMMIT`).
- **`SHIPQUEUE_MIGRATION_NO_TX_FILES` (non-transactional):** Receives newline-separated paths of safe expand files containing **only** `CREATE INDEX CONCURRENTLY`. PostgreSQL forbids `CREATE INDEX CONCURRENTLY` inside a transaction block, so your `migrate_cmd` must run these files without an enclosing transaction (e.g., `psql -v ON_ERROR_STOP=1 -f <file>` without `--single-transaction`).
- Mixing `CREATE INDEX CONCURRENTLY` with other DDL statements in the same SQL file is rejected fail-closed (`MIXED_CONCURRENTLY_MIGRATION`).

### 2.6 Minimal `ship_cmd` Example

```sh
#!/bin/sh
set -eu

WORKTREE="$1"
HEAD_SHA="$2"

# Acquire your deployment lock; exit 4 + REASON=ship_lock_busy if held
if ! mkdir /tmp/acme-prod-deploy.lock 2>/dev/null; then
  printf 'REASON=ship_lock_busy\n' >> "$SHIPQUEUE_OUTPUT"
  exit 4
fi
trap 'rmdir /tmp/acme-prod-deploy.lock' EXIT

PREV_SHA="$(git -C /opt/acme-prod rev-parse HEAD)"
printf 'ROLLBACK_TARGET=%s\n' "$PREV_SHA" >> "$SHIPQUEUE_OUTPUT"
printf 'MIN_COMPATIBLE_ROLLBACK_SHA=%s\n' "$PREV_SHA" >> "$SHIPQUEUE_OUTPUT"

# Mark point of no return before mutating production
printf 'DEPLOY_START=1\n' >> "$SHIPQUEUE_OUTPUT"

# ... perform fast-forward / build / restart / healthcheck ...

printf 'STATUS=ok\n' >> "$SHIPQUEUE_OUTPUT"
```
