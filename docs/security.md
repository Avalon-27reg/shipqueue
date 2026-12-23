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
