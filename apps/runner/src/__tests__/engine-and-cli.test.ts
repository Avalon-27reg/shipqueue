import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { canTransition } from "@shipqueue/contracts";
import { parseOpenPhases } from "../engine/phase-parser.js";
import { HeartbeatController } from "../engine/heartbeat.js";
import { PoolSemaphore } from "../engine/pool-semaphore.js";
import { normalizeProviderPools } from "../config.js";
import { runInSandbox } from "../security/sandbox.js";
import { HarnessRunner } from "../engine/harness.js";
import { runCli } from "../cli.js";
import { cleanupWorktree, createCleanWorktree, runGit } from "../engine/git.js";
import { createInMemoryRunnerApi, createTempGitRepoWithPlan } from "./test-helpers.js";

describe("Harness engine, CLI, heartbeat, crash recovery, and git edge cases", () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    for (const dir of tempDirs.splice(0)) {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("1. phase parser finds all backticked phases and fails closed (BLOCKED) on 0 open phases", async () => {
    const md = [
      "# Plan",
      "## Фаза 1. Core API - `[ ]`",
      "### Фаза 2. CLI runner - `[ ]`",
      "#### Фаза 3. Already closed - `[x]`",
      "## Фаза 4. Plain brackets - [ ]"
    ].join("\n");

    const phases = parseOpenPhases(md);
    expect(phases.map((p) => p.title)).toEqual([
      "Фаза 1. Core API",
      "Фаза 2. CLI runner",
      "Фаза 4. Plain brackets"
    ]);
    expect(parseOpenPhases("# Empty Plan\n## Фаза 1. Done - `[x]`\n")).toEqual([]);

    // Harness fails closed with BLOCKED when plan has 0 open phases in plan mode
    const repo = await createTempGitRepoWithPlan({
      planMarkdown: "# Plan\n\n## Фаза 1. Already Done - `[x]`\n"
    });
    tempDirs.push(repo.rootDir);

    const api = createInMemoryRunnerApi({
      projectSlug: "acme-app",
      planPath: repo.planRelPath
    });
    const harness = new HarnessRunner({
      apiClient: api.client,
      config: repo.makeRunnerConfig("acme-app"),
      adapters: repo.makeMockAdapters({ planPath: repo.planRelPath })
    });

    const outcome = await harness.runOnce();
    expect(outcome.status).toBe("BLOCKED");
    expect(outcome.reason).toMatch(/NO_OPEN_PHASES|0/i);
  });

  it("2. completes 2 consecutive REVISION_QUEUED rounds after all plan phases are [x] with checkpoints revision:1 and revision:2", async () => {
    const repo = await createTempGitRepoWithPlan({
      planMarkdown: "# Plan\n\n## Фаза 1. Done phase - `[x]`\n"
    });
    tempDirs.push(repo.rootDir);

    // Round 1 revision
    const api1 = createInMemoryRunnerApi({
      projectSlug: "acme-app",
      planPath: repo.planRelPath,
      claimMode: "revision",
      revisionNo: 1,
      revisionDraft: [{ type: "text", text: "Fix button spacing" }]
    });
    const harness1 = new HarnessRunner({
      apiClient: api1.client,
      config: repo.makeRunnerConfig("acme-app"),
      adapters: repo.makeMockAdapters({
        planPath: repo.planRelPath,
        editFileName: "rev1.txt",
        editFileContent: "revision 1 change\n"
      })
    });
    const res1 = await harness1.runOnce();
    expect(res1.status).toBe("READY_FOR_STAGING");
    expect(api1.state.checkpoints.map((c) => c.step_key)).toContain("revision:1");

    // Round 2 revision
    const api2 = createInMemoryRunnerApi({
      projectSlug: "acme-app",
      planPath: repo.planRelPath,
      claimMode: "revision",
      revisionNo: 2,
      revisionDraft: [{ type: "text", text: "Update empty state label" }]
    });
    const harness2 = new HarnessRunner({
      apiClient: api2.client,
      config: repo.makeRunnerConfig("acme-app"),
      adapters: repo.makeMockAdapters({
        planPath: repo.planRelPath,
        editFileName: "rev2.txt",
        editFileContent: "revision 2 change\n"
      })
    });
    const res2 = await harness2.runOnce();
    expect(res2.status).toBe("READY_FOR_STAGING");
    expect(api2.state.checkpoints.map((c) => c.step_key)).toContain("revision:2");
  });

  it("3. failing phase_verify_cmds blocks closing the phase and leaves [ ] unchecked", async () => {
    const repo = await createTempGitRepoWithPlan({
      planMarkdown: "# Plan\n\n## Фаза 1. Broken phase - `[ ]`\n"
    });
    tempDirs.push(repo.rootDir);

    const api = createInMemoryRunnerApi({
      projectSlug: "acme-app",
      planPath: repo.planRelPath
    });
    const cfg = repo.makeRunnerConfig("acme-app", {
      phase_verify_cmds: ["node -e \"console.error('unit test failed'); process.exit(1)\""],
      max_fix_attempts: 2
    });

    const harness = new HarnessRunner({
      apiClient: api.client,
      config: cfg,
      adapters: repo.makeMockAdapters({ planPath: repo.planRelPath })
    });

    const res = await harness.runOnce();
    expect(res.status).toBe("BLOCKED");
    expect(api.state.phases.filter((p) => p.status === "completed")).toHaveLength(0);
    expect(api.state.transitions).not.toContain("VERIFYING");
  });

  it("4. empty evidence in PREMERGE verdict forces BLOCKED", async () => {
    const repo = await createTempGitRepoWithPlan({
      planMarkdown: "# Plan\n\n## Фаза 1. Feature - `[ ]`\n"
    });
    tempDirs.push(repo.rootDir);

    const api = createInMemoryRunnerApi({
      projectSlug: "acme-app",
      planPath: repo.planRelPath
    });

    const harness = new HarnessRunner({
      apiClient: api.client,
      config: repo.makeRunnerConfig("acme-app"),
      adapters: repo.makeMockAdapters({
        planPath: repo.planRelPath,
        premergeVerdictOverride: {
          regression: { status: "pass", evidence: "   " },
          side_effects: { status: "pass", evidence: "no breaking API changes" },
          think_ahead: { status: "pass", evidence: "checked empty list and large payload" },
          compatibility: { status: "pass", evidence: "backward compatible" },
          floor_guard: { status: "pass", exit_code: 0 }
        }
      })
    });

    const res = await harness.runOnce();
    expect(res.status).toBe("BLOCKED");
    expect(api.state.transitions).not.toContain("READY_FOR_STAGING");
  });

  it("5. long async execution does not block heartbeat ticks", async () => {
    let ticks = 0;
    const hb = new HeartbeatController({
      intervalMs: 40,
      maxConsecutiveFailures: 3,
      sendHeartbeat: async () => {
        ticks += 1;
      }
    });

    hb.start();
    try {
      const execRes = await runInSandbox({
        command: process.execPath,
        args: ["-e", "setTimeout(() => console.log('done'), 260)"],
        cwd: os.tmpdir(),
        onSpawn: (pgid) => hb.setActivePgid(pgid),
        signal: hb.signal
      });
      expect(execRes.exitCode).toBe(0);
      expect(execRes.stdout.trim()).toBe("done");
    } finally {
      hb.stop();
    }

    expect(ticks).toBeGreaterThanOrEqual(3);
  });

  it("6. 3 consecutive heartbeat failures kill child process group (-pgid) and abort step", async () => {
    let spawnedPgid: number | null = null;
    let attempts = 0;
    const hb = new HeartbeatController({
      intervalMs: 30,
      maxConsecutiveFailures: 3,
      sendHeartbeat: async () => {
        attempts += 1;
        throw new Error("API unreachable");
      }
    });

    hb.start();
    let abortedError: unknown = null;
    try {
      await runInSandbox({
        command: process.execPath,
        args: ["-e", "setInterval(() => {}, 1000)"],
        cwd: os.tmpdir(),
        onSpawn: (pgid) => {
          spawnedPgid = pgid;
          hb.setActivePgid(pgid);
        },
        signal: hb.signal,
        killGraceMs: 50
      });
    } catch (err) {
      abortedError = err;
    } finally {
      hb.stop();
    }

    expect(attempts).toBeGreaterThanOrEqual(3);
    expect(abortedError).toBeTruthy();
    expect(spawnedPgid).toBeTypeOf("number");

    // Verify child process group is actually dead
    await new Promise((r) => setTimeout(r, 80));
    let stillAlive = false;
    try {
      process.kill(-(spawnedPgid as number), 0);
      stillAlive = true;
    } catch {
      stillAlive = false;
    }
    expect(stillAlive).toBe(false);
  });

  it("7. fast runner restart (< 5s) reconciles EXECUTING -> PAUSED_RECOVERY and SHIPPING -> DEPLOY_UNKNOWN", async () => {
    const api = createInMemoryRunnerApi({
      projectSlug: "acme-app",
      planPath: "plans/p1.md",
      staleRunsOnStartup: [
        { id: "run-exec-1", status: "EXECUTING" },
        { id: "run-ship-1", status: "SHIPPING" }
      ]
    });

    const repo = await createTempGitRepoWithPlan({
      planMarkdown: "# Plan\n\n## Фаза 1. Init - `[ ]`\n"
    });
    tempDirs.push(repo.rootDir);

    const harness = new HarnessRunner({
      apiClient: api.client,
      config: repo.makeRunnerConfig("acme-app"),
      adapters: repo.makeMockAdapters({ planPath: repo.planRelPath })
    });

    const reconcileRes = await harness.reconcileStaleRuns();
    expect(reconcileRes.recovered_run_ids).toEqual(["run-exec-1"]);
    expect(reconcileRes.deploy_unknown_run_ids).toEqual(["run-ship-1"]);
  });

  it("8. CLI import-packages sends packages-sample.json and returns dependencies, external_gates (pending), and destructive_gate=true", async () => {
    const fixturePath = path.resolve(
      process.cwd(),
      "../../packages/contracts/fixtures/packages-sample.json"
    );
    const seenRequests: Array<{ url: string; method: string; body: unknown; auth: string | null }> =
      [];

    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      const headers = new Headers(init?.headers);
      const body = init?.body ? JSON.parse(String(init.body)) : null;
      seenRequests.push({ url, method, body, auth: headers.get("authorization") });

      const rawPackages = (body as { packages: Array<Record<string, unknown>> }).packages;
      return new Response(
        JSON.stringify({
          project_slug: "acme-app",
          imported_count: rawPackages.length,
          dependencies_count: 2,
          packages: rawPackages.map((p) => ({
            key: p.key,
            destructive_gate:
              Boolean(p.destructive_gate) || /\bDROP\b|НЕОБРАТИМ/iu.test(String(p.title))
          })),
          external_gates: [
            {
              id: "gate-1",
              package_key: "PKG-02",
              label: "Finance team confirmed CSV column mapping for quarterly export",
              status: "pending"
            },
            {
              id: "gate-2",
              package_key: "PKG-03",
              label: "Verify zero reads on legacy columns for 7 days in production metrics",
              status: "pending"
            }
          ]
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    };

    const stdoutChunks: string[] = [];
    const exitCode = await runCli(
      ["import-packages", fixturePath, "--api-url", "http://127.0.0.1:3200", "--token", "cli-tok"],
      {
        fetchImpl: mockFetch,
        writeStdout: (line) => stdoutChunks.push(line)
      }
    );

    expect(exitCode).toBe(0);
    expect(seenRequests).toHaveLength(1);
    expect(seenRequests[0]?.url).toBe("http://127.0.0.1:3200/api/cli/packages/import");
    expect(seenRequests[0]?.auth).toBe("Bearer cli-tok");

    const parsed = JSON.parse(stdoutChunks.join("")) as {
      imported_count: number;
      dependencies_count: number;
      packages: Array<{ key: string; destructive_gate: boolean }>;
      external_gates: Array<{ status: string }>;
    };
    expect(parsed.imported_count).toBe(3);
    expect(parsed.dependencies_count).toBe(2);
    expect(parsed.external_gates.every((g) => g.status === "pending")).toBe(true);
    expect(parsed.packages.find((p) => p.key === "PKG-03")?.destructive_gate).toBe(true);
  });

  it("9. supports has_remote: false repositories without any origin remote", async () => {
    const repo = await createTempGitRepoWithPlan({
      planMarkdown: "# Plan\n\n## Фаза 1. Local only repo - `[ ]`\n"
    });
    tempDirs.push(repo.rootDir);

    // Confirm repo has zero remotes
    const remotes = await runGit(repo.repoDir, ["remote"]);
    expect(remotes.stdout.trim()).toBe("");

    const api = createInMemoryRunnerApi({
      projectSlug: "acme-app",
      planPath: repo.planRelPath
    });
    const harness = new HarnessRunner({
      apiClient: api.client,
      config: repo.makeRunnerConfig("acme-app", { has_remote: false, base_ref: "main" }),
      adapters: repo.makeMockAdapters({ planPath: repo.planRelPath })
    });

    const outcome = await harness.runOnce();
    expect(outcome.status).toBe("READY_FOR_STAGING");
    expect(api.state.transitions).toEqual(["AUDITING", "EXECUTING", "VERIFYING", "PREMERGE", "READY_FOR_STAGING"]);
  });

  it("10. detects rebase conflict when base_ref advances with conflicting edit and auto-resolve fails verification -> transitions to CONFLICT_BLOCKED", async () => {
    const repo = await createTempGitRepoWithPlan({
      planMarkdown: "# Plan\n\n## Фаза 1. Edit shared file - `[ ]`\n",
      extraFiles: { "shared.txt": "line 1\n" }
    });
    tempDirs.push(repo.rootDir);

    const api = createInMemoryRunnerApi({
      projectSlug: "acme-app",
      planPath: repo.planRelPath
    });

    let trunkAdvanced = false;
    const adapters = repo.makeMockAdapters({
      planPath: repo.planRelPath,
      onImplement: async (worktreeDir) => {
        if (!trunkAdvanced) {
          trunkAdvanced = true;
          // Modify shared.txt in feature worktree
          await fs.writeFile(path.join(worktreeDir, "shared.txt"), "feature branch change\n");

          // Advance base_ref ("main") concurrently with a conflicting change on shared.txt
          await fs.writeFile(path.join(repo.repoDir, "shared.txt"), "trunk concurrent change\n");
          await runGit(repo.repoDir, ["add", "shared.txt"]);
          await runGit(repo.repoDir, ["commit", "-m", "trunk conflicting edit"]);
        }
        // Leave git conflict markers untouched on conflict resolution attempts so fail-closed guard triggers
      }
    });

    const harness = new HarnessRunner({
      apiClient: api.client,
      config: repo.makeRunnerConfig("acme-app", { has_remote: false, base_ref: "main" }),
      adapters
    });

    const outcome = await harness.runOnce();
    expect(outcome.status).toBe("CONFLICT_BLOCKED");
    expect(api.state.transitions).toContain("CONFLICT_BLOCKED");
  });

  it("11. treats floor-guard exit code 2 as failure and trips circuit breaker after 2 identical verify failures; enforces budget_cap -> PAUSED_BUDGET", async () => {
    const repo = await createTempGitRepoWithPlan({
      planMarkdown: "# Plan\n\n## Фаза 1. Floor guard check - `[ ]`\n"
    });
    tempDirs.push(repo.rootDir);

    // 11a. floor-guard exit 2 -> circuit breaker after 2 identical failures
    const api1 = createInMemoryRunnerApi({
      projectSlug: "acme-app",
      planPath: repo.planRelPath
    });
    let verifyCalls = 0;
    const harness1 = new HarnessRunner({
      apiClient: api1.client,
      config: repo.makeRunnerConfig("acme-app", {
        verify_cmds: ["node -e \"console.error('floor-guard violation'); process.exit(2)\""],
        max_fix_attempts: 4
      }),
      adapters: repo.makeMockAdapters({ planPath: repo.planRelPath }),
      onVerifyCommandStart: () => {
        verifyCalls += 1;
      }
    });
    const res1 = await harness1.runOnce();
    expect(res1.status).toBe("BLOCKED");
    expect(res1.reason).toMatch(/CIRCUIT_BREAKER/i);
    expect(verifyCalls).toBe(2);

    // 11b. budget_cap max_tokens exceeded -> PAUSED_BUDGET
    const repo2 = await createTempGitRepoWithPlan({
      planMarkdown: "# Plan\n\n## Фаза 1. Budget check - `[ ]`\n"
    });
    tempDirs.push(repo2.rootDir);

    const api2 = createInMemoryRunnerApi({
      projectSlug: "acme-app",
      planPath: repo2.planRelPath
    });
    const adapters2 = repo2.makeMockAdapters({ planPath: repo2.planRelPath });
    const origCodex = adapters2.get("mock-codex")!;
    adapters2.set("mock-codex", {
      ...origCodex,
      async run(input) {
        const res = await origCodex.run(input);
        return { ...res, inputTokens: 600, outputTokens: 600 };
      }
    });
    const harness2 = new HarnessRunner({
      apiClient: api2.client,
      config: repo2.makeRunnerConfig("acme-app", {
        budget_cap: { max_phase_minutes: 10, max_run_minutes: 30, max_tokens: 1000 }
      }),
      adapters: adapters2
    });
    const res2 = await harness2.runOnce();
    expect(res2.status).toBe("PAUSED_BUDGET");
    expect(res2.reason).toMatch(/BUDGET_MAX_TOKENS/i);
  });

  it("12. max_revision_rounds transitions EXECUTING -> NEEDS_RESCOPE using real canTransition", async () => {
    expect(canTransition("EXECUTING", "NEEDS_RESCOPE")).toBe(true);

    const repo = await createTempGitRepoWithPlan({
      planMarkdown: "# Plan\n\n## Фаза 1. Done - `[x]`\n"
    });
    tempDirs.push(repo.rootDir);

    const api = createInMemoryRunnerApi({
      projectSlug: "acme-app",
      planPath: repo.planRelPath,
      claimMode: "revision",
      revisionNo: 4,
      enforceStateMachine: true
    });

    const harness = new HarnessRunner({
      apiClient: api.client,
      config: repo.makeRunnerConfig("acme-app"),
      adapters: repo.makeMockAdapters({ planPath: repo.planRelPath })
    });

    const res = await harness.runOnce();
    expect(res.status).toBe("NEEDS_RESCOPE");
    expect(api.state.transitions).toContain("NEEDS_RESCOPE");
  });

  it("13. rescope_restart uses attempt-scoped branch from fresh base_ref and resume after all [x] phases proceeds to VERIFYING", async () => {
    // 13a. Attempt 1 runs on old plan; then main gets updated plan; attempt 2 starts fresh branch -a2
    const repo = await createTempGitRepoWithPlan({
      planMarkdown: "# Plan\n\n## Фаза 1. Old phase - `[ ]`\n"
    });
    tempDirs.push(repo.rootDir);

    const api1 = createInMemoryRunnerApi({
      projectSlug: "acme-app",
      planPath: repo.planRelPath,
      attemptNo: 1
    });
    const harness1 = new HarnessRunner({
      apiClient: api1.client,
      config: repo.makeRunnerConfig("acme-app"),
      adapters: repo.makeMockAdapters({ planPath: repo.planRelPath })
    });
    expect((await harness1.runOnce()).status).toBe("READY_FOR_STAGING");

    // Update plan on main for rescope_restart (attempt_no = 2)
    await fs.writeFile(
      path.join(repo.repoDir, repo.planRelPath),
      "# Rescoped Plan\n\n## Фаза 1. New rescope phase - `[ ]`\n",
      "utf8"
    );
    await runGit(repo.repoDir, ["add", repo.planRelPath]);
    await runGit(repo.repoDir, ["commit", "-m", "update plan for rescope"]);

    const api2 = createInMemoryRunnerApi({
      projectSlug: "acme-app",
      planPath: repo.planRelPath,
      attemptNo: 2
    });
    const harness2 = new HarnessRunner({
      apiClient: api2.client,
      config: repo.makeRunnerConfig("acme-app"),
      adapters: repo.makeMockAdapters({ planPath: repo.planRelPath })
    });
    const res2 = await harness2.runOnce();
    expect(res2.status).toBe("READY_FOR_STAGING");
    expect(api2.state.phases[0]?.title).toBe("Фаза 1. New rescope phase");

    // 13b. Resume in EXECUTING when all plan phases are [x] AND phase:1 checkpoint already exists -> proceeds to VERIFYING/PREMERGE
    const repo3 = await createTempGitRepoWithPlan({
      planMarkdown: "# Plan\n\n## Фаза 1. Already completed in this run - `[x]`\n"
    });
    tempDirs.push(repo3.rootDir);

    const api3 = createInMemoryRunnerApi({
      projectSlug: "acme-app",
      planPath: repo3.planRelPath,
      initialStatusOverride: "EXECUTING",
      initialCheckpoints: [{ step_key: "phase:1", commit_sha: "a".repeat(40), payload_json: null }]
    });
    const harness3 = new HarnessRunner({
      apiClient: api3.client,
      config: repo3.makeRunnerConfig("acme-app"),
      adapters: repo3.makeMockAdapters({ planPath: repo3.planRelPath })
    });
    const res3 = await harness3.runOnce();
    expect(res3.status).toBe("READY_FOR_STAGING");
    expect(api3.state.transitions).toContain("VERIFYING");
  });

  it("14. detects scope_files drift on base_ref after AUDITING and syncs automatically without false CONFLICT_BLOCKED", async () => {
    const repo = await createTempGitRepoWithPlan({
      planMarkdown: "# Plan\n\n## Фаза 1. Edit scoped file - `[ ]`\n",
      extraFiles: { "src/scoped.ts": "export const v = 1;\n" }
    });
    tempDirs.push(repo.rootDir);

    const api = createInMemoryRunnerApi({
      projectSlug: "acme-app",
      planPath: repo.planRelPath
    });

    const adapters = repo.makeMockAdapters({ planPath: repo.planRelPath });
    // Auditor returns scope_files: ["src/scoped.ts"], and concurrently trunk advances touching src/scoped.ts
    adapters.set("mock-deepseek", {
      name: "mock-deepseek",
      capabilities: ["audit", "review"],
      async run() {
        await fs.writeFile(path.join(repo.repoDir, "src/scoped.ts"), "export const v = 2;\n");
        await runGit(repo.repoDir, ["add", "src/scoped.ts"]);
        await runGit(repo.repoDir, ["commit", "-m", "trunk modifies scoped file during audit"]);
        return {
          stdout: JSON.stringify({
            status: "ready",
            plan_path: repo.planRelPath,
            scope_files: ["src/scoped.ts"],
            open_questions: []
          }),
          stderr: "",
          exitCode: 0,
          durationMs: 5,
          model: "deepseek/deepseek-v4-pro",
          family: "deepseek"
        };
      }
    });

    const harness = new HarnessRunner({
      apiClient: api.client,
      config: repo.makeRunnerConfig("acme-app"),
      adapters
    });
    const outcome = await harness.runOnce();
    expect(outcome.status).toBe("READY_FOR_STAGING");
    expect(api.state.events.some((e) => e.event_type === "git.scope_drift.detected")).toBe(true);
  });

  it("15. parseOpenPhases keeps stable ordinal phase index across closed [x] phases so resume on Phase 2 writes phase:2 without overwriting phase:1", async () => {
    const md = [
      "# Plan",
      "## Фаза 1. First phase - `[x]`",
      "## Фаза 2. Second phase - `[ ]`",
      "## Фаза 3. Third phase - `[ ]`"
    ].join("\n");

    const open = parseOpenPhases(md);
    expect(open.map((p) => ({ index: p.index, title: p.title }))).toEqual([
      { index: 2, title: "Фаза 2. Second phase" },
      { index: 3, title: "Фаза 3. Third phase" }
    ]);

    const repo = await createTempGitRepoWithPlan({
      planMarkdown: "# Plan\n\n## Фаза 1. Already done - `[x]`\n\n## Фаза 2. Resumed work - `[ ]`\n"
    });
    tempDirs.push(repo.rootDir);

    const api = createInMemoryRunnerApi({
      projectSlug: "acme-app",
      planPath: repo.planRelPath,
      initialStatusOverride: "EXECUTING",
      initialCheckpoints: [{ step_key: "phase:1", commit_sha: "a".repeat(40), payload_json: null }]
    });
    const harness = new HarnessRunner({
      apiClient: api.client,
      config: repo.makeRunnerConfig("acme-app"),
      adapters: repo.makeMockAdapters({ planPath: repo.planRelPath })
    });

    const outcome = await harness.runOnce();
    expect(outcome.status).toBe("READY_FOR_STAGING");
    expect(api.state.phases.map((p) => p.phase_index)).toEqual([2]);
    expect(api.state.checkpoints.map((c) => c.step_key)).toEqual(["phase:2"]);
  });

  it("16. cleanupWorktree removes read-only build dirs without stripping execute bits on hard-linked CAS store binaries", async () => {
    const repo = await createTempGitRepoWithPlan({
      planMarkdown: "# Plan\n\n## Фаза 1. Hardlink safety - `[ ]`\n"
    });
    tempDirs.push(repo.rootDir);

    const casDir = path.join(repo.rootDir, "fake-pnpm-cas");
    await fs.mkdir(casDir, { recursive: true });
    const casExecPath = path.join(casDir, "esbuild-exec");
    await fs.writeFile(casExecPath, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    await fs.chmod(casExecPath, 0o755);

    const wtPath = path.join(repo.rootDir, "wt-hardlink");
    await createCleanWorktree({
      repoPath: repo.repoDir,
      worktreePath: wtPath,
      baseRef: "main",
      branchName: "shipqueue/hardlink-safety-test",
      hasRemote: false
    });

    // Simulate pnpm hard-linked binary inside worktree node_modules + read-only .next build directory
    const wtBinDir = path.join(wtPath, "node_modules", ".pnpm", "esbuild", "bin");
    await fs.mkdir(wtBinDir, { recursive: true });
    await fs.link(casExecPath, path.join(wtBinDir, "esbuild"));

    const roBuildDir = path.join(wtPath, ".next", "cache");
    await fs.mkdir(roBuildDir, { recursive: true });
    const roFile = path.join(roBuildDir, "readonly.txt");
    await fs.writeFile(roFile, "cached", { mode: 0o444 });
    await fs.chmod(roBuildDir, 0o555);

    await cleanupWorktree(repo.repoDir, wtPath);

    await expect(fs.stat(wtPath)).rejects.toThrow();
    const casStat = await fs.stat(casExecPath);
    expect(casStat.mode & 0o777).toBe(0o755);
  });

  it("17. excludes poolSemaphore queue-wait duration from BUDGET_MAX_PHASE_MINUTES and BUDGET_MAX_RUN_MINUTES", async () => {
    const repo = await createTempGitRepoWithPlan({
      planMarkdown: "# Plan\n\n## Фаза 1. Semaphore wait budget - `[ ]`\n"
    });
    tempDirs.push(repo.rootDir);

    const api = createInMemoryRunnerApi({
      projectSlug: "acme-app",
      planPath: repo.planRelPath
    });
    const cfg = repo.makeRunnerConfig("acme-app", {
      // 0.015 min = 900ms active phase budget, 0.025 min = 1500ms active run budget;
      // we hold the semaphore for 1700ms (> both budgets) while idle so without exclusion both budgets trip
      budget_cap: { max_phase_minutes: 0.015, max_run_minutes: 0.025, max_tokens: 100_000 },
      phase_verify_cmds: [],
      verify_cmds: []
    });
    const pools = normalizeProviderPools(cfg);
    const execPoolId = pools.find((p) => p.roles.includes("implement"))!.id;
    const poolSemaphore = new PoolSemaphore(pools);

    const adapters = repo.makeMockAdapters({ planPath: repo.planRelPath });
    const origClaude = adapters.get("mock-claude")!;
    let reviewCalls = 0;
    adapters.set("mock-claude", {
      ...origClaude,
      async run(input) {
        if (input.role === "review") {
          reviewCalls += 1;
          if (reviewCalls === 1) {
            return {
              stdout: JSON.stringify({
                verdict: "CHANGES_REQUESTED",
                summary: "Add edge case guard",
                findings: ["guard null"]
              }),
              stderr: "",
              exitCode: 0,
              durationMs: 1
            };
          }
        }
        return origClaude.run(input);
      }
    });

    // Hold the implement pool permit externally for 1700ms (> 1500ms run budget) before releasing
    const releasePermit = await poolSemaphore.acquire(execPoolId, undefined, 1);
    setTimeout(() => releasePermit(), 1700);

    const harness = new HarnessRunner({
      apiClient: api.client,
      config: cfg,
      adapters,
      poolSemaphore
    });
    const res = await harness.runOnce();
    // 2 phase review attempts + 1 premerge review = 3 review invocations, proving neither phase nor run budget tripped
    expect(reviewCalls).toBe(3);
    expect(res.status).toBe("READY_FOR_STAGING");
  });
});
