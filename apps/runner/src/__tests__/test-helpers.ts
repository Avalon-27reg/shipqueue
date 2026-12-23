import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { canTransition, type PackageRunStatus, type PremergeVerdict } from "@shipqueue/contracts";
import type { AgentAdapter } from "../adapters/index.js";
import type { ProjectConfig, RunnerConfig } from "../config.js";
import type {
  ClaimedWorkResponse,
  RunnerApiClient,
  TransitionRequest
} from "../engine/api-client.js";
import { runGit } from "../engine/git.js";

export interface TempRepoFixture {
  rootDir: string;
  repoDir: string;
  planRelPath: string;
  makeRunnerConfig: (
    slug: string,
    overrides?: Partial<ProjectConfig> & { max_fix_attempts?: number }
  ) => RunnerConfig;
  makeMockAdapters: (options: {
    planPath: string;
    editFileName?: string;
    editFileContent?: string;
    premergeVerdictOverride?: PremergeVerdict;
    onImplement?: (cwd: string) => Promise<void>;
  }) => Map<string, AgentAdapter>;
}

export async function createTempGitRepoWithPlan(options: {
  planMarkdown: string;
  planRelPath?: string;
  extraFiles?: Record<string, string>;
}): Promise<TempRepoFixture> {
  const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), "shipqueue-repo-"));
  const repoDir = path.join(rootDir, "repo");
  await fs.mkdir(repoDir, { recursive: true });

  await runGit(repoDir, ["init", "-b", "main"]);
  await runGit(repoDir, ["config", "user.name", "Test Author"]);
  await runGit(repoDir, ["config", "user.email", "test@example.com"]);

  const planRelPath = options.planRelPath ?? "plans/pkg-01.md";
  const planAbsPath = path.join(repoDir, planRelPath);
  await fs.mkdir(path.dirname(planAbsPath), { recursive: true });
  await fs.writeFile(planAbsPath, options.planMarkdown, "utf8");

  if (options.extraFiles) {
    for (const [rel, content] of Object.entries(options.extraFiles)) {
      const abs = path.join(repoDir, rel);
      await fs.mkdir(path.dirname(abs), { recursive: true });
      await fs.writeFile(abs, content, "utf8");
    }
  }

  await runGit(repoDir, ["add", "-A"]);
  await runGit(repoDir, ["commit", "-m", "initial commit"]);

  return {
    rootDir,
    repoDir,
    planRelPath,
    makeRunnerConfig(slug, overrides = {}) {
      const { max_fix_attempts, ...projOverrides } = overrides;
      return {
        api: {
          base_url: "http://127.0.0.1:3200",
          runner_name: "test-runner",
          token_env: "SHIPQUEUE_RUNNER_TOKEN"
        },
        runner: {
          max_concurrent_runs: 1,
          max_concurrent_builds: 1,
          min_free_disk_gb: 0.001,
          heartbeat_interval_sec: 0.2,
          lease_ttl_sec: 90,
          max_fix_attempts: max_fix_attempts ?? 2,
          max_revision_rounds: 3,
          worktree_root: path.join(rootDir, "worktrees"),
          agent_home: path.join(rootDir, "agent-home")
        },
        models: {
          executor: { adapter: "mock-codex", model: "gpt-6.1-sol" },
          reviewer: { adapter: "mock-claude", model: "claude-opus-5-5-high" },
          auditor: { adapter: "mock-deepseek", model: "deepseek/deepseek-v4-pro" }
        },
        projects: {
          [slug]: {
            repo_path: repoDir,
            base_ref: "main",
            has_remote: false,
            protected_paths: ["infra/deploy/**", "Dockerfile*"],
            budget_cap: {
              max_phase_minutes: 10,
              max_run_minutes: 30,
              max_tokens: 100_000
            },
            worktree_setup_cmds: [],
            phase_verify_cmds: ["true"],
            verify_cmds: ["true"],
            shared_merge_files: [],
            shared_merge_regenerate_cmds: [],
            ...projOverrides
          }
        }
      };
    },
    makeMockAdapters(opts) {
      let editCounter = 0;
      const defaultPremerge: PremergeVerdict = {
        regression: { status: "pass", evidence: "all unit and integration tests passed" },
        side_effects: { status: "pass", evidence: "no breaking contract changes" },
        think_ahead: { status: "pass", evidence: "empty, large, and concurrent paths checked" },
        compatibility: { status: "pass", evidence: "backward compatible" },
        floor_guard: { status: "pass", exit_code: 0 }
      };

      return new Map<string, AgentAdapter>([
        [
          "mock-deepseek",
          {
            name: "mock-deepseek",
            capabilities: ["audit", "review"],
            async run() {
              return {
                stdout: JSON.stringify({
                  status: "ready",
                  plan_path: opts.planPath,
                  scope_files: ["src/feature.ts"],
                  open_questions: []
                }),
                stderr: "",
                exitCode: 0,
                durationMs: 5,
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
              if (opts.onImplement) {
                await opts.onImplement(input.cwd);
              } else {
                editCounter += 1;
                const fileName = opts.editFileName ?? `src/feature-${editCounter}.txt`;
                const abs = path.join(input.cwd, fileName);
                await fs.mkdir(path.dirname(abs), { recursive: true });
                await fs.writeFile(
                  abs,
                  opts.editFileContent ?? `implemented step ${editCounter}\n`,
                  "utf8"
                );
              }
              return {
                stdout: "implemented",
                stderr: "",
                exitCode: 0,
                durationMs: 5,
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
            async run(input) {
              const isPremerge = input.prompt.toLowerCase().includes("premerge");
              const stdout = isPremerge
                ? JSON.stringify(opts.premergeVerdictOverride ?? defaultPremerge)
                : JSON.stringify({ verdict: "APPROVED", summary: "looks clean" });
              return {
                stdout,
                stderr: "",
                exitCode: 0,
                durationMs: 5,
                model: "claude-opus-5-5-high",
                family: "anthropic"
              };
            }
          }
        ]
      ]);
    }
  };
}

export function createInMemoryRunnerApi(options: {
  projectSlug: string;
  planPath: string;
  runId?: string;
  claimMode?: "plan" | "revision";
  attemptNo?: number;
  revisionNo?: number;
  revisionDraft?: unknown[];
  approvedProtectedCommitSha?: string | null;
  staleRunsOnStartup?: Array<{ id: string; status: PackageRunStatus }>;
  enforceStateMachine?: boolean;
  initialStatusOverride?: PackageRunStatus;
  initialCheckpoints?: Array<{
    step_key: string;
    commit_sha: string | null;
    payload_json: Record<string, unknown> | null;
  }>;
}) {
  const runId = options.runId ?? crypto.randomUUID();
  const projectId = crypto.randomUUID();
  const packageId = crypto.randomUUID();
  const nowIso = new Date().toISOString();

  const initialStatus: PackageRunStatus =
    options.initialStatusOverride ??
    (options.claimMode === "revision" ? "EXECUTING" : "AUDITING");

  const state = {
    claimedOnce: false,
    currentStatus: initialStatus,
    transitions: [initialStatus] as PackageRunStatus[],
    phases: [] as Array<NonNullable<TransitionRequest["phase"]>>,
    checkpoints: [] as Array<NonNullable<TransitionRequest["checkpoint"]>>,
    events: [] as Array<{ event_type: string; message: string }>,
    heartbeats: 0
  };

  const client: RunnerApiClient = {
    async reconcile() {
      const stale = options.staleRunsOnStartup ?? [];
      return {
        recovered_run_ids: stale.filter((r) => r.status !== "SHIPPING").map((r) => r.id),
        deploy_unknown_run_ids: stale.filter((r) => r.status === "SHIPPING").map((r) => r.id)
      };
    },
    async claim() {
      if (state.claimedOnce) {
        return { claimed: false };
      }
      state.claimedOnce = true;
      const res: ClaimedWorkResponse = {
        claimed: true,
        mode: options.claimMode ?? "plan",
        run: {
          id: runId,
          package_id: packageId,
          project_id: projectId,
          status: initialStatus,
          attempt_no: options.attemptNo ?? 1,
          revision_no: options.revisionNo ?? 0,
          runner_id: "runner-1",
          lease_expires_at: new Date(Date.now() + 90_000).toISOString(),
          base_trunk_sha: null,
          head_commit_sha: null,
          stage_verified_sha: null,
          plan_sha256: null,
          stage_url: null,
          rollback_target_sha: null,
          min_compatible_rollback_sha: null,
          has_contract_migration: false,
          premerge_verdict_json: null,
          created_at: nowIso,
          updated_at: nowIso
        },
        package: {
          id: packageId,
          project_id: projectId,
          key: "PKG-01",
          title: "Test package",
          plan_path: options.planPath,
          audit_path: null,
          status: initialStatus,
          priority_score: 100,
          destructive_gate: false,
          created_at: nowIso,
          updated_at: nowIso
        },
        project: {
          id: projectId,
          slug: options.projectSlug,
          name: "Acme App",
          stage_url_template: "https://stage.example.com",
          active_staging_run_id: null,
          last_event_seq: 0,
          created_at: nowIso
        },
        revision_draft: options.revisionDraft ?? [],
        checkpoints: options.initialCheckpoints ?? [],
        approved_protected_commit_sha: options.approvedProtectedCommitSha ?? null
      };
      return res;
    },
    async heartbeat() {
      state.heartbeats += 1;
      return { ok: true, lease_expires_at: new Date(Date.now() + 90_000).toISOString() };
    },
    async appendEvent(ev) {
      state.events.push({ event_type: ev.event_type, message: ev.message });
    },
    async transition(req) {
      if (req.to_status !== state.currentStatus) {
        if (options.enforceStateMachine && !canTransition(state.currentStatus, req.to_status)) {
          throw new Error(`INVALID_TRANSITION: ${state.currentStatus} -> ${req.to_status}`);
        }
        state.currentStatus = req.to_status;
        state.transitions.push(req.to_status);
      }
      if (req.phase) {
        state.phases.push(req.phase);
      }
      if (req.checkpoint) {
        state.checkpoints.push(req.checkpoint);
      }
      return {
        run: {
          id: runId,
          package_id: packageId,
          project_id: projectId,
          status: req.to_status,
          attempt_no: 1,
          revision_no: options.revisionNo ?? 0,
          runner_id: "runner-1",
          lease_expires_at: new Date(Date.now() + 90_000).toISOString(),
          base_trunk_sha: req.base_trunk_sha ?? null,
          head_commit_sha: req.head_commit_sha ?? null,
          stage_verified_sha: req.stage_verified_sha ?? null,
          plan_sha256: req.plan_sha256 ?? null,
          stage_url: req.stage_url ?? null,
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
    async completeShip(input) {
      return {
        run_id: input.run_id,
        package_id: input.package_id,
        staging_lock_released: true
      };
    }
  };

  return { client, state, runId, projectId, packageId };
}
