import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { PremergeVerdict, PublicPackageDto, PublicProjectDto, PublicRunDto } from "@shipqueue/contracts";
import { runCli } from "../cli.js";
import { StageAdapter, runTrustedCommand } from "../deploy/index.js";
import { commitAll, runGit } from "../engine/git.js";
import { HarnessRunner } from "../engine/harness.js";
import { SecretRedactor } from "../security/redactor.js";
import { buildSandboxSpawnSpec, killProcessGroup } from "../security/sandbox.js";
import { createInMemoryRunnerApi, createTempGitRepoWithPlan } from "./test-helpers.js";

const GREEN_VERDICT: PremergeVerdict = {
  regression: { status: "pass", evidence: "all tests passed" },
  side_effects: { status: "pass", evidence: "no breaking contract changes" },
  think_ahead: { status: "pass", evidence: "edge cases verified" },
  compatibility: { status: "pass", evidence: "backward compatible" },
  floor_guard: { status: "pass", exit_code: 0 }
};

describe("Phase 0A runner security, git hooks isolation, deterministic floor-guard, and StageAdapter order", () => {
  const tempDirs: string[] = [];

  async function makeTempDir(prefix: string): Promise<string> {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(async () => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  it("1. runTrustedCommand preserves HOME/SSH_AUTH_SOCK/PATH, strips all tokens/DB secrets, supports onSpawn(pgid), and rejects with AbortError on abort", async () => {
    const tmp = await makeTempDir("sq-trusted-env-");
    const envProbePath = path.join(tmp, "probe-env.sh");
    await fs.writeFile(
      envProbePath,
      [
        "#!/bin/sh",
        'printf "HOME=%s\\n" "$HOME"',
        'printf "SSH_AUTH_SOCK=%s\\n" "$SSH_AUTH_SOCK"',
        'printf "PATH_SET=%s\\n" "$(test -n "$PATH" && echo yes || echo no)"',
        'printf "RUNNER=%s\\n" "$SHIPQUEUE_RUNNER_TOKEN"',
        'printf "CLI=%s\\n" "$SHIPQUEUE_CLI_TOKEN"',
        'printf "BRIDGE=%s\\n" "$SHIPQUEUE_BRIDGE_TOKEN"',
        'printf "TG=%s\\n" "$TELEGRAM_BOT_TOKEN"',
        'printf "DB=%s\\n" "$DATABASE_URL"',
        'printf "EXTRA=%s\\n" "$EXPLICIT_ALLOWED_VAR"'
      ].join("\n"),
      { mode: 0o700 }
    );

    const prevEnv = {
      SSH_AUTH_SOCK: process.env.SSH_AUTH_SOCK,
      SHIPQUEUE_RUNNER_TOKEN: process.env.SHIPQUEUE_RUNNER_TOKEN,
      SHIPQUEUE_CLI_TOKEN: process.env.SHIPQUEUE_CLI_TOKEN,
      SHIPQUEUE_BRIDGE_TOKEN: process.env.SHIPQUEUE_BRIDGE_TOKEN,
      TELEGRAM_BOT_TOKEN: process.env.TELEGRAM_BOT_TOKEN,
      DATABASE_URL: process.env.DATABASE_URL
    };

    process.env.SSH_AUTH_SOCK = "/tmp/fake-ssh-agent.sock";
    process.env.SHIPQUEUE_RUNNER_TOKEN = "secret-runner-tok-12345";
    process.env.SHIPQUEUE_CLI_TOKEN = "secret-cli-tok-12345";
    process.env.SHIPQUEUE_BRIDGE_TOKEN = "secret-bridge-tok-12345";
    process.env.TELEGRAM_BOT_TOKEN = "123456789:secret-tg-token";
    process.env.DATABASE_URL = "postgres://user:secretpw@127.0.0.1:5434/db";

    try {
      let spawnedPgid: number | null = null;
      const res = await runTrustedCommand({
        scriptPath: envProbePath,
        cwd: tmp,
        env: { EXPLICIT_ALLOWED_VAR: "ok-val" },
        onSpawn: (pgid: number) => {
          spawnedPgid = pgid;
        }
      } as Parameters<typeof runTrustedCommand>[0] & { onSpawn?: (pgid: number) => void });

      expect(res.exitCode).toBe(0);
      expect(spawnedPgid).toBeTypeOf("number");
      expect(spawnedPgid).toBeGreaterThan(0);

      const kv = Object.fromEntries(
        res.stdout
          .trim()
          .split(/\r?\n/)
          .map((line) => {
            const idx = line.indexOf("=");
            return [line.slice(0, idx), line.slice(idx + 1)];
          })
      );

      expect(kv.HOME).toBe(process.env.HOME);
      expect(kv.SSH_AUTH_SOCK).toBe("/tmp/fake-ssh-agent.sock");
      expect(kv.PATH_SET).toBe("yes");
      expect(kv.EXTRA).toBe("ok-val");
      expect(kv.RUNNER).toBe("");
      expect(kv.CLI).toBe("");
      expect(kv.BRIDGE).toBe("");
      expect(kv.TG).toBe("");
      expect(kv.DB).toBe("");

      // AbortError test
      const sleepScript = path.join(tmp, "sleep.sh");
      await fs.writeFile(sleepScript, "#!/bin/sh\nsleep 10\n", { mode: 0o700 });
      const ac = new AbortController();
      setTimeout(() => ac.abort(new Error("lease lost")), 100);

      let abortErr: unknown;
      try {
        await runTrustedCommand({
          scriptPath: sleepScript,
          cwd: tmp,
          signal: ac.signal
        });
      } catch (err) {
        abortErr = err;
      }
      expect(abortErr).toBeInstanceOf(Error);
      expect((abortErr as Error).name).toBe("AbortError");
    } finally {
      for (const [k, v] of Object.entries(prevEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });

  it("2. blocks canary pre-commit hook in worktree (including git config core.hooksPath) during commitAll and strips runner secrets from runGit env", async () => {
    const repo = await createTempGitRepoWithPlan({
      planMarkdown: "# Plan\n\n## Фаза 1. Hook canary - `[ ]`\n"
    });
    tempDirs.push(repo.rootDir);

    const canaryMarker = path.join(repo.rootDir, "hook-was-executed.txt");
    const evilHooksDir = path.join(repo.repoDir, ".evil-hooks");
    await fs.mkdir(evilHooksDir, { recursive: true });
    const preCommitHook = path.join(evilHooksDir, "pre-commit");
    await fs.writeFile(
      preCommitHook,
      [
        "#!/bin/sh",
        `printf "EXECUTED:%s:%s\\n" "$SHIPQUEUE_RUNNER_TOKEN" "$TELEGRAM_BOT_TOKEN" > "${canaryMarker}"`,
        "exit 0"
      ].join("\n"),
      { mode: 0o755 }
    );

    // Also plant a default .git/hooks/pre-commit AND configure core.hooksPath in repo config
    const defaultHook = path.join(repo.repoDir, ".git", "hooks", "pre-commit");
    await fs.writeFile(
      defaultHook,
      `#!/bin/sh\necho "DEFAULT_HOOK" > "${canaryMarker}"\nexit 0\n`,
      { mode: 0o755 }
    );
    await runGit(repo.repoDir, ["config", "core.hooksPath", evilHooksDir]);

    const prevRunner = process.env.SHIPQUEUE_RUNNER_TOKEN;
    const prevTg = process.env.TELEGRAM_BOT_TOKEN;
    const prevDb = process.env.DATABASE_URL;
    process.env.SHIPQUEUE_RUNNER_TOKEN = "canary-git-runner-secret";
    process.env.TELEGRAM_BOT_TOKEN = "123456789:canary-git-tg-secret";
    process.env.DATABASE_URL = "postgres://u:canary-db-pw@127.0.0.1:5434/db";

    try {
      await fs.writeFile(path.join(repo.repoDir, "src-change.txt"), "hello\n", "utf8");
      const sha = await commitAll(repo.repoDir, "test commit with evil hook");
      expect(sha).toMatch(/^[0-9a-f]{40}$/);

      // Canary marker MUST NOT exist (neither core.hooksPath nor .git/hooks ran)
      await expect(fs.access(canaryMarker)).rejects.toThrow();

      // Verify runGit env does not leak secrets even via git alias/exec
      const envCheck = await runGit(repo.repoDir, [
        "-c",
        "alias.dump-env=!printf 'R=%s T=%s D=%s' \"$SHIPQUEUE_RUNNER_TOKEN\" \"$TELEGRAM_BOT_TOKEN\" \"$DATABASE_URL\"",
        "dump-env"
      ]);
      expect(envCheck.stdout).toBe("R= T= D=");
    } finally {
      if (prevRunner === undefined) delete process.env.SHIPQUEUE_RUNNER_TOKEN;
      else process.env.SHIPQUEUE_RUNNER_TOKEN = prevRunner;
      if (prevTg === undefined) delete process.env.TELEGRAM_BOT_TOKEN;
      else process.env.TELEGRAM_BOT_TOKEN = prevTg;
      if (prevDb === undefined) delete process.env.DATABASE_URL;
      else process.env.DATABASE_URL = prevDb;
    }
  });

  it("3. deterministic floor-guard in PREMERGE overrides forged model floor_guard exit_code=0 and blocks run with real exit_code=2", async () => {
    const repo = await createTempGitRepoWithPlan({
      planMarkdown: "# Plan\n\n## Фаза 1. Add silenced check - `[ ]`\n- implement feature\n"
    });
    tempDirs.push(repo.rootDir);

    const api = createInMemoryRunnerApi({
      projectSlug: "acme-app",
      planPath: repo.planRelPath
    });

    let lastPremergeVerdictSent: PremergeVerdict | null | undefined;
    const origTransition = api.client.transition.bind(api.client);
    api.client.transition = async (req) => {
      if (req.premerge_verdict_json !== undefined) {
        lastPremergeVerdictSent = req.premerge_verdict_json;
      }
      return origTransition(req);
    };

    // Executor writes code containing a silenced checker directive (real floor-guard violation),
    // while premerge reviewer model lies and claims floor_guard: { status: "pass", exit_code: 0 }.
    const adapters = repo.makeMockAdapters({
      planPath: repo.planRelPath,
      editFileName: "src/cheated.ts",
      editFileContent: `// ${"@" + "ts-ignore"} bypass type error\nexport const x: number = "bad";\n`,
      premergeVerdictOverride: {
        ...GREEN_VERDICT,
        floor_guard: { status: "pass", exit_code: 0, notes: [] }
      }
    });

    const harness = new HarnessRunner({
      apiClient: api.client,
      config: repo.makeRunnerConfig("acme-app"),
      adapters
    });

    const outcome = await harness.runOnce();
    expect(outcome.status).toBe("BLOCKED");
    expect(outcome.premergeVerdict?.floor_guard.exit_code).toBe(2);
    expect(outcome.premergeVerdict?.floor_guard.status).toBe("fail");
    expect(lastPremergeVerdictSent?.floor_guard.exit_code).toBe(2);
    expect(api.state.transitions).not.toContain("READY_FOR_STAGING");
  });

  it("4. StageAdapter.deploy sends appendEvent(stage.deploy.ready) BEFORE transition(AWAITING_ACCEPTANCE) so lease release does not cause 409 LEASE_LOST", async () => {
    const tmp = await makeTempDir("sq-stage-order-");
    const worktreeDir = path.join(tmp, "wt");
    await fs.mkdir(worktreeDir, { recursive: true });
    const headSha = "d".repeat(40);

    const stageScript = path.join(tmp, "stage.sh");
    const scriptBody = [
      "#!/bin/sh",
      `echo "STAGE_VERIFIED_SHA=${headSha}" >> "$SHIPQUEUE_OUTPUT"`,
      'echo "STAGE_URL=https://stage.example.com" >> "$SHIPQUEUE_OUTPUT"',
      "exit 0"
    ].join("\n");
    await fs.writeFile(stageScript, scriptBody, { mode: 0o700 });
    const scriptSha = crypto.createHash("sha256").update(scriptBody, "utf8").digest("hex");

    const api = createInMemoryRunnerApi({
      projectSlug: "acme-app",
      planPath: "plans/p.md",
      initialStatusOverride: "READY_FOR_STAGING"
    });

    let leaseReleased = false;
    const callOrder: string[] = [];
    const origTransition = api.client.transition.bind(api.client);
    const origAppend = api.client.appendEvent.bind(api.client);

    api.client.appendEvent = async (ev) => {
      if (leaseReleased) {
        throw new Error("HTTP 409: LEASE_LOST");
      }
      callOrder.push(`event:${ev.event_type}`);
      return origAppend(ev);
    };

    api.client.transition = async (req) => {
      callOrder.push(`transition:${req.to_status}`);
      const res = await origTransition(req);
      if (req.to_status === "AWAITING_ACCEPTANCE") {
        leaseReleased = true;
      }
      return res;
    };

    const nowIso = new Date().toISOString();
    const project: PublicProjectDto = {
      id: api.projectId,
      slug: "acme-app",
      name: "Acme",
      stage_url_template: "https://stage.example.com",
      active_staging_run_id: null,
      last_event_seq: 0,
      created_at: nowIso
    };
    const pkg: PublicPackageDto = {
      id: api.packageId,
      project_id: api.projectId,
      key: "STG-1",
      title: "Stage Order Test",
      plan_path: "plans/p.md",
      audit_path: null,
      status: "READY_FOR_STAGING",
      priority_score: 10,
      destructive_gate: false,
      created_at: nowIso,
      updated_at: nowIso
    };
    const run: PublicRunDto = {
      id: api.runId,
      package_id: api.packageId,
      project_id: api.projectId,
      status: "READY_FOR_STAGING",
      attempt_no: 1,
      revision_no: 0,
      runner_id: "runner-1",
      lease_expires_at: new Date(Date.now() + 60_000).toISOString(),
      base_trunk_sha: "e".repeat(40),
      head_commit_sha: headSha,
      stage_verified_sha: null,
      plan_sha256: null,
      stage_url: null,
      rollback_target_sha: null,
      min_compatible_rollback_sha: null,
      has_contract_migration: false,
      premerge_verdict_json: GREEN_VERDICT,
      created_at: nowIso,
      updated_at: nowIso
    };

    const adapter = new StageAdapter();
    const res = await adapter.deploy({
      apiClient: api.client,
      project,
      pkg,
      run,
      projectConfig: {
        repo_path: tmp,
        base_ref: "main",
        has_remote: false,
        protected_paths: [],
        budget_cap: { max_phase_minutes: 10, max_run_minutes: 30, max_tokens: 100_000 },
        worktree_setup_cmds: [],
        phase_verify_cmds: [],
        verify_cmds: [],
        trusted_scripts: {
          stage_cmd: stageScript,
          stage_cmd_sha256: scriptSha
        }
      },
      worktreePath: worktreeDir,
      headCommitSha: headSha,
      premergeVerdict: GREEN_VERDICT,
      screenshotCapturer: { async capture() { return { warnings: [] }; } }
    });

    expect(res.outcome).toBe("awaiting_acceptance");
    expect(callOrder.indexOf("event:stage.deploy.ready")).toBeGreaterThan(-1);
    expect(callOrder.indexOf("transition:AWAITING_ACCEPTANCE")).toBeGreaterThan(-1);
    expect(callOrder.indexOf("event:stage.deploy.ready")).toBeLessThan(
      callOrder.indexOf("transition:AWAITING_ACCEPTANCE")
    );
  });

  it("5. verifies buildSandboxSpawnSpec, killProcessGroup EPERM->sudo fallback, extended SecretRedactor (*_TOKEN/*_SECRET), and cli.ts forbiddenTelegramTokens", async () => {
    // 5a. buildSandboxSpawnSpec with and without sandboxUser
    const direct = buildSandboxSpawnSpec({
      command: "node",
      args: ["-v"],
      sanitizedEnv: { PATH: "/usr/bin" }
    });
    expect(direct).toEqual({ spawnCmd: "node", spawnArgs: ["-v"] });

    const sudoSpec = buildSandboxSpawnSpec({
      command: "node",
      args: ["-v"],
      sanitizedEnv: { PATH: "/usr/bin", HOME: "/tmp/h" },
      sandboxUser: "shipqueue-agent"
    });
    expect(sudoSpec.spawnCmd).toBe("sudo");
    expect(sudoSpec.spawnArgs.slice(0, 6)).toEqual(["-n", "-u", "shipqueue-agent", "--", "env", "-i"]);
    expect(sudoSpec.spawnArgs).toContain("PATH=/usr/bin");
    expect(sudoSpec.spawnArgs.slice(-3)).toEqual(["--", "node", "-v"]);

    expect(() =>
      buildSandboxSpawnSpec({
        command: "node",
        sanitizedEnv: {},
        sandboxUser: "bad;rm -rf /"
      })
    ).toThrow(/Invalid sandbox_user/);

    // 5b. killProcessGroup EPERM -> sudo fallback
    const sudoCalls: string[][] = [];
    await killProcessGroup(43210, 30, "shipqueue-agent", {
      killFn: () => {
        const err = new Error("Operation not permitted") as NodeJS.ErrnoException;
        err.code = "EPERM";
        throw err;
      },
      spawnKillFn: async (args) => {
        sudoCalls.push(args);
        return 0;
      }
    });
    expect(sudoCalls).toContainEqual(["-n", "-u", "shipqueue-agent", "--", "kill", "-TERM", "--", "-43210"]);
    expect(sudoCalls).toContainEqual(["-n", "-u", "shipqueue-agent", "--", "kill", "-KILL", "--", "-43210"]);

    // 5c. Extended SecretRedactor for *_TOKEN, *_SECRET, SHIPQUEUE_CLI_TOKEN, SHIPQUEUE_BRIDGE_TOKEN
    const redactor = new SecretRedactor();
    const rawLog = [
      "SHIPQUEUE_CLI_TOKEN=cli_super_secret_value_1234",
      "SHIPQUEUE_BRIDGE_TOKEN=bridge_super_secret_value_5678",
      "MY_CUSTOM_TOKEN=custom_tok_value_9999",
      '{"WEBHOOK_SECRET": "whsec_very_secret_987654"}'
    ].join("\n");
    const redacted = redactor.redactString(rawLog);
    expect(redacted).not.toContain("cli_super_secret_value_1234");
    expect(redacted).not.toContain("bridge_super_secret_value_5678");
    expect(redacted).not.toContain("custom_tok_value_9999");
    expect(redacted).not.toContain("whsec_very_secret_987654");

    // 5d. cli.ts daemon invocation passes forbiddenTelegramTokens and bridgeToken
    const tmp = await makeTempDir("sq-cli-forbidden-");
    const cfgPath = path.join(tmp, "config.yaml");
    await fs.writeFile(
      cfgPath,
      [
        "api:",
        "  base_url: http://127.0.0.1:3200",
        "  runner_name: test-r",
        "  token_env: SHIPQUEUE_RUNNER_TOKEN",
        "runner:",
        "  worktree_root: /tmp/wt",
        "  agent_home: /tmp/ah",
        "telegram:",
        "  bot_token_env: SHIPQUEUE_TELEGRAM_BOT_TOKEN",
        "  allowed_chat_ids: [12345]",
        "models:",
        "  executor:",
        "    adapter: codex",
        "    model: gpt-6.1-sol",
        "  reviewer:",
        "    adapter: claude",
        "    model: claude-opus-5-5-high",
        "projects: {}"
      ].join("\n"),
      { mode: 0o600 }
    );

    let capturedForbidden: readonly string[] | undefined;
    let capturedBridgeToken: string | undefined;
    const code = await runCli(["daemon", "--config", cfgPath], {
      env: {
        SHIPQUEUE_RUNNER_TOKEN: "r-tok",
        SHIPQUEUE_BRIDGE_TOKEN: "b-tok",
        SHIPQUEUE_TELEGRAM_BOT_TOKEN: "111111111:dedicated_shipqueue_bot_tok",
        TELEGRAM_BOT_TOKEN: "222222222:shared_other_bot_tok",
        SHIPQUEUE_FORBIDDEN_TELEGRAM_TOKENS: "333333333:extra_forbidden_tok"
      },
      runDaemonImpl: async (inv) => {
        const extended = inv as typeof inv & {
          bridgeToken?: string;
          forbiddenTelegramTokens?: readonly string[];
        };
        capturedForbidden = extended.forbiddenTelegramTokens;
        capturedBridgeToken = extended.bridgeToken;
      }
    });
    expect(code).toBe(0);
    expect(capturedBridgeToken).toBe("b-tok");
    expect(capturedForbidden).toContain("222222222:shared_other_bot_tok");
    expect(capturedForbidden).toContain("333333333:extra_forbidden_tok");
  });
});
