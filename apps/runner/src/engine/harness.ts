import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  auditReportSchema,
  checkSelfImproveAllowlist,
  councilReviewVerdictSchema,
  isPremergeGreen,
  isSelfImprovePackage,
  premergeVerdictSchema,
  type AuditFinding,
  type AuditPlanEdit,
  type AuditSize,
  type PackageRunStatus,
  type PremergeVerdict,
  type SystemIncidentCategory
} from "@shipqueue/contracts";
import { z } from "zod";
import {
  createAgyAdapter,
  createClaudeAdapter,
  createCodexAdapter,
  createDefaultAdapterRegistry,
  createOpenCodeAdapter,
  createOpenCodeDeepSeekAdapter,
  extractJsonObject,
  filterAllowedAdapterEnv,
  isAuditReportCandidate,
  isCouncilReviewVerdictCandidate,
  isPremergeVerdictCandidate,
  isReviewVerdictCandidate,
  type AgentAdapter,
  type AgentInvocationResult
} from "../adapters/index.js";
import {
  normalizeProviderPools,
  planAuditConfigSchema,
  readDeclarativeWorkflowContext,
  resolvePoolHostEnv,
  validateRunnerConfigModels,
  type PlanAuditConfig,
  type ProviderPoolConfig,
  type RunnerConfig
} from "../config.js";
import {
  areProtectedPathsApproved,
  matchProtectedPaths,
  normalizeRelPath,
  resolveSafeRepoFile,
  writeSafeRepoFile
} from "../security/protected-paths.js";
import { SecretRedactor } from "../security/redactor.js";
import { runInSandbox, SandboxAbortedError } from "../security/sandbox.js";
import {
  HttpApiError,
  type ClaimedWorkResponse,
  type ReconcileResponse,
  type RunnerApiClient
} from "./api-client.js";
import { BuildSemaphore, SemaphoreAbortError } from "./build-semaphore.js";
import type { ShipConflictResolver } from "../deploy/prod-adapter.js";
import {
  syncOrResolveOntoBase,
  type ConflictTreeValidationResult
} from "./conflict-resolver.js";
import {
  abortMergeIfInProgress,
  assertCleanWorkingTree,
  cleanupWorktree,
  commitAll,
  createCleanWorktree,
  createReadOnlyClone,
  getDiffEntries,
  getDiffFiles,
  getDiffFilesBetween,
  getDiffText,
  getHeadSha,
  getRefSha,
  getWorkingTreeChangedFiles,
  isAncestor,
  keepFailedWorktree as preserveFailedWorktree,
  makeRunBranchAndWorktree,
  pruneExpiredFailedWorktrees,
  runGit
} from "./git.js";
import { HeartbeatController } from "./heartbeat.js";
import {
  mergePremergeVerdicts,
  ModelRouter,
  shouldEscalateToComplex,
  type ResolvedPoolCandidate
} from "./model-router.js";
import { countClosedPhases, markPhaseCompleted, parseOpenPhases } from "./phase-parser.js";
import { PoolSemaphore } from "./pool-semaphore.js";
import { checkFreeDiskSpaceGb } from "./preflight.js";
import { QuotaManager } from "./quota-manager.js";
import { classifyQuotaError, isProviderUnavailableError } from "./quota-patterns.js";

const reviewFindingSchema = z.union([
  z.string(),
  z.record(z.unknown()).transform((obj) => {
    const parts: string[] = [];
    for (const key of ["severity", "file", "path", "line", "title", "message", "issue", "summary", "detail"]) {
      const val = obj[key];
      if (typeof val === "string" && val.trim()) {
        parts.push(val.trim());
      } else if (typeof val === "number" && Number.isFinite(val)) {
        parts.push(`L${val}`);
      }
    }
    return parts.length > 0 ? parts.join(": ") : JSON.stringify(obj);
  })
]);

export const reviewVerdictSchema = z
  .object({
    verdict: z.enum(["APPROVED", "CHANGES_REQUESTED"]),
    summary: z.string().trim().min(1),
    findings: z.array(reviewFindingSchema).optional()
  })
  .strict();

export function formatCommandFailureOutput(raw: string, maxChars = 3000): string {
  if (raw.length <= maxChars) return raw;
  const headLen = Math.min(800, Math.floor(maxChars * 0.25));
  const tailLen = Math.max(200, maxChars - headLen - 40);
  const omitted = raw.length - headLen - tailLen;
  return `${raw.slice(0, headLen)}\n... [${omitted} chars omitted] ...\n${raw.slice(-tailLen)}`;
}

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
  quotaManager?: QuotaManager;
  buildSemaphore?: BuildSemaphore;
  poolSemaphore?: PoolSemaphore;
  hostEnv?: NodeJS.ProcessEnv;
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

export const DEFAULT_PROMPT_DIFF_MAX_BYTES = 48 * 1024;

function sliceUtf8ByBytes(input: string, maxBytes: number): string {
  const buf = Buffer.from(input, "utf8");
  if (buf.length <= maxBytes) return input;
  let end = maxBytes;
  // Back up past UTF-8 continuation bytes (10xxxxxx) so we never split a multi-byte character
  while (end > 0 && (buf[end]! & 0xc0) === 0x80) {
    end -= 1;
  }
  return buf.subarray(0, end).toString("utf8");
}

/**
 * Formats git diff for CLI-passed review/premerge prompts while staying well below
 * OS MAX_ARG_STRLEN (128 KiB on Linux) to prevent spawn E2BIG on large diffs.
 * Always includes the full list of changed files so reviewers can inspect any file directly in cwd.
 */
export function formatBoundedDiffForPrompt(
  diffText: string,
  changedFiles: readonly string[],
  maxBytes = DEFAULT_PROMPT_DIFF_MAX_BYTES
): string {
  const fileListHeader =
    changedFiles.length > 0
      ? `Changed files (${changedFiles.length}):\n${changedFiles.map((f) => `- ${f}`).join("\n")}\n\n`
      : "";
  const headerBytes = Buffer.byteLength(fileListHeader, "utf8");
  const totalDiffBytes = Buffer.byteLength(diffText, "utf8");
  const budgetForDiff = Math.max(4096, maxBytes - headerBytes);

  if (totalDiffBytes <= budgetForDiff) {
    return `${fileListHeader}${diffText}`;
  }

  const truncated = sliceUtf8ByBytes(diffText, budgetForDiff);
  return `${fileListHeader}${truncated}\n\n[Diff truncated at ${budgetForDiff} of ${totalDiffBytes} bytes to stay below OS argv MAX_ARG_STRLEN; inspect the full changed files directly in the repository clone.]`;
}

function resolveCouncilFocusForFamily(family: string): string {
  switch (family.trim().toLowerCase()) {
    case "anthropic":
      return "Purpose, simplicity, scope fidelity, and eliminating unnecessary complexity or code-for-code's-sake";
    case "openai":
      return "Code contracts, DB migrations, phase ordering, and verifiable completion criteria";
    case "google":
      return "Production risks, multi-tenant data isolation, permissions, retries, and backward compatibility";
    case "deepseek":
      return "Logic gaps, edge cases, algorithms, concurrency/race conditions, and hidden assumptions";
    default:
      return "Codebase fact verification: exact file paths, symbols, tables, migrations, and references";
  }
}

function inferEffectivePlanSize(params: {
  reportedSize?: AuditSize;
  tier: "standard" | "complex";
  scopeFiles: readonly string[];
  planMarkdown: string;
  sizeLMinScopeFiles: number;
}): AuditSize {
  if (params.reportedSize === "L") return "L";
  if (params.scopeFiles.length >= params.sizeLMinScopeFiles) return "L";
  const hasMigrationOrSensitive = params.scopeFiles.some((f) =>
    /(^|\/)(auth|billing|migrations?)(\/|\.)/i.test(f)
  );
  if (hasMigrationOrSensitive && params.tier === "complex") return "L";
  if (/^\*\*Размер:\*\*\s*L\b/im.test(params.planMarkdown)) return "L";
  if (params.reportedSize === "S" || params.reportedSize === "M") {
    return params.reportedSize;
  }
  return params.scopeFiles.length <= 2 ? "S" : "M";
}

function appendPlanCouncilSection(params: {
  planMarkdown: string;
  participants: ReadonlyArray<{ model: string; family: string; focus: string }>;
  rounds: number;
  agreed: boolean;
  unresolvedObjections: readonly AuditFinding[];
  skippedNotes: readonly string[];
  nowIso: string;
}): string {
  const trimmed = params.planMarkdown.trimEnd();
  if (/^#{2,3}\s+Консилиум\b/im.test(trimmed)) {
    return `${trimmed}\n`;
  }
  const dateOnly = params.nowIso.slice(0, 10);
  const rosterLines = params.participants.map(
    (p) => `- \`${p.model}\` (\`${p.family}\`): ${p.focus}`
  );
  const outcomeLine = params.agreed
    ? `- **Итог:** согласие достигнуто за ${params.rounds} круг(а/ов).`
    : `- **Итог:** завершено за ${params.rounds} круг(а/ов), незакрытых замечаний: ${params.unresolvedObjections.length}.`;
  const skippedLines =
    params.skippedNotes.length > 0
      ? [`- **Не проверено:** ${params.skippedNotes.join("; ")}`]
      : [];
  const unresolvedLines =
    params.unresolvedObjections.length > 0
      ? [
          "",
          "| Возражение | Фаза | Предложение |",
          "|---|---|---|",
          ...params.unresolvedObjections.map(
            (o) =>
              `| ${o.title.replace(/\|/g, "/")} | ${o.phase.replace(/\|/g, "/")} | ${o.proposal.replace(/\|/g, "/")} |`
          )
        ]
      : [];

  return [
    trimmed,
    "",
    "---",
    "",
    "## Консилиум",
    "",
    `- **Дата:** ${dateOnly}`,
    "- **Предмет:** технический план (автоматический `/plan-audit` в ShipQueue)",
    `- **Кругов:** ${params.rounds}`,
    outcomeLine,
    ...skippedLines,
    "- **Состав:**",
    ...rosterLines,
    ...unresolvedLines,
    ""
  ].join("\n");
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

function formatZodIssues(error: z.ZodError): string {
  return error.issues
    .map((issue) => {
      const pathLabel = issue.path.length > 0 ? `${issue.path.join(".")}: ` : "";
      return `${pathLabel}${issue.message}`;
    })
    .join("; ");
}

export class HarnessRunner {
  private readonly apiClient: RunnerApiClient;
  private readonly config: RunnerConfig;
  private readonly adapters: Map<string, AgentAdapter>;
  private readonly customAdaptersInjected: boolean;
  private readonly pools: readonly ProviderPoolConfig[];
  private readonly router: ModelRouter;
  private readonly quotaManager: QuotaManager;
  private readonly buildSemaphore: BuildSemaphore;
  private readonly poolSemaphore: PoolSemaphore;
  private readonly hostEnv: NodeJS.ProcessEnv;
  private readonly redactor: SecretRedactor;
  private readonly floorGuardScriptPath?: string;
  private readonly onVerifyCommandStart?: (cmd: string) => void;

  constructor(options: HarnessRunnerOptions) {
    validateRunnerConfigModels(options.config);
    this.apiClient = options.apiClient;
    this.config = options.config;
    this.customAdaptersInjected = Boolean(options.adapters);
    this.adapters = options.adapters ?? createDefaultAdapterRegistry();
    this.hostEnv = options.hostEnv ?? process.env;
    this.pools = normalizeProviderPools(options.config);

    const poolSecrets: string[] = [];
    for (const pool of this.pools) {
      poolSecrets.push(...resolvePoolHostEnv(pool, this.hostEnv).secretValues);
    }
    this.redactor = new SecretRedactor([...(options.secretsToRedact ?? []), ...poolSecrets]);

    this.router = new ModelRouter({
      pools: this.pools,
      routing: options.config.routing
    });
    this.quotaManager =
      options.quotaManager ??
      new QuotaManager({
        pools: this.pools,
        apiClient: options.apiClient,
        agentHomeBaseDir: options.config.runner.agent_home,
        sandboxUser: options.config.runner.sandbox_user,
        adapterEnv: options.config.runner.adapter_env,
        redactor: this.redactor,
        hostEnv: this.hostEnv
      });
    this.buildSemaphore =
      options.buildSemaphore ??
      new BuildSemaphore(options.config.runner.max_concurrent_builds ?? 1);
    this.poolSemaphore = options.poolSemaphore ?? new PoolSemaphore(this.pools);
    this.floorGuardScriptPath = options.floorGuardScriptPath;
    this.onVerifyCommandStart = options.onVerifyCommandStart;
  }

  getQuotaManager(): QuotaManager {
    return this.quotaManager;
  }

  async reconcileStaleRuns(): Promise<ReconcileResponse> {
    return this.apiClient.reconcile();
  }

  async runOnce(): Promise<HarnessRunOutcome> {
    const claimRes = await this.apiClient.claim({
      project_slugs: Object.keys(this.config.projects),
      lease_ttl_sec: this.config.runner.lease_ttl_sec,
      max_concurrent_runs: this.config.runner.max_concurrent_runs,
      ...(this.config.runner.max_concurrent_runs_per_project !== undefined
        ? { max_concurrent_runs_per_project: this.config.runner.max_concurrent_runs_per_project }
        : {})
    });

    if (!claimRes.claimed) {
      return { claimed: false };
    }

    return this.executeClaimedRun(claimRes);
  }

  private resolveAdapterForPool(pool: ProviderPoolConfig): AgentAdapter {
    const byPoolId = this.adapters.get(pool.id);
    if (byPoolId) return byPoolId;

    if (this.customAdaptersInjected) {
      const injected = this.adapters.get(pool.adapter);
      if (injected) return injected;
    }

    if (pool.adapter === "agy") {
      return createAgyAdapter({ binary: pool.binary });
    }
    if (pool.adapter === "opencode") {
      return createOpenCodeAdapter({
        binary: pool.binary,
        readOnlyConfigPath: pool.read_only_config_path,
        policy: pool.roles.includes("implement") ? "read-write" : "read-only"
      });
    }
    if (pool.adapter === "opencode-deepseek") {
      return createOpenCodeDeepSeekAdapter(pool.binary);
    }
    if (pool.adapter === "codex") {
      return createCodexAdapter(pool.binary);
    }
    if (pool.adapter === "claude") {
      return createClaudeAdapter(pool.binary);
    }

    const registered = this.adapters.get(pool.adapter);
    if (registered) return registered;
    throw new Error(`Configured adapter "${pool.adapter}" is not registered`);
  }

  private getPoolEnv(pool: ProviderPoolConfig): Record<string, string> | undefined {
    const merged: Record<string, string> = {
      ...(this.config.runner.adapter_env?.[pool.adapter] ?? {}),
      ...resolvePoolHostEnv(pool, this.hostEnv).env
    };
    return filterAllowedAdapterEnv(merged, { includeHostSecrets: true });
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

  private buildOwnerDecisionsPromptContext(claimed: ClaimedWorkResponse): string {
    const sections: string[] = [];

    const satisfiedGates = (claimed.external_gates ?? []).filter(
      (gate) => gate.status === "satisfied"
    );
    if (satisfiedGates.length > 0) {
      const gateLines = satisfiedGates.map((gate) => {
        const safeLabel = this.redactor.redactString(gate.label.trim());
        const rawNote =
          typeof gate.resolution_note === "string" ? gate.resolution_note.trim() : "";
        const safeResolution =
          rawNote.length > 0 ? this.redactor.redactString(rawNote) : "confirmed";
        return `- ${safeLabel}: ${safeResolution}`;
      });
      sections.push(`## Owner External Gate Decisions\n${gateLines.join("\n")}`);
    }

    const ownerInputCheckpoint = claimed.checkpoints.find((c) => c.step_key === "owner_input");
    const rawOwnerInput =
      typeof ownerInputCheckpoint?.payload_json?.response === "string"
        ? ownerInputCheckpoint.payload_json.response.trim()
        : "";
    if (rawOwnerInput.length > 0) {
      sections.push(
        `## Owner Clarification (owner_input)\n${this.redactor.redactString(rawOwnerInput)}`
      );
    }

    return sections.join("\n\n");
  }

  createShipConflictResolver(params: {
    worktreePath: string;
    signal?: AbortSignal;
    onSpawn?: (pgid: number) => void;
    onClearSpawn?: () => void;
  }): ShipConflictResolver {
    return {
      maxFixAttempts: this.config.runner.max_fix_attempts,
      runImplement: async ({ prompt }) => {
        const triedPools = new Set<string>();
        while (true) {
          const sel = this.router.selectForRole({
            role: "implement",
            tier: "complex",
            localEligible: false,
            healthMap: this.quotaManager.getHealthMap(),
            excludePoolIds: triedPools
          });
          if (sel.kind === "blocked") {
            return {
              kind: "aborted_outcome",
              outcome: "blocked",
              reason: sel.reason
            };
          }
          if (sel.kind === "wait_quota") {
            return {
              kind: "aborted_outcome",
              outcome: "wait_quota",
              reason: sel.reason
            };
          }

          const candidate = sel.candidate;
          const adapter = this.resolveAdapterForPool(candidate.pool);
          const out = await this.poolSemaphore.withPermit(
            candidate.pool.id,
            () =>
              adapter.run({
                role: "implement",
                model: candidate.model,
                familyOverride: candidate.family,
                cwd: params.worktreePath,
                prompt,
                readOnly: false,
                signal: params.signal,
                agentHomeBaseDir: this.config.runner.agent_home,
                sandboxUser: this.config.runner.sandbox_user,
                extraEnv: this.getPoolEnv(candidate.pool),
                onSpawn: params.onSpawn
              }),
            params.signal,
            candidate.pool.max_concurrency
          );
          params.onClearSpawn?.();

          if (out.exitCode !== 0) {
            const combinedErr = `${out.stderr}\n${out.stdout}`;
            const quotaErr = classifyQuotaError(combinedErr, out.exitCode);
            if (quotaErr.kind === "rate_limit" || quotaErr.kind === "exhausted") {
              if (quotaErr.kind === "exhausted") {
                await this.quotaManager.markExhausted(candidate.pool, combinedErr);
              } else {
                await this.quotaManager.markRateLimited(candidate.pool, quotaErr, combinedErr);
              }
              continue;
            }
            if (candidate.pool.local_fallback || isProviderUnavailableError(combinedErr)) {
              await this.quotaManager.markTransientUnavailable(
                candidate.pool,
                combinedErr,
                candidate.pool.local_fallback ? 120 : 180
              );
              const nextSel = this.router.selectForRole({
                role: "implement",
                tier: "complex",
                localEligible: false,
                healthMap: this.quotaManager.getHealthMap(),
                excludePoolIds: triedPools
              });
              if (nextSel.kind !== "blocked") {
                continue;
              }
            }
          } else {
            await this.quotaManager.markHealthyOnSuccess(candidate.pool);
          }

          return {
            kind: "ran",
            exitCode: out.exitCode,
            stderr: `${out.stderr}\n${out.stdout}`.trim(),
            model: candidate.model,
            family: candidate.family
          };
        }
      }
    };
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
    let totalSemaphoreWaitMs = 0;
    const markBudgetStart = () => ({
      startedAt: Date.now(),
      waitMsAtStart: totalSemaphoreWaitMs
    });
    const runWithPoolPermit = async <T>(
      poolId: string,
      fn: () => Promise<T>,
      signal?: AbortSignal,
      limitOverride?: number
    ): Promise<T> => {
      const waitStart = Date.now();
      const release = await this.poolSemaphore.acquire(poolId, signal, limitOverride);
      totalSemaphoreWaitMs += Math.max(0, Date.now() - waitStart);
      try {
        return await fn();
      } finally {
        release();
      }
    };
    const runWithBuildPermit = async <T>(
      fn: () => Promise<T>,
      signal?: AbortSignal
    ): Promise<T> => {
      const waitStart = Date.now();
      const release = await this.buildSemaphore.acquire(signal);
      totalSemaphoreWaitMs += Math.max(0, Date.now() - waitStart);
      try {
        return await fn();
      } finally {
        release();
      }
    };
    let totalTokens = 0;
    const trackTokens = (inputTokens?: number, outputTokens?: number) => {
      totalTokens += (inputTokens ?? 0) + (outputTokens ?? 0);
    };
    const isBudgetExceeded = (
      phaseMark?: { startedAt: number; waitMsAtStart: number }
    ): string | null => {
      const elapsedRunMin =
        Math.max(0, Date.now() - runStartedAt - totalSemaphoreWaitMs) / 60_000;
      if (elapsedRunMin > projectCfg.budget_cap.max_run_minutes) {
        return `BUDGET_MAX_RUN_MINUTES: ${elapsedRunMin.toFixed(1)} > ${projectCfg.budget_cap.max_run_minutes}`;
      }
      if (phaseMark !== undefined) {
        const phaseSemaphoreWaitMs = Math.max(
          0,
          totalSemaphoreWaitMs - phaseMark.waitMsAtStart
        );
        const elapsedPhaseMin =
          Math.max(0, Date.now() - phaseMark.startedAt - phaseSemaphoreWaitMs) / 60_000;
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
    let pendingAuditedPlanMd: string | null =
      typeof existingAuditCheckpoint?.payload_json?.updated_plan_md === "string" &&
      existingAuditCheckpoint.payload_json.updated_plan_md.trim().length > 0
        ? existingAuditCheckpoint.payload_json.updated_plan_md
        : null;
    const effectivePlanAuditCfg: PlanAuditConfig = planAuditConfigSchema.parse(
      projectCfg.plan_audit ?? this.config.routing?.plan_audit ?? {}
    );
    let auditTrunkShaForDrift: string | null =
      typeof existingAuditCheckpoint?.payload_json?.audit_trunk_sha === "string"
        ? existingAuditCheckpoint.payload_json.audit_trunk_sha
        : claimed.run.base_trunk_sha;
    let auditScopeFiles: string[] = Array.isArray(claimed.run.scope_files_json)
      ? claimed.run.scope_files_json.filter((f): f is string => typeof f === "string")
      : Array.isArray(existingAuditCheckpoint?.payload_json?.scope_files)
        ? existingAuditCheckpoint.payload_json.scope_files.filter(
            (f): f is string => typeof f === "string"
          )
        : [];

    const executorFamilies = new Set<string>(
      (claimed.run.executor_families_json ?? [])
        .map((f) => f.trim().toLowerCase())
        .filter(Boolean)
    );
    let currentTier: "standard" | "complex" =
      claimed.run.tier === "complex" ? "complex" : "standard";
    let localEligible = Boolean(claimed.run.local_eligible);
    const escalationThreshold = this.config.routing?.escalation_after_failures ?? 2;

    const rawWorkflowContext = await readDeclarativeWorkflowContext(projectCfg.repo_path);
    const workflowContext = rawWorkflowContext
      ? this.redactor.redactString(rawWorkflowContext)
      : null;
    const ownerDecisionsContext = this.buildOwnerDecisionsPromptContext(claimed);
    const isSelfImprove = isSelfImprovePackage(claimed.project.slug, claimed.package.key);
    const inlinePlanMd =
      typeof claimed.package.inline_plan_md === "string" &&
      claimed.package.inline_plan_md.trim().length > 0
        ? claimed.package.inline_plan_md
        : null;

    const reportSelfImproveIncident = async (
      category: SystemIncidentCategory,
      signatureKey: string,
      context: Record<string, unknown>
    ): Promise<void> => {
      if (!this.config.self_improve?.enabled || isSelfImprove || !this.apiClient.enqueueIncidentFix) {
        return;
      }
      try {
        await this.apiClient.enqueueIncidentFix({
          signature: signatureKey,
          category,
          sample_run_id: claimed.run.id,
          sample_package_key: claimed.package.key,
          redacted_context_json: this.redactor.redactValue(context),
          threshold: this.config.self_improve.incident_threshold
        });
      } catch {
        // Best-effort incident reporting never disrupts main run execution
      }
    };

    const enforceSelfImproveAllowlist = async (
      cwd: string,
      options?: { allowEmpty?: boolean }
    ): Promise<HarnessRunOutcome | null> => {
      if (!isSelfImprove) return null;
      const entries = await getDiffEntries(cwd, projectCfg.base_ref, {
        includeWorkingTree: true
      });
      if (entries.length === 0 && options?.allowEmpty) {
        return null;
      }
      const check = checkSelfImproveAllowlist(entries);
      if (check.ok) return null;

      const reason = `SELF_IMPROVE_OUT_OF_ALLOWLIST: ${check.violations.join(", ")}`;
      keepFailedWorktree = true;
      await this.emitEvent(claimed, "self_improve.allowlist_violation", reason, "error", {
        violations: check.violations,
        entries
      });
      await this.apiClient.transition({
        run_id: claimed.run.id,
        to_status: "CANCELLED",
        head_commit_sha: headCommitSha,
        base_trunk_sha: baseTrunkSha,
        executor_families_json: Array.from(executorFamilies),
        tier: currentTier,
        local_eligible: localEligible,
        reason
      });
      return {
        claimed: true,
        runId: claimed.run.id,
        status: "CANCELLED",
        reason,
        headCommitSha,
        baseTrunkSha
      };
    };

    const hasUncommittedChanges = async (dir: string): Promise<boolean> => {
      const st = await runGit(dir, ["status", "--porcelain"], { allowFailure: true });
      return st.exitCode === 0 && st.stdout.trim().length > 0;
    };

    const blockRun = async (reason: string): Promise<HarnessRunOutcome> => {
      keepFailedWorktree = true;
      await this.emitEvent(claimed, "run.blocked", reason, "error");
      await this.apiClient.transition({
        run_id: claimed.run.id,
        to_status: "BLOCKED",
        head_commit_sha: headCommitSha,
        base_trunk_sha: baseTrunkSha,
        executor_families_json: Array.from(executorFamilies),
        tier: currentTier,
        local_eligible: localEligible,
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
        executor_families_json: Array.from(executorFamilies),
        tier: currentTier,
        local_eligible: localEligible,
        reason
      });
      return { claimed: true, runId: claimed.run.id, status: "PAUSED_BUDGET", reason };
    };

    const waitQuota = async (
      reason: string,
      earliestResumeAt: string | null,
      allCloudExhausted: boolean,
      options?: {
        skipWipCommit?: boolean;
        waitingRole?: "implement" | "audit" | "review" | "premerge";
      }
    ): Promise<HarnessRunOutcome> => {
      if (
        !options?.skipWipCommit &&
        worktreePath &&
        (await hasUncommittedChanges(worktreePath))
      ) {
        headCommitSha = await commitAll(
          worktreePath,
          "wip(shipqueue): checkpoint before quota wait"
        );
      }
      await this.emitEvent(claimed, "quota.wait", reason, "warn", {
        resume_at: earliestResumeAt,
        all_cloud_exhausted: allCloudExhausted,
        executor_families: Array.from(executorFamilies),
        ...(options?.waitingRole ? { waiting_role: options.waitingRole } : {})
      });
      if (allCloudExhausted) {
        await this.emitEvent(
          claimed,
          "quota.all_cloud_exhausted",
          "All eligible cloud provider pools are exhausted (402)",
          "error",
          { reason }
        );
      }
      await this.apiClient.transition({
        run_id: claimed.run.id,
        to_status: "WAITING_QUOTA",
        head_commit_sha: headCommitSha,
        base_trunk_sha: baseTrunkSha,
        resume_at: earliestResumeAt,
        executor_families_json: Array.from(executorFamilies),
        scope_files_json: auditScopeFiles.length > 0 ? auditScopeFiles : undefined,
        tier: currentTier,
        local_eligible: localEligible,
        reason
      });
      return {
        claimed: true,
        runId: claimed.run.id,
        status: "WAITING_QUOTA",
        reason,
        headCommitSha,
        baseTrunkSha
      };
    };

    const runImplementWithFailover = async (
      cwd: string,
      prompt: string,
      options?: {
        tierOverride?: "standard" | "complex";
        localEligibleOverride?: boolean;
        allowLocalOnComplex?: boolean;
        deferLocalFamilyRegistration?: boolean;
        excludePoolIds?: ReadonlySet<string>;
        skipWipCommitOnQuota?: boolean;
        suppressHeadTracking?: boolean;
        onBeforeWaitQuota?: () => Promise<void>;
      }
    ): Promise<
      | { kind: "ran"; out: AgentInvocationResult; candidate: ResolvedPoolCandidate }
      | { kind: "outcome"; outcome: HarnessRunOutcome }
    > => {
      const effectiveTier = options?.tierOverride ?? currentTier;
      const effectiveLocalEligible = options?.localEligibleOverride ?? localEligible;
      const triedPools = new Set<string>(options?.excludePoolIds ?? []);
      while (true) {
        const sel = this.router.selectForRole({
          role: "implement",
          tier: effectiveTier,
          localEligible: effectiveLocalEligible,
          allowLocalOnComplex: options?.allowLocalOnComplex,
          healthMap: this.quotaManager.getHealthMap(),
          excludePoolIds: triedPools,
          currentExecutorFamilies: executorFamilies
        });
        if (sel.kind === "blocked") {
          if (options?.onBeforeWaitQuota) {
            await options.onBeforeWaitQuota();
          }
          return { kind: "outcome", outcome: await blockRun(sel.reason) };
        }
        if (sel.kind === "wait_quota") {
          if (options?.onBeforeWaitQuota) {
            await options.onBeforeWaitQuota();
          }
          return {
            kind: "outcome",
            outcome: await waitQuota(
              sel.reason,
              sel.earliestResumeAt,
              sel.allCloudExhausted,
              {
                skipWipCommit: options?.skipWipCommitOnQuota,
                waitingRole: "implement"
              }
            )
          };
        }

        const candidate = sel.candidate;
        const adapter = this.resolveAdapterForPool(candidate.pool);
        const headBefore = await getHeadSha(cwd);
        const out = await runWithPoolPermit(
          candidate.pool.id,
          () =>
            adapter.run({
              role: "implement",
              model: candidate.model,
              familyOverride: candidate.family,
              cwd,
              prompt,
              readOnly: false,
              signal: heartbeat.signal,
              agentHomeBaseDir: this.config.runner.agent_home,
              sandboxUser: this.config.runner.sandbox_user,
              extraEnv: this.getPoolEnv(candidate.pool),
              onSpawn: (pgid) => heartbeat.setActivePgid(pgid)
            }),
          heartbeat.signal,
          candidate.pool.max_concurrency
        );
        heartbeat.setActivePgid(null);
        trackTokens(out.inputTokens, out.outputTokens);

        const dirty = await hasUncommittedChanges(cwd);
        const headAfter = await getHeadSha(cwd);
        const committedByAgent = headAfter !== headBefore;
        const hadFamilyBefore = executorFamilies.has(candidate.family);
        if (committedByAgent && !options?.suppressHeadTracking) {
          headCommitSha = headAfter;
        }

        const persistExecutorFamilyIfNew = async (): Promise<void> => {
          if (hadFamilyBefore || !executorFamilies.has(candidate.family)) return;
          await this.apiClient.transition({
            run_id: claimed.run.id,
            to_status: currentStatus,
            head_commit_sha: headCommitSha,
            base_trunk_sha: baseTrunkSha,
            active_pool_id: candidate.pool.id,
            active_model: candidate.model,
            executor_families_json: Array.from(executorFamilies),
            tier: currentTier,
            local_eligible: localEligible
          });
        };

        if (out.exitCode !== 0) {
          const combinedErr = `${out.stderr}\n${out.stdout}`;
          const quotaErr = classifyQuotaError(combinedErr, out.exitCode);
          if (quotaErr.kind === "rate_limit" || quotaErr.kind === "exhausted") {
            if (dirty || committedByAgent) {
              executorFamilies.add(candidate.family);
            }
            if (dirty && !options?.skipWipCommitOnQuota) {
              headCommitSha = await commitAll(
                cwd,
                "wip(shipqueue): checkpoint before quota wait"
              );
            }
            if (dirty || committedByAgent) {
              await persistExecutorFamilyIfNew();
            }
            if (quotaErr.kind === "exhausted") {
              await this.quotaManager.markExhausted(candidate.pool, combinedErr);
            } else {
              await this.quotaManager.markRateLimited(candidate.pool, quotaErr, combinedErr);
            }
            await this.emitEvent(
              claimed,
              "quota.failover",
              `Pool ${candidate.pool.id} (${candidate.model}) hit ${quotaErr.kind}; switching pool`,
              "warn",
              {
                pool_id: candidate.pool.id,
                model: candidate.model,
                kind: quotaErr.kind,
                wip_committed: dirty
              }
            );
            continue;
          }

          if (candidate.pool.local_fallback || isProviderUnavailableError(combinedErr)) {
            let wipPreserved = false;
            if (candidate.pool.local_fallback && !committedByAgent) {
              if (dirty) {
                await runGit(cwd, ["checkout", "--", "."], { allowFailure: true });
                await runGit(cwd, ["clean", "-fd"], { allowFailure: true });
              }
            } else {
              if (dirty || committedByAgent) {
                executorFamilies.add(candidate.family);
              }
              if (dirty && !options?.skipWipCommitOnQuota) {
                headCommitSha = await commitAll(
                  cwd,
                  "wip(shipqueue): checkpoint before provider failover"
                );
                wipPreserved = true;
              }
              if (dirty || committedByAgent) {
                await persistExecutorFamilyIfNew();
              }
            }
            await this.quotaManager.markTransientUnavailable(
              candidate.pool,
              combinedErr,
              candidate.pool.local_fallback ? 120 : 180
            );
            await this.emitEvent(
              claimed,
              "pool.failover",
              `Pool ${candidate.pool.id} (${candidate.model}) unavailable/failed (exit=${String(out.exitCode)}); switching pool`,
              "warn",
              {
                pool_id: candidate.pool.id,
                model: candidate.model,
                exit_code: out.exitCode,
                local_fallback: candidate.pool.local_fallback,
                wip_committed: wipPreserved
              }
            );
            const nextSel = this.router.selectForRole({
              role: "implement",
              tier: effectiveTier,
              localEligible: effectiveLocalEligible,
              allowLocalOnComplex: options?.allowLocalOnComplex,
              healthMap: this.quotaManager.getHealthMap(),
              excludePoolIds: triedPools,
              currentExecutorFamilies: executorFamilies
            });
            if (nextSel.kind !== "blocked") {
              continue;
            }
          }
        }

        if (out.exitCode === 0) {
          await this.quotaManager.markHealthyOnSuccess(candidate.pool);
        }

        const shouldDeferFamily =
          Boolean(options?.deferLocalFamilyRegistration) &&
          Boolean(candidate.pool.local_fallback);

        if (!shouldDeferFamily && (dirty || committedByAgent || out.exitCode === 0)) {
          executorFamilies.add(candidate.family);
        }
        await persistExecutorFamilyIfNew();
        return { kind: "ran", out, candidate };
      }
    };

    const runReviewersWithFailover = async (params: {
      role: "review" | "premerge";
      wtDir: string;
      prompt: string;
    }): Promise<
      | {
          kind: "ran";
          results: Array<{ candidate: ResolvedPoolCandidate; out: AgentInvocationResult }>;
        }
      | { kind: "outcome"; outcome: HarnessRunOutcome }
    > => {
      const minIndependent = this.config.routing?.min_independent_review_families ?? 1;
      const preferredFamilies = Math.max(
        minIndependent,
        this.config.routing?.preferred_review_families ?? 2
      );
      const collectedByFamily = new Map<
        string,
        { candidate: ResolvedPoolCandidate; out: AgentInvocationResult }
      >();
      const failedPoolIds = new Set<string>();

      while (collectedByFamily.size < preferredFamilies) {
        const neededMin = Math.max(1, minIndependent - collectedByFamily.size);
        const remainingSlots = Math.max(neededMin, preferredFamilies - collectedByFamily.size);
        const alreadyExcluded = [
          ...Array.from(executorFamilies),
          ...Array.from(collectedByFamily.keys())
        ];
        const sel = this.router.selectReviewers({
          role: params.role,
          executorFamilies: alreadyExcluded,
          healthMap: this.quotaManager.getHealthMap(),
          preferredFamilies: remainingSlots,
          minIndependentFamilies: neededMin,
          excludePoolIds: failedPoolIds
        });
        if (sel.kind === "blocked") {
          if (collectedByFamily.size >= minIndependent) {
            return { kind: "ran", results: Array.from(collectedByFamily.values()) };
          }
          return { kind: "outcome", outcome: await blockRun(sel.reason) };
        }
        if (sel.kind === "wait_quota") {
          if (collectedByFamily.size >= minIndependent) {
            return { kind: "ran", results: Array.from(collectedByFamily.values()) };
          }
          return {
            kind: "outcome",
            outcome: await waitQuota(sel.reason, sel.earliestResumeAt, sel.allCloudExhausted, {
              waitingRole: params.role
            })
          };
        }

        const candidates = sel.candidates;
        const cloneDirs: string[] = [];
        try {
          for (const candidate of candidates) {
            const dir = await fs.mkdtemp(
              path.join(os.tmpdir(), `sq-${params.role}-${candidate.pool.id}-`)
            );
            cloneDirs.push(dir);
            await createReadOnlyClone(params.wtDir, dir);
          }

          const reviewAbort = new AbortController();
          const combinedSignal = AbortSignal.any([heartbeat.signal, reviewAbort.signal]);
          const batchWaitMs: number[] = [];

          const settled = await Promise.allSettled(
            candidates.map(async (candidate, idx) => {
              const cloneDir = cloneDirs[idx]!;
              const adapter = this.resolveAdapterForPool(candidate.pool);
              try {
                const waitStart = Date.now();
                const release = await this.poolSemaphore.acquire(
                  candidate.pool.id,
                  combinedSignal,
                  candidate.pool.max_concurrency
                );
                batchWaitMs.push(Math.max(0, Date.now() - waitStart));
                let out: AgentInvocationResult;
                try {
                  out = await adapter.run({
                    role: "review",
                    model: candidate.model,
                    familyOverride: candidate.family,
                    cwd: cloneDir,
                    prompt: params.prompt,
                    readOnly: true,
                    readOnlyConfigPath: candidate.pool.read_only_config_path,
                    signal: combinedSignal,
                    agentHomeBaseDir: this.config.runner.agent_home,
                    sandboxUser: this.config.runner.sandbox_user,
                    extraEnv: this.getPoolEnv(candidate.pool),
                    onSpawn: (pgid) => heartbeat.setActivePgid(pgid)
                  });
                } finally {
                  release();
                }
                return { candidate, out, cloneDir };
              } catch (err) {
                reviewAbort.abort(err);
                throw err;
              }
            })
          );
          if (batchWaitMs.length > 0) {
            totalSemaphoreWaitMs += Math.min(...batchWaitMs);
          }
          heartbeat.setActivePgid(null);

          // All sibling processes have settled BEFORE finally deletes clones
          for (const entry of settled) {
            if (entry.status === "rejected") {
              if (heartbeat.signal.aborted && entry.reason instanceof SandboxAbortedError) {
                throw entry.reason;
              }
              throw entry.reason;
            }
          }

          const fulfilled = settled
            .filter(
              (
                e
              ): e is PromiseFulfilledResult<{
                candidate: ResolvedPoolCandidate;
                out: AgentInvocationResult;
                cloneDir: string;
              }> => e.status === "fulfilled"
            )
            .map((e) => e.value);

          let hitQuota = false;
          for (const item of fulfilled) {
            trackTokens(item.out.inputTokens, item.out.outputTokens);
            await assertCleanWorkingTree(item.cloneDir);
            if (item.out.exitCode !== 0) {
              const combinedErr = `${item.out.stderr}\n${item.out.stdout}`;
              const quotaErr = classifyQuotaError(combinedErr, item.out.exitCode);
              if (quotaErr.kind === "rate_limit" || quotaErr.kind === "exhausted") {
                hitQuota = true;
                if (quotaErr.kind === "exhausted") {
                  await this.quotaManager.markExhausted(item.candidate.pool, combinedErr);
                } else {
                  await this.quotaManager.markRateLimited(
                    item.candidate.pool,
                    quotaErr,
                    combinedErr
                  );
                }
                continue;
              }

              if (item.candidate.pool.local_fallback || isProviderUnavailableError(combinedErr)) {
                await this.quotaManager.markTransientUnavailable(
                  item.candidate.pool,
                  combinedErr,
                  item.candidate.pool.local_fallback ? 120 : 180
                );
                hitQuota = true;
                continue;
              }

              const nextExclude = new Set<string>([...failedPoolIds, item.candidate.pool.id]);
              const altSel = this.router.selectReviewers({
                role: params.role,
                executorFamilies: [
                  ...Array.from(executorFamilies),
                  ...Array.from(collectedByFamily.keys())
                ],
                healthMap: this.quotaManager.getHealthMap(),
                preferredFamilies: 1,
                minIndependentFamilies: 1,
                excludePoolIds: nextExclude
              });
              if (altSel.kind === "selected" || collectedByFamily.size >= minIndependent) {
                hitQuota = true;
                failedPoolIds.add(item.candidate.pool.id);
                continue;
              }
            }
            if (item.out.exitCode === 0) {
              await this.quotaManager.markHealthyOnSuccess(item.candidate.pool);
            }
            // Preserve valid/non-quota result for this independent family across quota retries
            collectedByFamily.set(item.candidate.family, {
              candidate: item.candidate,
              out: item.out
            });
          }

          if (hitQuota || collectedByFamily.size < minIndependent) {
            continue;
          }

          return {
            kind: "ran",
            results: Array.from(collectedByFamily.values())
          };
        } finally {
          await Promise.all(
            cloneDirs.map((dir) => fs.rm(dir, { recursive: true, force: true }).catch(() => undefined))
          );
        }
      }

      return {
        kind: "ran",
        results: Array.from(collectedByFamily.values())
      };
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
          let planTextForAudit: string;
          let planSha256: string;
          if (inlinePlanMd !== null) {
            planTextForAudit = this.redactor.redactString(inlinePlanMd);
            planSha256 = crypto.createHash("sha256").update(inlinePlanMd, "utf8").digest("hex");
          } else {
            const safePlanFileInClone = await resolveSafeRepoFile(
              auditCloneDir,
              claimed.package.plan_path
            );
            const planBytes = await fs.readFile(safePlanFileInClone);
            planTextForAudit = this.redactor.redactString(planBytes.toString("utf8"));
            planSha256 = crypto.createHash("sha256").update(planBytes).digest("hex");
          }

          const reAuditHint = claimed.checkpoints.find(
            (c) => c.step_key === "re_audit_scope_hint"
          );
          const hasOwnerInput = claimed.checkpoints.some((c) => c.step_key === "owner_input");
          let resolvedAuditData: z.infer<typeof auditReportSchema> | null = null;
          let auditorCandidate: ResolvedPoolCandidate | null = null;
          let effectivePlanSize: AuditSize = "M";
          let councilRan = false;
          let councilRounds = 0;
          let councilAgreed = true;
          const councilParticipants: Array<{ model: string; family: string; focus: string }> = [];
          const councilSkippedNotes: string[] = [];
          let councilUnresolvedObjections: AuditFinding[] = [];
          let planUpdatedByAudit = false;

          const runAuditCallWithFailover = async (
            auditPrompt: string,
            tierHint: "standard" | "complex",
            preferredCandidate?: ResolvedPoolCandidate | null,
            options?: { blockOnFailure?: boolean }
          ): Promise<
            | {
                kind: "ran";
                report: z.infer<typeof auditReportSchema>;
                candidate: ResolvedPoolCandidate;
              }
            | { kind: "outcome"; outcome: HarnessRunOutcome }
            | { kind: "failed"; reason: string }
          > => {
            const blockOnFailure = options?.blockOnFailure ?? true;
            let lastExitOut: AgentInvocationResult | null = null;
            let lastOutputFailure: {
              kind: "parse" | "schema";
              reason: string;
              adapter: string;
              model: string;
              exitCode: number | null;
              stdoutSample: string;
            } | null = null;
            const triedAuditPools = new Set<string>();

            while (true) {
              let chosenCandidate: ResolvedPoolCandidate;
              if (
                preferredCandidate &&
                !triedAuditPools.has(preferredCandidate.pool.id) &&
                (this.quotaManager.getHealthMap().get(preferredCandidate.pool.id)?.status ??
                  "healthy") === "healthy"
              ) {
                chosenCandidate = preferredCandidate;
              } else {
                const auditSel = this.router.selectForRole({
                  role: "audit",
                  tier: tierHint,
                  localEligible: false,
                  healthMap: this.quotaManager.getHealthMap(),
                  excludePoolIds: triedAuditPools
                });
                if (auditSel.kind === "blocked") {
                  if (lastOutputFailure || lastExitOut) {
                    break;
                  }
                  if (!blockOnFailure) {
                    return { kind: "failed", reason: auditSel.reason };
                  }
                  return { kind: "outcome", outcome: await blockRun(auditSel.reason) };
                }
                if (auditSel.kind === "wait_quota") {
                  if (!blockOnFailure && (lastOutputFailure || lastExitOut)) {
                    break;
                  }
                  return {
                    kind: "outcome",
                    outcome: await waitQuota(
                      auditSel.reason,
                      auditSel.earliestResumeAt,
                      auditSel.allCloudExhausted,
                      { waitingRole: "audit" }
                    )
                  };
                }
                chosenCandidate = auditSel.candidate;
              }

              const activeAuditor = chosenCandidate;
              const auditor = this.resolveAdapterForPool(activeAuditor.pool);
              let poolFailureReason = "";
              let retryNextPool = false;

              for (let parseAttempt = 1; parseAttempt <= 2; parseAttempt += 1) {
                if (parseAttempt > 1 || triedAuditPools.size > 0) {
                  const budgetHitAudit = isBudgetExceeded();
                  if (budgetHitAudit) {
                    return { kind: "outcome", outcome: await pauseBudget(budgetHitAudit) };
                  }
                }
                const effectiveModel =
                  parseAttempt === 2 && activeAuditor.pool.models_by_tier.complex?.trim()
                    ? activeAuditor.pool.models_by_tier.complex.trim()
                    : activeAuditor.model;
                const effectivePrompt =
                  parseAttempt === 1
                    ? auditPrompt
                    : [
                        auditPrompt,
                        "## URGENT JSON REPAIR RETRY",
                        `Your previous response failed strict AuditReport JSON validation: ${poolFailureReason}`,
                        "CRITICAL RULES FOR THIS RETRY:",
                        "1. Respond ONLY with a single raw JSON object (start with `{` and end with `}`). Do NOT include markdown prose before or after the JSON.",
                        "2. Include all required fields: `status` (\"ready\" | \"needs_owner_input\" | \"blocked\"), `plan_path` (non-empty string), `scope_files` (non-empty string array), and `open_questions` (string array, `[]` when status is ready).",
                        "3. Do NOT copy large plans into `updated_plan_md` (which causes output truncation); express any plan text fixes compactly in `plan_edits` (`[{\"target\":\"...\",\"replacement\":\"...\"}]`) or `plan_edits: []`."
                      ].join("\n\n");

                const out = await runWithPoolPermit(
                  activeAuditor.pool.id,
                  () =>
                    auditor.run({
                      role: "audit",
                      model: effectiveModel,
                      familyOverride: activeAuditor.family,
                      cwd: auditCloneDir,
                      prompt: effectivePrompt,
                      readOnly: true,
                      readOnlyConfigPath: activeAuditor.pool.read_only_config_path,
                      signal: heartbeat.signal,
                      agentHomeBaseDir: this.config.runner.agent_home,
                      sandboxUser: this.config.runner.sandbox_user,
                      extraEnv: this.getPoolEnv(activeAuditor.pool),
                      onSpawn: (pgid) => heartbeat.setActivePgid(pgid)
                    }),
                  heartbeat.signal,
                  activeAuditor.pool.max_concurrency
                );
                heartbeat.setActivePgid(null);
                trackTokens(out.inputTokens, out.outputTokens);

                // Fail-closed: verify read-only clone was not modified
                await assertCleanWorkingTree(auditCloneDir);

                if (out.exitCode !== 0) {
                  lastExitOut = out;
                  const combinedErr = `${out.stderr}\n${out.stdout}`;
                  const quotaErr = classifyQuotaError(combinedErr, out.exitCode);
                  if (quotaErr.kind === "rate_limit" || quotaErr.kind === "exhausted") {
                    if (quotaErr.kind === "exhausted") {
                      await this.quotaManager.markExhausted(activeAuditor.pool, combinedErr);
                    } else {
                      await this.quotaManager.markRateLimited(
                        activeAuditor.pool,
                        quotaErr,
                        combinedErr
                      );
                    }
                    triedAuditPools.add(activeAuditor.pool.id);
                    retryNextPool = true;
                    break;
                  }

                  if (isProviderUnavailableError(combinedErr)) {
                    await this.quotaManager.markTransientUnavailable(
                      activeAuditor.pool,
                      combinedErr,
                      180
                    );
                    triedAuditPools.add(activeAuditor.pool.id);
                    const afterCooldownSel = this.router.selectForRole({
                      role: "audit",
                      tier: tierHint,
                      localEligible: false,
                      healthMap: this.quotaManager.getHealthMap(),
                      excludePoolIds: triedAuditPools
                    });
                    if (afterCooldownSel.kind !== "blocked") {
                      retryNextPool = true;
                    }
                    break;
                  }

                  const nextAuditExclude = new Set<string>([
                    ...triedAuditPools,
                    activeAuditor.pool.id
                  ]);
                  const nextAuditSel = this.router.selectForRole({
                    role: "audit",
                    tier: tierHint,
                    localEligible: false,
                    healthMap: this.quotaManager.getHealthMap(),
                    excludePoolIds: nextAuditExclude
                  });
                  if (nextAuditSel.kind === "selected") {
                    triedAuditPools.add(activeAuditor.pool.id);
                    retryNextPool = true;
                  }
                  break;
                }

                await this.quotaManager.markHealthyOnSuccess(activeAuditor.pool);

                let extractedAudit: unknown;
                try {
                  extractedAudit = extractJsonObject(out.stdout, isAuditReportCandidate);
                } catch (parseErr) {
                  const parseMsg = parseErr instanceof Error ? parseErr.message : String(parseErr);
                  poolFailureReason = parseMsg;
                  lastOutputFailure = {
                    kind: "parse",
                    reason: parseMsg,
                    adapter: activeAuditor.pool.adapter,
                    model: effectiveModel,
                    exitCode: out.exitCode,
                    stdoutSample: out.stdout.slice(0, 1000)
                  };
                  await this.emitEvent(
                    claimed,
                    "audit.output_invalid_retry",
                    `Auditor ${effectiveModel} (${activeAuditor.pool.id}) attempt ${parseAttempt}/2 failed JSON extraction: ${parseMsg}`,
                    "warn",
                    {
                      pool_id: activeAuditor.pool.id,
                      model: effectiveModel,
                      attempt: parseAttempt,
                      kind: "parse",
                      error: parseMsg,
                      stdout_tail: this.redactor.redactString(out.stdout.slice(-500))
                    }
                  );
                  continue;
                }

                const parsedReport = auditReportSchema.safeParse(extractedAudit);
                if (!parsedReport.success) {
                  const schemaMsg = formatZodIssues(parsedReport.error);
                  poolFailureReason = schemaMsg;
                  lastOutputFailure = {
                    kind: "schema",
                    reason: schemaMsg,
                    adapter: activeAuditor.pool.adapter,
                    model: effectiveModel,
                    exitCode: out.exitCode,
                    stdoutSample: out.stdout.slice(0, 1000)
                  };
                  await this.emitEvent(
                    claimed,
                    "audit.output_invalid_retry",
                    `Auditor ${effectiveModel} (${activeAuditor.pool.id}) attempt ${parseAttempt}/2 failed schema validation: ${schemaMsg}`,
                    "warn",
                    {
                      pool_id: activeAuditor.pool.id,
                      model: effectiveModel,
                      attempt: parseAttempt,
                      kind: "schema",
                      error: schemaMsg,
                      stdout_tail: this.redactor.redactString(out.stdout.slice(-500))
                    }
                  );
                  continue;
                }

                return {
                  kind: "ran",
                  report: parsedReport.data,
                  candidate: {
                    ...activeAuditor,
                    model: effectiveModel
                  }
                };
              }

              if (retryNextPool) {
                continue;
              }

              // Both parse/schema attempts failed on activeAuditor -> try next healthy audit pool
              if (lastOutputFailure) {
                triedAuditPools.add(activeAuditor.pool.id);
                const nextPoolSel = this.router.selectForRole({
                  role: "audit",
                  tier: tierHint,
                  localEligible: false,
                  healthMap: this.quotaManager.getHealthMap(),
                  excludePoolIds: triedAuditPools
                });
                if (nextPoolSel.kind === "selected") {
                  continue;
                }
              }

              break;
            }

            if (lastOutputFailure) {
              const sigKind =
                lastOutputFailure.kind === "parse" ? "audit_parse" : "audit_schema";
              await reportSelfImproveIncident(
                "adapter_parse",
                `adapter_parse:audit:${computeErrorSignature(sigKind, lastOutputFailure.exitCode, lastOutputFailure.reason)}`,
                {
                  stage: "AUDITING",
                  adapter: lastOutputFailure.adapter,
                  model: lastOutputFailure.model,
                  error: lastOutputFailure.reason,
                  stdout_sample: lastOutputFailure.stdoutSample
                }
              );
              const reason =
                lastOutputFailure.kind === "parse"
                  ? `AUDIT_PARSE_FAILED: ${lastOutputFailure.reason}`
                  : `AUDIT_SCHEMA_INVALID: ${lastOutputFailure.reason}`;
              if (!blockOnFailure) {
                return { kind: "failed", reason };
              }
              return {
                kind: "outcome",
                outcome: await blockRun(reason)
              };
            }

            const auditErrDetail = lastExitOut
              ? this.redactor.redactString(
                  formatCommandFailureOutput(`${lastExitOut.stderr}\n${lastExitOut.stdout}`, 600)
                )
              : "";
            const exitReason = `AUDIT_FAILED: exit=${lastExitOut?.exitCode}${auditErrDetail ? ` (${auditErrDetail})` : ""}`;
            if (!blockOnFailure) {
              return { kind: "failed", reason: exitReason };
            }
            return {
              kind: "outcome",
              outcome: await blockRun(exitReason)
            };
          };

          const validateCandidatePlanUpdate = async (
            candidatePlanMd: string | undefined,
            baselinePlanMd: string
          ): Promise<string | null> => {
            if (
              !effectivePlanAuditCfg.apply_plan_updates ||
              isSelfImprove ||
              inlinePlanMd !== null ||
              typeof candidatePlanMd !== "string"
            ) {
              return null;
            }
            const trimmedCandidate = this.redactor.redactString(candidatePlanMd).trim();
            if (!trimmedCandidate || trimmedCandidate === baselinePlanMd.trim()) {
              return null;
            }
            const openBefore = parseOpenPhases(baselinePlanMd).length;
            const openAfter = parseOpenPhases(trimmedCandidate).length;
            if (openBefore > 0 && openAfter === 0) {
              await this.emitEvent(
                claimed,
                "audit.plan_update.rejected",
                "Rejected auditor updated_plan_md because it left 0 open [ ] phases",
                "warn",
                { open_phases_before: openBefore, open_phases_after: openAfter }
              );
              return null;
            }
            return `${trimmedCandidate}\n`;
          };

          const resolveReportPlanUpdate = async (
            report: {
              plan_edits?: readonly AuditPlanEdit[];
              updated_plan_md?: string;
            },
            baselinePlanMd: string
          ): Promise<string | null> => {
            if (
              !effectivePlanAuditCfg.apply_plan_updates ||
              isSelfImprove ||
              inlinePlanMd !== null
            ) {
              return null;
            }
            if (Array.isArray(report.plan_edits) && report.plan_edits.length > 0) {
              let candidate =
                typeof report.updated_plan_md === "string" && report.updated_plan_md.trim()
                  ? report.updated_plan_md
                  : baselinePlanMd;
              let appliedCount = 0;
              let unmatchedCount = 0;
              for (const edit of report.plan_edits) {
                const safeReplacement = this.redactor.redactString(edit.replacement);
                let idx = candidate.indexOf(edit.target);
                let matchLen = edit.target.length;
                if (idx === -1 && edit.target.includes("\r\n")) {
                  const lfTarget = edit.target.replace(/\r\n/g, "\n");
                  idx = candidate.indexOf(lfTarget);
                  matchLen = lfTarget.length;
                }
                if (idx !== -1) {
                  candidate =
                    candidate.slice(0, idx) +
                    safeReplacement +
                    candidate.slice(idx + matchLen);
                  appliedCount += 1;
                } else {
                  unmatchedCount += 1;
                }
              }
              if (unmatchedCount > 0) {
                await this.emitEvent(
                  claimed,
                  "audit.plan_edits.unmatched",
                  `Skipped ${unmatchedCount} unmatched plan_edits entry(ies) (${appliedCount} applied)`,
                  "warn",
                  { applied_count: appliedCount, unmatched_count: unmatchedCount }
                );
              }
              if (appliedCount > 0) {
                return validateCandidatePlanUpdate(candidate, baselinePlanMd);
              }
            }
            return validateCandidatePlanUpdate(report.updated_plan_md, baselinePlanMd);
          };

          if (reAuditHint && !hasOwnerInput && reAuditHint.payload_json) {
            const hintPayload = reAuditHint.payload_json;
            const prevBaseSha =
              typeof hintPayload.previous_base_sha === "string"
                ? hintPayload.previous_base_sha.trim()
                : "";
            const prevPlanSha =
              typeof hintPayload.previous_plan_sha256 === "string"
                ? hintPayload.previous_plan_sha256.trim()
                : "";
            const prevScopeFiles = Array.isArray(hintPayload.previous_scope_files)
              ? hintPayload.previous_scope_files.filter(
                  (f): f is string => typeof f === "string" && f.trim().length > 0
                )
              : [];
            const prevTier: "standard" | "complex" =
              hintPayload.previous_tier === "complex" ? "complex" : "standard";
            const prevLocalEligible = Boolean(hintPayload.previous_local_eligible);

            if (
              prevBaseSha.length > 0 &&
              prevPlanSha === planSha256 &&
              prevScopeFiles.length > 0 &&
              (await isAncestor(projectCfg.repo_path, prevBaseSha, auditTrunkSha))
            ) {
              const trunkChanged = await getDiffFilesBetween(
                projectCfg.repo_path,
                prevBaseSha,
                auditTrunkSha
              );
              const sharedMergeSet = new Set(
                (projectCfg.shared_merge_files ?? [])
                  .map((f) => normalizeRelPath(f).normalized)
                  .filter(Boolean)
              );
              const prevScopeSet = new Set(
                prevScopeFiles
                  .map((f) => normalizeRelPath(f).normalized)
                  .filter((f) => Boolean(f) && !sharedMergeSet.has(f))
              );
              const touchedScoped = trunkChanged.filter((f) =>
                prevScopeSet.has(normalizeRelPath(f).normalized)
              );
              if (touchedScoped.length === 0) {
                const candidateReport = auditReportSchema.safeParse({
                  status: "ready",
                  plan_path: claimed.package.plan_path,
                  scope_files: prevScopeFiles,
                  open_questions: [],
                  tier: prevTier,
                  local_eligible: prevLocalEligible
                });
                if (candidateReport.success) {
                  resolvedAuditData = candidateReport.data;
                  await this.emitEvent(
                    claimed,
                    "audit.reused_clean_scope",
                    `Skipped LLM re-audit: trunk move (${prevBaseSha.slice(0, 12)} -> ${auditTrunkSha.slice(0, 12)}) touched 0 of ${prevScopeFiles.length} scoped file(s)`,
                    "info",
                    {
                      previous_base_sha: prevBaseSha,
                      audit_trunk_sha: auditTrunkSha,
                      trunk_changed_count: trunkChanged.length,
                      scope_files: prevScopeFiles
                    }
                  );
                }
              }
            }
          }

          if (!resolvedAuditData) {
            let auditNotesForPrompt = "";
            if (
              typeof claimed.package.audit_path === "string" &&
              claimed.package.audit_path.trim().length > 0
            ) {
              const safeAuditFileInClone = await resolveSafeRepoFile(
                auditCloneDir,
                claimed.package.audit_path
              );
              const rawAuditBytes = await fs.readFile(safeAuditFileInClone, "utf8");
              auditNotesForPrompt = this.redactor.redactString(rawAuditBytes);
            }

            const auditPromptTemplate = await loadBuiltinAuditPrompt();
            const prompt = [
              auditPromptTemplate,
              workflowContext
                ? `\n## Repository Context (.shipqueue/WORKFLOW.md)\n${this.redactor.redactString(workflowContext)}`
                : "",
              auditNotesForPrompt
                ? `\n## Package Audit Notes (${claimed.package.audit_path})\n${auditNotesForPrompt}`
                : "",
              ownerDecisionsContext ? `\n${ownerDecisionsContext}` : "",
              `\n## Target Plan (${claimed.package.plan_path})\n${planTextForAudit}`
            ]
              .filter(Boolean)
              .join("\n");

            const initialAudit = await runAuditCallWithFailover(prompt, currentTier);
            if (initialAudit.kind === "outcome") {
              return initialAudit.outcome;
            }
            if (initialAudit.kind === "failed") {
              return await blockRun(initialAudit.reason);
            }
            resolvedAuditData = initialAudit.report;
            auditorCandidate = initialAudit.candidate;

            let workingPlanText = planTextForAudit;
            const validatedInitialPlan = await resolveReportPlanUpdate(
              resolvedAuditData,
              workingPlanText
            );
            if (validatedInitialPlan !== null) {
              workingPlanText = this.redactor.redactString(validatedInitialPlan);
              pendingAuditedPlanMd = validatedInitialPlan;
              planUpdatedByAudit = true;
            }

            effectivePlanSize = inferEffectivePlanSize({
              reportedSize: resolvedAuditData.size,
              tier: resolvedAuditData.tier,
              scopeFiles: resolvedAuditData.scope_files,
              planMarkdown: workingPlanText,
              sizeLMinScopeFiles: effectivePlanAuditCfg.size_l_min_scope_files
            });

            const shouldRunCouncil =
              effectivePlanAuditCfg.mode === "full" &&
              !isSelfImprove &&
              resolvedAuditData.status === "ready" &&
              (effectivePlanAuditCfg.council_policy === "always" ||
                (effectivePlanAuditCfg.council_policy === "size_l" && effectivePlanSize === "L"));

            if (shouldRunCouncil && auditorCandidate) {
              const judgeFamily = auditorCandidate.family;
              const seenParticipants = new Map<
                string,
                { model: string; family: string; focus: string }
              >();
              const maxRounds = effectivePlanAuditCfg.max_council_rounds;

              for (let round = 1; round <= maxRounds; round += 1) {
                const budgetHitCouncil = isBudgetExceeded();
                if (budgetHitCouncil) {
                  return await pauseBudget(budgetHitCouncil);
                }
                const councilSel = this.router.selectReviewers({
                  role: "review",
                  executorFamilies: [judgeFamily],
                  healthMap: this.quotaManager.getHealthMap(),
                  preferredFamilies: effectivePlanAuditCfg.preferred_council_families,
                  minIndependentFamilies: 1
                });

                if (councilSel.kind !== "selected") {
                  councilSkippedNotes.push(`round ${round}: ${councilSel.reason}`);
                  break;
                }
                if (councilSel.candidates.length === 0) {
                  councilSkippedNotes.push(`round ${round}: 0 council candidates selected`);
                  break;
                }

                councilRan = true;
                councilRounds = round;

                const councilCloneDirs: string[] = [];
                const roundObjections: Array<{
                  model: string;
                  family: string;
                  finding: AuditFinding;
                }> = [];

                try {
                  for (const cand of councilSel.candidates) {
                    const cDir = await fs.mkdtemp(
                      path.join(os.tmpdir(), `sq-plan-council-${cand.pool.id}-`)
                    );
                    councilCloneDirs.push(cDir);
                    await createReadOnlyClone(auditCloneDir, cDir);
                  }

                  const councilAbort = new AbortController();
                  const combinedCouncilSignal = AbortSignal.any([
                    heartbeat.signal,
                    councilAbort.signal
                  ]);
                  const roundWaitMs: number[] = [];

                  const councilSettled = await Promise.allSettled(
                    councilSel.candidates.map(async (cand, idx) => {
                      const cloneDir = councilCloneDirs[idx]!;
                      const focus = resolveCouncilFocusForFamily(cand.family);
                      const councilPrompt = [
                        "# PLAN_COUNCIL_REVIEW (Multi-Model Plan Audit Council)",
                        "You are an independent council reviewer from a distinct model family.",
                        "IMPORTANT SANDBOX NOTE: Shell/terminal command execution is strictly disabled in this read-only review sandbox and attempting a shell command will abort your turn. Use ONLY built-in read-only file/search tools (Read/Glob/Grep).",
                        `Your primary focus (while still reporting any critical defect outside it): ${focus}.`,
                        `Relevant discovered scope paths (start reading here): ${resolvedAuditData!.scope_files.slice(0, 40).join(", ")}`,
                        workflowContext
                          ? `Repository context:\n${this.redactor.redactString(workflowContext)}`
                          : "",
                        ownerDecisionsContext,
                        `Target Plan (${claimed.package.plan_path}, Round ${round}/${maxRounds}):\n${workingPlanText}`,
                        "Verify against actual repository files: (1) purpose & scope fidelity; (2) codebase facts (files, symbols, tables, free migration numbers); (3) phase order & dependencies; (4) multi-tenant safety, permissions, idempotency, backward compatibility; (5) verifiable phase completion criteria; (6) no unnecessary complexity.",
                        "Only report concrete, evidence-backed objections with a specific failure scenario and exact fix proposal (no style nitpicks).",
                        'Respond with STRICT JSON ONLY matching this exact schema (no extra keys): {"verdict":"AGREED"|"OBJECTIONS","summary":"...","objections":[{"phase":"...","title":"...","problem":"...","proposal":"...","severity":"critical"|"recommended"|"minor","verification_step":"..."}]}'
                      ]
                        .filter(Boolean)
                        .join("\n\n");

                      const adapter = this.resolveAdapterForPool(cand.pool);
                      const waitStart = Date.now();
                      const release = await this.poolSemaphore.acquire(
                        cand.pool.id,
                        combinedCouncilSignal,
                        cand.pool.max_concurrency
                      );
                      roundWaitMs.push(Math.max(0, Date.now() - waitStart));
                      try {
                        const out = await adapter.run({
                          role: "review",
                          model: cand.model,
                          familyOverride: cand.family,
                          cwd: cloneDir,
                          prompt: councilPrompt,
                          readOnly: true,
                          readOnlyConfigPath: cand.pool.read_only_config_path,
                          signal: combinedCouncilSignal,
                          agentHomeBaseDir: this.config.runner.agent_home,
                          sandboxUser: this.config.runner.sandbox_user,
                          extraEnv: this.getPoolEnv(cand.pool),
                          onSpawn: (pgid) => heartbeat.setActivePgid(pgid)
                        });
                        await assertCleanWorkingTree(cloneDir);
                        return { cand, focus, out };
                      } finally {
                        release();
                      }
                    })
                  );
                  if (roundWaitMs.length > 0) {
                    totalSemaphoreWaitMs += Math.min(...roundWaitMs);
                  }
                  heartbeat.setActivePgid(null);

                  for (const item of councilSettled) {
                    if (item.status === "rejected") {
                      if (
                        heartbeat.signal.aborted &&
                        item.reason instanceof SandboxAbortedError
                      ) {
                        throw item.reason;
                      }
                      councilSkippedNotes.push(
                        `member error: ${item.reason instanceof Error ? item.reason.message : String(item.reason)}`
                      );
                      continue;
                    }
                    const { cand, focus, out } = item.value;
                    trackTokens(out.inputTokens, out.outputTokens);
                    if (out.exitCode !== 0) {
                      const combinedErr = `${out.stderr}\n${out.stdout}`;
                      const quotaErr = classifyQuotaError(combinedErr, out.exitCode);
                      if (quotaErr.kind === "exhausted") {
                        await this.quotaManager.markExhausted(cand.pool, combinedErr);
                      } else if (quotaErr.kind === "rate_limit") {
                        await this.quotaManager.markRateLimited(cand.pool, quotaErr, combinedErr);
                      } else if (
                        cand.pool.local_fallback ||
                        isProviderUnavailableError(combinedErr)
                      ) {
                        await this.quotaManager.markTransientUnavailable(
                          cand.pool,
                          combinedErr,
                          cand.pool.local_fallback ? 120 : 180
                        );
                      }
                      councilSkippedNotes.push(
                        `${cand.family} (${cand.model}): НЕ ПРОВЕРЕНО (exit=${String(out.exitCode)})`
                      );
                      continue;
                    }

                    await this.quotaManager.markHealthyOnSuccess(cand.pool);
                    seenParticipants.set(cand.family, {
                      model: cand.model,
                      family: cand.family,
                      focus
                    });

                    try {
                      const rawObj = extractJsonObject(
                        out.stdout,
                        isCouncilReviewVerdictCandidate
                      );
                      const parsedCouncil = councilReviewVerdictSchema.safeParse(rawObj);
                      if (!parsedCouncil.success) {
                        councilSkippedNotes.push(
                          `${cand.family} (${cand.model}): invalid council JSON schema`
                        );
                        continue;
                      }
                      if (
                        parsedCouncil.data.verdict === "OBJECTIONS" &&
                        parsedCouncil.data.objections.length > 0
                      ) {
                        for (const obj of parsedCouncil.data.objections) {
                          roundObjections.push({
                            model: cand.model,
                            family: cand.family,
                            finding: obj
                          });
                        }
                      }
                    } catch {
                      councilSkippedNotes.push(
                        `${cand.family} (${cand.model}): unparseable council JSON`
                      );
                    }
                  }
                } finally {
                  await Promise.all(
                    councilCloneDirs.map((d) =>
                      fs.rm(d, { recursive: true, force: true }).catch(() => undefined)
                    )
                  );
                }

                if (roundObjections.length === 0) {
                  councilAgreed = true;
                  councilUnresolvedObjections = [];
                  break;
                }

                councilAgreed = false;
                councilUnresolvedObjections = roundObjections.map((r) => r.finding);

                // Judge adversarially adjudicates council objections against live repository facts
                const judgePrompt = [
                  auditPromptTemplate,
                  "## COUNCIL OBJECTIONS TO ADJUDICATE (Adversarial Verification)",
                  "Independent council models raised the following objections against the target plan.",
                  "Verify EVERY objection directly against the live repository files (Read/Glob/Grep):",
                  "1. Is the cited code fact true? (Discard hallucinations.)",
                  "2. Does the proposed fix preserve accepted scope and project constraints?",
                  "3. Is it a genuine correctness/safety/readiness improvement rather than subjective style bloat?",
                  "Incorporate all verified fixes using surgical `plan_edits` (`[{\"target\":\"<exact existing snippet>\",\"replacement\":\"<updated snippet>\"}]` - do NOT copy large plans into `updated_plan_md`) and update `scope_files`, `tier`, `findings`, `status`, and `open_questions` accordingly.",
                  JSON.stringify(roundObjections, null, 2),
                  workflowContext
                    ? `\n## Repository Context (.shipqueue/WORKFLOW.md)\n${this.redactor.redactString(workflowContext)}`
                    : "",
                  ownerDecisionsContext ? `\n${ownerDecisionsContext}` : "",
                  `\n## Current Plan (${claimed.package.plan_path})\n${workingPlanText}`
                ]
                  .filter(Boolean)
                  .join("\n\n");

                const judged = await runAuditCallWithFailover(
                  judgePrompt,
                  "complex",
                  auditorCandidate,
                  { blockOnFailure: false }
                );
                if (judged.kind === "outcome") {
                  return judged.outcome;
                }
                if (judged.kind === "failed") {
                  councilSkippedNotes.push(
                    `round ${round} judge synthesis skipped (${judged.reason})`
                  );
                  await this.emitEvent(
                    claimed,
                    "audit.council.judge_fallback",
                    `Council judge synthesis failed validation (${judged.reason}); keeping verified initial audit report`,
                    "warn",
                    { round, reason: judged.reason }
                  );
                  break;
                }
                resolvedAuditData = judged.report;
                auditorCandidate = judged.candidate;

                const validatedJudgedPlan = await resolveReportPlanUpdate(
                  resolvedAuditData,
                  workingPlanText
                );
                if (validatedJudgedPlan !== null) {
                  workingPlanText = this.redactor.redactString(validatedJudgedPlan);
                  pendingAuditedPlanMd = validatedJudgedPlan;
                  planUpdatedByAudit = true;
                }

                if (resolvedAuditData.status !== "ready") {
                  break;
                }
              }

              councilParticipants.push(...seenParticipants.values());

              if (
                councilRan &&
                councilParticipants.length > 0 &&
                resolvedAuditData.status === "ready" &&
                effectivePlanAuditCfg.apply_plan_updates &&
                !isSelfImprove &&
                inlinePlanMd === null
              ) {
                const baseForCouncilSection = pendingAuditedPlanMd ?? planTextForAudit;
                pendingAuditedPlanMd = appendPlanCouncilSection({
                  planMarkdown: baseForCouncilSection,
                  participants: councilParticipants,
                  rounds: councilRounds,
                  agreed: councilAgreed,
                  unresolvedObjections: councilAgreed ? [] : councilUnresolvedObjections,
                  skippedNotes: councilSkippedNotes,
                  nowIso: new Date().toISOString()
                });
                planUpdatedByAudit = true;
              }

              await this.emitEvent(
                claimed,
                "audit.council.completed",
                `Plan council completed in ${councilRounds} round(s) across ${councilParticipants.length} independent family(ies) (agreed=${String(councilAgreed)})`,
                "info",
                {
                  size: effectivePlanSize,
                  rounds: councilRounds,
                  agreed: councilAgreed,
                  participants: councilParticipants,
                  skipped_notes: councilSkippedNotes,
                  plan_updated: planUpdatedByAudit
                }
              );
            }

            if (
              planUpdatedByAudit &&
              inlinePlanMd === null &&
              !resolvedAuditData.scope_files.some(
                (f) =>
                  normalizeRelPath(f).normalized ===
                  normalizeRelPath(claimed.package.plan_path).normalized
              )
            ) {
              resolvedAuditData = {
                ...resolvedAuditData,
                scope_files: [...resolvedAuditData.scope_files, claimed.package.plan_path]
              };
            }
          }

          if (resolvedAuditData.status === "needs_owner_input") {
            await this.emitEvent(
              claimed,
              "audit.needs_owner_input",
              "Auditor requested owner clarification",
              "warn",
              { open_questions: resolvedAuditData.open_questions }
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

          if (resolvedAuditData.status === "blocked") {
            return await blockRun(
              `AUDIT_BLOCKED: ${resolvedAuditData.open_questions.join("; ") || "blocked by auditor"}`
            );
          }

          currentTier = resolvedAuditData.tier;
          localEligible = resolvedAuditData.local_eligible;
          const scopeEscalation = shouldEscalateToComplex({
            diffLines: 0,
            changedFiles: resolvedAuditData.scope_files,
            consecutiveTier2Failures: 0,
            escalationThreshold
          });
          if (currentTier === "standard" && scopeEscalation.escalate) {
            currentTier = "complex";
            localEligible = false;
          }

          const auditCheckpointPayload: Record<string, unknown> = {
            plan_sha256: planSha256,
            audit_code_sha: auditCodeSha,
            audit_trunk_sha: auditTrunkSha,
            scope_files: resolvedAuditData.scope_files,
            tier: currentTier,
            local_eligible: localEligible,
            plan_audit_mode: effectivePlanAuditCfg.mode,
            size: effectivePlanSize,
            relevance: resolvedAuditData.relevance ?? "not_started",
            findings_count: resolvedAuditData.findings?.length ?? 0,
            council_ran: councilRan,
            council_rounds: councilRounds,
            council_agreed: councilRan ? councilAgreed : null,
            council_families: councilParticipants.map((p) => p.family),
            plan_updated: planUpdatedByAudit,
            ...(resolvedAuditData.audit_summary
              ? { audit_summary: resolvedAuditData.audit_summary }
              : {}),
            ...(pendingAuditedPlanMd && Buffer.byteLength(pendingAuditedPlanMd, "utf8") <= 256 * 1024
              ? { updated_plan_md: pendingAuditedPlanMd }
              : {})
          };

          try {
            await this.apiClient.transition({
              run_id: claimed.run.id,
              to_status: "EXECUTING",
              base_trunk_sha: auditTrunkSha,
              plan_sha256: planSha256,
              scope_files_json: resolvedAuditData.scope_files,
              shared_merge_files: projectCfg.shared_merge_files,
              tier: currentTier,
              local_eligible: localEligible,
              active_pool_id: auditorCandidate?.pool.id ?? null,
              active_model: auditorCandidate?.model ?? null,
              checkpoint: {
                step_key: "audit",
                commit_sha: auditCodeSha,
                payload_json: auditCheckpointPayload
              }
            });
          } catch (transErr) {
            const errBody =
              transErr instanceof HttpApiError &&
              transErr.body &&
              typeof transErr.body === "object"
                ? (transErr.body as Record<string, unknown>)
                : null;
            if (
              transErr instanceof HttpApiError &&
              transErr.status === 409 &&
              errBody?.code === "SCOPE_CONFLICT"
            ) {
              const conflictingFiles = Array.isArray(errBody.conflicting_files)
                ? errBody.conflicting_files
                : [];
              const conflictingRunIds = Array.isArray(errBody.conflicting_run_ids)
                ? errBody.conflicting_run_ids
                : [];
              const reason = `SCOPE_CONFLICT: ${conflictingFiles.join(", ") || "overlapping peer run"}`;
              await this.emitEvent(claimed, "scope.audit.conflict_deferred", reason, "warn", {
                conflicting_files: conflictingFiles,
                conflicting_run_ids: conflictingRunIds,
                scope_files: resolvedAuditData.scope_files
              });
              await this.apiClient.transition({
                run_id: claimed.run.id,
                to_status: "WAITING_SCOPE",
                base_trunk_sha: auditTrunkSha,
                plan_sha256: planSha256,
                scope_files_json: resolvedAuditData.scope_files,
                tier: currentTier,
                local_eligible: localEligible,
                active_pool_id: auditorCandidate?.pool.id ?? null,
                active_model: auditorCandidate?.model ?? null,
                checkpoint: {
                  step_key: "audit",
                  commit_sha: auditCodeSha,
                  payload_json: auditCheckpointPayload
                },
                reason
              });
              return {
                claimed: true,
                runId: claimed.run.id,
                status: "WAITING_SCOPE",
                reason,
                headCommitSha,
                baseTrunkSha: auditTrunkSha
              };
            }
            throw transErr;
          }
          auditTrunkShaForDrift = auditTrunkSha;
          auditScopeFiles = resolvedAuditData.scope_files;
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
        hasRemote: projectCfg.has_remote,
        resetBranch:
          claimed.run.head_commit_sha === null &&
          claimed.run.revision_no === 0 &&
          (claimed.run.status === "AUDITING" || claimed.run.status === "EXECUTING")
      });
      if (!baseTrunkSha) {
        baseTrunkSha = wt.baseSha;
      }
      if (claimed.run.head_commit_sha !== null) {
        headCommitSha = await getHeadSha(worktreePath);
      } else if (
        pendingAuditedPlanMd &&
        inlinePlanMd === null &&
        !isSelfImprove &&
        currentStatus === "EXECUTING" &&
        claimed.run.revision_no === 0 &&
        effectivePlanAuditCfg.apply_plan_updates
      ) {
        const planNorm = normalizeRelPath(claimed.package.plan_path).normalized;
        const planTouchesProtected =
          planNorm.length > 0 &&
          matchProtectedPaths([planNorm], projectCfg.protected_paths).length > 0;
        if (!planTouchesProtected) {
          await writeSafeRepoFile(worktreePath, claimed.package.plan_path, pendingAuditedPlanMd);
          if (await hasUncommittedChanges(worktreePath)) {
            headCommitSha = await commitAll(
              worktreePath,
              `docs(plan): apply plan-audit refinements for ${claimed.package.key}`
            );
            await this.apiClient.transition({
              run_id: claimed.run.id,
              to_status: "EXECUTING",
              head_commit_sha: headCommitSha,
              base_trunk_sha: baseTrunkSha,
              scope_files_json: auditScopeFiles.length > 0 ? auditScopeFiles : undefined,
              tier: currentTier,
              local_eligible: localEligible
            });
          }
        }
      }

      const setupCmds = projectCfg.worktree_setup_cmds ?? [];
      if (setupCmds.length > 0) {
        const setupError = await runWithBuildPermit(async () => {
          for (let idx = 0; idx < setupCmds.length; idx += 1) {
            const setupCmd = setupCmds[idx]!;
            const setupRes = await runInSandbox({
              command: "/bin/sh",
              args: ["-c", setupCmd],
              cwd: worktreePath!,
              agentHomeBaseDir: this.config.runner.agent_home,
              sandboxUser: this.config.runner.sandbox_user,
              signal: heartbeat.signal,
              onSpawn: (pgid) => heartbeat.setActivePgid(pgid)
            });
            heartbeat.setActivePgid(null);
            if (setupRes.exitCode !== 0) {
              return `WORKTREE_SETUP_FAILED: worktree_setup_cmds[${idx}] exited ${setupRes.exitCode}: ${this.redactor.redactString(`${setupRes.stdout}\n${setupRes.stderr}`).trim().slice(0, 800)}`;
            }
          }
          return null;
        }, heartbeat.signal);
        if (setupError) {
          return await blockRun(setupError);
        }
      }

      const runPhaseVerifyCmds = async (
        cwd: string,
        cmds: readonly string[]
      ): Promise<
        | { ok: true }
        | { ok: false; cmd: string; cmdIndex: number; exitCode: number | null; output: string }
      > => {
        if (cmds.length === 0) return { ok: true };
        return runWithBuildPermit(async () => {
          for (let idx = 0; idx < cmds.length; idx += 1) {
            const cmd = cmds[idx]!;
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
                ok: false as const,
                cmd,
                cmdIndex: idx,
                exitCode: res.exitCode,
                output: `${res.stdout}\n${res.stderr}`.trim()
              };
            }
          }
          return { ok: true as const };
        }, heartbeat.signal);
      };

      const checkAndDeferScopeBreach = async (
        cwd: string,
        rollbackHeadSha: string,
        rollbackBaseTrunkSha: string
      ): Promise<HarnessRunOutcome | null> => {
        if (!this.apiClient.checkScope || auditScopeFiles.length === 0) {
          return null;
        }
        const [diffFiles, wtFiles] = await Promise.all([
          getDiffFiles(cwd, projectCfg.base_ref),
          getWorkingTreeChangedFiles(cwd)
        ]);
        const sharedSet = new Set(
          (projectCfg.shared_merge_files ?? [])
            .map((f) => normalizeRelPath(f).normalized)
            .filter(Boolean)
        );
        const reservedSet = new Set(
          auditScopeFiles.map((f) => normalizeRelPath(f).normalized).filter(Boolean)
        );
        const allChangedSet = new Set<string>();
        let hasOutOfScope = false;
        for (const raw of [...diffFiles, ...wtFiles]) {
          const norm = normalizeRelPath(raw).normalized;
          if (!norm) continue;
          allChangedSet.add(norm);
          if (!sharedSet.has(norm) && !reservedSet.has(norm)) {
            hasOutOfScope = true;
          }
        }
        if (!hasOutOfScope) return null;

        const checkRes = await this.apiClient.checkScope({
          run_id: claimed.run.id,
          changed_files: Array.from(allChangedSet).sort(),
          shared_merge_files: projectCfg.shared_merge_files
        });
        if (!checkRes.conflict) {
          const mergedScope =
            checkRes.merged_scope_files.length > 0
              ? checkRes.merged_scope_files
              : Array.from(
                  new Set([
                    ...reservedSet,
                    ...Array.from(allChangedSet).filter((f) => !sharedSet.has(f))
                  ])
                ).sort();
          auditScopeFiles = mergedScope;
          await this.apiClient.transition({
            run_id: claimed.run.id,
            to_status: currentStatus,
            head_commit_sha: headCommitSha,
            base_trunk_sha: baseTrunkSha,
            scope_files_json: mergedScope,
            executor_families_json: Array.from(executorFamilies),
            tier: currentTier,
            local_eligible: localEligible
          });
          return null;
        }

        // Fail-closed: revert uncommitted & committed conflicting phase step back to consistent (rollbackHeadSha, rollbackBaseTrunkSha)
        await runGit(cwd, ["reset", "--hard", rollbackHeadSha]);
        await runGit(cwd, ["clean", "-fd"]);
        headCommitSha = rollbackHeadSha;
        baseTrunkSha = rollbackBaseTrunkSha;

        const mergedScope =
          checkRes.merged_scope_files.length > 0
            ? checkRes.merged_scope_files
            : Array.from(new Set([...reservedSet, ...checkRes.conflicting_files])).sort();
        auditScopeFiles = mergedScope;

        const reason = `SCOPE_BREACH_DEFERRED: out-of-scope file(s) ${checkRes.conflicting_files.join(", ")} conflict with active peer run(s)`;
        await this.emitEvent(claimed, "scope.breach.deferred", reason, "warn", {
          conflicting_files: checkRes.conflicting_files,
          conflicting_run_ids: checkRes.conflicting_run_ids,
          out_of_scope_files: checkRes.out_of_scope_files,
          merged_scope_files: mergedScope,
          reverted_to_sha: rollbackHeadSha,
          reverted_base_trunk_sha: rollbackBaseTrunkSha
        });
        await this.apiClient.transition({
          run_id: claimed.run.id,
          to_status: "WAITING_SCOPE",
          head_commit_sha: rollbackHeadSha,
          base_trunk_sha: rollbackBaseTrunkSha,
          scope_files_json: mergedScope,
          executor_families_json: Array.from(executorFamilies),
          tier: currentTier,
          local_eligible: localEligible,
          reason
        });
        return {
          claimed: true,
          runId: claimed.run.id,
          status: "WAITING_SCOPE",
          reason,
          headCommitSha: rollbackHeadSha,
          baseTrunkSha: rollbackBaseTrunkSha
        };
      };

      const syncRebaseIfBaseMoved = async (): Promise<
        { ok: true; rebased: boolean } | { ok: false; outcome: HarnessRunOutcome }
      > => {
        const preSyncBaseTrunkSha = baseTrunkSha;
        const preSyncHeadSha = await getHeadSha(worktreePath!);
        const conflictStart = markBudgetStart();
        const verifyCmdsForConflict =
          projectCfg.phase_verify_cmds.length > 0
            ? projectCfg.phase_verify_cmds
            : projectCfg.verify_cmds;

        const syncRes = await syncOrResolveOntoBase<HarnessRunOutcome>({
          worktreePath: worktreePath!,
          repoPath: projectCfg.repo_path,
          baseRef: projectCfg.base_ref,
          hasRemote: projectCfg.has_remote,
          currentBaseTrunkSha: baseTrunkSha,
          sharedMergeFiles: projectCfg.shared_merge_files ?? [],
          sharedMergeRegenerateCmds: projectCfg.shared_merge_regenerate_cmds ?? [],
          verifyCmds: verifyCmdsForConflict,
          maxFixAttempts: this.config.runner.max_fix_attempts,
          autoResolveConflicts: projectCfg.auto_resolve_conflicts ?? true,
          packageKey: claimed.package.key,
          packageTitle: claimed.package.title,
          agentHomeBaseDir: this.config.runner.agent_home,
          sandboxUser: this.config.runner.sandbox_user,
          buildSemaphore: this.buildSemaphore,
          redactor: this.redactor,
          signal: heartbeat.signal,
          onSpawn: (pgid) => heartbeat.setActivePgid(pgid),
          onClearSpawn: () => heartbeat.setActivePgid(null),
          eventPrefix: "git",
          emitEvent: async (eventType, message, level, payload) => {
            await this.emitEvent(claimed, eventType, message, level, payload);
          },
          runImplement: async ({ prompt }) => {
            const budgetHit = isBudgetExceeded(conflictStart);
            if (budgetHit) {
              await abortMergeIfInProgress(worktreePath!);
              await runGit(worktreePath!, ["reset", "--hard", preSyncHeadSha]);
              await runGit(worktreePath!, ["clean", "-fd"]);
              headCommitSha = preSyncHeadSha;
              return {
                kind: "aborted_outcome",
                outcome: await pauseBudget(budgetHit)
              };
            }
            const fullPrompt = [
              prompt,
              workflowContext
                ? `Repository context:\n${this.redactor.redactString(workflowContext)}`
                : "",
              ownerDecisionsContext
            ]
              .filter(Boolean)
              .join("\n\n");

            const execRun = await runImplementWithFailover(worktreePath!, fullPrompt, {
              tierOverride: "complex",
              localEligibleOverride: false,
              skipWipCommitOnQuota: true,
              suppressHeadTracking: true,
              onBeforeWaitQuota: async () => {
                await abortMergeIfInProgress(worktreePath!);
                await runGit(worktreePath!, ["reset", "--hard", preSyncHeadSha]);
                await runGit(worktreePath!, ["clean", "-fd"]);
                headCommitSha = preSyncHeadSha;
              }
            });
            if (execRun.kind === "outcome") {
              return { kind: "aborted_outcome", outcome: execRun.outcome };
            }
            return {
              kind: "ran",
              exitCode: execRun.out.exitCode,
              stderr: `${execRun.out.stderr}\n${execRun.out.stdout}`.trim(),
              model: execRun.candidate.model,
              family: execRun.candidate.family
            };
          },
          validateResolvedTree: async ({
            worktreePath: resolvedWt,
            preMergeHeadSha
          }): Promise<ConflictTreeValidationResult<HarnessRunOutcome>> => {
            const allowlistErr = await enforceSelfImproveAllowlist(resolvedWt, {
              allowEmpty: false
            });
            if (allowlistErr) {
              return { ok: false, kind: "aborted_outcome", outcome: allowlistErr };
            }
            const scopeErr = await checkAndDeferScopeBreach(
              resolvedWt,
              preMergeHeadSha,
              preSyncBaseTrunkSha ?? ""
            );
            if (scopeErr) {
              return { ok: false, kind: "aborted_outcome", outcome: scopeErr };
            }
            const curHead = await getHeadSha(resolvedWt);
            const changed = await getDiffFiles(resolvedWt, projectCfg.base_ref);
            const touchedProtected = matchProtectedPaths(changed, projectCfg.protected_paths);
            if (
              touchedProtected.length > 0 &&
              !(await areProtectedPathsApproved({
                worktreePath: resolvedWt,
                baseRef: projectCfg.base_ref,
                protectedPatterns: projectCfg.protected_paths,
                touchedProtected,
                approvedProtectedCommitSha: claimed.approved_protected_commit_sha,
                targetHeadSha: curHead
              }))
            ) {
              return {
                ok: false,
                kind: "conflict_blocked",
                code: "PROTECTED_PATHS_MODIFIED",
                reason: `PROTECTED_PATHS_MODIFIED during conflict resolution: ${touchedProtected.join(", ")}`
              };
            }
            return { ok: true };
          }
        });

        if (!syncRes.ok) {
          if (syncRes.kind === "aborted_outcome") {
            return { ok: false, outcome: syncRes.outcome };
          }
          if (syncRes.kind === "regen_failed") {
            return { ok: false, outcome: await blockRun(syncRes.reason) };
          }
          headCommitSha = syncRes.headCommitSha;
          await this.apiClient.transition({
            run_id: claimed.run.id,
            to_status: "CONFLICT_BLOCKED",
            head_commit_sha: headCommitSha,
            base_trunk_sha: baseTrunkSha,
            conflict_base_sha: syncRes.latestBaseSha,
            executor_families_json: Array.from(executorFamilies),
            reason: syncRes.failureReason
          });
          return {
            ok: false,
            outcome: {
              claimed: true,
              runId: claimed.run.id,
              status: "CONFLICT_BLOCKED",
              reason: syncRes.failureReason
            }
          };
        }

        baseTrunkSha = syncRes.baseTrunkSha;
        headCommitSha = syncRes.headCommitSha;
        for (const fam of syncRes.addedExecutorFamilies) {
          executorFamilies.add(fam);
        }
        if (syncRes.method === "ai_merge") {
          currentTier = "complex";
          localEligible = false;
        }
        if (syncRes.synced) {
          await this.apiClient.transition({
            run_id: claimed.run.id,
            to_status: currentStatus,
            head_commit_sha: headCommitSha,
            base_trunk_sha: baseTrunkSha,
            executor_families_json: Array.from(executorFamilies),
            tier: currentTier,
            local_eligible: localEligible
          });
        }
        return {
          ok: true,
          rebased: syncRes.method !== "none"
        };
      };

      // ================================================================
      // STAGE 2: EXECUTING (plan mode OR revision mode)
      // ================================================================
      if (currentStatus === "EXECUTING") {

        const runReadOnlyReview = async (
          wtDir: string,
          reviewPrompt: string
        ): Promise<
          | { kind: "reviewed"; approved: boolean; summary: string; reviewerModels: string[] }
          | { kind: "outcome"; outcome: HarnessRunOutcome }
        > => {
          const revRun = await runReviewersWithFailover({
            role: "review",
            wtDir,
            prompt: reviewPrompt
          });
          if (revRun.kind === "outcome") {
            return { kind: "outcome", outcome: revRun.outcome };
          }
          const reviewerModels = revRun.results.map((r) => r.candidate.model);
          const summaries: string[] = [];
          let allApproved = true;

          for (const item of revRun.results) {
            if (item.out.exitCode !== 0) {
              allApproved = false;
              summaries.push(`[${item.candidate.model}] Reviewer exited with ${item.out.exitCode}`);
              continue;
            }
            let parsed;
            try {
              parsed = reviewVerdictSchema.safeParse(
                extractJsonObject(item.out.stdout, isReviewVerdictCandidate)
              );
            } catch (parseErr) {
              const parseMsg = parseErr instanceof Error ? parseErr.message : String(parseErr);
              await reportSelfImproveIncident(
                "adapter_parse",
                `adapter_parse:review:${computeErrorSignature("review_parse", item.out.exitCode, parseMsg)}`,
                {
                  stage: "REVIEW",
                  adapter: item.candidate.pool.adapter,
                  model: item.candidate.model,
                  error: parseMsg,
                  stdout_sample: item.out.stdout.slice(0, 1000)
                }
              );
              parsed = { success: false as const };
            }
            if (!parsed.success) {
              allApproved = false;
              summaries.push(`[${item.candidate.model}] Reviewer returned invalid JSON verdict`);
              continue;
            }
            if (parsed.data.verdict !== "APPROVED") {
              allApproved = false;
            }
            const findingsSuffix =
              parsed.data.findings && parsed.data.findings.length > 0
                ? ` | Findings: ${parsed.data.findings.join("; ")}`
                : "";
            summaries.push(`[${item.candidate.model}] ${parsed.data.summary}${findingsSuffix}`);
          }

          return {
            kind: "reviewed",
            approved: allApproved,
            summary: summaries.join("\n"),
            reviewerModels
          };
        };

        // Record scope_files drift against base_ref since AUDITING and let syncRebaseIfBaseMoved auto-rebase/merge
        if (auditTrunkShaForDrift && auditScopeFiles.length > 0) {
          const latestBaseSha = await getRefSha(projectCfg.repo_path, projectCfg.base_ref);
          let driftBaseSha: string | null = auditTrunkShaForDrift;
          if (headCommitSha !== null) {
            const mbRes = await runGit(worktreePath!, ["merge-base", latestBaseSha, "HEAD"], {
              allowFailure: true
            });
            if (mbRes.exitCode === 0 && mbRes.stdout.trim().length > 0) {
              driftBaseSha = mbRes.stdout.trim();
            }
          }
          if (driftBaseSha && latestBaseSha !== driftBaseSha) {
            const baseChangedFiles = await getDiffFilesBetween(
              projectCfg.repo_path,
              driftBaseSha,
              latestBaseSha
            );
            const sharedMergeSet = new Set(
              (projectCfg.shared_merge_files ?? [])
                .map((f) => normalizeRelPath(f).normalized)
                .filter(Boolean)
            );
            const normalizedScope = new Set(
              auditScopeFiles
                .map((f) => normalizeRelPath(f).normalized)
                .filter((f) => Boolean(f) && !sharedMergeSet.has(f))
            );
            const drifted = baseChangedFiles.filter((f) =>
              normalizedScope.has(normalizeRelPath(f).normalized)
            );
            if (drifted.length > 0) {
              await this.emitEvent(
                claimed,
                "git.scope_drift.detected",
                `Detected ${drifted.length} scoped file(s) updated on ${projectCfg.base_ref} since audit; syncing automatically`,
                "info",
                {
                  drifted_files: drifted,
                  audit_trunk_sha: driftBaseSha,
                  latest_base_sha: latestBaseSha
                }
              );
            }
          }
        }

        // Sync or auto-resolve branch onto latest base_ref before starting work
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
              executor_families_json: Array.from(executorFamilies),
              reason: `MAX_REVISION_ROUNDS_EXCEEDED: ${revisionNo} > ${this.config.runner.max_revision_rounds}`
            });
            return {
              claimed: true,
              runId: claimed.run.id,
              status: "NEEDS_RESCOPE",
              reason: "MAX_REVISION_ROUNDS_EXCEEDED"
            };
          }

          const phaseStart = markBudgetStart();
          const revStartHeadSha = await getHeadSha(worktreePath);
          const revStartBaseTrunkSha = baseTrunkSha;
          const isAutoHealRevision = claimed.revision_draft.some(
            (item) =>
              Boolean(item) &&
              typeof item === "object" &&
              typeof (item as { text?: unknown }).text === "string" &&
              ((item as { text: string }).text.includes("[AUTONOMOUS DEPLOY SELF-HEAL") ||
                (item as { text: string }).text.includes("[AUTONOMOUS STAGE SELF-HEAL"))
          );
          let lastErrorSig: string | null = null;
          let lastFeedback: string | null = null;
          let revisionApproved = false;

          for (let attempt = 1; attempt <= this.config.runner.max_fix_attempts; attempt += 1) {
            const budgetHit = isBudgetExceeded(phaseStart);
            if (budgetHit) return await pauseBudget(budgetHit);

            const revPrompt = [
              `Execute revision round #${revisionNo} (attempt ${attempt}).`,
              isAutoHealRevision && projectCfg.protected_paths.length > 0
                ? `CRITICAL: Do NOT modify any file matching protected_paths (${projectCfg.protected_paths.join(", ")}). Any touch to protected_paths will be automatically reverted.`
                : "",
              workflowContext
                ? `Repository context:\n${this.redactor.redactString(workflowContext)}`
                : "",
              ownerDecisionsContext,
              `Owner feedback items:\n${this.redactor.redactString(JSON.stringify(claimed.revision_draft, null, 2))}`,
              lastFeedback ? `Previous attempt feedback to fix:\n${lastFeedback}` : ""
            ]
              .filter(Boolean)
              .join("\n\n");

            const execRun = await runImplementWithFailover(worktreePath, revPrompt);
            if (execRun.kind === "outcome") return execRun.outcome;
            const execOut = execRun.out;

            const revAllowlistEarly = await enforceSelfImproveAllowlist(worktreePath, {
              allowEmpty: true
            });
            if (revAllowlistEarly) return revAllowlistEarly;

            if (isAutoHealRevision && projectCfg.protected_paths.length > 0) {
              const [committedDiffFiles, wtChangedFiles] = await Promise.all([
                getDiffFiles(worktreePath, projectCfg.base_ref),
                getWorkingTreeChangedFiles(worktreePath)
              ]);
              const allRevTouched = Array.from(new Set([...committedDiffFiles, ...wtChangedFiles]));
              const touchedProt = matchProtectedPaths(allRevTouched, projectCfg.protected_paths);
              const curRevHead = await getHeadSha(worktreePath);
              if (
                touchedProt.length > 0 &&
                !(await areProtectedPathsApproved({
                  worktreePath,
                  baseRef: projectCfg.base_ref,
                  protectedPatterns: projectCfg.protected_paths,
                  touchedProtected: touchedProt,
                  approvedProtectedCommitSha: claimed.approved_protected_commit_sha,
                  targetHeadSha: curRevHead
                }))
              ) {
                await runGit(worktreePath, ["reset", "--hard", revStartHeadSha], {
                  allowFailure: true
                });
                await runGit(worktreePath, ["clean", "-fd"], { allowFailure: true });
                headCommitSha = revStartHeadSha;
                lastFeedback = `Autonomous self-heal is forbidden from editing protected_paths (${touchedProt.join(", ")}). Those changes were reverted; fix the issue strictly within non-protected files.`;
                continue;
              }
            }

            const revBreachEarly = await checkAndDeferScopeBreach(
              worktreePath,
              revStartHeadSha,
              revStartBaseTrunkSha
            );
            if (revBreachEarly) return revBreachEarly;

            if (execOut.exitCode !== 0) {
              const sig = computeErrorSignature("executor:revision", execOut.exitCode, execOut.stderr);
              if (sig === lastErrorSig) {
                return await blockRun(`CIRCUIT_BREAKER: repeated revision executor failure (${sig})`);
              }
              lastErrorSig = sig;
              lastFeedback = `Executor exited ${execOut.exitCode}: ${this.redactor.redactString(formatCommandFailureOutput(execOut.stderr, 3000))}`;
              continue;
            }

            const verifyRes = await runPhaseVerifyCmds(worktreePath, projectCfg.phase_verify_cmds);
            if (!verifyRes.ok) {
              const sig = computeErrorSignature(verifyRes.cmd, verifyRes.exitCode, verifyRes.output);
              if (sig === lastErrorSig) {
                return await blockRun(
                  `CIRCUIT_BREAKER: repeated phase_verify failure (phase_verify_cmds[${verifyRes.cmdIndex}] exited ${String(verifyRes.exitCode)}, sig=${sig})`
                );
              }
              lastErrorSig = sig;
              lastFeedback = `Step phase_verify_cmds[${verifyRes.cmdIndex}] exited ${verifyRes.exitCode}:\n${this.redactor.redactString(formatCommandFailureOutput(verifyRes.output, 3000))}`;
              continue;
            }

            const revBreachBeforeCommit = await checkAndDeferScopeBreach(
              worktreePath,
              revStartHeadSha,
              revStartBaseTrunkSha
            );
            if (revBreachBeforeCommit) return revBreachBeforeCommit;

            const revAllowlistBeforeCommit = await enforceSelfImproveAllowlist(worktreePath, {
              allowEmpty: false
            });
            if (revAllowlistBeforeCommit) return revAllowlistBeforeCommit;

            headCommitSha = await commitAll(worktreePath, `chore(shipqueue): revision #${revisionNo}`);
            const postRebase = await syncRebaseIfBaseMoved();
            if (!postRebase.ok) return postRebase.outcome;

            const diffText = await getDiffText(worktreePath, projectCfg.base_ref);
            const revDiffFiles = await getDiffFiles(worktreePath, projectCfg.base_ref);
            const boundedRevDiff = formatBoundedDiffForPrompt(diffText, revDiffFiles);
            const revReviewPrompt = [
              `Review revision #${revisionNo}. Output strict JSON ONLY with no extra keys: {"verdict":"APPROVED"|"CHANGES_REQUESTED","summary":"...","findings":[]}.`,
              "IMPORTANT SANDBOX NOTE: Shell/terminal command execution is strictly disabled in this read-only review sandbox and attempting a shell command will abort your turn. Use ONLY built-in read-only file/search tools (Read/Glob/Grep).",
              ownerDecisionsContext,
              `Diff:\n${this.redactor.redactString(boundedRevDiff)}`
            ]
              .filter(Boolean)
              .join("\n\n");
            const reviewRes = await runReadOnlyReview(worktreePath, revReviewPrompt);
            if (reviewRes.kind === "outcome") return reviewRes.outcome;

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
            executor_families_json: Array.from(executorFamilies),
            tier: currentTier,
            local_eligible: localEligible,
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
          const hasFileBasedPlan = inlinePlanMd === null;
          let planContent = hasFileBasedPlan
            ? await fs.readFile(
                await resolveSafeRepoFile(worktreePath, claimed.package.plan_path),
                "utf8"
              )
            : inlinePlanMd;
          const completedPhaseIndices = new Set<number>();
          for (const cp of claimed.checkpoints) {
            const m = /^phase:(\d+)$/.exec(cp.step_key);
            if (m?.[1]) completedPhaseIndices.add(Number(m[1]));
          }
          const allParsedOpenPhases = parseOpenPhases(planContent);
          const openPhases =
            inlinePlanMd !== null
              ? allParsedOpenPhases.filter((p) => !completedPhaseIndices.has(p.index))
              : allParsedOpenPhases;
          const hasCompletedPhaseCheckpoints = completedPhaseIndices.size > 0;

          if (openPhases.length === 0) {
            const hasClosedOrRecordedPhases =
              hasCompletedPhaseCheckpoints &&
              (countClosedPhases(planContent) > 0 ||
                (inlinePlanMd !== null && allParsedOpenPhases.length > 0));
            if (hasClosedOrRecordedPhases) {
              // Run is resuming/retrying after all plan phases were already closed in this run -> proceed to VERIFYING
              const allowlistBeforeVerify = await enforceSelfImproveAllowlist(worktreePath, {
                allowEmpty: false
              });
              if (allowlistBeforeVerify) return allowlistBeforeVerify;

              headCommitSha = await getHeadSha(worktreePath);
              await this.apiClient.transition({
                run_id: claimed.run.id,
                to_status: "VERIFYING",
                head_commit_sha: headCommitSha,
                base_trunk_sha: baseTrunkSha,
                executor_families_json: Array.from(executorFamilies)
              });
              currentStatus = "VERIFYING";
            } else {
              return await blockRun(
                `NO_OPEN_PHASES: plan ${claimed.package.plan_path} has 0 open [ ] phases`
              );
            }
          } else {
            for (const phase of openPhases) {
              const phaseStart = markBudgetStart();
              const phaseStartHeadSha = await getHeadSha(worktreePath);
              const phaseStartBaseTrunkSha = baseTrunkSha;
              let lastErrorSig: string | null = null;
              let lastFeedback: string | null = null;
              let phasePassed = false;
              let phaseInputTokens = 0;
              let phaseOutputTokens = 0;
              let lastExecutorModel: string | null = null;
              let lastReviewerModels: string[] = [];
              let consecutiveTier2Failures = 0;
              const failedLocalPoolsForPhase = new Set<string>();

              const costSaverAllPhases =
                !isSelfImprove && Boolean(this.config.routing?.local_first_for_all_phases);
              let maxAttemptsForPhase = this.config.runner.max_fix_attempts;
              let localBonusGranted = false;

              for (let attempt = 1; attempt <= maxAttemptsForPhase; attempt += 1) {
                const budgetHit = isBudgetExceeded(phaseStart);
                if (budgetHit) return await pauseBudget(budgetHit);

                const phasePrompt = [
                  `Implement phase "${phase.title}" (attempt ${attempt}).`,
                  "Follow TDD (red tests first where applicable), keep changes scoped to this phase, and do NOT mark [x] in the plan file (the harness marks [x] after independent verification).",
                  workflowContext
                    ? `Repository context:\n${this.redactor.redactString(workflowContext)}`
                    : "",
                  ownerDecisionsContext,
                  `Plan content:\n${this.redactor.redactString(planContent)}`,
                  lastFeedback ? `Previous attempt feedback to fix:\n${lastFeedback}` : ""
                ]
                  .filter(Boolean)
                  .join("\n\n");

                const tryLocalFirst =
                  failedLocalPoolsForPhase.size === 0 &&
                  attempt === 1 &&
                  (costSaverAllPhases ||
                    (currentTier === "standard" &&
                      Boolean(this.config.routing?.local_first_for_standard)));
                const cloudAttemptIndex = localBonusGranted ? attempt - 1 : attempt;
                const progressiveTierOverride: "standard" | "complex" | undefined =
                  !tryLocalFirst &&
                  costSaverAllPhases &&
                  currentTier === "complex" &&
                  cloudAttemptIndex === 1
                    ? "standard"
                    : undefined;

                const execRun = await runImplementWithFailover(worktreePath, phasePrompt, {
                  tierOverride: progressiveTierOverride,
                  localEligibleOverride:
                    (localEligible || tryLocalFirst) && failedLocalPoolsForPhase.size === 0,
                  allowLocalOnComplex: tryLocalFirst && costSaverAllPhases,
                  deferLocalFamilyRegistration: tryLocalFirst && costSaverAllPhases,
                  excludePoolIds: failedLocalPoolsForPhase
                });
                if (execRun.kind === "outcome") return execRun.outcome;
                const execOut = execRun.out;
                const ranOnLocalPool = Boolean(execRun.candidate.pool.local_fallback);
                lastExecutorModel = execRun.candidate.model;
                phaseInputTokens += execOut.inputTokens ?? 0;
                phaseOutputTokens += execOut.outputTokens ?? 0;

                // Enforce strict Self-Improve allowlist immediately after executor modifies files
                const allowlistAfterExec = await enforceSelfImproveAllowlist(worktreePath, {
                  allowEmpty: true
                });
                if (allowlistAfterExec) return allowlistAfterExec;

                const breachAfterExec = await checkAndDeferScopeBreach(
                  worktreePath,
                  phaseStartHeadSha,
                  phaseStartBaseTrunkSha
                );
                if (breachAfterExec) return breachAfterExec;

                if (execOut.exitCode !== 0) {
                  if (ranOnLocalPool) {
                    failedLocalPoolsForPhase.add(execRun.candidate.pool.id);
                    if (costSaverAllPhases) {
                      await runGit(worktreePath, ["reset", "--hard", phaseStartHeadSha]);
                      await runGit(worktreePath, ["clean", "-fd"]);
                      headCommitSha = phaseStartHeadSha;
                      if (!localBonusGranted) {
                        localBonusGranted = true;
                        maxAttemptsForPhase += 1;
                      }
                      continue;
                    }
                  }
                  const sig = computeErrorSignature(`executor:${phase.index}`, execOut.exitCode, execOut.stderr);
                  if (!ranOnLocalPool && sig === lastErrorSig) {
                    return await blockRun(`CIRCUIT_BREAKER: repeated executor failure on ${phase.title}`);
                  }
                  lastErrorSig = sig;
                  if (currentTier === "standard" && !ranOnLocalPool) {
                    consecutiveTier2Failures += 1;
                    const esc = shouldEscalateToComplex({
                      diffLines: 0,
                      changedFiles: [],
                      consecutiveTier2Failures,
                      escalationThreshold
                    });
                    if (esc.escalate) {
                      currentTier = "complex";
                      localEligible = false;
                      await this.emitEvent(
                        claimed,
                        "router.tier.escalated",
                        `Escalated tier to complex (${esc.reason})`,
                        "info"
                      );
                    }
                  }
                  lastFeedback = `Executor exited ${execOut.exitCode}: ${this.redactor.redactString(formatCommandFailureOutput(execOut.stderr, 3000))}`;
                  continue;
                }

                // Short-circuit 0-change local attempts before spending build/review resources
                if (
                  ranOnLocalPool &&
                  costSaverAllPhases &&
                  !(await hasUncommittedChanges(worktreePath)) &&
                  (await getHeadSha(worktreePath)) === phaseStartHeadSha
                ) {
                  failedLocalPoolsForPhase.add(execRun.candidate.pool.id);
                  if (!localBonusGranted) {
                    localBonusGranted = true;
                    maxAttemptsForPhase += 1;
                  }
                  continue;
                }

                // Mandatory trusted phase_verify_cmds
                const verifyRes = await runPhaseVerifyCmds(worktreePath, projectCfg.phase_verify_cmds);
                if (!verifyRes.ok) {
                  if (ranOnLocalPool) {
                    failedLocalPoolsForPhase.add(execRun.candidate.pool.id);
                    if (costSaverAllPhases) {
                      await runGit(worktreePath, ["reset", "--hard", phaseStartHeadSha]);
                      await runGit(worktreePath, ["clean", "-fd"]);
                      headCommitSha = phaseStartHeadSha;
                      if (!localBonusGranted) {
                        localBonusGranted = true;
                        maxAttemptsForPhase += 1;
                      }
                      continue;
                    }
                  }
                  const sig = computeErrorSignature(verifyRes.cmd, verifyRes.exitCode, verifyRes.output);
                  if (!ranOnLocalPool && sig === lastErrorSig) {
                    return await blockRun(
                      `CIRCUIT_BREAKER: repeated phase_verify failure (phase_verify_cmds[${verifyRes.cmdIndex}] exited ${String(verifyRes.exitCode)})`
                    );
                  }
                  lastErrorSig = sig;
                  if (currentTier === "standard" && !ranOnLocalPool) {
                    consecutiveTier2Failures += 1;
                    const esc = shouldEscalateToComplex({
                      diffLines: 0,
                      changedFiles: [],
                      consecutiveTier2Failures,
                      escalationThreshold
                    });
                    if (esc.escalate) {
                      currentTier = "complex";
                      localEligible = false;
                    }
                  }
                  lastFeedback = `Step phase_verify_cmds[${verifyRes.cmdIndex}] exited ${verifyRes.exitCode}:\n${this.redactor.redactString(formatCommandFailureOutput(verifyRes.output, 3000))}`;
                  continue;
                }

                const breachBeforeCommit = await checkAndDeferScopeBreach(
                  worktreePath,
                  phaseStartHeadSha,
                  phaseStartBaseTrunkSha
                );
                if (breachBeforeCommit) return breachBeforeCommit;

                const allowlistBeforeCommit = await enforceSelfImproveAllowlist(worktreePath, {
                  allowEmpty: false
                });
                if (allowlistBeforeCommit) return allowlistBeforeCommit;

                if (ranOnLocalPool && !executorFamilies.has(execRun.candidate.family)) {
                  executorFamilies.add(execRun.candidate.family);
                  await this.apiClient.transition({
                    run_id: claimed.run.id,
                    to_status: currentStatus,
                    head_commit_sha: headCommitSha,
                    base_trunk_sha: baseTrunkSha,
                    active_pool_id: execRun.candidate.pool.id,
                    active_model: execRun.candidate.model,
                    executor_families_json: Array.from(executorFamilies),
                    tier: currentTier,
                    local_eligible: localEligible
                  });
                }

                // Commit phase implementation so read-only review clone and rebase see exact changes
                headCommitSha = await commitAll(worktreePath, `feat(shipqueue): ${phase.title}`);
                const postRebase = await syncRebaseIfBaseMoved();
                if (!postRebase.ok) return postRebase.outcome;
                if (postRebase.rebased && hasFileBasedPlan) {
                  planContent = await fs.readFile(
                    await resolveSafeRepoFile(worktreePath, claimed.package.plan_path),
                    "utf8"
                  );
                }

                const diffText = await getDiffText(worktreePath, projectCfg.base_ref);
                const phaseDiffFiles = await getDiffFiles(worktreePath, projectCfg.base_ref);
                if (currentTier === "standard") {
                  const diffEsc = shouldEscalateToComplex({
                    diffLines: diffText.split(/\r?\n/).length,
                    changedFiles: phaseDiffFiles,
                    consecutiveTier2Failures,
                    escalationThreshold
                  });
                  if (diffEsc.escalate) {
                    currentTier = "complex";
                    localEligible = false;
                  }
                }

                const boundedPhaseDiff = formatBoundedDiffForPrompt(diffText, phaseDiffFiles);
                const phaseReviewPrompt = [
                  `Independently review phase "${phase.title}". Output strict JSON ONLY with no extra keys: {"verdict":"APPROVED"|"CHANGES_REQUESTED","summary":"...","findings":[]}.`,
                  "IMPORTANT SANDBOX NOTE: Shell/terminal command execution is strictly disabled in this read-only review sandbox and attempting a shell command will abort your turn. Use ONLY built-in read-only file/search tools (Read/Glob/Grep).",
                  ownerDecisionsContext,
                  `Diff:\n${this.redactor.redactString(boundedPhaseDiff)}`
                ]
                  .filter(Boolean)
                  .join("\n\n");
                const reviewRes = await runReadOnlyReview(worktreePath, phaseReviewPrompt);
                if (reviewRes.kind === "outcome") return reviewRes.outcome;
                lastReviewerModels = reviewRes.reviewerModels;

                if (reviewRes.approved) {
                  phasePassed = true;
                  break;
                }
                if (ranOnLocalPool) {
                  failedLocalPoolsForPhase.add(execRun.candidate.pool.id);
                  if (costSaverAllPhases && !localBonusGranted) {
                    localBonusGranted = true;
                    maxAttemptsForPhase += 1;
                  }
                }
                if (currentTier === "standard" && !ranOnLocalPool) {
                  consecutiveTier2Failures += 1;
                  const esc = shouldEscalateToComplex({
                    diffLines: diffText.split(/\r?\n/).length,
                    changedFiles: phaseDiffFiles,
                    consecutiveTier2Failures,
                    escalationThreshold
                  });
                  if (esc.escalate) {
                    currentTier = "complex";
                    localEligible = false;
                  }
                }
                lastFeedback = `Independent reviewer requested changes: ${this.redactor.redactString(reviewRes.summary.slice(0, 3000))}`;
              }

              if (!phasePassed) {
                return await blockRun(`PHASE_VERIFY_OR_REVIEW_FAILED: ${phase.title}`);
              }

              // ONLY after green phase_verify_cmds AND reviewer APPROVED: mark [x] on disk for file-based plans
              if (hasFileBasedPlan) {
                planContent = await fs.readFile(
                  await resolveSafeRepoFile(worktreePath, claimed.package.plan_path),
                  "utf8"
                );
                const freshPhase =
                  parseOpenPhases(planContent).find((p) => p.title === phase.title) ?? phase;
                planContent = markPhaseCompleted(planContent, freshPhase);
                await writeSafeRepoFile(worktreePath, claimed.package.plan_path, planContent);
                headCommitSha = await commitAll(worktreePath, `docs(plan): mark ${phase.title} [x]`);
              } else {
                headCommitSha = await getHeadSha(worktreePath);
              }

              await this.apiClient.transition({
                run_id: claimed.run.id,
                to_status: "EXECUTING",
                head_commit_sha: headCommitSha,
                base_trunk_sha: baseTrunkSha,
                executor_families_json: Array.from(executorFamilies),
                tier: currentTier,
                local_eligible: localEligible,
                active_model: lastExecutorModel,
                phase: {
                  phase_index: phase.index,
                  title: phase.title,
                  status: "completed",
                  executor_model: lastExecutorModel,
                  reviewer_model: lastReviewerModels.join(", ") || null,
                  commit_sha: headCommitSha,
                  duration_ms: Math.max(
                    0,
                    Date.now() -
                      phaseStart.startedAt -
                      Math.max(0, totalSemaphoreWaitMs - phaseStart.waitMsAtStart)
                  ),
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

            const allowlistBeforeVerifyStage = await enforceSelfImproveAllowlist(worktreePath, {
              allowEmpty: false
            });
            if (allowlistBeforeVerifyStage) return allowlistBeforeVerifyStage;

            headCommitSha = await getHeadSha(worktreePath);
            await this.apiClient.transition({
              run_id: claimed.run.id,
              to_status: "VERIFYING",
              head_commit_sha: headCommitSha,
              base_trunk_sha: baseTrunkSha,
              executor_families_json: Array.from(executorFamilies),
              tier: currentTier,
              local_eligible: localEligible
            });
            currentStatus = "VERIFYING";
          }
        }
      }

      let verifiedCommandsEvidenceSummary: string | null = null;

      // ================================================================
      // STAGE 3: VERIFYING (self-improve allowlist + protected_paths gate BEFORE verify_cmds/STAGING + sandboxed verify_cmds)
      // ================================================================
      if (currentStatus === "VERIFYING") {
        const verifySync = await syncRebaseIfBaseMoved();
        if (!verifySync.ok) return verifySync.outcome;

        const allowlistAtVerify = await enforceSelfImproveAllowlist(worktreePath, {
          allowEmpty: false
        });
        if (allowlistAtVerify) return allowlistAtVerify;

        headCommitSha = await getHeadSha(worktreePath);
        const changedFiles = await getDiffFiles(worktreePath, projectCfg.base_ref);
        const touchedProtected = matchProtectedPaths(changedFiles, projectCfg.protected_paths);

        if (
          touchedProtected.length > 0 &&
          !(await areProtectedPathsApproved({
            worktreePath,
            baseRef: projectCfg.base_ref,
            protectedPatterns: projectCfg.protected_paths,
            touchedProtected,
            approvedProtectedCommitSha: claimed.approved_protected_commit_sha,
            targetHeadSha: headCommitSha
          }))
        ) {
          return await blockRun(
            `PROTECTED_PATHS_MODIFIED: ${touchedProtected.join(", ")} (requires approve_protected_paths for ${headCommitSha})`
          );
        }

        const verifyStart = markBudgetStart();
        let lastErrorSig: string | null = null;
        let lastFailedStepLabel: string | null = null;
        let verifyAllPassed = false;

        for (let attempt = 1; attempt <= this.config.runner.max_fix_attempts; attempt += 1) {
          const budgetHit = isBudgetExceeded(verifyStart);
          if (budgetHit) return await pauseBudget(budgetHit);

          // Re-check protected_paths before every verify attempt (including after self-fix edits)
          headCommitSha = await getHeadSha(worktreePath);
          const currentChanged = await getDiffFiles(worktreePath, projectCfg.base_ref);
          const currentProtected = matchProtectedPaths(currentChanged, projectCfg.protected_paths);
          if (
            currentProtected.length > 0 &&
            !(await areProtectedPathsApproved({
              worktreePath,
              baseRef: projectCfg.base_ref,
              protectedPatterns: projectCfg.protected_paths,
              touchedProtected: currentProtected,
              approvedProtectedCommitSha: claimed.approved_protected_commit_sha,
              targetHeadSha: headCommitSha
            }))
          ) {
            return await blockRun(
              `PROTECTED_PATHS_MODIFIED: ${currentProtected.join(", ")} (requires approve_protected_paths for ${headCommitSha})`
            );
          }

          let failedCmd: {
            cmd: string;
            cmdIndex: number;
            exitCode: number | null;
            output: string;
          } | null = null;
          const passedCmdRecords: string[] = [];
          if (projectCfg.verify_cmds.length > 0) {
            failedCmd = await runWithBuildPermit(async () => {
              for (let idx = 0; idx < projectCfg.verify_cmds.length; idx += 1) {
                const cmd = projectCfg.verify_cmds[idx]!;
                this.onVerifyCommandStart?.(cmd);
                const cmdStarted = Date.now();
                const res = await runInSandbox({
                  command: "/bin/sh",
                  args: ["-c", cmd],
                  cwd: worktreePath!,
                  agentHomeBaseDir: this.config.runner.agent_home,
                  sandboxUser: this.config.runner.sandbox_user,
                  signal: heartbeat.signal,
                  onSpawn: (pgid) => heartbeat.setActivePgid(pgid)
                });
                heartbeat.setActivePgid(null);

                // Any non-zero exit code (including floor-guard exit code 2) fails verification
                if (res.exitCode !== 0) {
                  return {
                    cmd,
                    cmdIndex: idx,
                    exitCode: res.exitCode,
                    output: `${res.stdout}\n${res.stderr}`.trim()
                  };
                }
                const tail = this.redactor
                  .redactString(`${res.stdout}\n${res.stderr}`.trim())
                  .slice(-400)
                  .replace(/\s+/g, " ");
                passedCmdRecords.push(
                  `- verify_cmds[${idx}] -> exit 0 (${Date.now() - cmdStarted}ms)${tail ? ` | output: ${tail}` : ""}`
                );
              }
              return null;
            }, heartbeat.signal);
          }

          if (!failedCmd) {
            verifyAllPassed = true;
            verifiedCommandsEvidenceSummary =
              passedCmdRecords.length > 0
                ? passedCmdRecords.join("\n")
                : "- (no project verify_cmds configured)";
            break;
          }

          lastFailedStepLabel = `verify_cmds[${failedCmd.cmdIndex}] exited ${String(failedCmd.exitCode)}`;
          const sig = computeErrorSignature(failedCmd.cmd, failedCmd.exitCode, failedCmd.output);
          if (sig === lastErrorSig) {
            return await blockRun(
              `CIRCUIT_BREAKER: repeated verify_cmd failure on ${lastFailedStepLabel} (sig=${sig})`
            );
          }
          lastErrorSig = sig;

          if (attempt < this.config.runner.max_fix_attempts) {
            const fixRun = await runImplementWithFailover(
              worktreePath,
              [
                `Fix verification failure on step verify_cmds[${failedCmd.cmdIndex}] (exit ${failedCmd.exitCode}).`,
                ownerDecisionsContext,
                `Output:\n${this.redactor.redactString(formatCommandFailureOutput(failedCmd.output, 4000))}`
              ]
                .filter(Boolean)
                .join("\n\n")
            );
            if (fixRun.kind === "outcome") return fixRun.outcome;
            const allowlistAfterVerifyFix = await enforceSelfImproveAllowlist(worktreePath, {
              allowEmpty: false
            });
            if (allowlistAfterVerifyFix) return allowlistAfterVerifyFix;
            headCommitSha = await commitAll(worktreePath, `fix(shipqueue): verify attempt ${attempt}`);
          }
        }

        if (!verifyAllPassed) {
          return await blockRun(
            lastFailedStepLabel
              ? `VERIFY_CMDS_FAILED: verification did not pass within max_fix_attempts (${lastFailedStepLabel})`
              : "VERIFY_CMDS_FAILED: verification did not pass within max_fix_attempts"
          );
        }

        await this.apiClient.transition({
          run_id: claimed.run.id,
          to_status: "PREMERGE",
          head_commit_sha: headCommitSha,
          base_trunk_sha: baseTrunkSha,
          executor_families_json: Array.from(executorFamilies),
          tier: currentTier,
          local_eligible: localEligible
        });
        currentStatus = "PREMERGE";
      }

      // ================================================================
      // STAGE 4: PREMERGE (1..2 independent cloud families + AND-merge + deterministic floor-guard)
      // ================================================================
      if (currentStatus === "PREMERGE") {
        const budgetHit = isBudgetExceeded();
        if (budgetHit) return await pauseBudget(budgetHit);

        const diffText = await getDiffText(worktreePath, projectCfg.base_ref);
        const premergeDiffFiles = await getDiffFiles(worktreePath, projectCfg.base_ref);
        const boundedPremergeDiff = formatBoundedDiffForPrompt(diffText, premergeDiffFiles);
        const verifyEvidenceBlock = [
          `Deterministic Harness Verification Evidence (already executed on HEAD ${headCommitSha ?? "HEAD"} immediately prior to this review):`,
          "IMPORTANT SANDBOX NOTE: Your PREMERGE reviewer process runs inside an isolated read-only sandbox where shell command execution is disabled by security policy. Do NOT try to run shell commands and NEVER mark `regression.status` as \"unchecked\" merely because shell execution is forbidden in your read-only sandbox.",
          "Executed project `verify_cmds` (all passed with exit code 0 before entering PREMERGE):",
          verifiedCommandsEvidenceSummary ??
            (projectCfg.verify_cmds.length > 0
              ? projectCfg.verify_cmds
                  .map((_, idx) => `- verify_cmds[${idx}] -> exit 0 (verified in STAGE 3: VERIFYING)`)
                  .join("\n")
              : "- (no project verify_cmds configured)"),
          "Evaluate `regression` using the deterministic `verify_cmds` execution evidence above together with your static inspection of the diff, callers, and tests: set `status: \"pass\"` (citing the passed `verify_cmds` and inspected dependents/tests) when regression safety holds, or `status: \"fail\"` if you identify an uncovered regression or broken caller in the diff."
        ].join("\n");
        const premergePrompt = [
          "Perform strict 4-point premerge check (regression, side_effects, think_ahead, compatibility) + floor_guard.",
          "Every item with status \"pass\" MUST include a non-empty evidence string.",
          verifyEvidenceBlock,
          "Also include a concise Russian owner-facing `human_summary` (2-3 plain Russian sentences: what changed for the user and where to click on staging to verify, OR honestly state that it is an internal technical change with no visible UI impact), `user_visible_changes` (boolean: true if any user-facing UI/UX/endpoint behavior changes, false ONLY if strictly internal library/test/refactor), `check_path` (relative URL path starting with `/` to open on staging, or null), and `check_steps` (array of 2-5 concrete Russian acceptance checklist steps when user_visible_changes is true, or [] when false; each step has `title`, relative `path` or null, `instruction` telling the owner what to click/enter, and `expected` telling what should happen).",
          "Do NOT modify any files (read-only clone).",
          "Respond with STRICT JSON ONLY matching this exact schema (no extra keys):",
          JSON.stringify(
            {
              regression: { status: "pass | fail | unchecked", evidence: "concrete verification evidence" },
              side_effects: { status: "pass | fail | unchecked", evidence: "contracts/consumers check" },
              think_ahead: { status: "pass | fail | unchecked", evidence: "edge cases, zero/large data, concurrency" },
              compatibility: { status: "pass | fail | unchecked", evidence: "backward compatibility, migrations, flags" },
              floor_guard: { status: "pass | fail | unchecked", exit_code: 0, notes: [] },
              human_summary: "2-3 коротких предложения по-русски для владельца: что изменилось и как проверить",
              user_visible_changes: true,
              check_path: "/optional/path/to/check",
              check_steps: [
                {
                  title: "Короткое название проверки",
                  path: "/optional/path",
                  instruction: "Что открыть и нажать на стенде",
                  expected: "Что должно получиться на экране"
                }
              ]
            },
            null,
            2
          ),
          ownerDecisionsContext,
          `Diff (${projectCfg.base_ref}...HEAD):\n${this.redactor.redactString(boundedPremergeDiff)}`
        ]
          .filter(Boolean)
          .join("\n\n");

        let parsedVerdicts: Array<{ model: string; verdict: PremergeVerdict }> = [];
        for (let premergeParseAttempt = 1; premergeParseAttempt <= 2; premergeParseAttempt += 1) {
          const effectivePremergePrompt =
            premergeParseAttempt === 1
              ? premergePrompt
              : `${premergePrompt}\n\n## URGENT JSON REPAIR RETRY\nYour previous response could not be parsed as a JSON premerge verdict. Respond ONLY with a single raw JSON object (start with \`{\` and end with \`}\`, no prose before or after).`;

          const premergeRun = await runReviewersWithFailover({
            role: "premerge",
            wtDir: worktreePath,
            prompt: effectivePremergePrompt
          });
          if (premergeRun.kind === "outcome") {
            return premergeRun.outcome;
          }

          parsedVerdicts = [];
          let needsJsonRepairRetry = false;
          for (const item of premergeRun.results) {
            if (item.out.exitCode !== 0) {
              return await blockRun(
                `PREMERGE_AGENT_FAILED: model=${item.candidate.model} exit=${item.out.exitCode}`
              );
            }
            let rawPremergeObj: unknown;
            try {
              rawPremergeObj = extractJsonObject(item.out.stdout, isPremergeVerdictCandidate);
            } catch (parseErr) {
              const parseMsg = parseErr instanceof Error ? parseErr.message : String(parseErr);
              if (premergeParseAttempt === 1) {
                needsJsonRepairRetry = true;
                break;
              }
              await reportSelfImproveIncident(
                "adapter_parse",
                `adapter_parse:premerge:${computeErrorSignature("premerge_parse", item.out.exitCode, parseMsg)}`,
                {
                  stage: "PREMERGE",
                  adapter: item.candidate.pool.adapter,
                  model: item.candidate.model,
                  error: parseMsg,
                  stdout_sample: item.out.stdout.slice(0, 1000)
                }
              );
              return await blockRun(
                `PREMERGE_NOT_GREEN: model=${item.candidate.model} verdict failed schema or evidence check`
              );
            }

            const parsed = premergeVerdictSchema.safeParse(rawPremergeObj);
            if (!parsed.success) {
              return await blockRun(
                `PREMERGE_NOT_GREEN: model=${item.candidate.model} verdict failed schema or evidence check`
              );
            }
            parsedVerdicts.push({ model: item.candidate.model, verdict: parsed.data });
          }

          if (!needsJsonRepairRetry) {
            break;
          }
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

        const mergedVerdict = mergePremergeVerdicts(parsedVerdicts, realFloorGuard);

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
            executor_families_json: Array.from(executorFamilies),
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

        const allowlistBeforeReadyStage = await enforceSelfImproveAllowlist(worktreePath, {
          allowEmpty: false
        });
        if (allowlistBeforeReadyStage) return allowlistBeforeReadyStage;

        headCommitSha = await getHeadSha(worktreePath);
        await this.apiClient.transition({
          run_id: claimed.run.id,
          to_status: "READY_FOR_STAGING",
          head_commit_sha: headCommitSha,
          base_trunk_sha: baseTrunkSha,
          premerge_verdict_json: mergedVerdict,
          executor_families_json: Array.from(executorFamilies)
        });

        return {
          claimed: true,
          runId: claimed.run.id,
          status: "READY_FOR_STAGING",
          headCommitSha,
          baseTrunkSha,
          premergeVerdict: mergedVerdict
        };
      }

      return {
        claimed: true,
        runId: claimed.run.id,
        status: currentStatus
      };
    } catch (err) {
      if (
        err instanceof SandboxAbortedError ||
        err instanceof SemaphoreAbortError ||
        heartbeat.signal.aborted
      ) {
        return {
          claimed: true,
          runId: claimed.run.id,
          status: "PAUSED_RECOVERY",
          reason: err instanceof Error ? err.message : String(err)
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
          executor_families_json: Array.from(executorFamilies),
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
