# ShipQueue Security Model and Isolation Boundaries

ShipQueue separates the web control plane (**Contour A**, `apps/web` + PostgreSQL) from the local execution daemon (**Contour B**, `apps/runner`). This document states honestly what is isolated by default on a single-user VPS and how to enable OS-user isolation (`sandbox_user`).

## 1. Defense Layers Enabled by Default

Even without a dedicated OS `sandbox_user`, Contour B enforces:

1. **Token privilege separation (Contour A):**
   - `SHIPQUEUE_RUNNER_TOKEN` can call only `/api/runner/*` endpoints (never `/api/cli/*`).
   - `SHIPQUEUE_BRIDGE_TOKEN` can call only `/api/cli/runs/decide` and `/api/cli/gates/satisfy` (rejected with `403` on project registration and package import).
   - `SHIPQUEUE_CLI_TOKEN` is the administrative token for `/api/cli/*`.
   - Owner-gated states (`AWAITING_ACCEPTANCE`, `AWAITING_OWNER_MIGRATION`, `BLOCKED`, `PAUSED*`, `DEPLOY_UNKNOWN`, etc.) cannot be exited via `/api/runner/transition` (`409 OWNER_DECISION_REQUIRED`).
2. **Environment allowlists (0 secret inheritance):**
   - Agent CLIs and `verify_cmds` run via `runInSandbox` with `SANDBOX_ENV_ALLOWLIST` and an ephemeral `0700` `AGENT_HOME`.
   - Trusted deploy/stage/migrate scripts run via `runTrustedCommand` with `TRUSTED_COMMAND_ENV_ALLOWLIST` (preserving `HOME`, `SSH_AUTH_SOCK`, `PATH`, etc. while stripping `SHIPQUEUE_*_TOKEN`, `TELEGRAM_BOT_TOKEN`, `DATABASE_URL`, and arbitrary process env).
   - `runGit` uses a strict `GIT_ENV_ALLOWLIST` and always passes `-c core.hooksPath=/dev/null -c core.fsmonitor=false` so malicious hooks inside untrusted worktrees cannot execute or read runner secrets.
3. **Trusted configuration & script pinning:**
   - Runner config (`~/.config/shipqueue/config.yaml`) must be outside target repositories with `0600` permissions (fail-closed).
   - Trusted scripts are verified against pinned SHA-256 hashes and refused if they resolve inside the untrusted worktree.
4. **Secret redaction:**
   - `SecretRedactor` masks PEM keys, URL credentials, Bearer/Auth headers, Telegram/GitHub/AI/AWS tokens, and `*_TOKEN` / `*_SECRET` assignments before persisting events, checkpoints, or sending Telegram cards.
5. **Deterministic premerge guard:**
   - During `PREMERGE`, the harness executes ShipQueue's own trusted `scripts/floor-guard.mjs` against `<base_ref>...HEAD` inside the sandbox and overwrites model-reported `floor_guard` fields. Any non-zero exit code blocks the run.

## 2. Honest Boundary Without `sandbox_user` (Single-User VPS)

When `runner.sandbox_user` is **not** configured in `config.yaml`:

- Agent CLIs and repository `verify_cmds` execute under the **same OS user** as the ShipQueue runner daemon.
- Environment variables (`CANARY_SECRET`, `SHIPQUEUE_*_TOKEN`, `DATABASE_URL`) and `$HOME` / `XDG_*` pointers are stripped/redirected to an ephemeral `AGENT_HOME`, which stops accidental leaks and standard tool config reads.
- **However, the OS kernel does not prevent an adversarial subprocess running as the same UID from reading files by absolute path** (for example `$HOME/.config/shipqueue/config.yaml` or SSH keys owned by that same UID).

If you run untrusted code or want hard filesystem isolation between agents and runner credentials/host files, enable `sandbox_user` below.

## 3. Enabling OS-User Isolation (`sandbox_user: shipqueue-agent`)

### Step 1: Create an unprivileged agent user

```bash
sudo useradd --system --create-home --home-dir /var/lib/shipqueue-agent --shell /bin/bash shipqueue-agent
sudo chmod 0700 /var/lib/shipqueue-agent
```

Keep the runner user's own config directory (`~/.config/shipqueue/`) at `0700` (files `0600`) so `shipqueue-agent` gets `EACCES` on any absolute path read.

### Step 2: Separate CLI credentials from runner credentials

Any agent CLI auth caches that `shipqueue-agent` needs (for example dedicated model API credentials or isolated CLI config dirs) must live in a directory readable only by `shipqueue-agent` and be passed via `runner.adapter_env`, never shared from the runner user's `$HOME`.

Ensure the worktree root allows traversal by `shipqueue-agent` while keeping failed/active worktrees isolated per run.

### Step 3: Configure `sudoers` (including `!use_pty`)

Create `/etc/sudoers.d/shipqueue-runner` using `visudo -f /etc/sudoers.d/shipqueue-runner` (replace `runner-user` with the OS user running the ShipQueue daemon):

```sudoers
# CRITICAL (pgid preservation): Disable PTY allocation for sudo.
# With Defaults use_pty, sudo allocates a new session/PTY and detaches the child
# into a different process group, breaking killProcessGroup(-pgid) on timeout or lease loss.
Defaults:runner-user !use_pty

runner-user ALL=(shipqueue-agent) NOPASSWD: /usr/bin/env, /usr/bin/kill, /usr/bin/mktemp, /usr/bin/chmod, /usr/bin/mkdir, /usr/bin/rm
```

### Step 4: Set `sandbox_user` in `~/.config/shipqueue/config.yaml`

```yaml
runner:
  sandbox_user: "shipqueue-agent"
```

### Step 5: Run the Canary Isolation Test

Verify that a process running as `shipqueue-agent` can read neither runner environment secrets nor `0600` files owned by the runner user:

```bash
CANARY_FILE="$HOME/.config/shipqueue/.canary-test"
printf 'CANARY_FILE_SECRET_VALUE\n' > "$CANARY_FILE"
chmod 0600 "$CANARY_FILE"

CANARY_SECRET="CANARY_ENV_SECRET_VALUE" sudo -n -u shipqueue-agent -- env -i PATH=/usr/bin:/bin -- /bin/sh -c '
  echo "env_canary=${CANARY_SECRET:-MISSING}"
  cat "'"$CANARY_FILE"'" 2>&1 || true
'

rm -f "$CANARY_FILE"
```

Expected output:
- `env_canary=MISSING`
- `cat: ...: Permission denied`

Also verify process-group cleanup works without PTY detaching by starting a background sleep subprocess via `sudo -n -u shipqueue-agent -- env -i ...` and confirming `killProcessGroup` terminates the full tree.

## 4. Owner Web Dashboard (`/admin`) Security

Contour A exposes an authenticated owner dashboard at `/admin` backed by `/api/admin/*`.

1. **Password hashing (`scrypt`):**
   - `SHIPQUEUE_ADMIN_PASSWORD_HASH` uses fixed `scrypt` parameters (`N=16384`, `r=8`, `p=1`, 16-byte random salt, 64-byte derived key) encoded as `scrypt$<salt_hex>$<hash_hex>`, generated via `shipqueue admin hash-password`.
   - Verification compares derived bytes strictly with `crypto.timingSafeEqual`. If `SHIPQUEUE_ADMIN_PASSWORD_HASH` is unset, login fails closed with `503 ADMIN_AUTH_NOT_CONFIGURED`.
2. **HttpOnly session cookies & database-backed revocation:**
   - Successful login generates a 256-bit random session token, persists only `sha256(sessionToken)` in `admin_sessions` (7-day TTL, revocable on logout), and sets `shipqueue_admin_session` with `Path=/; HttpOnly; SameSite=Lax; Max-Age=604800` plus `Secure` whenever `NODE_ENV=production` or `X-Forwarded-Proto: https` (overridable via `SHIPQUEUE_COOKIE_SECURE`).
3. **Session-bound `X-CSRF-Token`:**
   - Every session derives a CSRF token via `HMAC-SHA256(sessionToken, "shipqueue-admin-csrf-v1")`. The server persists only `sha256(csrfToken)` in `admin_sessions.csrf_token_hash` and validates the `X-CSRF-Token` header with `crypto.timingSafeEqual` on every mutating `/api/admin/*` request (`403 INVALID_CSRF` on mismatch).
4. **Proxy-safe login rate limiting & password length cap:**
   - `/api/admin/auth/login` caps `password` length at `1024` characters in the request schema before invoking `scryptSync` and enforces a sliding window of 5 failed attempts per 15 minutes per client IP (`429 RATE_LIMITED` + `Retry-After`) in a bounded in-memory store (max 2,000 entries).
   - `extractClientIp()` never trusts client-spoofable index `0` of `X-Forwarded-For` or unverified `X-Real-IP` headers passed through by default reverse proxies. When `SHIPQUEUE_CLIENT_IP_HEADER` is unset, it first selects the rightmost untrusted hop `parts[length - SHIPQUEUE_TRUSTED_PROXY_HOPS]` (default `1`) from `X-Forwarded-For`, falling back to `X-Real-IP` only when `X-Forwarded-For` is absent (or when the operator explicitly configures `SHIPQUEUE_CLIENT_IP_HEADER=x-real-ip`).
5. **Reverse-proxy path whitelist & indexing controls:**
   - When publishing `/admin` (and optional `/p/*` portals) behind a reverse proxy (Caddy, Nginx, etc.), whitelist only `/admin`, `/admin/*`, `/api/admin/*`, `/_next/*`, `/robots.txt`, optionally `/api/health`, and—when product portals are enabled—`/p/*` and `/api/portal/*`.
   - Return **`404`** at the reverse proxy for `/api/runner/*` and `/api/cli/*` on external interfaces so daemon and CLI endpoints remain reachable only on loopback or a private management network.
   - All `/api/admin/*` and `/api/portal/*` responses set `X-Robots-Tag: noindex, nofollow` and `Cache-Control: private, no-store`; `/robots.txt` disallows all crawling.
6. **PNG artifact streaming limit & magic-byte validation:**
   - Runner screenshot uploads (`POST /api/runner/runs/:id/artifacts`) enforce a strict streaming byte cap (`readBodyWithByteLimit`) rejecting payloads above `MAX_RUN_ARTIFACT_BYTES` (`5 MiB`, plus multipart/base64 framing) with `413 ARTIFACT_TOO_LARGE` before full buffering.
   - Uploads require an active runner lease and an allowed pre-acceptance run state, and validate the 8-byte PNG signature (`89 50 4E 47 0D 0A 1A 0A`, rejecting invalid files with `400 INVALID_ARTIFACT_MIME`).
   - `/api/admin/overview` returns artifact metadata only (never raw `contentBytes`). Authenticated `GET /api/admin/artifacts/:id` streams the image with `Content-Type: image/png`, `X-Content-Type-Options: nosniff`, `Cache-Control: private, no-store`, and `X-Robots-Tag: noindex, nofollow`.
7. **URL scheme & nonce hygiene:**
   - Project `stage_url_template` inputs and rendered staging links in `/admin` strictly allow only `http:` and `https:` URLs (blocking `javascript:`, `data:`, and other schemes).
   - Server-issued `destructive_ship_nonce` checkpoints (for 2-step `destructive_gate` confirmation) are filtered out of `/api/admin/overview` responses.

## 5. Self-Improve Security Contour

The optional Self-Improve contour (`self_improve.enabled: false`, `self_improve.auto_apply: false` by default) is constrained by multiple fail-closed layers so an automated fix can never modify security-critical harness code or escalate privileges:

1. **Anti-recursion, daily quota & cooldown:**
   - Incidents originating from any `auto-incident-*` package or run are rejected (`400 SELF_IMPROVE_RECURSION_FORBIDDEN`).
   - Enqueueing a fix reserves an atomic slot in `self_improve_daily_quota` (UTC day) and enforces a 72-hour cooldown after any rolled-back fix.
2. **Fail-closed `SELF_IMPROVE_ALLOWED_PATHS` (`checkSelfImproveAllowlist`):**
   - Diff inspection runs against `<base_ref>...HEAD` plus the working tree and rejects empty diffs (`EMPTY_DIFF`).
   - Only two existing files may be modified (`M` or `A`; deletion or rename forbidden):
     - `apps/runner/src/adapters/json-extract.ts`
     - `apps/runner/src/engine/quota-patterns.ts`
   - Only **new** (`A`) `*.test.ts` files placed directly inside `apps/runner/src/adapters/__tests__/` or `apps/runner/src/engine/__tests__/` may be added (no subdirectories, no path traversal, and modifying/deleting existing tests or golden test fixtures is forbidden).
   - **Symlinks (`120000`) and submodules/gitlinks (`160000`) are strictly forbidden**, as is any git mode outside regular files (`100644`, `100755`).
   - Any violation transitions the run immediately to terminal **`CANCELLED`** with reason `SELF_IMPROVE_OUT_OF_ALLOWLIST`.
   - `approve_protected_paths` is strictly forbidden (`400 SELF_IMPROVE_APPROVE_PROTECTED_FORBIDDEN`) for `shipqueue` / `auto-incident-*` packages on both the API and `/admin` UI — the allowlist cannot be overridden at runtime.
3. **Ephemeral Docker canary verification:**
   - Self-Improve staging runs build and verify the candidate release inside an isolated ephemeral Docker canary environment before entering `AWAITING_ACCEPTANCE`, leaving the live control plane and runner untouched until explicit approval.
4. **Durable self-update, `is-ancestor` check & symlink rollback:**
   - Rollback eligibility is verified via `git merge-base --is-ancestor <min_compatible_rollback_sha> <rollback_target_sha>` (fail-closed when SHAs are missing or `has_contract_migration=true`).
   - Before switching the active release, `draining` mode (bounded by `draining_timeout_min`) pauses new claims while active runs finish.
   - During `completeShip`, `pending_self_update` (`run_id`, `prev_sha`, `new_sha`, `release_dir`, `prev_boot_id`) is persisted atomically in `system_state`.
   - `post_ship_cmd` performs an atomic symlink switch to the new release directory, restarts/verifies the new SHA and boot ID, and automatically flips the symlink back to `prev_sha` if verification fails — reporting `verified` or `rolled_back` to `POST /api/runner/self-update/report` (which atomically clears `pending_self_update` and disables `draining`). If the runner restarts mid-switch while `pending_self_update.new_sha !== running_git_sha`, `reconcileOnStart()` automatically resumes `post_ship_cmd` to finish verification or rollback.

## 6. Product Portal (`/p/[slug]`) Security & Privacy

Wave 2 adds public (`public`) and closed-team (`team_bridge`) portals at `/p/[slug]` with defense-in-depth isolation between untrusted end-user submissions, project secrets, attachment storage, and the AI/runner control planes:

1. **Secret separation (`project_portal_secrets` vs `portal_identity_secret`):**
   - Each project's `bridge_secret` is stored exclusively in the restricted `project_portal_secrets` table (never joined into `PublicProjectDto` or `/api/admin/overview` responses) and revealed only once upon creation or rotation.
   - Stable author/voter identities (`voter_hash = HMAC-SHA256(portal_identity_secret, "<slug>:uid:<actor_uid>")`) and session cookie signatures (`portal_cookie_secret`) use dedicated server-side secrets stored in `system_state` (or `SHIPQUEUE_PORTAL_IDENTITY_SECRET` / `SHIPQUEUE_PORTAL_COOKIE_SECRET`) and registered in `SecretRedactor`. Because `portal_identity_secret` is decoupled from `bridge_secret`, rotating a project's `bridge_secret` invalidates old ticket issuers while preserving authors' access to their private bugs, votes, and Telegram subscriptions.
   - `GET /api/portal/<slug>/bridge` verifies `HMAC-SHA256` tickets (`TTL <= 300s`), atomically burns `sha256(jti)` in `portal_consumed_tickets` (`401 TICKET_REPLAYED` on reuse), mints a 2-hour `HttpOnly; Secure; SameSite=Lax; Path=/` cookie (`sq_team_<slug>`), and issues a `303 See Other` redirect (`Referrer-Policy: no-referrer`, `Cache-Control: private, no-store`) to `/p/<slug>` without `sq_ticket` in the URL.
   - Mutating `/api/portal/*` routes enforce same-origin `Origin` checks and require the custom header `X-Requested-With: ShipQueuePortal`.
2. **Privacy by design (`PiiGuard`) & AI contour boundary:**
   - The schema contains zero columns for names, email addresses, or phone numbers.
   - `PiiGuard` (`detectPersonalData` / `maskPersonalData`) rejects submissions containing raw phone numbers, emails, SNILS, or passport numbers (`400 PII_DETECTED`) while allowing technical strings such as stack traces (`app.ts:1234:56`), UUIDs, Unix timestamps, and Git SHAs.
   - Bug reports are always created with `visibility = 'owner_only'`. Screenshot downloads (`GET /api/portal/<slug>/attachments/:id`) require either an authenticated `/admin` session or the specific item's author (`voter_hash === item.author_voter_hash`), and are served with `X-Content-Type-Options: nosniff`, `Cache-Control: private, no-store`, and `X-Robots-Tag: noindex, nofollow`.
   - Untrusted portal text is never forwarded automatically to cloud AI models. Promoting an item via `promote_to_package` requires explicit owner confirmation in `/admin`, secret/PII redaction, and phase validation (`parseOpenPhases >= 1` on `queue_mode = 'runner'` projects).
3. **Pure structural allowlist image sanitization (PNG / JPEG / WebP, zero native deps):**
   - Portal uploads enforce a streaming `10 MiB` multipart cap (`readBodyWithByteLimit` before `formData()`), at most 3 images per submission (`<= 3 MiB` each), and a bounded in-process upload concurrency semaphore.
   - `sanitizeImageBuffer` (`packages/contracts/src/image-sanitize.ts`) parses and reconstructs supported formats in memory without `sharp` or native bindings:
     - **PNG:** strict chunk allowlist (`IHDR`, `PLTE`, `IDAT`, `IEND`, `tRNS`, `gAMA`, `cHRM`, `sRGB`, `sBIT`, `bKGD`, `pHYs`), CRC-32 verification, dimension cap (`<= 16384`), and truncation at the first `IEND` (stripping EXIF/text/ICC chunks and appended polyglot tails).
     - **JPEG:** preserves frame/quantization/Huffman/scan segments (including multi-scan progressive `SOS`), keeps only base 16-byte `APP0` JFIF (without thumbnails) and 12-byte `APP14` Adobe, strips `APP1` (EXIF/GPS/XMP), `APP2` (ICC), `COM`, and truncates after the first `EOI` (`FF D9`).
     - **WebP (RFC 9649):** allowlists `VP8 `, `VP8L`, `VP8X`, `ALPH`, `ANIM`, `ANMF` (recursively filtering `ANMF` sub-chunks), strips `EXIF`, `XMP `, and `ICCP`, clears the `0x20 | 0x08 | 0x04` flags in `VP8X`, and recalculates the `uint32LE` RIFF size.
     - SVG, HTML, GIF, oversized dimensions, and malformed/polyglot payloads are rejected (`415 UNSUPPORTED_IMAGE_FORMAT` / `400 CORRUPT_IMAGE`).
4. **Persistent rate limits & atomic `1 GiB` attachment storage budget:**
   - `portal_rate_buckets` enforces persistent PostgreSQL rate limits (`<= 5`/hour and `<= 15`/day items, `15 MiB`/hour and `30 MiB`/day uploads per identity/IP, `<= 60`/hour items per `public` project, and `<= 10`/15 min team-code logins -> `429 RATE_LIMITED`).
   - Attachment storage reservations serialize on a transaction-scoped `pg_advisory_xact_lock` against three caps (configurable via `SHIPQUEUE_PORTAL_QUOTA_*_BYTES`): **`200 MiB`** per project, **`500 MiB`** for `public` `pending_triage` items, and **`1 GiB`** globally. When a `team_bridge` project hits the attachment quota, ShipQueue preserves the bug report text rather than dropping a critical blocker (`201`, `attachments_dropped_quota: true`).
   - Declined items immediately delete their `portal_attachments`; background claims in `POST /api/runner/portal/notifications/claim` prune expired `portal_consumed_tickets`, expired `portal_rate_buckets`, and aged attachments (`shipped`/`duplicate` > 90 days, `owner_only_accepted` > 180 days).
5. **Isolated Telegram subscriber command surface (`subscriber-commands.ts`):**
   - `TelegramBridge.handleUpdate()` routes private-chat subscriber text commands (`/start sub_<token>`, `/unsubscribe`, `/stop`, `/feedback`) into `apps/runner/src/telegram/subscriber-commands.ts` strictly **before** `authorizeTelegramUpdate()`.
   - The `SubscriberCommandsApi` contract exposes zero owner or runner control methods (no `decideRun`, `satisfyGate`, `setQueuePaused`, or revision draft access). All other updates from non-owner chats remain silently ignored.
   - Telegram command menus are scoped via `setMyCommands`: owner commands (`/status`, `/pending`, `/gates`, `/pause`, `/resume`, `/cancel`, `/help`) are published strictly per owner chat (`scope: { type: "chat", chat_id }`), whereas `all_private_chats` exposes only `/feedback` and `/unsubscribe`.
