import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type {
  PackageRunStatus,
  PremergeVerdict
} from "@shipqueue/contracts";
import {
  createDbClient,
  getTestDatabaseUrl
} from "../../../../packages/db/dist/index.js";
import { registerProject, importPackages } from "../../../../apps/web/src/lib/cli-service.ts";
import {
  acquireRunnerStagingLock,
  appendRedactedRunEvent,
  checkRunScopeConflicts,
  claimNextRun,
  completeRunnerShip,
  recordRunnerHeartbeat,
  releaseRunnerStagingLock,
  transitionRun
} from "../../../../apps/web/src/lib/runner-service.ts";
import type { AgentAdapter } from "../adapters/index.js";
import { runnerConfigSchema, type RunnerConfig } from "../config.js";
import { ShipQueueDaemon } from "../daemon.js";
import { executeShipFlow, ShellProdAdapter } from "../deploy/prod-adapter.js";
import {
  HttpApiError,
  type ClaimedWorkResponse,
  type ClaimResponse,
  type RunnerApiClient,
  type TransitionRequest
} from "../engine/api-client.js";
import { BuildSemaphore } from "../engine/build-semaphore.js";
import { getHeadSha, rebaseOntoBase, runGit } from "../engine/git.js";
import { HarnessRunner } from "../engine/harness.js";
import { PoolSemaphore } from "../engine/pool-semaphore.js";
import { createTempGitRepoWithPlan } from "./test-helpers.js";

const TEST_DATABASE_URL = getTestDatabaseUrl();
const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

const GREEN_PREMERGE: PremergeVerdict = {
  regression: { status: "pass", evidence: "all tests green" },
  side_effects: { status: "pass", evidence: "no contract breaks" },
  think_ahead: { status: "pass", evidence: "edge cases verified" },
  compatibility: { status: "pass", evidence: "backward compatible" },
  floor_guard: { status: "pass", exit_code: 0, notes: [] }
};

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe("Phase 1B: parallel daemon, BuildSemaphore, PoolSemaphore, scope breach & shared_merge_files", () => {
  const { db, pool } = createDbClient(TEST_DATABASE_URL);
  const createdProjectIds: string[] = [];
  const createdRunnerIds: string[] = [];

  beforeAll(async () => {
    await pool.query("SELECT 1");
  });

  afterAll(async () => {
    for (const id of createdProjectIds) {
      await pool.query("DELETE FROM projects WHERE id = $1", [id]);
    }
    for (const id of createdRunnerIds) {
      await pool.query("DELETE FROM runners WHERE id = $1", [id]);
    }
    await pool.end();
  });

  it("1. ShipQueueDaemon with max_concurrent_runs=2 executes 2 runs truly concurrently against real test DB (:55434) with overlapping run_events intervals", async () => {
    const repoA = await createTempGitRepoWithPlan({
      planMarkdown: "# Plan A\n\n## Фаза 1. Feature A - `[ ]`\n- add a\n",
      planRelPath: "plans/a.md"
    });
    const repoB = await createTempGitRepoWithPlan({
      planMarkdown: "# Plan B\n\n## Фаза 1. Feature B - `[ ]`\n- add b\n",
      planRelPath: "plans/b.md"
    });
    tempDirs.push(repoA.rootDir, repoB.rootDir);

    const suffix = `${Date.now()}-${Math.random().toString(16).slice(2, 6)}`;
    const slugA = `par-daemon-a-${suffix}`;
    const slugB = `par-daemon-b-${suffix}`;

    const runnerInsert = await pool.query<{ id: string }>(
      "INSERT INTO runners (name, token_hash) VALUES ($1, $2) RETURNING id",
      [`par-daemon-runner-${suffix}`, crypto.createHash("sha256").update(`tok-${suffix}`).digest("hex")]
    );
    const runnerId = runnerInsert.rows[0]!.id;
    createdRunnerIds.push(runnerId);

    const projA = await registerProject(db, { slug: slugA, name: `Proj A ${suffix}` });
    const projB = await registerProject(db, { slug: slugB, name: `Proj B ${suffix}` });
    createdProjectIds.push(projA.id, projB.id);

    const impA = await importPackages(db, {
      project_slug: slugA,
      packages: [
        {
          key: "PK-A",
          title: "Pkg A",
          plan_path: repoA.planRelPath,
          priority_score: 100,
          depends_on: [],
          external_gates: [],
          destructive_gate: false
        }
      ]
    });
    const impB = await importPackages(db, {
      project_slug: slugB,
      packages: [
        {
          key: "PK-B",
          title: "Pkg B",
          plan_path: repoB.planRelPath,
          priority_score: 100,
          depends_on: [],
          external_gates: [],
          destructive_gate: false
        }
      ]
    });
    expect(impA.ok).toBe(true);
    expect(impB.ok).toBe(true);

    const worktreeRoot = path.join(repoA.rootDir, "shared-worktrees");
    const agentHome = path.join(repoA.rootDir, "shared-agent-home");

    let maxConcurrentImplement = 0;
    let currentImplement = 0;
    let bothEnteredResolve!: () => void;
    const bothEntered = new Promise<void>((resolve) => {
      bothEnteredResolve = resolve;
    });

    const apiClient: RunnerApiClient = {
      async reconcile() {
        return { recovered_run_ids: [], deploy_unknown_run_ids: [] };
      },
      async claim(input) {
        expect(input.max_concurrent_runs).toBe(2);
        const res = await claimNextRun(db, runnerId, {
          project_slugs: input.project_slugs,
          lease_ttl_sec: input.lease_ttl_sec ?? 90,
          max_concurrent_runs: input.max_concurrent_runs ?? 1,
          shared_merge_files_by_project: input.shared_merge_files_by_project,
          base_ref_sha_by_project: input.base_ref_sha_by_project
        });
        if (!res.claimed) return { claimed: false };
        const claimEv = await appendRedactedRunEvent(db, runnerId, {
          run_id: res.run.id,
          project_id: res.project.id,
          event_type: "run.claimed",
          level: "info",
          message: `Claimed run ${res.run.id}`
        });
        expect(claimEv.ok).toBe(true);
        return res;
      },
      async heartbeat(input) {
        const res = await recordRunnerHeartbeat(db, runnerId, {
          run_id: input.run_id,
          active_pgid: input.active_pgid,
          lease_ttl_sec: input.lease_ttl_sec ?? 90
        });
        if (!res.ok) throw new HttpApiError(res.status, res);
        return { ok: true, lease_expires_at: res.lease_expires_at };
      },
      async appendEvent(ev) {
        const res = await appendRedactedRunEvent(db, runnerId, {
          run_id: ev.run_id,
          project_id: ev.project_id,
          event_type: ev.event_type,
          level: ev.level ?? "info",
          message: ev.message,
          payload_json: ev.payload_json
        });
        if (!res.ok) throw new HttpApiError(res.status, res);
      },
      async transition(req: TransitionRequest) {
        const res = await transitionRun(db, runnerId, req);
        if (!res.ok) {
          throw new HttpApiError(res.status, {
            code: res.code,
            error: res.error,
            ...(res.details ?? {})
          });
        }
        return { run: res.run, staging_lock_released: res.staging_lock_released };
      },
      async checkScope(input) {
        const res = await checkRunScopeConflicts(db, runnerId, input.run_id, {
          changed_files: input.changed_files,
          shared_merge_files: input.shared_merge_files
        });
        if (!res.ok) throw new HttpApiError(res.status, res);
        return res.data;
      },
      async acquireStagingLock(projectId, runId) {
        const res = await acquireRunnerStagingLock(db, runnerId, {
          project_id: projectId,
          run_id: runId
        });
        if (!res.ok) throw new HttpApiError(res.status, res);
        return { acquired: res.acquired };
      },
      async releaseStagingLock(projectId, runId) {
        const res = await releaseRunnerStagingLock(db, runnerId, {
          project_id: projectId,
          run_id: runId
        });
        if (!res.ok) throw new HttpApiError(res.status, res);
        return { released: res.released };
      },
      async completeShip(i) {
        const res = await completeRunnerShip(db, runnerId, i);
        if (!res.ok) throw new HttpApiError(res.status, res);
        return {
          run_id: res.run_id,
          package_id: res.package_id,
          staging_lock_released: res.staging_lock_released
        };
      }
    };

    const config = runnerConfigSchema.parse({
      api: { base_url: "http://127.0.0.1:3200", runner_name: "par-daemon" },
      runner: {
        max_concurrent_runs: 2,
        max_concurrent_builds: 1,
        min_free_disk_gb: 0.001,
        heartbeat_interval_sec: 0.2,
        lease_ttl_sec: 90,
        max_fix_attempts: 2,
        max_revision_rounds: 3,
        worktree_root: worktreeRoot,
        agent_home: agentHome
      },
      provider_pools: [
        {
          id: "exec-pool",
          adapter: "mock-exec",
          family: "google",
          models_by_tier: { standard: "gemini-4-carbon-high" },
          roles: ["implement"],
          priority: 10,
          max_concurrency: 2
        },
        {
          id: "rev-pool",
          adapter: "mock-rev",
          family: "deepseek",
          models_by_tier: { standard: "deepseek/deepseek-v4-pro", review: "deepseek/deepseek-v4-pro" },
          roles: ["audit", "review", "premerge"],
          priority: 20,
          max_concurrency: 2
        }
      ],
      projects: {
        [slugA]: {
          repo_path: repoA.repoDir,
          base_ref: "main",
          has_remote: false,
          phase_verify_cmds: ["true"],
          verify_cmds: ["true"]
        },
        [slugB]: {
          repo_path: repoB.repoDir,
          base_ref: "main",
          has_remote: false,
          phase_verify_cmds: ["true"],
          verify_cmds: ["true"]
        }
      }
    });

    const adapters = new Map<string, AgentAdapter>([
      [
        "mock-exec",
        {
          name: "mock-exec",
          capabilities: ["implement"],
          async run(input) {
            currentImplement += 1;
            maxConcurrentImplement = Math.max(maxConcurrentImplement, currentImplement);
            if (currentImplement >= 2) {
              bothEnteredResolve();
            }
            // Wait up to 3s for the sibling run to enter implement concurrently
            await Promise.race([bothEntered, sleep(3000)]);
            await sleep(80);
            const abs = path.join(input.cwd, "src/feature.ts");
            await fs.mkdir(path.dirname(abs), { recursive: true });
            await fs.writeFile(abs, `export const ok = true;\n`, "utf8");
            currentImplement -= 1;
            return {
              stdout: "ok",
              stderr: "",
              exitCode: 0,
              durationMs: 80,
              model: input.model,
              family: "google"
            };
          }
        }
      ],
      [
        "mock-rev",
        {
          name: "mock-rev",
          capabilities: ["audit", "review"],
          async run(input) {
            if (input.role === "audit") {
              const planMatch = /Target Plan \(([^)]+)\)/.exec(input.prompt);
              return {
                stdout: JSON.stringify({
                  status: "ready",
                  plan_path: planMatch?.[1] ?? "plans/a.md",
                  scope_files: ["src/feature.ts"],
                  open_questions: []
                }),
                stderr: "",
                exitCode: 0,
                durationMs: 5,
                model: input.model,
                family: "deepseek"
              };
            }
            const isPremerge = input.prompt.toLowerCase().includes("premerge");
            return {
              stdout: JSON.stringify(
                isPremerge ? GREEN_PREMERGE : { verdict: "APPROVED", summary: "ok", findings: [] }
              ),
              stderr: "",
              exitCode: 0,
              durationMs: 5,
              model: input.model,
              family: "deepseek"
            };
          }
        }
      ]
    ]);

    const daemon = new ShipQueueDaemon({
      config,
      apiClient,
      adapters,
      pollIntervalMs: 30
    });

    const dispatched = await daemon.dispatchAvailableSlots();
    expect(dispatched.launchedRunIds).toHaveLength(2);
    const [runIdA, runIdB] = dispatched.launchedRunIds as [string, string];

    await daemon.waitForActiveRuns();

    expect(maxConcurrentImplement).toBe(2);

    // Real SQL proof against test PostgreSQL (:55434) that run_events intervals strictly overlap
    const sqlRes = await pool.query<{
      project_id: string;
      run_id: string;
      min_at: Date;
      max_at: Date;
      ev_count: string;
    }>(
      `SELECT project_id, run_id, min(created_at) AS min_at, max(created_at) AS max_at, count(*)::text AS ev_count
       FROM run_events
       WHERE run_id = ANY($1::uuid[])
       GROUP BY project_id, run_id
       ORDER BY min(created_at) ASC`,
      [[runIdA, runIdB]]
    );
    expect(sqlRes.rows).toHaveLength(2);
    const [firstRow, secondRow] = sqlRes.rows as [
      { min_at: Date; max_at: Date },
      { min_at: Date; max_at: Date }
    ];
    expect(Math.max(firstRow.min_at.getTime(), secondRow.min_at.getTime())).toBeLessThan(
      Math.min(firstRow.max_at.getTime(), secondRow.max_at.getTime())
    );
  });

  it("2. BuildSemaphore(1) serializes 2 parallel builds and honors AbortSignal while waiting", async () => {
    const sem = new BuildSemaphore(1);
    let active = 0;
    let maxActive = 0;
    const order: string[] = [];

    const runBuild = (label: string, ms: number) =>
      sem.withPermit(async () => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        order.push(`start:${label}`);
        await sleep(ms);
        order.push(`end:${label}`);
        active -= 1;
      });

    const abortCtrl = new AbortController();
    const p1 = runBuild("b1", 60);
    // Queue an abortable waiter between b1 and b2
    const pAborted = sem.withPermit(async () => {
      order.push("should-not-run");
    }, abortCtrl.signal);
    const p2 = runBuild("b2", 30);

    await sleep(10);
    expect(sem.activeCount).toBe(1);
    expect(sem.waitingCount).toBe(2);

    abortCtrl.abort(new Error("lease lost"));
    await expect(pAborted).rejects.toThrow(/lease lost|abort/i);

    await Promise.all([p1, p2]);
    expect(maxActive).toBe(1);
    expect(sem.activeCount).toBe(0);
    expect(sem.waitingCount).toBe(0);
    expect(order).toEqual(["start:b1", "end:b1", "start:b2", "end:b2"]);
  });

  it("3. PoolSemaphore(2) allows 2 concurrent calls on same pool_id and blocks 3rd without blocking another pool_id", async () => {
    const poolSem = new PoolSemaphore([
      { id: "local-qwen", max_concurrency: 2 },
      { id: "agy-gemini", max_concurrency: 1 }
    ]);

    let qwenActive = 0;
    let qwenMaxActive = 0;
    let geminiRanDuringQwenFull = false;

    const runQwen = () =>
      poolSem.withPermit("local-qwen", async () => {
        qwenActive += 1;
        qwenMaxActive = Math.max(qwenMaxActive, qwenActive);
        await sleep(60);
        qwenActive -= 1;
      });

    const p1 = runQwen();
    const p2 = runQwen();
    const p3 = runQwen();

    await sleep(15);
    expect(poolSem.getActiveCount("local-qwen")).toBe(2);
    expect(poolSem.getWaitingCount("local-qwen")).toBe(1);

    // Different pool_id runs immediately
    await poolSem.withPermit("agy-gemini", async () => {
      geminiRanDuringQwenFull = poolSem.getActiveCount("local-qwen") === 2;
    });

    await Promise.all([p1, p2, p3]);
    expect(qwenMaxActive).toBe(2);
    expect(geminiRanDuringQwenFull).toBe(true);
    expect(poolSem.getActiveCount("local-qwen")).toBe(0);
  });

  it("4. actual diff breaching scope_files into active neighbor reverts conflicting step, transitions EXECUTING->WAITING_SCOPE with expanded scope_files_json, and does not loop", async () => {
    const repo = await createTempGitRepoWithPlan({
      planMarkdown: "# Plan B\n\n## Фаза 1. Edit own and neighbor - `[ ]`\n- edit\n",
      planRelPath: "plans/b.md",
      extraFiles: {
        "src/own.ts": "export const own = 1;\n",
        "src/neighbor.ts": "export const neighbor = 1;\n"
      }
    });
    tempDirs.push(repo.rootDir);

    const baseSha = await getHeadSha(repo.repoDir);
    const runId = crypto.randomUUID();
    const projectId = crypto.randomUUID();
    const packageId = crypto.randomUUID();
    const nowIso = new Date().toISOString();

    const transitions: TransitionRequest[] = [];
    const events: Array<{ event_type: string; message: string; payload_json?: unknown }> = [];
    let currentStatus: PackageRunStatus = "EXECUTING";
    let storedScope: string[] = ["src/own.ts"];

    const apiClient: RunnerApiClient = {
      async reconcile() {
        return { recovered_run_ids: [], deploy_unknown_run_ids: [] };
      },
      async claim(): Promise<ClaimResponse> {
        return { claimed: false };
      },
      async heartbeat() {
        return { ok: true, lease_expires_at: new Date(Date.now() + 90_000).toISOString() };
      },
      async appendEvent(ev) {
        events.push({ event_type: ev.event_type, message: ev.message, payload_json: ev.payload_json });
      },
      async checkScope(input) {
        const neighborOwned = new Set(["src/neighbor.ts"]);
        const outOfScope = input.changed_files.filter((f) => !storedScope.includes(f));
        const conflicting = outOfScope.filter((f) => neighborOwned.has(f));
        return {
          conflict: conflicting.length > 0,
          out_of_scope_files: outOfScope,
          conflicting_files: conflicting,
          conflicting_run_ids: conflicting.length > 0 ? ["neighbor-run-1"] : [],
          merged_scope_files: Array.from(new Set([...storedScope, ...outOfScope])).sort()
        };
      },
      async transition(req) {
        transitions.push(req);
        currentStatus = req.to_status;
        if (req.scope_files_json) {
          storedScope = Array.from(new Set([...storedScope, ...req.scope_files_json])).sort();
        }
        return {
          run: {
            id: runId,
            package_id: packageId,
            project_id: projectId,
            status: currentStatus,
            attempt_no: 1,
            revision_no: 0,
            runner_id: currentStatus === "WAITING_SCOPE" ? null : "runner-1",
            lease_expires_at: null,
            base_trunk_sha: baseSha,
            head_commit_sha: req.head_commit_sha ?? null,
            stage_verified_sha: null,
            plan_sha256: null,
            stage_url: null,
            rollback_target_sha: null,
            min_compatible_rollback_sha: null,
            has_contract_migration: false,
            premerge_verdict_json: null,
            scope_files_json: storedScope,
            created_at: nowIso,
            updated_at: nowIso
          },
          staging_lock_released: false
        };
      },
      async acquireStagingLock() {
        return { acquired: true };
      },
      async releaseStagingLock() {
        return { released: true };
      },
      async completeShip(i) {
        return { run_id: i.run_id, package_id: i.package_id, staging_lock_released: true };
      }
    };

    const config: RunnerConfig = repo.makeRunnerConfig("acme-scope");
    let capturedWtHeadAfterBreach: string | null = null;
    let neighborContentOnBranch: string | null = null;

    const adapters = repo.makeMockAdapters({
      planPath: repo.planRelPath,
      onImplement: async (cwd) => {
        // Executor touches both its own file and active neighbor's file
        await fs.writeFile(path.join(cwd, "src/own.ts"), "export const own = 2;\n", "utf8");
        await fs.writeFile(path.join(cwd, "src/neighbor.ts"), "export const neighbor = 999;\n", "utf8");
      }
    });

    const harness = new HarnessRunner({ apiClient, config, adapters });

    const claimed: ClaimedWorkResponse = {
      claimed: true,
      mode: "plan",
      run: {
        id: runId,
        package_id: packageId,
        project_id: projectId,
        status: "EXECUTING",
        attempt_no: 1,
        revision_no: 0,
        runner_id: "runner-1",
        lease_expires_at: new Date(Date.now() + 90_000).toISOString(),
        base_trunk_sha: baseSha,
        head_commit_sha: null,
        stage_verified_sha: null,
        plan_sha256: "planhash",
        stage_url: null,
        rollback_target_sha: null,
        min_compatible_rollback_sha: null,
        has_contract_migration: false,
        premerge_verdict_json: null,
        scope_files_json: ["src/own.ts"],
        created_at: nowIso,
        updated_at: nowIso
      },
      package: {
        id: packageId,
        project_id: projectId,
        key: "PK-B",
        title: "Pkg B",
        plan_path: repo.planRelPath,
        audit_path: null,
        status: "EXECUTING",
        priority_score: 90,
        destructive_gate: false,
        created_at: nowIso,
        updated_at: nowIso
      },
      project: {
        id: projectId,
        slug: "acme-scope",
        name: "Acme",
        stage_url_template: null,
        active_staging_run_id: null,
        last_event_seq: 0,
        created_at: nowIso
      },
      revision_draft: [],
      checkpoints: [],
      approved_protected_commit_sha: null
    };

    const outcome = await harness.executeClaimedRun(claimed);
    expect(outcome.status).toBe("WAITING_SCOPE");

    const wsTransition = transitions.find((t) => t.to_status === "WAITING_SCOPE");
    expect(wsTransition).toBeDefined();
    expect(wsTransition!.scope_files_json).toEqual(
      expect.arrayContaining(["src/own.ts", "src/neighbor.ts"])
    );
    expect(wsTransition!.head_commit_sha).toBe(baseSha);
    expect(events.some((e) => e.event_type === "scope.breach.deferred")).toBe(true);

    // Verify branch HEAD did NOT commit the reverted conflicting change
    const branchName = `shipqueue/pk-b-a1-${runId.slice(0, 8)}`;
    capturedWtHeadAfterBreach = (await runGit(repo.repoDir, ["rev-parse", branchName])).stdout.trim();
    expect(capturedWtHeadAfterBreach).toBe(baseSha);
    neighborContentOnBranch = (
      await runGit(repo.repoDir, ["show", `${branchName}:src/neighbor.ts`])
    ).stdout;
    expect(neighborContentOnBranch).toBe("export const neighbor = 1;\n");
  });

  it("5. two parallel branches already committed conflicting edits to a shared_merge_file -> rebaseOntoBase resolves strictly shared_merge_files + regenerate cmd succeeds; non-shared conflict aborts -> CONFLICT_BLOCKED", async () => {
    const repo = await createTempGitRepoWithPlan({
      planMarkdown: "# Plan\n\n## Фаза 1. Shared merge - `[ ]`\n- edit\n",
      extraFiles: {
        "src/release-list.ts": "export const RELEASES = [\n  'v1: init',\n];\n",
        "src/feature-a.ts": "export const a = 0;\n",
        "src/feature-b.ts": "export const b = 0;\n"
      }
    });
    tempDirs.push(repo.rootDir);

    const baseSha = await getHeadSha(repo.repoDir);

    // Branch B forks from baseSha and commits BOTH its own feature AND an edit to src/release-list.ts
    const wtB = path.join(repo.rootDir, "wt-b");
    await runGit(repo.repoDir, ["worktree", "add", "-b", "branch-b", wtB, baseSha]);
    await fs.writeFile(path.join(wtB, "src/feature-b.ts"), "export const b = 2;\n", "utf8");
    await fs.writeFile(
      path.join(wtB, "src/release-list.ts"),
      "export const RELEASES = [\n  'v1: init',\n  'v2: feature B',\n];\n",
      "utf8"
    );
    await runGit(wtB, ["add", "-A"]);
    await runGit(wtB, ["commit", "-m", "feat: B + release entry"]);

    // Meanwhile main advances with Package A committing its own feature AND conflicting line in src/release-list.ts
    await fs.writeFile(path.join(repo.repoDir, "src/feature-a.ts"), "export const a = 1;\n", "utf8");
    await fs.writeFile(
      path.join(repo.repoDir, "src/release-list.ts"),
      "export const RELEASES = [\n  'v1: init',\n  'v2: feature A',\n];\n",
      "utf8"
    );
    await runGit(repo.repoDir, ["add", "-A"]);
    await runGit(repo.repoDir, ["commit", "-m", "feat: A + release entry"]);
    const newMainSha = await getHeadSha(repo.repoDir);

    // 5a. rebaseOntoBase WITH sharedMergeFiles resolves cleanly using --ours on src/release-list.ts
    const rebased = await rebaseOntoBase(wtB, "main", {
      sharedMergeFiles: ["src/release-list.ts"]
    });
    expect(rebased.ok).toBe(true);
    if (rebased.ok) {
      expect(rebased.resolvedSharedMergeFiles).toEqual(["src/release-list.ts"]);
    }

    // Verify feature-b.ts is preserved and release-list.ts has main's version before regeneration
    expect(await fs.readFile(path.join(wtB, "src/feature-b.ts"), "utf8")).toBe(
      "export const b = 2;\n"
    );
    expect(await fs.readFile(path.join(wtB, "src/release-list.ts"), "utf8")).toContain(
      "v2: feature A"
    );

    // 5b. End-to-end through executeShipFlow with shared_merge_regenerate_cmds
    const wtShip = path.join(repo.rootDir, "wt-ship");
    await runGit(repo.repoDir, ["worktree", "add", "-b", "branch-ship", wtShip, baseSha]);
    await fs.writeFile(path.join(wtShip, "src/feature-b.ts"), "export const b = 42;\n", "utf8");
    await fs.writeFile(
      path.join(wtShip, "src/release-list.ts"),
      "export const RELEASES = [\n  'v1: init',\n  'v2: ship branch',\n];\n",
      "utf8"
    );
    await runGit(wtShip, ["add", "-A"]);
    await runGit(wtShip, ["commit", "-m", "feat: ship branch + release entry"]);
    // Add a second commit touching ONLY the shared_merge_file to verify multi-commit rebase + empty-commit skip
    await fs.writeFile(
      path.join(wtShip, "src/release-list.ts"),
      "export const RELEASES = [\n  'v1: init',\n  'v2: ship branch v2',\n];\n",
      "utf8"
    );
    await runGit(wtShip, ["add", "-A"]);
    await runGit(wtShip, ["commit", "-m", "chore: second commit on shared_merge_file only"]);
    const shipHeadBefore = await getHeadSha(wtShip);

    const shipTransitions: TransitionRequest[] = [];
    const shipApi: RunnerApiClient = {
      async reconcile() {
        return { recovered_run_ids: [], deploy_unknown_run_ids: [] };
      },
      async claim() {
        return { claimed: false };
      },
      async heartbeat() {
        return { ok: true, lease_expires_at: new Date(Date.now() + 90_000).toISOString() };
      },
      async appendEvent() {},
      async transition(req) {
        shipTransitions.push(req);
        return {
          run: {
            id: req.run_id,
            package_id: "pkg-1",
            project_id: "proj-1",
            status: req.to_status,
            attempt_no: 1,
            revision_no: 0,
            runner_id: null,
            lease_expires_at: null,
            base_trunk_sha: req.base_trunk_sha ?? null,
            head_commit_sha: req.head_commit_sha ?? null,
            stage_verified_sha: null,
            plan_sha256: null,
            stage_url: null,
            rollback_target_sha: null,
            min_compatible_rollback_sha: null,
            has_contract_migration: false,
            premerge_verdict_json: null,
            created_at: new Date().toISOString(),
            updated_at: new Date().toISOString()
          },
          staging_lock_released: false
        };
      },
      async acquireStagingLock() {
        return { acquired: true };
      },
      async releaseStagingLock() {
        return { released: true };
      },
      async completeShip(i) {
        return { run_id: i.run_id, package_id: i.package_id, staging_lock_released: true };
      }
    };

    const shipCfg = repo.makeRunnerConfig("shared-ship", {
      shared_merge_files: ["src/release-list.ts"],
      shared_merge_regenerate_cmds: [
        `node -e "const fs=require('fs'); const t=fs.readFileSync('src/release-list.ts','utf8'); fs.writeFileSync('src/release-list.ts', t.replace('];', \\"  'v3: regenerated',\\\\n];\\"));"`
      ]
    }).projects["shared-ship"]!;

    const shipRes = await executeShipFlow({
      apiClient: shipApi,
      prodAdapter: new ShellProdAdapter(),
      project: {
        id: "proj-1",
        slug: "shared-ship",
        name: "Shared Ship",
        stage_url_template: null,
        active_staging_run_id: null,
        last_event_seq: 0,
        created_at: new Date().toISOString()
      },
      pkg: {
        id: "pkg-1",
        project_id: "proj-1",
        key: "PK-S",
        title: "Pkg S",
        plan_path: repo.planRelPath,
        audit_path: null,
        status: "SHIPPING",
        priority_score: 100,
        destructive_gate: false,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString()
      },
      run: {
        id: "run-1",
        package_id: "pkg-1",
        project_id: "proj-1",
        status: "SHIPPING",
        attempt_no: 1,
        revision_no: 0,
        runner_id: "runner-1",
        lease_expires_at: new Date(Date.now() + 90_000).toISOString(),
        base_trunk_sha: baseSha,
        head_commit_sha: shipHeadBefore,
        stage_verified_sha: shipHeadBefore,
        plan_sha256: null,
        stage_url: null,
        rollback_target_sha: null,
        min_compatible_rollback_sha: null,
        has_contract_migration: false,
        premerge_verdict_json: GREEN_PREMERGE,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString()
      },
      projectConfig: shipCfg,
      worktreePath: wtShip,
      buildSemaphore: new BuildSemaphore(1),
      agentHomeBaseDir: path.join(repo.rootDir, "agent-home")
    });

    // Clean rebase + regeneration -> VERIFYING (NOT CONFLICT_BLOCKED!)
    expect(shipRes.outcome).toBe("rebased_needs_reverify");
    expect(shipRes.status).toBe("VERIFYING");
    if (shipRes.outcome === "rebased_needs_reverify") {
      expect(shipRes.newBaseTrunkSha).toBe(newMainSha);
    }
    const regenContent = await fs.readFile(path.join(wtShip, "src/release-list.ts"), "utf8");
    expect(regenContent).toContain("v2: feature A");
    expect(regenContent).toContain("v3: regenerated");
    expect(shipTransitions.some((t) => t.to_status === "CONFLICT_BLOCKED")).toBe(false);

    // 5c. Conflict touching a file OUTSIDE shared_merge_files -> rebase --abort -> ok: false (CONFLICT_BLOCKED)
    const wtConflict = path.join(repo.rootDir, "wt-conflict");
    await runGit(repo.repoDir, ["worktree", "add", "-b", "branch-conflict", wtConflict, baseSha]);
    await fs.writeFile(path.join(wtConflict, "src/feature-a.ts"), "export const a = 999;\n", "utf8");
    await fs.writeFile(
      path.join(wtConflict, "src/release-list.ts"),
      "export const RELEASES = [\n  'v1: init',\n  'v2: conflict',\n];\n",
      "utf8"
    );
    await runGit(wtConflict, ["add", "-A"]);
    await runGit(wtConflict, ["commit", "-m", "feat: conflict on non-shared file"]);

    const failedRebase = await rebaseOntoBase(wtConflict, "main", {
      sharedMergeFiles: ["src/release-list.ts"]
    });
    expect(failedRebase.ok).toBe(false);
    // Ensure rebase was cleanly aborted (no rebase-merge state left behind)
    const st = await runGit(wtConflict, ["status", "--porcelain"]);
    expect(st.stdout.trim()).toBe("");
  });

  it("6. Defect 1: conflict in shared_merge_files with EMPTY shared_merge_regenerate_cmds fails closed to CONFLICT_BLOCKED instead of silently dropping branch edits", async () => {
    const repo = await createTempGitRepoWithPlan({
      planMarkdown: "# Plan\n\n## Фаза 1. Shared no regen - `[ ]`\n- edit\n",
      extraFiles: {
        "src/release-list.ts": "export const RELEASES = [\n  'v1: init',\n];\n"
      }
    });
    tempDirs.push(repo.rootDir);

    const baseSha = await getHeadSha(repo.repoDir);

    // Branch commits an edit to src/release-list.ts
    const wtShip = path.join(repo.rootDir, "wt-no-regen");
    await runGit(repo.repoDir, ["worktree", "add", "-b", "branch-no-regen", wtShip, baseSha]);
    await fs.writeFile(
      path.join(wtShip, "src/release-list.ts"),
      "export const RELEASES = [\n  'v1: init',\n  'v2: branch entry that must not be silently dropped',\n];\n",
      "utf8"
    );
    await runGit(wtShip, ["add", "-A"]);
    await runGit(wtShip, ["commit", "-m", "feat: branch release entry"]);
    const shipHead = await getHeadSha(wtShip);

    // Main advances with a conflicting edit to src/release-list.ts
    await fs.writeFile(
      path.join(repo.repoDir, "src/release-list.ts"),
      "export const RELEASES = [\n  'v1: init',\n  'v2: main entry',\n];\n",
      "utf8"
    );
    await runGit(repo.repoDir, ["add", "-A"]);
    await runGit(repo.repoDir, ["commit", "-m", "feat: main release entry"]);

    const transitions: TransitionRequest[] = [];
    const api: RunnerApiClient = {
      async reconcile() {
        return { recovered_run_ids: [], deploy_unknown_run_ids: [] };
      },
      async claim() {
        return { claimed: false };
      },
      async heartbeat() {
        return { ok: true, lease_expires_at: new Date(Date.now() + 90_000).toISOString() };
      },
      async appendEvent() {},
      async transition(req) {
        transitions.push(req);
        return {
          run: {
            id: req.run_id,
            package_id: "pkg-nr",
            project_id: "proj-nr",
            status: req.to_status,
            attempt_no: 1,
            revision_no: 0,
            runner_id: null,
            lease_expires_at: null,
            base_trunk_sha: req.base_trunk_sha ?? null,
            head_commit_sha: req.head_commit_sha ?? null,
            stage_verified_sha: null,
            plan_sha256: null,
            stage_url: null,
            rollback_target_sha: null,
            min_compatible_rollback_sha: null,
            has_contract_migration: false,
            premerge_verdict_json: null,
            created_at: new Date().toISOString(),
            updated_at: new Date().toISOString()
          },
          staging_lock_released: false
        };
      },
      async acquireStagingLock() {
        return { acquired: true };
      },
      async releaseStagingLock() {
        return { released: true };
      },
      async completeShip(i) {
        return { run_id: i.run_id, package_id: i.package_id, staging_lock_released: true };
      }
    };

    const projectConfig = repo.makeRunnerConfig("no-regen", {
      shared_merge_files: ["src/release-list.ts"],
      shared_merge_regenerate_cmds: []
    }).projects["no-regen"]!;

    const shipRes = await executeShipFlow({
      apiClient: api,
      prodAdapter: new ShellProdAdapter(),
      project: {
        id: "proj-nr",
        slug: "no-regen",
        name: "No Regen",
        stage_url_template: null,
        active_staging_run_id: null,
        last_event_seq: 0,
        created_at: new Date().toISOString()
      },
      pkg: {
        id: "pkg-nr",
        project_id: "proj-nr",
        key: "PK-NR",
        title: "No Regen Pkg",
        plan_path: repo.planRelPath,
        audit_path: null,
        status: "SHIPPING",
        priority_score: 100,
        destructive_gate: false,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString()
      },
      run: {
        id: "run-nr",
        package_id: "pkg-nr",
        project_id: "proj-nr",
        status: "SHIPPING",
        attempt_no: 1,
        revision_no: 0,
        runner_id: "runner-1",
        lease_expires_at: new Date(Date.now() + 90_000).toISOString(),
        base_trunk_sha: baseSha,
        head_commit_sha: shipHead,
        stage_verified_sha: shipHead,
        plan_sha256: null,
        stage_url: null,
        rollback_target_sha: null,
        min_compatible_rollback_sha: null,
        has_contract_migration: false,
        premerge_verdict_json: GREEN_PREMERGE,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString()
      },
      projectConfig,
      worktreePath: wtShip
    });

    expect(shipRes.outcome).toBe("conflict_blocked");
    expect(shipRes.status).toBe("CONFLICT_BLOCKED");
    expect(transitions.some((t) => t.to_status === "CONFLICT_BLOCKED")).toBe(true);
    // Branch's commit must remain intact (not silently wiped by --ours)
    expect(await fs.readFile(path.join(wtShip, "src/release-list.ts"), "utf8")).toContain(
      "branch entry that must not be silently dropped"
    );
  });

  it("7. Defect 2: WAITING_SCOPE -> EXECUTING with head_commit_sha=null resets any stale pre-existing branch to base_ref", async () => {
    const repo = await createTempGitRepoWithPlan({
      planMarkdown: "# Plan Stale\n\n## Фаза 1. Clean start - `[ ]`\n- add\n",
      planRelPath: "plans/stale.md"
    });
    tempDirs.push(repo.rootDir);

    const baseSha = await getHeadSha(repo.repoDir);
    const runId = crypto.randomUUID();
    const projectId = crypto.randomUUID();
    const packageId = crypto.randomUUID();
    const nowIso = new Date().toISOString();

    // Seed a stale pre-existing branch for this runId with an unwanted file
    const branchName = `shipqueue/pk-stale-a1-${runId.slice(0, 8)}`;
    const seedWt = path.join(repo.rootDir, "seed-stale-wt");
    await runGit(repo.repoDir, ["worktree", "add", "-b", branchName, seedWt, baseSha]);
    await fs.writeFile(path.join(seedWt, "stale-leftover.txt"), "stale garbage\n", "utf8");
    await runGit(seedWt, ["add", "-A"]);
    await runGit(seedWt, ["commit", "-m", "stale leftover commit"]);
    await runGit(repo.repoDir, ["worktree", "remove", "--force", seedWt]);

    let sawStaleFileInImplement = false;
    const apiClient: RunnerApiClient = {
      async reconcile() {
        return { recovered_run_ids: [], deploy_unknown_run_ids: [] };
      },
      async claim() {
        return { claimed: false };
      },
      async heartbeat() {
        return { ok: true, lease_expires_at: new Date(Date.now() + 90_000).toISOString() };
      },
      async appendEvent() {},
      async transition(req) {
        return {
          run: {
            id: runId,
            package_id: packageId,
            project_id: projectId,
            status: req.to_status,
            attempt_no: 1,
            revision_no: 0,
            runner_id: "runner-1",
            lease_expires_at: null,
            base_trunk_sha: req.base_trunk_sha ?? baseSha,
            head_commit_sha: req.head_commit_sha ?? null,
            stage_verified_sha: null,
            plan_sha256: null,
            stage_url: null,
            rollback_target_sha: null,
            min_compatible_rollback_sha: null,
            has_contract_migration: false,
            premerge_verdict_json: req.premerge_verdict_json ?? null,
            created_at: nowIso,
            updated_at: nowIso
          },
          staging_lock_released: false
        };
      },
      async acquireStagingLock() {
        return { acquired: true };
      },
      async releaseStagingLock() {
        return { released: true };
      },
      async completeShip(i) {
        return { run_id: i.run_id, package_id: i.package_id, staging_lock_released: true };
      }
    };

    const config = repo.makeRunnerConfig("acme-stale");
    const adapters = repo.makeMockAdapters({
      planPath: repo.planRelPath,
      onImplement: async (cwd) => {
        try {
          await fs.access(path.join(cwd, "stale-leftover.txt"));
          sawStaleFileInImplement = true;
        } catch {
          sawStaleFileInImplement = false;
        }
        await fs.mkdir(path.join(cwd, "src"), { recursive: true });
        await fs.writeFile(path.join(cwd, "src/feature.ts"), "export const clean = true;\n", "utf8");
      }
    });

    const harness = new HarnessRunner({ apiClient, config, adapters });
    const outcome = await harness.executeClaimedRun({
      claimed: true,
      mode: "plan",
      run: {
        id: runId,
        package_id: packageId,
        project_id: projectId,
        status: "EXECUTING",
        attempt_no: 1,
        revision_no: 0,
        runner_id: "runner-1",
        lease_expires_at: new Date(Date.now() + 90_000).toISOString(),
        base_trunk_sha: baseSha,
        head_commit_sha: null,
        stage_verified_sha: null,
        plan_sha256: "planhash",
        stage_url: null,
        rollback_target_sha: null,
        min_compatible_rollback_sha: null,
        has_contract_migration: false,
        premerge_verdict_json: null,
        scope_files_json: ["src/feature.ts"],
        created_at: nowIso,
        updated_at: nowIso
      },
      package: {
        id: packageId,
        project_id: projectId,
        key: "PK-STALE",
        title: "Stale Branch Wake",
        plan_path: repo.planRelPath,
        audit_path: null,
        status: "EXECUTING",
        priority_score: 100,
        destructive_gate: false,
        created_at: nowIso,
        updated_at: nowIso
      },
      project: {
        id: projectId,
        slug: "acme-stale",
        name: "Acme Stale",
        stage_url_template: null,
        active_staging_run_id: null,
        last_event_seq: 0,
        created_at: nowIso
      },
      revision_draft: [],
      checkpoints: [],
      approved_protected_commit_sha: null
    });

    expect(outcome.status).toBe("READY_FOR_STAGING");
    expect(sawStaleFileInImplement).toBe(false);
    const showStale = await runGit(repo.repoDir, ["cat-file", "-e", `${branchName}:stale-leftover.txt`], {
      allowFailure: true
    });
    expect(showStale.exitCode).not.toBe(0);
  });

  it("8. Defect 4: scope.breach.deferred after an intra-phase rebase restores consistent (head_commit_sha, base_trunk_sha) pair", async () => {
    const repo = await createTempGitRepoWithPlan({
      planMarkdown: "# Plan Rebase Breach\n\n## Фаза 1. Two attempts - `[ ]`\n- edit\n",
      planRelPath: "plans/rb.md",
      extraFiles: {
        "src/own.ts": "export const own = 1;\n",
        "src/neighbor.ts": "export const neighbor = 1;\n",
        "src/unrelated.ts": "export const u = 1;\n"
      }
    });
    tempDirs.push(repo.rootDir);

    const trunkSha1 = await getHeadSha(repo.repoDir);
    const runId = crypto.randomUUID();
    const projectId = crypto.randomUUID();
    const packageId = crypto.randomUUID();
    const nowIso = new Date().toISOString();

    const transitions: TransitionRequest[] = [];
    const storedScope = ["src/own.ts"];

    const apiClient: RunnerApiClient = {
      async reconcile() {
        return { recovered_run_ids: [], deploy_unknown_run_ids: [] };
      },
      async claim() {
        return { claimed: false };
      },
      async heartbeat() {
        return { ok: true, lease_expires_at: new Date(Date.now() + 90_000).toISOString() };
      },
      async appendEvent() {},
      async checkScope(input) {
        const outOfScope = input.changed_files.filter((f) => !storedScope.includes(f));
        const conflicting = outOfScope.filter((f) => f === "src/neighbor.ts");
        return {
          conflict: conflicting.length > 0,
          out_of_scope_files: outOfScope,
          conflicting_files: conflicting,
          conflicting_run_ids: conflicting.length > 0 ? ["neighbor-run"] : [],
          merged_scope_files: Array.from(new Set([...storedScope, ...outOfScope])).sort()
        };
      },
      async transition(req) {
        transitions.push(req);
        return {
          run: {
            id: runId,
            package_id: packageId,
            project_id: projectId,
            status: req.to_status,
            attempt_no: 1,
            revision_no: 0,
            runner_id: req.to_status === "WAITING_SCOPE" ? null : "runner-1",
            lease_expires_at: null,
            base_trunk_sha: req.base_trunk_sha ?? null,
            head_commit_sha: req.head_commit_sha ?? null,
            stage_verified_sha: null,
            plan_sha256: null,
            stage_url: null,
            rollback_target_sha: null,
            min_compatible_rollback_sha: null,
            has_contract_migration: false,
            premerge_verdict_json: null,
            scope_files_json: req.scope_files_json ?? storedScope,
            created_at: nowIso,
            updated_at: nowIso
          },
          staging_lock_released: false
        };
      },
      async acquireStagingLock() {
        return { acquired: true };
      },
      async releaseStagingLock() {
        return { released: true };
      },
      async completeShip(i) {
        return { run_id: i.run_id, package_id: i.package_id, staging_lock_released: true };
      }
    };

    let implementAttempt = 0;
    const config = repo.makeRunnerConfig("acme-rb-breach", { max_fix_attempts: 2 });
    const adapters = new Map<string, AgentAdapter>([
      [
        "mock-codex",
        {
          name: "mock-codex",
          capabilities: ["implement"],
          async run(input) {
            implementAttempt += 1;
            if (implementAttempt === 1) {
              // Attempt 1: edit own file, AND advance main cleanly so syncRebaseIfBaseMoved() moves baseTrunkSha to trunkSha2
              await fs.writeFile(path.join(input.cwd, "src/own.ts"), "export const own = 2;\n", "utf8");
              await fs.writeFile(
                path.join(repo.repoDir, "src/unrelated.ts"),
                "export const u = 2;\n",
                "utf8"
              );
              await runGit(repo.repoDir, ["add", "-A"]);
              await runGit(repo.repoDir, ["commit", "-m", "main advances during phase"]);
            } else {
              // Attempt 2: after rebase + reviewer CHANGES_REQUESTED, agent breaches neighbor scope
              await fs.writeFile(
                path.join(input.cwd, "src/neighbor.ts"),
                "export const neighbor = 999;\n",
                "utf8"
              );
            }
            return {
              stdout: "ok",
              stderr: "",
              exitCode: 0,
              durationMs: 5,
              model: input.model,
              family: "openai"
            };
          }
        }
      ],
      [
        "mock-claude",
        {
          name: "mock-claude",
          capabilities: ["review"],
          async run(input) {
            return {
              stdout: JSON.stringify({
                verdict: "CHANGES_REQUESTED",
                summary: "please adjust",
                findings: ["adjust"]
              }),
              stderr: "",
              exitCode: 0,
              durationMs: 5,
              model: input.model,
              family: "anthropic"
            };
          }
        }
      ]
    ]);

    const harness = new HarnessRunner({ apiClient, config, adapters });
    const outcome = await harness.executeClaimedRun({
      claimed: true,
      mode: "plan",
      run: {
        id: runId,
        package_id: packageId,
        project_id: projectId,
        status: "EXECUTING",
        attempt_no: 1,
        revision_no: 0,
        runner_id: "runner-1",
        lease_expires_at: new Date(Date.now() + 90_000).toISOString(),
        base_trunk_sha: trunkSha1,
        head_commit_sha: null,
        stage_verified_sha: null,
        plan_sha256: "planhash",
        stage_url: null,
        rollback_target_sha: null,
        min_compatible_rollback_sha: null,
        has_contract_migration: false,
        premerge_verdict_json: null,
        scope_files_json: ["src/own.ts"],
        created_at: nowIso,
        updated_at: nowIso
      },
      package: {
        id: packageId,
        project_id: projectId,
        key: "PK-RB",
        title: "Rebase Breach",
        plan_path: repo.planRelPath,
        audit_path: null,
        status: "EXECUTING",
        priority_score: 100,
        destructive_gate: false,
        created_at: nowIso,
        updated_at: nowIso
      },
      project: {
        id: projectId,
        slug: "acme-rb-breach",
        name: "Acme RB",
        stage_url_template: null,
        active_staging_run_id: null,
        last_event_seq: 0,
        created_at: nowIso
      },
      revision_draft: [],
      checkpoints: [],
      approved_protected_commit_sha: null
    });

    expect(outcome.status).toBe("WAITING_SCOPE");
    const ws = transitions.find((t) => t.to_status === "WAITING_SCOPE");
    expect(ws).toBeDefined();
    // Both head_commit_sha AND base_trunk_sha MUST roll back to trunkSha1 (consistent pair!)
    expect(ws!.head_commit_sha).toBe(trunkSha1);
    expect(ws!.base_trunk_sha).toBe(trunkSha1);
  });
});
