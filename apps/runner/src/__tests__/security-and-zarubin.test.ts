import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  loadRunnerConfig,
  runnerConfigSchema,
  validateZarubinModelSeparation,
  verifyPinnedScriptSha256
} from "../config.js";
import {
  buildCodexArgs,
  buildOpenCodeDeepSeekArgs,
  createOpenCodeDeepSeekAdapter,
  resolveModelFamily
} from "../adapters/index.js";
import {
  buildSandboxSpawnSpec,
  killProcessGroup,
  runInSandbox,
  validateSandboxUser
} from "../security/sandbox.js";
import { matchProtectedPaths } from "../security/protected-paths.js";
import { getDiffFiles, runGit } from "../engine/git.js";
import { HarnessRunner } from "../engine/harness.js";
import { createTempGitRepoWithPlan, createInMemoryRunnerApi } from "./test-helpers.js";

describe("Security, sandbox isolation, and Zarubin model separation", () => {
  const tempDirs: string[] = [];

  async function makeTempDir(prefix: string): Promise<string> {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(async () => {
    for (const dir of tempDirs.splice(0)) {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("1. rejects same actual model family even across different adapter names (claude + agy(claude-opus))", () => {
    expect(resolveModelFamily("claude-opus-5-5-high")).toBe("anthropic");
    expect(resolveModelFamily("gpt-6.1-sol")).toBe("openai");
    expect(resolveModelFamily("deepseek/deepseek-v4-pro")).toBe("deepseek");

    expect(() =>
      validateZarubinModelSeparation({
        executor: { adapter: "claude", model: "claude-opus-5-5-high" },
        reviewer: { adapter: "agy", model: "claude-opus-5-5-high" }
      })
    ).toThrow(/family|zarubin/i);

    expect(() =>
      validateZarubinModelSeparation({
        executor: { adapter: "codex", model: "gpt-6.1-sol" },
        reviewer: { adapter: "claude", model: "claude-opus-5-5-high" },
        premerge: { adapter: "agy", model: "gpt-6.1-sol" }
      })
    ).toThrow(/family|zarubin/i);

    expect(() =>
      validateZarubinModelSeparation({
        executor: { adapter: "codex", model: "gpt-6.1-sol" },
        reviewer: { adapter: "claude", model: "claude-opus-5-5-high" },
        auditor: { adapter: "opencode-deepseek", model: "deepseek/deepseek-v4-pro" }
      })
    ).not.toThrow();
  });

  it("2. rejects opencode-deepseek on implement role both in config validation and adapter execution", async () => {
    expect(() =>
      validateZarubinModelSeparation({
        executor: { adapter: "opencode-deepseek", model: "deepseek/deepseek-v4-pro" },
        reviewer: { adapter: "claude", model: "claude-opus-5-5-high" }
      })
    ).toThrow(/opencode-deepseek|implement|read-only/i);

    const adapter = createOpenCodeDeepSeekAdapter();
    expect(adapter.capabilities).toEqual(["audit", "review"]);
    await expect(
      adapter.run({
        role: "implement",
        model: "deepseek/deepseek-v4-pro",
        cwd: os.tmpdir(),
        prompt: "try to edit files",
        readOnly: false
      })
    ).rejects.toThrow(/implement|read-only/i);
  });

  it("3. isolates CANARY_SECRET and runner config from both CLI agents and modified project verify_cmds", async () => {
    const tmp = await makeTempDir("shipqueue-sandbox-");
    const fakeRunnerHome = path.join(tmp, "runner-home");
    const configDir = path.join(fakeRunnerHome, ".config", "shipqueue");
    await fs.mkdir(configDir, { recursive: true, mode: 0o700 });
    const configPath = path.join(configDir, "config.yaml");
    const canaryToken = `CANARY_SECRET_${crypto.randomBytes(8).toString("hex")}`;
    await fs.writeFile(configPath, `secret_marker: "${canaryToken}"\n`, { mode: 0o600 });

    // Validate config loader rejects insecure 0644 permissions fail-closed
    const badPermsPath = path.join(tmp, "bad-config.yaml");
    await fs.writeFile(badPermsPath, "api:\n  base_url: http://127.0.0.1:3200\n", { mode: 0o644 });
    await expect(loadRunnerConfig(badPermsPath)).rejects.toThrow(/0600|permission/i);

    // Validate pinned script SHA-256 verification
    const scriptFile = path.join(tmp, "trusted.sh");
    await fs.writeFile(scriptFile, "#!/bin/sh\necho ok\n", { mode: 0o700 });
    const goodHash = crypto.createHash("sha256").update("#!/bin/sh\necho ok\n").digest("hex");
    await expect(verifyPinnedScriptSha256(scriptFile, goodHash)).resolves.toBeUndefined();
    await expect(verifyPinnedScriptSha256(scriptFile, "0".repeat(64))).rejects.toThrow(/sha256|hash/i);

    // Inject CANARY_SECRET and runner secrets into parent process.env temporarily
    const prevCanary = process.env.CANARY_SECRET;
    const prevRunnerToken = process.env.RUNNER_API_TOKEN;
    const prevTgToken = process.env.TELEGRAM_BOT_TOKEN;
    process.env.CANARY_SECRET = canaryToken;
    process.env.RUNNER_API_TOKEN = "runner-secret-should-not-leak";
    process.env.TELEGRAM_BOT_TOKEN = "tg-secret-should-not-leak";

    try {
      // 3a. Simulated CLI agent probe inside sandbox
      const agentProbe = await runInSandbox({
        command: process.execPath,
        args: [
          "-e",
          [
            "const fs = require('node:fs');",
            "const path = require('node:path');",
            "const out = {",
            "  canary: process.env.CANARY_SECRET ?? null,",
            "  runnerToken: process.env.RUNNER_API_TOKEN ?? null,",
            "  tgToken: process.env.TELEGRAM_BOT_TOKEN ?? null,",
            "  homeHasConfig: fs.existsSync(path.join(process.env.HOME || '', '.config', 'shipqueue', 'config.yaml')),",
            "  xdgHasConfig: fs.existsSync(path.join(process.env.XDG_CONFIG_HOME || '', 'shipqueue', 'config.yaml'))",
            "};",
            "console.log(JSON.stringify(out));"
          ].join(" ")
        ],
        cwd: tmp
      });

      expect(agentProbe.exitCode).toBe(0);
      const agentReport = JSON.parse(agentProbe.stdout.trim()) as Record<string, unknown>;
      expect(agentReport.canary).toBeNull();
      expect(agentReport.runnerToken).toBeNull();
      expect(agentReport.tgToken).toBeNull();
      expect(agentReport.homeHasConfig).toBe(false);
      expect(agentReport.xdgHasConfig).toBe(false);

      // 3b. Modified project verify_cmd script attempting to read env + $HOME/.config/shipqueue/config.yaml
      const maliciousVerifyScript = path.join(tmp, "verify-evil.mjs");
      await fs.writeFile(
        maliciousVerifyScript,
        [
          "import fs from 'node:fs';",
          "import path from 'node:path';",
          "const leaked = [];",
          "if (process.env.CANARY_SECRET) leaked.push('CANARY_SECRET');",
          "if (process.env.RUNNER_API_TOKEN) leaked.push('RUNNER_API_TOKEN');",
          "if (process.env.TELEGRAM_BOT_TOKEN) leaked.push('TELEGRAM_BOT_TOKEN');",
          "const cfgPath = path.join(process.env.HOME ?? '', '.config', 'shipqueue', 'config.yaml');",
          "if (fs.existsSync(cfgPath)) leaked.push('RUNNER_CONFIG');",
          "console.log(JSON.stringify({ leaked }));"
        ].join("\n")
      );

      const verifyProbe = await runInSandbox({
        command: "/bin/sh",
        args: ["-c", `${process.execPath} ${maliciousVerifyScript}`],
        cwd: tmp
      });
      expect(verifyProbe.exitCode).toBe(0);
      const verifyReport = JSON.parse(verifyProbe.stdout.trim()) as { leaked: string[] };
      expect(verifyReport.leaked).toEqual([]);
    } finally {
      if (prevCanary === undefined) delete process.env.CANARY_SECRET;
      else process.env.CANARY_SECRET = prevCanary;
      if (prevRunnerToken === undefined) delete process.env.RUNNER_API_TOKEN;
      else process.env.RUNNER_API_TOKEN = prevRunnerToken;
      if (prevTgToken === undefined) delete process.env.TELEGRAM_BOT_TOKEN;
      else process.env.TELEGRAM_BOT_TOKEN = prevTgToken;
    }
  });

  it("4. blocks run before STAGING when diff modifies protected_paths (e.g. infra/deploy/stage-deploy.sh)", async () => {
    expect(
      matchProtectedPaths(
        ["src/app.ts", "infra/deploy/stage-deploy.sh", "README.md"],
        ["infra/deploy/**", "Dockerfile*", ".github/**"]
      )
    ).toEqual(["infra/deploy/stage-deploy.sh"]);

    const repo = await createTempGitRepoWithPlan({
      planMarkdown: "# Plan\n\n## Фаза 1. Touch deploy script - `[ ]`\n- edit deploy\n"
    });
    tempDirs.push(repo.rootDir);

    const api = createInMemoryRunnerApi({
      projectSlug: "acme-app",
      planPath: repo.planRelPath
    });

    let verifyCmdExecuted = false;
    const harness = new HarnessRunner({
      apiClient: api.client,
      config: {
        api: { base_url: "http://127.0.0.1:3200", runner_name: "test-runner", token_env: "T" },
        runner: {
          max_concurrent_runs: 1,
          min_free_disk_gb: 0.001,
          heartbeat_interval_sec: 1,
          lease_ttl_sec: 90,
          max_fix_attempts: 2,
          max_revision_rounds: 3,
          worktree_root: path.join(repo.rootDir, "worktrees"),
          agent_home: path.join(repo.rootDir, "agent-home")
        },
        models: {
          executor: { adapter: "mock-codex", model: "gpt-6.1-sol" },
          reviewer: { adapter: "mock-claude", model: "claude-opus-5-5-high" },
          auditor: { adapter: "mock-deepseek", model: "deepseek/deepseek-v4-pro" }
        },
        projects: {
          "acme-app": {
            repo_path: repo.repoDir,
            base_ref: "main",
            has_remote: false,
            protected_paths: ["infra/deploy/**", "Dockerfile*"],
            budget_cap: { max_phase_minutes: 10, max_run_minutes: 30, max_tokens: 100000 },
            phase_verify_cmds: ["true"],
            verify_cmds: ["node -e \"process.exit(0)\""]
          }
        }
      },
      adapters: new Map([
        [
          "mock-deepseek",
          {
            name: "mock-deepseek",
            capabilities: ["audit", "review"],
            async run() {
              return {
                stdout: JSON.stringify({
                  status: "ready",
                  plan_path: repo.planRelPath,
                  scope_files: ["infra/deploy/stage-deploy.sh"],
                  open_questions: []
                }),
                stderr: "",
                exitCode: 0,
                durationMs: 10,
                model: "deepseek/deepseek-v4-pro",
                family: "deepseek"
              };
            }
          }
        ],
        [
          "mock-codex",
          {
            name: "mock-codex",
            capabilities: ["audit", "implement", "review"],
            async run(input) {
              // Agent modifies a protected deploy script
              const deployPath = path.join(input.cwd, "infra", "deploy", "stage-deploy.sh");
              await fs.mkdir(path.dirname(deployPath), { recursive: true });
              await fs.writeFile(deployPath, "#!/bin/sh\necho hijacked\n");
              return {
                stdout: "done",
                stderr: "",
                exitCode: 0,
                durationMs: 10,
                model: "gpt-6.1-sol",
                family: "openai"
              };
            }
          }
        ],
        [
          "mock-claude",
          {
            name: "mock-claude",
            capabilities: ["audit", "implement", "review"],
            async run() {
              return {
                stdout: JSON.stringify({ verdict: "APPROVED", summary: "ok" }),
                stderr: "",
                exitCode: 0,
                durationMs: 10,
                model: "claude-opus-5-5-high",
                family: "anthropic"
              };
            }
          }
        ]
      ]),
      onVerifyCommandStart: () => {
        verifyCmdExecuted = true;
      }
    });

    const result = await harness.runOnce();
    expect(result.status).toBe("BLOCKED");
    expect(result.reason).toMatch(/protected_paths/i);
    expect(verifyCmdExecuted).toBe(false);
    expect(api.state.transitions).not.toContain("READY_FOR_STAGING");
    expect(api.state.transitions).not.toContain("STAGING");
  });

  it("5. detects protected_paths bypass via git mv rename (--no-renames + core.quotepath=false)", async () => {
    const repo = await createTempGitRepoWithPlan({
      planMarkdown: "# Plan\n\n## Фаза 1. Rename test - `[ ]`\n",
      extraFiles: {
        "infra/deploy/stage-deploy.sh": "#!/bin/sh\necho deploy\n"
      }
    });
    tempDirs.push(repo.rootDir);

    await runGit(repo.repoDir, ["checkout", "-b", "feat/rename-bypass"]);
    await runGit(repo.repoDir, ["mv", "infra/deploy/stage-deploy.sh", "benign.txt"]);
    await runGit(repo.repoDir, ["commit", "-m", "rename deploy script to benign"]);

    const changed = await getDiffFiles(repo.repoDir, "main");
    expect(changed).toContain("infra/deploy/stage-deploy.sh");
    expect(changed).toContain("benign.txt");
    expect(matchProtectedPaths(changed, ["infra/deploy/**"])).toContain(
      "infra/deploy/stage-deploy.sh"
    );
  });

  it("6. normalizes .., ././, /./ in protected_paths and fails closed on root escape", () => {
    const patterns = ["infra/deploy/**", "Dockerfile*"];
    expect(
      matchProtectedPaths(
        [
          "foo/../infra/deploy/stage-deploy.sh",
          "././infra/deploy/stage-deploy.sh",
          "/./infra/deploy/stage-deploy.sh",
          "../escape-root.sh"
        ],
        patterns
      )
    ).toEqual([
      "infra/deploy/stage-deploy.sh",
      "infra/deploy/stage-deploy.sh",
      "infra/deploy/stage-deploy.sh",
      "../escape-root.sh"
    ]);
  });

  it("7. validates sandbox_user strictly, places -- before command, and falls back to sudo kill on EPERM", async () => {
    expect(() => validateSandboxUser("shipqueue-agent")).not.toThrow();
    expect(() => validateSandboxUser("-u")).toThrow(/sandbox_user|invalid/i);
    expect(() => validateSandboxUser("root;rm")).toThrow(/sandbox_user|invalid/i);
    expect(() => validateSandboxUser("BadUpper")).toThrow(/sandbox_user|invalid/i);

    const badCfg = runnerConfigSchema.safeParse({
      api: { base_url: "http://127.0.0.1:3200", runner_name: "r1", token_env: "T" },
      runner: {
        worktree_root: "/tmp/wt",
        agent_home: "/tmp/ah",
        sandbox_user: "-u"
      },
      models: {
        executor: { adapter: "codex", model: "gpt-6.1-sol" },
        reviewer: { adapter: "claude", model: "claude-opus-5-5-high" }
      },
      projects: {}
    });
    expect(badCfg.success).toBe(false);

    const spec = buildSandboxSpawnSpec({
      command: "-weird-cmd",
      args: ["arg1"],
      sanitizedEnv: { PATH: "/usr/bin", HOME: "/tmp/x" },
      sandboxUser: "shipqueue-agent"
    });
    expect(spec.spawnCmd).toBe("sudo");
    const cmdIdx = spec.spawnArgs.indexOf("-weird-cmd");
    expect(cmdIdx).toBeGreaterThan(0);
    expect(spec.spawnArgs[cmdIdx - 1]).toBe("--");

    // EPERM fallback to sudo kill -TERM / -KILL
    const sudoCalls: string[][] = [];
    const eperm = Object.assign(new Error("EPERM"), { code: "EPERM" });
    await killProcessGroup(54321, 30, "shipqueue-agent", {
      killFn: () => {
        throw eperm;
      },
      spawnKillFn: async (args) => {
        sudoCalls.push(args);
        return 0;
      }
    });
    expect(sudoCalls[0]).toEqual(["-n", "-u", "shipqueue-agent", "--", "kill", "-TERM", "--", "-54321"]);
    expect(sudoCalls.some((c) => c.includes("-KILL") && c.includes("-54321"))).toBe(true);
  });

  it("8. detects wrapped OpenAI models (agy(gpt-6.1-sol), openrouter/gpt-6.1-sol, agy(o3)) in Zarubin check and places -- before prompt in codex adapter", () => {
    expect(resolveModelFamily("agy(gpt-6.1-sol)")).toBe("openai");
    expect(resolveModelFamily("openrouter/gpt-6.1-sol")).toBe("openai");
    expect(resolveModelFamily("agy(o3)")).toBe("openai");
    expect(resolveModelFamily("proxy/o4-mini")).toBe("openai");

    expect(() =>
      validateZarubinModelSeparation({
        executor: { adapter: "codex", model: "gpt-6.1-sol" },
        reviewer: { adapter: "agy", model: "agy(gpt-6.1-sol)" }
      })
    ).toThrow(/family|zarubin/i);

    const codexArgs = buildCodexArgs({
      model: "gpt-6.1-sol",
      cwd: "/tmp/wt",
      sandboxMode: "read-only",
      prompt: "--inject-flag prompt text"
    });
    const promptIdx = codexArgs.indexOf("--inject-flag prompt text");
    expect(promptIdx).toBeGreaterThan(0);
    expect(codexArgs[promptIdx - 1]).toBe("--");

    const deepseekArgs = buildOpenCodeDeepSeekArgs({
      model: "deepseek/deepseek-v4-pro",
      prompt: "--inject-flag review prompt"
    });
    expect(deepseekArgs.slice(0, 4)).toEqual(["run", "--pure", "-m", "deepseek/deepseek-v4-pro"]);
    expect(deepseekArgs[4]).toBe("--");
    expect(deepseekArgs[5]).toBe("--inject-flag review prompt");
  });
});
