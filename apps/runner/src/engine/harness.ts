import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  auditReportSchema,
  isPremergeGreen,
  premergeVerdictSchema,
  type PackageRunStatus,
  type PremergeVerdict
} from "@shipqueue/contracts";
import { z } from "zod";
import {
  createDefaultAdapterRegistry,
  extractJsonObject,
  filterAllowedAdapterEnv,
  isAuditReportCandidate,
  isPremergeVerdictCandidate,
  isReviewVerdictCandidate,
  resolveModelFamily,
  type AgentAdapter
} from "../adapters/index.js";
import {
  readDeclarativeWorkflowContext,
  validateZarubinModelSeparation,
  type ModelRoleConfig,
  type RunnerConfig
} from "../config.js";
import { matchProtectedPaths, normalizeRelPath } from "../security/protected-paths.js";
import { SecretRedactor } from "../security/redactor.js";
import { runInSandbox, SandboxAbortedError } from "../security/sandbox.js";
import type { ClaimedWorkResponse, ReconcileResponse, RunnerApiClient } from "./api-client.js";
import {
  assertCleanWorkingTree,
  cleanupWorktree,
  commitAll,
  createCleanWorktree,
  createReadOnlyClone,
  getDiffFiles,
  getDiffFilesBetween,
  getDiffText,
  getHeadSha,
  getRefSha,
  keepFailedWorktree as preserveFailedWorktree,
  makeRunBranchAndWorktree,
  pruneExpiredFailedWorktrees,
  rebaseOntoBase
} from "./git.js";
import { HeartbeatController } from "./heartbeat.js";
import { countClosedPhases, markPhaseCompleted, parseOpenPhases } from "./phase-parser.js";
import { checkFreeDiskSpaceGb } from "./preflight.js";

const reviewVerdictSchema = z
  .object({
    verdict: z.enum(["APPROVED", "CHANGES_REQUESTED"]),
    summary: z.string().trim().min(1),
    findings: z.array(z.string()).optional()
  })
  .strict();

export interface HarnessRunOutcome {
  claimed: boolean;
  runId?: string;
  status?: PackageRunStatus;
  reason?: string;
  headCommitSha?: string | null;
  baseTrunkSha?: string | null;
  premergeVerdict?: PremergeVerdict | null;
}

export interface HarnessRunnerOptions {
  apiClient: RunnerApiClient;
  config: RunnerConfig;
  adapters?: Map<string, AgentAdapter>;
  secretsToRedact?: readonly string[];
  floorGuardScriptPath?: string;
  onVerifyCommandStart?: (cmd: string) => void;
}

function computeErrorSignature(cmd: string, exitCode: number | null, output: string): string {
  const normalizedHead = output
    .split(/\r?\n/)
    .slice(0, 12)
    .map((line) => line.replace(/\b\d+ms\b/g, "Xms").trim())
    .filter(Boolean)
    .join("\n");
  return crypto
    .createHash("sha256")
    .update(`${cmd}|${String(exitCode)}|${normalizedHead}`)
    .digest("hex")
    .slice(0, 16);
}

async function loadBuiltinAuditPrompt(): Promise<string> {
  const currentDir = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(currentDir, "../../../../packages/contracts/prompts/audit.md"),
    path.resolve(currentDir, "../../../packages/contracts/prompts/audit.md"),
    path.resolve(process.cwd(), "packages/contracts/prompts/audit.md")
  ];
  for (const candidate of candidates) {
    try {
      return await fs.readFile(candidate, "utf8");
    } catch {
      continue;
    }
  }
  return "Audit the plan strictly read-only and output JSON matching auditReportSchema.";
}

async function resolveTrustedFloorGuardScriptPath(override?: string): Promise<string> {
  if (override) {
    return path.resolve(override);
  }
  const currentDir = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(currentDir, "../../../../scripts/floor-guard.mjs"),
    path.resolve(currentDir, "../../../scripts/floor-guard.mjs"),
    path.resolve(process.cwd(), "scripts/floor-guard.mjs"),
    path.resolve(process.cwd(), "../../scripts/floor-guard.mjs")
  ];
  for (const candidate of candidates) {
    try {
      const stat = await fs.stat(candidate);
      if (stat.isFile()) return candidate;
    } catch {
      continue;
    }
  }
  throw new Error("Trusted scripts/floor-guard.mjs not found (fail-closed)");
}

export class HarnessRunner {
  private readonly apiClient: RunnerApiClient;
  private readonly config: RunnerConfig;
  private readonly adapters: Map<string, AgentAdapter>;
  private readonly redactor: SecretRedactor;
  private readonly floorGuardScriptPath?: string;
  private readonly onVerifyCommandStart?: (cmd: string) => void;

  constructor(options: HarnessRunnerOptions) {
    validateZarubinModelSeparation(options.config.models);
    this.apiClient = options.apiClient;
    this.config = options.config;
    this.adapters = options.adapters ?? createDefaultAdapterRegistry();
    this.redactor = new SecretRedactor(options.secretsToRedact ?? []);
    this.floorGuardScriptPath = options.floorGuardScriptPath;
    this.onVerifyCommandStart = options.onVerifyCommandStart;
  }

  async reconcileStaleRuns(): Promise<ReconcileResponse> {
    return this.apiClient.reconcile();
  }

  async runOnce(): Promise<HarnessRunOutcome> {
    const claimRes = await this.apiClient.claim({
      project_slugs: Object.keys(this.config.projects),
      lease_ttl_sec: this.config.runner.lease_ttl_sec
    });

    if (!claimRes.claimed) {
      return { claimed: false };
    }

    return this.executeClaimedRun(claimRes);
  }

  private getAdapter(roleCfg: ModelRoleConfig): AgentAdapter {
    const adapter = this.adapters.get(roleCfg.adapter);
    if (!adapter) {
      throw new Error(`Configured adapter "${roleCfg.adapter}" is not registered`);
    }
    return adapter;
  }

  private getAdapterEnv(adapterName: string): Record<string, string> | undefined {
    return filterAllowedAdapterEnv(this.config.runner.adapter_env?.[adapterName]);
  }

  private async emitEvent(
    claimed: ClaimedWorkResponse,
    eventType: string,
    message: string,
    level: "debug" | "info" | "warn" | "error" = "info",
    payload?: Record<string, unknown>
  ): Promise<void> {
    await this.apiClient.appendEvent({
      run_id: claimed.run.id,
      project_id: claimed.project.id,
      event_type: eventType,
      level,
      message: this.redactor.redactString(message),
      payload_json: payload ? this.redactor.redactValue(payload) : null
    });
  }

  async executeClaimedRun(claimed: ClaimedWorkResponse): Promise<HarnessRunOutcome> {
    const projectCfg = this.config.projects[claimed.project.slug];
    if (!projectCfg) {
      await this.apiClient.transition({
        run_id: claimed.run.id,
        to_status: "BLOCKED",
        reason: `PROJECT_NOT_CONFIGURED: ${claimed.project.slug}`
      });
      return {
        claimed: true,
        runId: claimed.run.id,
        status: "BLOCKED",
        reason: `PROJECT_NOT_CONFIGURED: ${claimed.project.slug}`
      };
    }

    // 1. Disk preflight check (>= min_free_disk_gb -> fail-closed BLOCKED)
    const disk = await checkFreeDiskSpaceGb(
      this.config.runner.worktree_root,
      this.config.runner.min_free_disk_gb
    );
    if (!disk.ok) {
      const reason = `LOW_DISK_SPACE: ${disk.freeGb.toFixed(2)}GB free < ${disk.minFreeDiskGb}GB required`;
      await this.emitEvent(claimed, "preflight.disk.blocked", reason, "error");
      await this.apiClient.transition({
        run_id: claimed.run.id,
        to_status: "BLOCKED",
        reason
      });
      return { claimed: true, runId: claimed.run.id, status: "BLOCKED", reason };
    }

    // Best-effort cleanup of expired failed worktrees (> 48h TTL)
    await pruneExpiredFailedWorktrees(this.config.runner.worktree_root, 48).catch(() => undefined);

    const heartbeat = new HeartbeatController({
      intervalMs: Math.max(25, Math.round(this.config.runner.heartbeat_interval_sec * 1000)),
      maxConsecutiveFailures: 3,
      sandboxUser: this.config.runner.sandbox_user,
      sendHeartbeat: async (pgid) => {
        await this.apiClient.heartbeat({
          run_id: claimed.run.id,
          active_pgid: pgid,
          lease_ttl_sec: this.config.runner.lease_ttl_sec
        });
      }
    });

    const runStartedAt = Date.now();
    let totalTokens = 0;
    const trackTokens = (inputTokens?: number, outputTokens?: number) => {
      totalTokens += (inputTokens ?? 0) + (outputTokens ?? 0);
    };
    const isBudgetExceeded = (phaseStartedAt?: number): string | null => {
      const elapsedRunMin = (Date.now() - runStartedAt) / 60_000;
      if (elapsedRunMin > projectCfg.budget_cap.max_run_minutes) {
        return `BUDGET_MAX_RUN_MINUTES: ${elapsedRunMin.toFixed(1)} > ${projectCfg.budget_cap.max_run_minutes}`;
      }
      if (phaseStartedAt !== undefined) {
        const elapsedPhaseMin = (Date.now() - phaseStartedAt) / 60_000;
        if (elapsedPhaseMin > projectCfg.budget_cap.max_phase_minutes) {
          return `BUDGET_MAX_PHASE_MINUTES: ${elapsedPhaseMin.toFixed(1)} > ${projectCfg.budget_cap.max_phase_minutes}`;
        }
      }
      if (totalTokens > projectCfg.budget_cap.max_tokens) {
        return `BUDGET_MAX_TOKENS: ${totalTokens} > ${projectCfg.budget_cap.max_tokens}`;
      }
      return null;
    };

    heartbeat.start();

    let currentStatus: PackageRunStatus = claimed.run.status;
    let baseTrunkSha: string =
      claimed.run.base_trunk_sha ?? (await getRefSha(projectCfg.repo_path, projectCfg.base_ref));
    let headCommitSha: string | null = claimed.run.head_commit_sha;
    let worktreePath: string | null = null;
    let keepFailedWorktree = false;

    const existingAuditCheckpoint = claimed.checkpoints.find((c) => c.step_key === "audit");
    let auditTrunkShaForDrift: string | null =
      typeof existingAuditCheckpoint?.payload_json?.audit_trunk_sha === "string"
        ? existingAuditCheckpoint.payload_json.audit_trunk_sha
        : claimed.run.base_trunk_sha;
    let auditScopeFiles: string[] = Array.isArray(existingAuditCheckpoint?.payload_json?.scope_files)
      ? existingAuditCheckpoint.payload_json.scope_files.filter(
          (f): f is string => typeof f === "string"
        )
      : [];

    const workflowContext = await readDeclarativeWorkflowContext(projectCfg.repo_path);

    const blockRun = async (reason: string): Promise<HarnessRunOutcome> => {
      keepFailedWorktree = true;
      await this.emitEvent(claimed, "run.blocked", reason, "error");
      await this.apiClient.transition({
        run_id: claimed.run.id,
        to_status: "BLOCKED",
        head_commit_sha: headCommitSha,
        base_trunk_sha: baseTrunkSha,
        reason
      });
      return { claimed: true, runId: claimed.run.id, status: "BLOCKED", reason };
    };

    const pauseBudget = async (reason: string): Promise<HarnessRunOutcome> => {
      await this.emitEvent(claimed, "run.paused_budget", reason, "warn");
      await this.apiClient.transition({
        run_id: claimed.run.id,
        to_status: "PAUSED_BUDGET",
        head_commit_sha: headCommitSha,
        base_trunk_sha: baseTrunkSha,
        reason
      });
      return { claimed: true, runId: claimed.run.id, status: "PAUSED_BUDGET", reason };
    };

    try {
      // ================================================================
      // STAGE 1: AUDITING (read-only clone, no origin, harness computes hashes)
      // ================================================================
      if (currentStatus === "AUDITING") {
        const auditCloneDir = await fs.mkdtemp(path.join(os.tmpdir(), "sq-audit-clone-"));
        try {
          await createReadOnlyClone(projectCfg.repo_path, auditCloneDir, baseTrunkSha);
          const auditCodeSha = await getHeadSha(auditCloneDir);
          const auditTrunkSha = baseTrunkSha;
          const planFileInClone = path.join(auditCloneDir, claimed.package.plan_path);
          const planBytes = await fs.readFile(planFileInClone);
          const planSha256 = crypto.createHash("sha256").update(planBytes).digest("hex");

          const auditPromptTemplate = await loadBuiltinAuditPrompt();
          const ownerInputCheckpoint = claimed.checkpoints.find(
            (c) => c.step_key === "owner_input"
          );
          const ownerInputResponse =
            typeof ownerInputCheckpoint?.payload_json?.response === "string"
              ? ownerInputCheckpoint.payload_json.response.trim()
              : "";
          const prompt = [
            auditPromptTemplate,
            workflowContext ? `\n## Repository Context (.shipqueue/WORKFLOW.md)\n${workflowContext}` : "",
            ownerInputResponse ? `\n## Owner Clarification (owner_input)\n${ownerInputResponse}` : "",
            `\n## Target Plan (${claimed.package.plan_path})\n${planBytes.toString("utf8")}`
          ]
            .filter(Boolean)
            .join("\n");

          const auditorCfg = this.config.models.auditor ?? this.config.models.reviewer;
          const auditor = this.getAdapter(auditorCfg);
          const auditOut = await auditor.run({
            role: "audit",
            model: auditorCfg.model,
            cwd: auditCloneDir,
            prompt,
            readOnly: true,
            signal: heartbeat.signal,
            agentHomeBaseDir: this.config.runner.agent_home,
            sandboxUser: this.config.runner.sandbox_user,
            extraEnv: this.getAdapterEnv(auditorCfg.adapter),
            onSpawn: (pgid) => heartbeat.setActivePgid(pgid)
          });
          heartbeat.setActivePgid(null);
          trackTokens(auditOut.inputTokens, auditOut.outputTokens);

          // Fail-closed: verify read-only clone was not modified
          await assertCleanWorkingTree(auditCloneDir);

          if (auditOut.exitCode !== 0) {
            return await blockRun(`AUDIT_FAILED: exit=${auditOut.exitCode}`);
          }

          const parsedReport = auditReportSchema.safeParse(
            extractJsonObject(auditOut.stdout, isAuditReportCandidate)
          );
          if (!parsedReport.success) {
            return await blockRun(
              `AUDIT_SCHEMA_INVALID: ${parsedReport.error.issues.map((i) => i.message).join("; ")}`
            );
          }

          if (parsedReport.data.status === "needs_owner_input") {
            await this.emitEvent(
              claimed,
              "audit.needs_owner_input",
              "Auditor requested owner clarification",
              "warn",
              { open_questions: parsedReport.data.open_questions }
            );
            await this.apiClient.transition({
              run_id: claimed.run.id,
              to_status: "AWAITING_OWNER_INPUT",
              base_trunk_sha: auditTrunkSha,
              plan_sha256: planSha256
            });
            return {
              claimed: true,
              runId: claimed.run.id,
              status: "AWAITING_OWNER_INPUT",
              reason: "AUDIT_NEEDS_OWNER_INPUT"
            };
          }

          if (parsedReport.data.status === "blocked") {
            return await blockRun(
              `AUDIT_BLOCKED: ${parsedReport.data.open_questions.join("; ") || "blocked by auditor"}`
            );
          }

          await this.apiClient.transition({
            run_id: claimed.run.id,
            to_status: "EXECUTING",
            base_trunk_sha: auditTrunkSha,
            plan_sha256: planSha256,
            checkpoint: {
              step_key: "audit",
              commit_sha: auditCodeSha,
              payload_json: {
                plan_sha256: planSha256,
                audit_code_sha: auditCodeSha,
                audit_trunk_sha: auditTrunkSha,
                scope_files: parsedReport.data.scope_files
              }
            }
          });
          auditTrunkShaForDrift = auditTrunkSha;
          auditScopeFiles = parsedReport.data.scope_files;
          currentStatus = "EXECUTING";
        } finally {
          await fs.rm(auditCloneDir, { recursive: true, force: true }).catch(() => undefined);
        }
      }

      // Prepare clean git worktree for EXECUTING / VERIFYING / PREMERGE
      // Include attempt_no and short runId so branches never collide across attempts or case-insensitive keys
      const branchAndWt = makeRunBranchAndWorktree(
        this.config.runner.worktree_root,
        claimed.project.slug,
        claimed.package.key,
        claimed.run.attempt_no,
        claimed.run.id
      );
      const branchName = branchAndWt.branchName;
      worktreePath = branchAndWt.worktreePath;

      const wt = await createCleanWorktree({
        repoPath: projectCfg.repo_path,
        worktreePath,
        baseRef: projectCfg.base_ref,
        branchName,
        hasRemote: projectCfg.has_remote
      });
      if (!baseTrunkSha) {
        baseTrunkSha = wt.baseSha;
      }

      for (const setupCmd of projectCfg.worktree_setup_cmds ?? []) {
        const setupRes = await runInSandbox({
          command: "/bin/sh",
          args: ["-c", setupCmd],
          cwd: worktreePath,
          agentHomeBaseDir: this.config.runner.agent_home,
          sandboxUser: this.config.runner.sandbox_user,
          signal: heartbeat.signal,
          onSpawn: (pgid) => heartbeat.setActivePgid(pgid)
        });
        heartbeat.setActivePgid(null);
        if (setupRes.exitCode !== 0) {
          return await blockRun(
            `WORKTREE_SETUP_FAILED: "${setupCmd}" exited ${setupRes.exitCode}: ${this.redactor.redactString(`${setupRes.stdout}\n${setupRes.stderr}`).trim().slice(0, 800)}`
          );
        }
      }

      // ================================================================
      // STAGE 2: EXECUTING (plan mode OR revision mode)
      // ================================================================
      if (currentStatus === "EXECUTING") {
        const executorCfg = this.config.models.executor;
        const reviewerCfg = this.config.models.reviewer;
        const executor = this.getAdapter(executorCfg);
        const reviewer = this.getAdapter(reviewerCfg);

        // Enforce Zarubin family separation at runtime as well
        if (resolveModelFamily(executorCfg.model) === resolveModelFamily(reviewerCfg.model)) {
          return await blockRun("ZARUBIN_VIOLATION: executor and reviewer share model family");
        }

        const runPhaseVerifyCmds = async (
          cwd: string,
          cmds: readonly string[]
        ): Promise<{ ok: true } | { ok: false; cmd: string; exitCode: number | null; output: string }> => {
          for (const cmd of cmds) {
            const res = await runInSandbox({
              command: "/bin/sh",
              args: ["-c", cmd],
              cwd,
              agentHomeBaseDir: this.config.runner.agent_home,
              sandboxUser: this.config.runner.sandbox_user,
              signal: heartbeat.signal,
              onSpawn: (pgid) => heartbeat.setActivePgid(pgid)
            });
            heartbeat.setActivePgid(null);
            if (res.exitCode !== 0) {
              return {
                ok: false,
                cmd,
                exitCode: res.exitCode,
                output: `${res.stdout}\n${res.stderr}`.trim()
              };
            }
          }
          return { ok: true };
        };

        const runReadOnlyReview = async (
          wtDir: string,
          reviewPrompt: string
        ): Promise<{ approved: boolean; summary: string }> => {
          const cloneDir = await fs.mkdtemp(path.join(os.tmpdir(), "sq-review-clone-"));
          try {
            await createReadOnlyClone(wtDir, cloneDir);
            const revOut = await reviewer.run({
              role: "review",
              model: reviewerCfg.model,
              cwd: cloneDir,
              prompt: reviewPrompt,
              readOnly: true,
              signal: heartbeat.signal,
              agentHomeBaseDir: this.config.runner.agent_home,
              sandboxUser: this.config.runner.sandbox_user,
              extraEnv: this.getAdapterEnv(reviewerCfg.adapter),
              onSpawn: (pgid) => heartbeat.setActivePgid(pgid)
            });
            heartbeat.setActivePgid(null);
            trackTokens(revOut.inputTokens, revOut.outputTokens);

            await assertCleanWorkingTree(cloneDir);

            if (revOut.exitCode !== 0) {
              return { approved: false, summary: `Reviewer exited with ${revOut.exitCode}` };
            }
            const parsed = reviewVerdictSchema.safeParse(
              extractJsonObject(revOut.stdout, isReviewVerdictCandidate)
            );
            if (!parsed.success) {
              return { approved: false, summary: "Reviewer returned invalid JSON verdict" };
            }
            return {
              approved: parsed.data.verdict === "APPROVED",
              summary: parsed.data.summary
            };
          } finally {
            await fs.rm(cloneDir, { recursive: true, force: true }).catch(() => undefined);
          }
        };

        const syncRebaseIfBaseMoved = async (): Promise<
          { ok: true; rebased: boolean } | { ok: false; outcome: HarnessRunOutcome }
        > => {
          const latestBaseSha = await getRefSha(projectCfg.repo_path, projectCfg.base_ref);
          if (latestBaseSha !== baseTrunkSha) {
            const rebased = await rebaseOntoBase(worktreePath!, projectCfg.base_ref);
            if (!rebased.ok) {
              await this.emitEvent(
                claimed,
                "git.rebase.conflict",
                `Rebase conflict onto ${projectCfg.base_ref}`,
                "error",
                { stderr: rebased.stderr }
              );
              await this.apiClient.transition({
                run_id: claimed.run.id,
                to_status: "CONFLICT_BLOCKED",
                head_commit_sha: headCommitSha,
                base_trunk_sha: latestBaseSha,
                reason: "REBASE_CONFLICT"
              });
              return {
                ok: false,
                outcome: {
                  claimed: true,
                  runId: claimed.run.id,
                  status: "CONFLICT_BLOCKED",
                  reason: "REBASE_CONFLICT"
                }
              };
            }
            baseTrunkSha = latestBaseSha;
            headCommitSha = rebased.headSha;
            return { ok: true, rebased: true };
          }
          return { ok: true, rebased: false };
        };

        // Check scope_files drift against base_ref since AUDITING before starting work
        if (auditTrunkShaForDrift && auditScopeFiles.length > 0) {
          const latestBaseSha = await getRefSha(projectCfg.repo_path, projectCfg.base_ref);
          if (latestBaseSha !== auditTrunkShaForDrift) {
            const baseChangedFiles = await getDiffFilesBetween(
              projectCfg.repo_path,
              auditTrunkShaForDrift,
              latestBaseSha
            );
            const normalizedScope = new Set(
              auditScopeFiles.map((f) => normalizeRelPath(f).normalized).filter(Boolean)
            );
            const drifted = baseChangedFiles.filter((f) =>
              normalizedScope.has(normalizeRelPath(f).normalized)
            );
            if (drifted.length > 0) {
              const reason = `SCOPE_FILES_DRIFT: ${drifted.join(", ")} changed on ${projectCfg.base_ref} after audit`;
              await this.emitEvent(claimed, "git.scope_drift.conflict", reason, "error", {
                drifted_files: drifted,
                audit_trunk_sha: auditTrunkShaForDrift,
                latest_base_sha: latestBaseSha
              });
              await this.apiClient.transition({
                run_id: claimed.run.id,
                to_status: "CONFLICT_BLOCKED",
                head_commit_sha: headCommitSha,
                base_trunk_sha: latestBaseSha,
                reason
              });
              return {
                claimed: true,
                runId: claimed.run.id,
                status: "CONFLICT_BLOCKED",
                reason
              };
            }
          }
        }

        // Check rebase before starting work
        const preRebase = await syncRebaseIfBaseMoved();
        if (!preRebase.ok) return preRebase.outcome;

        if (claimed.mode === "revision") {
          // ---- REVISION MODE: executes revision_task without scanning for open [ ] phases ----
          const revisionNo = Math.max(1, claimed.run.revision_no);
          if (revisionNo > this.config.runner.max_revision_rounds) {
            await this.apiClient.transition({
              run_id: claimed.run.id,
              to_status: "NEEDS_RESCOPE",
              head_commit_sha: headCommitSha,
              reason: `MAX_REVISION_ROUNDS_EXCEEDED: ${revisionNo} > ${this.config.runner.max_revision_rounds}`
            });
            return {
              claimed: true,
              runId: claimed.run.id,
              status: "NEEDS_RESCOPE",
              reason: "MAX_REVISION_ROUNDS_EXCEEDED"
            };
          }

          const phaseStart = Date.now();
          let lastErrorSig: string | null = null;
          let lastFeedback: string | null = null;
          let revisionApproved = false;

          for (let attempt = 1; attempt <= this.config.runner.max_fix_attempts; attempt += 1) {
            const budgetHit = isBudgetExceeded(phaseStart);
            if (budgetHit) return await pauseBudget(budgetHit);

            const revPrompt = [
              `Execute revision round #${revisionNo} (attempt ${attempt}).`,
              workflowContext ? `Repository context:\n${workflowContext}` : "",
              `Owner feedback items:\n${JSON.stringify(claimed.revision_draft, null, 2)}`,
              lastFeedback ? `Previous attempt feedback to fix:\n${lastFeedback}` : ""
            ]
              .filter(Boolean)
              .join("\n\n");

            const execOut = await executor.run({
              role: "implement",
              model: executorCfg.model,
              cwd: worktreePath,
              prompt: revPrompt,
              readOnly: false,
              signal: heartbeat.signal,
              agentHomeBaseDir: this.config.runner.agent_home,
              sandboxUser: this.config.runner.sandbox_user,
              extraEnv: this.getAdapterEnv(executorCfg.adapter),
              onSpawn: (pgid) => heartbeat.setActivePgid(pgid)
            });
            heartbeat.setActivePgid(null);
            trackTokens(execOut.inputTokens, execOut.outputTokens);

            if (execOut.exitCode !== 0) {
              const sig = computeErrorSignature("executor:revision", execOut.exitCode, execOut.stderr);
              if (sig === lastErrorSig) {
                return await blockRun(`CIRCUIT_BREAKER: repeated revision executor failure (${sig})`);
              }
              lastErrorSig = sig;
              lastFeedback = `Executor exited ${execOut.exitCode}: ${this.redactor.redactString(execOut.stderr.slice(0, 3000))}`;
              continue;
            }

            const verifyRes = await runPhaseVerifyCmds(worktreePath, projectCfg.phase_verify_cmds);
            if (!verifyRes.ok) {
              const sig = computeErrorSignature(verifyRes.cmd, verifyRes.exitCode, verifyRes.output);
              if (sig === lastErrorSig) {
                return await blockRun(`CIRCUIT_BREAKER: repeated phase_verify failure (${sig})`);
              }
              lastErrorSig = sig;
              lastFeedback = `Command "${verifyRes.cmd}" exited ${verifyRes.exitCode}:\n${this.redactor.redactString(verifyRes.output.slice(0, 3000))}`;
              continue;
            }

            headCommitSha = await commitAll(worktreePath, `chore(shipqueue): revision #${revisionNo}`);
            const postRebase = await syncRebaseIfBaseMoved();
            if (!postRebase.ok) return postRebase.outcome;

            const diffText = await getDiffText(worktreePath, projectCfg.base_ref);
            const reviewRes = await runReadOnlyReview(
              worktreePath,
              `Review revision #${revisionNo}. Output strict JSON ONLY with no extra keys: {"verdict":"APPROVED"|"CHANGES_REQUESTED","summary":"...","findings":[]}.\n\nDiff:\n${diffText}`
            );

            if (reviewRes.approved) {
              revisionApproved = true;
              break;
            }
            lastFeedback = `Independent reviewer requested changes: ${this.redactor.redactString(reviewRes.summary.slice(0, 3000))}`;
          }

          if (!revisionApproved) {
            return await blockRun(`REVISION_FAILED: revision #${revisionNo} did not pass verify+review`);
          }

          headCommitSha = await getHeadSha(worktreePath);
          await this.apiClient.transition({
            run_id: claimed.run.id,
            to_status: "VERIFYING",
            head_commit_sha: headCommitSha,
            base_trunk_sha: baseTrunkSha,
            checkpoint: {
              step_key: `revision:${revisionNo}`,
              commit_sha: headCommitSha,
              payload_json: {
                revision_no: revisionNo,
                feedback_count: claimed.revision_draft.length
              }
            }
          });
          currentStatus = "VERIFYING";
        } else {
          // ---- PLAN MODE: requires >= 1 open [ ] phase (0 open phases = fail-closed BLOCKED) ----
          const planFilePath = path.join(worktreePath, claimed.package.plan_path);
          let planContent = await fs.readFile(planFilePath, "utf8");
          const openPhases = parseOpenPhases(planContent);
          const hasCompletedPhaseCheckpoints = claimed.checkpoints.some((c) =>
            c.step_key.startsWith("phase:")
          );

          if (openPhases.length === 0) {
            if (hasCompletedPhaseCheckpoints && countClosedPhases(planContent) > 0) {
              // Run is resuming/retrying after all plan phases were already closed in this run -> proceed to VERIFYING
              headCommitSha = await getHeadSha(worktreePath);
              await this.apiClient.transition({
                run_id: claimed.run.id,
                to_status: "VERIFYING",
                head_commit_sha: headCommitSha,
                base_trunk_sha: baseTrunkSha
              });
              currentStatus = "VERIFYING";
            } else {
              return await blockRun(
                `NO_OPEN_PHASES: plan ${claimed.package.plan_path} has 0 open [ ] phases`
              );
            }
          } else {
            for (const phase of openPhases) {
              const phaseStart = Date.now();
              let lastErrorSig: string | null = null;
              let lastFeedback: string | null = null;
              let phasePassed = false;
              let phaseInputTokens = 0;
              let phaseOutputTokens = 0;

              for (let attempt = 1; attempt <= this.config.runner.max_fix_attempts; attempt += 1) {
                const budgetHit = isBudgetExceeded(phaseStart);
                if (budgetHit) return await pauseBudget(budgetHit);

                const phasePrompt = [
                  `Implement phase "${phase.title}" (attempt ${attempt}).`,
                  "Follow TDD (red tests first where applicable), keep changes scoped to this phase, and do NOT mark [x] in the plan file (the harness marks [x] after independent verification).",
                  workflowContext ? `Repository context:\n${workflowContext}` : "",
                  `Plan content:\n${planContent}`,
                  lastFeedback ? `Previous attempt feedback to fix:\n${lastFeedback}` : ""
                ]
                  .filter(Boolean)
                  .join("\n\n");

                const execOut = await executor.run({
                  role: "implement",
                  model: executorCfg.model,
                  cwd: worktreePath,
                  prompt: phasePrompt,
                  readOnly: false,
                  signal: heartbeat.signal,
                  agentHomeBaseDir: this.config.runner.agent_home,
                  sandboxUser: this.config.runner.sandbox_user,
                  extraEnv: this.getAdapterEnv(executorCfg.adapter),
                  onSpawn: (pgid) => heartbeat.setActivePgid(pgid)
                });
                heartbeat.setActivePgid(null);
                trackTokens(execOut.inputTokens, execOut.outputTokens);
                phaseInputTokens += execOut.inputTokens ?? 0;
                phaseOutputTokens += execOut.outputTokens ?? 0;

                if (execOut.exitCode !== 0) {
                  const sig = computeErrorSignature(`executor:${phase.index}`, execOut.exitCode, execOut.stderr);
                  if (sig === lastErrorSig) {
                    return await blockRun(`CIRCUIT_BREAKER: repeated executor failure on ${phase.title}`);
                  }
                  lastErrorSig = sig;
                  lastFeedback = `Executor exited ${execOut.exitCode}: ${this.redactor.redactString(execOut.stderr.slice(0, 3000))}`;
                  continue;
                }

                // Mandatory trusted phase_verify_cmds
                const verifyRes = await runPhaseVerifyCmds(worktreePath, projectCfg.phase_verify_cmds);
                if (!verifyRes.ok) {
                  const sig = computeErrorSignature(verifyRes.cmd, verifyRes.exitCode, verifyRes.output);
                  if (sig === lastErrorSig) {
                    return await blockRun(`CIRCUIT_BREAKER: repeated phase_verify failure (${verifyRes.cmd})`);
                  }
                  lastErrorSig = sig;
                  lastFeedback = `Command "${verifyRes.cmd}" exited ${verifyRes.exitCode}:\n${this.redactor.redactString(verifyRes.output.slice(0, 3000))}`;
                  continue;
                }

                // Commit phase implementation so read-only review clone and rebase see exact changes
                headCommitSha = await commitAll(worktreePath, `feat(shipqueue): ${phase.title}`);
                const postRebase = await syncRebaseIfBaseMoved();
                if (!postRebase.ok) return postRebase.outcome;
                if (postRebase.rebased) {
                  planContent = await fs.readFile(planFilePath, "utf8");
                }

                const diffText = await getDiffText(worktreePath, projectCfg.base_ref);
                const reviewRes = await runReadOnlyReview(
                  worktreePath,
                  `Independently review phase "${phase.title}". Output strict JSON ONLY with no extra keys: {"verdict":"APPROVED"|"CHANGES_REQUESTED","summary":"...","findings":[]}.\n\nDiff:\n${diffText}`
                );

                if (reviewRes.approved) {
                  phasePassed = true;
                  break;
                }
                lastFeedback = `Independent reviewer requested changes: ${this.redactor.redactString(reviewRes.summary.slice(0, 3000))}`;
              }

              if (!phasePassed) {
                return await blockRun(`PHASE_VERIFY_OR_REVIEW_FAILED: ${phase.title}`);
              }

              // ONLY after green phase_verify_cmds AND reviewer APPROVED: re-read plan from disk, mark [x], and commit
              planContent = await fs.readFile(planFilePath, "utf8");
              const freshPhase =
                parseOpenPhases(planContent).find((p) => p.title === phase.title) ?? phase;
              planContent = markPhaseCompleted(planContent, freshPhase);
              await fs.writeFile(planFilePath, planContent, "utf8");
              headCommitSha = await commitAll(worktreePath, `docs(plan): mark ${phase.title} [x]`);

              await this.apiClient.transition({
                run_id: claimed.run.id,
                to_status: "EXECUTING",
                head_commit_sha: headCommitSha,
                base_trunk_sha: baseTrunkSha,
                phase: {
                  phase_index: phase.index,
                  title: phase.title,
                  status: "completed",
                  executor_model: executorCfg.model,
                  reviewer_model: reviewerCfg.model,
                  commit_sha: headCommitSha,
                  duration_ms: Date.now() - phaseStart,
                  input_tokens: phaseInputTokens,
                  output_tokens: phaseOutputTokens
                },
                checkpoint: {
                  step_key: `phase:${phase.index}`,
                  commit_sha: headCommitSha,
                  payload_json: { title: phase.title }
                }
              });
            }

            headCommitSha = await getHeadSha(worktreePath);
            await this.apiClient.transition({
              run_id: claimed.run.id,
              to_status: "VERIFYING",
              head_commit_sha: headCommitSha,
              base_trunk_sha: baseTrunkSha
            });
            currentStatus = "VERIFYING";
          }
        }
      }

      // ================================================================
      // STAGE 3: VERIFYING (protected_paths gate BEFORE verify_cmds/STAGING + sandboxed verify_cmds)
      // ================================================================
      if (currentStatus === "VERIFYING") {
        headCommitSha = await getHeadSha(worktreePath);
        const changedFiles = await getDiffFiles(worktreePath, projectCfg.base_ref);
        const touchedProtected = matchProtectedPaths(changedFiles, projectCfg.protected_paths);

        if (
          touchedProtected.length > 0 &&
          claimed.approved_protected_commit_sha !== headCommitSha
        ) {
          return await blockRun(
            `PROTECTED_PATHS_MODIFIED: ${touchedProtected.join(", ")} (requires approve_protected_paths for ${headCommitSha})`
          );
        }

        const verifyStart = Date.now();
        let lastErrorSig: string | null = null;
        let verifyAllPassed = false;
        const executorCfg = this.config.models.executor;
        const executor = this.getAdapter(executorCfg);

        for (let attempt = 1; attempt <= this.config.runner.max_fix_attempts; attempt += 1) {
          const budgetHit = isBudgetExceeded(verifyStart);
          if (budgetHit) return await pauseBudget(budgetHit);

          // Re-check protected_paths before every verify attempt (including after self-fix edits)
          headCommitSha = await getHeadSha(worktreePath);
          const currentChanged = await getDiffFiles(worktreePath, projectCfg.base_ref);
          const currentProtected = matchProtectedPaths(currentChanged, projectCfg.protected_paths);
          if (
            currentProtected.length > 0 &&
            claimed.approved_protected_commit_sha !== headCommitSha
          ) {
            return await blockRun(
              `PROTECTED_PATHS_MODIFIED: ${currentProtected.join(", ")} (requires approve_protected_paths for ${headCommitSha})`
            );
          }

          let failedCmd: { cmd: string; exitCode: number | null; output: string } | null = null;
          for (const cmd of projectCfg.verify_cmds) {
            this.onVerifyCommandStart?.(cmd);
            const res = await runInSandbox({
              command: "/bin/sh",
              args: ["-c", cmd],
              cwd: worktreePath,
              agentHomeBaseDir: this.config.runner.agent_home,
              sandboxUser: this.config.runner.sandbox_user,
              signal: heartbeat.signal,
              onSpawn: (pgid) => heartbeat.setActivePgid(pgid)
            });
            heartbeat.setActivePgid(null);

            // Any non-zero exit code (including floor-guard exit code 2) fails verification
            if (res.exitCode !== 0) {
              failedCmd = {
                cmd,
                exitCode: res.exitCode,
                output: `${res.stdout}\n${res.stderr}`.trim()
              };
              break;
            }
          }

          if (!failedCmd) {
            verifyAllPassed = true;
            break;
          }

          const sig = computeErrorSignature(failedCmd.cmd, failedCmd.exitCode, failedCmd.output);
          if (sig === lastErrorSig) {
            return await blockRun(
              `CIRCUIT_BREAKER: repeated verify_cmd failure on "${failedCmd.cmd}" (exit=${failedCmd.exitCode}, sig=${sig})`
            );
          }
          lastErrorSig = sig;

          if (attempt < this.config.runner.max_fix_attempts) {
            const fixOut = await executor.run({
              role: "implement",
              model: executorCfg.model,
              cwd: worktreePath,
              prompt: [
                `Fix verification failure on command "${failedCmd.cmd}" (exit ${failedCmd.exitCode}).`,
                `Output:\n${this.redactor.redactString(failedCmd.output.slice(0, 4000))}`
              ].join("\n\n"),
              readOnly: false,
              signal: heartbeat.signal,
              agentHomeBaseDir: this.config.runner.agent_home,
              sandboxUser: this.config.runner.sandbox_user,
              extraEnv: this.getAdapterEnv(executorCfg.adapter),
              onSpawn: (pgid) => heartbeat.setActivePgid(pgid)
            });
            heartbeat.setActivePgid(null);
            trackTokens(fixOut.inputTokens, fixOut.outputTokens);
            headCommitSha = await commitAll(worktreePath, `fix(shipqueue): verify attempt ${attempt}`);
          }
        }

        if (!verifyAllPassed) {
          return await blockRun("VERIFY_CMDS_FAILED: verification did not pass within max_fix_attempts");
        }

        await this.apiClient.transition({
          run_id: claimed.run.id,
          to_status: "PREMERGE",
          head_commit_sha: headCommitSha,
          base_trunk_sha: baseTrunkSha
        });
        currentStatus = "PREMERGE";
      }

      // ================================================================
      // STAGE 4: PREMERGE (cross-family model + strict premerge-schema + non-empty evidence)
      // ================================================================
      if (currentStatus === "PREMERGE") {
        const budgetHit = isBudgetExceeded();
        if (budgetHit) return await pauseBudget(budgetHit);

        const premergeCfg = this.config.models.premerge ?? this.config.models.reviewer;
        if (
          resolveModelFamily(this.config.models.executor.model) ===
          resolveModelFamily(premergeCfg.model)
        ) {
          return await blockRun("ZARUBIN_VIOLATION: premerge model shares family with executor");
        }

        const premergeAdapter = this.getAdapter(premergeCfg);
        const premergeCloneDir = await fs.mkdtemp(path.join(os.tmpdir(), "sq-premerge-clone-"));
        let verdict: PremergeVerdict | null = null;

        try {
          await createReadOnlyClone(worktreePath, premergeCloneDir);
          const diffText = await getDiffText(worktreePath, projectCfg.base_ref);
          const premergePrompt = [
            "Perform strict 4-point premerge check (regression, side_effects, think_ahead, compatibility) + floor_guard.",
            "Every item with status \"pass\" MUST include a non-empty evidence string.",
            "Do NOT modify any files (read-only clone).",
            "Respond with STRICT JSON ONLY matching this exact schema (no extra keys):",
            JSON.stringify(
              {
                regression: { status: "pass | fail | unchecked", evidence: "concrete verification evidence" },
                side_effects: { status: "pass | fail | unchecked", evidence: "contracts/consumers check" },
                think_ahead: { status: "pass | fail | unchecked", evidence: "edge cases, zero/large data, concurrency" },
                compatibility: { status: "pass | fail | unchecked", evidence: "backward compatibility, migrations, flags" },
                floor_guard: { status: "pass | fail | unchecked", exit_code: 0, notes: [] }
              },
              null,
              2
            ),
            `Diff (${projectCfg.base_ref}...HEAD):\n${diffText}`
          ].join("\n\n");

          const out = await premergeAdapter.run({
            role: "review",
            model: premergeCfg.model,
            cwd: premergeCloneDir,
            prompt: premergePrompt,
            readOnly: true,
            signal: heartbeat.signal,
            agentHomeBaseDir: this.config.runner.agent_home,
            sandboxUser: this.config.runner.sandbox_user,
            extraEnv: this.getAdapterEnv(premergeCfg.adapter),
            onSpawn: (pgid) => heartbeat.setActivePgid(pgid)
          });
          heartbeat.setActivePgid(null);
          trackTokens(out.inputTokens, out.outputTokens);

          await assertCleanWorkingTree(premergeCloneDir);

          if (out.exitCode !== 0) {
            return await blockRun(`PREMERGE_AGENT_FAILED: exit=${out.exitCode}`);
          }

          const parsed = premergeVerdictSchema.safeParse(
            extractJsonObject(out.stdout, isPremergeVerdictCandidate)
          );
          if (!parsed.success) {
            return await blockRun("PREMERGE_NOT_GREEN: verdict failed schema or evidence check");
          }

          // Deterministic harness-executed floor-guard overrides any model-claimed floor_guard
          let realFloorGuard: PremergeVerdict["floor_guard"];
          try {
            const fgScript = await resolveTrustedFloorGuardScriptPath(this.floorGuardScriptPath);
            const fgRes = await runInSandbox({
              command: process.execPath,
              args: [fgScript, `${projectCfg.base_ref}...HEAD`],
              cwd: worktreePath,
              agentHomeBaseDir: this.config.runner.agent_home,
              sandboxUser: this.config.runner.sandbox_user,
              signal: heartbeat.signal,
              onSpawn: (pgid) => heartbeat.setActivePgid(pgid)
            });
            heartbeat.setActivePgid(null);
            const realExitCode = fgRes.exitCode ?? 2;
            const realNotes = `${fgRes.stdout}\n${fgRes.stderr}`
              .split(/\r?\n/)
              .map((line) => this.redactor.redactString(line.trim()))
              .filter(Boolean)
              .slice(0, 20);
            realFloorGuard = {
              status: realExitCode === 0 ? "pass" : "fail",
              exit_code: realExitCode,
              notes: realNotes
            };
          } catch (fgErr) {
            if (fgErr instanceof SandboxAbortedError) throw fgErr;
            realFloorGuard = {
              status: "unchecked",
              exit_code: 2,
              notes: [
                this.redactor.redactString(
                  fgErr instanceof Error ? fgErr.message : String(fgErr)
                )
              ]
            };
          }

          const mergedVerdict: PremergeVerdict = {
            ...parsed.data,
            floor_guard: realFloorGuard
          };

          if (realFloorGuard.exit_code !== 0 || !isPremergeGreen(mergedVerdict)) {
            const reason =
              realFloorGuard.exit_code !== 0
                ? `PREMERGE_FLOOR_GUARD_FAILED: exit_code=${realFloorGuard.exit_code}`
                : "PREMERGE_NOT_GREEN: verdict failed evidence or floor_guard check";
            keepFailedWorktree = true;
            await this.emitEvent(claimed, "run.blocked", reason, "error", {
              floor_guard: realFloorGuard
            });
            await this.apiClient.transition({
              run_id: claimed.run.id,
              to_status: "BLOCKED",
              head_commit_sha: headCommitSha,
              base_trunk_sha: baseTrunkSha,
              premerge_verdict_json: mergedVerdict,
              reason
            });
            return {
              claimed: true,
              runId: claimed.run.id,
              status: "BLOCKED",
              reason,
              headCommitSha,
              baseTrunkSha,
              premergeVerdict: mergedVerdict
            };
          }

          verdict = mergedVerdict;
        } finally {
          await fs.rm(premergeCloneDir, { recursive: true, force: true }).catch(() => undefined);
        }

        headCommitSha = await getHeadSha(worktreePath);
        await this.apiClient.transition({
          run_id: claimed.run.id,
          to_status: "READY_FOR_STAGING",
          head_commit_sha: headCommitSha,
          base_trunk_sha: baseTrunkSha,
          premerge_verdict_json: verdict
        });

        return {
          claimed: true,
          runId: claimed.run.id,
          status: "READY_FOR_STAGING",
          headCommitSha,
          baseTrunkSha,
          premergeVerdict: verdict
        };
      }

      return {
        claimed: true,
        runId: claimed.run.id,
        status: currentStatus
      };
    } catch (err) {
      if (err instanceof SandboxAbortedError) {
        return {
          claimed: true,
          runId: claimed.run.id,
          status: "PAUSED_RECOVERY",
          reason: err.message
        };
      }
      const message = this.redactor.redactString(
        err instanceof Error ? err.message : String(err)
      );
      keepFailedWorktree = true;
      await this.emitEvent(claimed, "run.error", message, "error").catch(() => undefined);
      await this.apiClient
        .transition({
          run_id: claimed.run.id,
          to_status: "BLOCKED",
          head_commit_sha: headCommitSha,
          base_trunk_sha: baseTrunkSha,
          reason: message
        })
        .catch(() => undefined);
      return {
        claimed: true,
        runId: claimed.run.id,
        status: "BLOCKED",
        reason: message
      };
    } finally {
      heartbeat.stop();
      if (worktreePath) {
        if (keepFailedWorktree) {
          // Rename failed worktree with unique timestamped failed- prefix for 48h TTL diagnostics
          await preserveFailedWorktree(projectCfg.repo_path, worktreePath).catch(() => undefined);
        } else {
          await cleanupWorktree(projectCfg.repo_path, worktreePath).catch(() => undefined);
        }
      }
    }
  }
}
