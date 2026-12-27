import os from "node:os";
import path from "node:path";
import {
  checkSelfImproveAllowlist,
  classifyReviewedDataMigrations,
  classifySqlMigrations,
  isPostDeploySqlMigration,
  isSelfImprovePackage,
  type MultiMigrationClassification,
  type PublicPackageDto,
  type PublicProjectDto,
  type PublicRunDto
} from "@shipqueue/contracts";
import type { ProjectConfig } from "../config.js";
import type { RunnerApiClient } from "../engine/api-client.js";
import type { BuildSemaphore } from "../engine/build-semaphore.js";
import {
  syncOrResolveOntoBase,
  type ConflictTreeValidationResult
} from "../engine/conflict-resolver.js";
import {
  getRefSha,
  isAncestor,
  parseGitDiffRawZ,
  runGit
} from "../engine/git.js";
import {
  areProtectedPathsApproved,
  matchProtectedPaths,
  resolveSafeRepoFile
} from "../security/protected-paths.js";
import { SecretRedactor } from "../security/redactor.js";
import {
  enqueueShipAutoHealRevision,
  getLandedMergedShaForCommit,
  isInfraOnlyShipFailureReason,
  isTransientShipFailureReason,
  scheduleTransientShipRetry
} from "./ship-healer.js";
import {
  createStepOutputFile,
  readShipQueueOutputFile,
  runTrustedCommand,
  type ShipQueueOutputData
} from "./shipqueue-output.js";

const GIT_SHA_RE = /^[0-9a-f]{7,40}$/i;

const DEFAULT_MIGRATION_PATH_REGEXES: readonly RegExp[] = [
  /(?:^|\/)migrations\/[^/]+\.sql$/i,
  /(?:^|\/)migrations\/.+\.sql$/i
];

export interface PendingSelfUpdateOutput {
  prev_sha: string;
  new_sha: string;
  release_dir: string;
}

export type ShellProdShipOutcome =
  | {
      outcome: "ok";
      rollbackTargetSha?: string;
      minCompatibleRollbackSha?: string;
      pendingSelfUpdate?: PendingSelfUpdateOutput;
      deployStarted: boolean;
      trunkLanded?: boolean;
      mergedSha?: string;
      output: ShipQueueOutputData;
      stdout: string;
      stderr: string;
      exitCode: number;
    }
  | {
      outcome: "busy";
      reason: string;
      deployStarted: boolean;
      trunkLanded?: boolean;
      mergedSha?: string;
      output: ShipQueueOutputData;
      stdout: string;
      stderr: string;
      exitCode: number;
    }
  | {
      outcome: "migration_required";
      reason: string;
      deployStarted: boolean;
      output: ShipQueueOutputData;
      stdout: string;
      stderr: string;
      exitCode: number;
    }
  | {
      outcome: "preflight_blocked";
      reason: string;
      deployStarted: false;
      trunkLanded?: boolean;
      mergedSha?: string;
      output: ShipQueueOutputData;
      stdout: string;
      stderr: string;
      exitCode: number | null;
    }
  | {
      outcome: "unknown";
      reason: string;
      deployStarted: boolean;
      trunkLanded?: boolean;
      mergedSha?: string;
      timedOut?: boolean;
      rollbackTargetSha?: string;
      minCompatibleRollbackSha?: string;
      output: ShipQueueOutputData;
      stdout: string;
      stderr: string;
      exitCode: number | null;
    };

export interface MigrationAnalysisResult {
  files: string[];
  txFiles: string[];
  noTxFiles: string[];
  reviewedTxFiles: string[];
  reviewedNoTxFiles: string[];
  postDeployFiles: string[];
  hasMigrations: boolean;
  classification: MultiMigrationClassification;
  isSafeReviewedDataBackfill: boolean;
  hasContractMigration: boolean;
  destructiveGate: boolean;
  requiresExpandApproval: boolean;
  reasons: string[];
}

function isDeployStartedFlag(output: ShipQueueOutputData): boolean {
  const val = (output.DEPLOY_START ?? "").trim().toLowerCase();
  return val !== "" && val !== "0" && val !== "false" && val !== "no";
}

function isMigrationFilePath(relPath: string, patterns: readonly RegExp[]): boolean {
  const normalized = relPath.replace(/\\/g, "/");
  return patterns.some((re) => re.test(normalized));
}

/**
 * Inspects git diff <baseRef>...HEAD for SQL migration files and classifies them
 * against @shipqueue/contracts ddl-allowlist (fail-closed on contract DDL or deleted/renamed migrations).
 */
export async function analyzePendingMigrations(options: {
  worktreePath: string;
  baseRef: string;
  migrationPathRegexes?: readonly RegExp[];
}): Promise<MigrationAnalysisResult> {
  const patterns = options.migrationPathRegexes ?? DEFAULT_MIGRATION_PATH_REGEXES;
  const diffRes = await runGit(options.worktreePath, [
    "diff",
    "-z",
    "--raw",
    "--no-abbrev",
    "--no-renames",
    `${options.baseRef}...HEAD`,
    "--"
  ]);

  const makeFailClosedContractResult = (
    files: string[],
    reasons: string[]
  ): MigrationAnalysisResult => ({
    files,
    txFiles: [],
    noTxFiles: [],
    reviewedTxFiles: [],
    reviewedNoTxFiles: [],
    postDeployFiles: [],
    hasMigrations: true,
    classification: {
      safe: false,
      has_contract_migration: true,
      destructive_gate: true,
      requires_no_tx: false,
      tx_files: [],
      no_tx_files: [],
      statements: [],
      reasons
    },
    isSafeReviewedDataBackfill: false,
    hasContractMigration: true,
    destructiveGate: true,
    requiresExpandApproval: false,
    reasons
  });

  const nonRegularDiffPaths: Array<{ path: string; mode: string }> = [];
  const matchedFiles: Array<{ status: string; path: string; mode: string; newSha: string }> = [];

  for (const rec of parseGitDiffRawZ(diffRes.stdout)) {
    const effectiveMode = rec.status === "D" ? rec.oldMode : rec.newMode;

    if (effectiveMode !== "100644" && effectiveMode !== "100755") {
      nonRegularDiffPaths.push({ path: rec.path, mode: effectiveMode });
    }
    if (isMigrationFilePath(rec.path, patterns)) {
      matchedFiles.push({
        status: rec.status,
        path: rec.path,
        mode: effectiveMode,
        newSha: rec.newSha
      });
    }
    if (rec.oldPath && isMigrationFilePath(rec.oldPath, patterns)) {
      matchedFiles.push({
        status: rec.status,
        path: rec.oldPath,
        mode: rec.oldMode,
        newSha: rec.oldSha
      });
    }
  }

  if (matchedFiles.length === 0) {
    const emptyClassification = classifySqlMigrations([]);
    return {
      files: [],
      txFiles: [],
      noTxFiles: [],
      reviewedTxFiles: [],
      reviewedNoTxFiles: [],
      postDeployFiles: [],
      hasMigrations: false,
      classification: emptyClassification,
      isSafeReviewedDataBackfill: false,
      hasContractMigration: false,
      destructiveGate: false,
      requiresExpandApproval: false,
      reasons: []
    };
  }

  const allMatchedPaths = matchedFiles.map((f) => f.path);

  // Fail-closed on any non-regular git mode (120000 symlink, 160000 submodule, etc.) on the file or any parent segment
  const disallowedModeReasons: string[] = [];
  for (const entry of matchedFiles) {
    if (entry.mode !== "100644" && entry.mode !== "100755") {
      disallowedModeReasons.push(
        `${entry.path}: disallowed git file mode "${entry.mode}" (only regular files 100644/100755 are allowed; fail-closed)`
      );
    }
    const normEntry = entry.path.replace(/\\/g, "/");
    for (const nonReg of nonRegularDiffPaths) {
      const normNonReg = nonReg.path.replace(/\\/g, "/").replace(/\/+$/, "");
      if (normNonReg && normEntry.startsWith(`${normNonReg}/`)) {
        disallowedModeReasons.push(
          `${entry.path}: parent path "${nonReg.path}" has disallowed git mode "${nonReg.mode}" (fail-closed)`
        );
      }
    }
  }
  if (disallowedModeReasons.length > 0) {
    return makeFailClosedContractResult(allMatchedPaths, disallowedModeReasons);
  }

  // Strictly fail-closed: only newly added ("A") SQL migration files may enter expand allowlist.
  // Any modification ("M"), deletion ("D"), rename ("R"), or type change ("T") of an existing migration is contract/destructive.
  const nonAddedFiles = matchedFiles.filter((f) => f.status !== "A");
  if (nonAddedFiles.length > 0) {
    const reasons = nonAddedFiles.map(
      (f) =>
        `${f.path}: existing SQL migration has diff status "${f.status}" (only newly added "A" migrations are allowed in expand flow; fail-closed)`
    );
    return makeFailClosedContractResult(allMatchedPaths, reasons);
  }

  const loadedFiles: Array<{ path: string; sql: string }> = [];
  for (const entry of matchedFiles) {
    try {
      await resolveSafeRepoFile(options.worktreePath, entry.path);
    } catch (err) {
      return makeFailClosedContractResult(allMatchedPaths, [
        `${entry.path}: unsafe migration file in worktree (${err instanceof Error ? err.message : String(err)}; fail-closed)`
      ]);
    }

    const wtDirtyCheck = await runGit(
      options.worktreePath,
      ["diff", "--quiet", "HEAD", "--", entry.path],
      { allowFailure: true }
    );
    if (wtDirtyCheck.exitCode !== 0) {
      return makeFailClosedContractResult(allMatchedPaths, [
        `${entry.path}: working tree migration file differs from committed HEAD blob (TOCTOU guard; fail-closed)`
      ]);
    }

    const showRes =
      entry.newSha && /^[0-9a-f]{40,64}$/i.test(entry.newSha)
        ? await runGit(options.worktreePath, ["cat-file", "blob", entry.newSha], {
            allowFailure: true
          })
        : await runGit(options.worktreePath, ["show", `HEAD:${entry.path}`], {
            allowFailure: true
          });
    if (showRes.exitCode !== 0) {
      return makeFailClosedContractResult(allMatchedPaths, [
        `${entry.path}: unable to read committed migration blob from HEAD (fail-closed)`
      ]);
    }
    loadedFiles.push({ path: entry.path, sql: showRes.stdout });
  }

  const classification = classifySqlMigrations(loadedFiles);
  const reviewedClassification = classifyReviewedDataMigrations(loadedFiles);
  const postDeployFiles = loadedFiles
    .filter((f) => isPostDeploySqlMigration(f.sql))
    .map((f) => f.path);
  return {
    files: matchedFiles.map((f) => f.path),
    txFiles: classification.tx_files,
    noTxFiles: classification.no_tx_files,
    reviewedTxFiles: reviewedClassification.tx_files,
    reviewedNoTxFiles: reviewedClassification.no_tx_files,
    postDeployFiles,
    hasMigrations: true,
    classification,
    isSafeReviewedDataBackfill: reviewedClassification.safe,
    hasContractMigration: classification.has_contract_migration,
    destructiveGate: classification.destructive_gate,
    requiresExpandApproval: classification.safe,
    reasons: classification.reasons
  };
}

/**
 * Strictly checks rollback compatibility via async `git merge-base --is-ancestor`.
 * Fail-closed when hasContractMigration is true, SHAs are missing/invalid, or commit is unknown.
 */
export async function isRollbackCompatible(
  repoPath: string,
  minCompatibleRollbackSha: string | null | undefined,
  rollbackTargetSha: string | null | undefined,
  hasContractMigration: boolean
): Promise<boolean> {
  if (hasContractMigration) {
    return false;
  }
  const minSha = (minCompatibleRollbackSha ?? "").trim();
  const targetSha = (rollbackTargetSha ?? "").trim();
  if (!GIT_SHA_RE.test(minSha) || !GIT_SHA_RE.test(targetSha)) {
    return false;
  }

  const res = await runGit(repoPath, ["merge-base", "--is-ancestor", minSha, targetSha], {
    allowFailure: true
  });
  return res.exitCode === 0;
}

/**
 * Neutral open-source ShellProdAdapter using the SHIPQUEUE_OUTPUT file protocol.
 * Strictly async (0 spawnSync), never trusts stdout for status markers.
 */
export class ShellProdAdapter {
  async runShip(options: {
    scriptPath: string;
    expectedSha256?: string;
    worktreePath: string;
    headCommitSha: string;
    baseTrunkSha?: string | null;
    baseRef: string;
    runId: string;
    projectSlug: string;
    migrationsApplied?: boolean;
    extraEnv?: Record<string, string>;
    timeoutMs?: number;
    signal?: AbortSignal;
    onSpawn?: (pgid: number) => void;
  }): Promise<ShellProdShipOutcome> {
    const outputHandle = await createStepOutputFile("sq-ship-out-");
    try {
      const env: NodeJS.ProcessEnv = {
        SHIPQUEUE_OUTPUT: outputHandle.filePath,
        SHIPQUEUE_WORKTREE_PATH: options.worktreePath,
        SHIPQUEUE_HEAD_COMMIT_SHA: options.headCommitSha,
        SHIPQUEUE_BASE_TRUNK_SHA: options.baseTrunkSha ?? "",
        SHIPQUEUE_BASE_REF: options.baseRef,
        SHIPQUEUE_RUN_ID: options.runId,
        SHIPQUEUE_PROJECT_SLUG: options.projectSlug,
        ...(options.migrationsApplied ? { SHIPQUEUE_MIGRATIONS_APPLIED: "1" } : {}),
        ...(options.extraEnv ?? {})
      };

      const cmdRes = await runTrustedCommand({
        scriptPath: options.scriptPath,
        args: [options.worktreePath, options.headCommitSha],
        cwd: path.dirname(options.scriptPath),
        expectedSha256: options.expectedSha256,
        worktreePathToExclude: options.worktreePath,
        timeoutMs: options.timeoutMs ?? 900_000,
        signal: options.signal,
        onSpawn: options.onSpawn,
        env
      });

      const output = await readShipQueueOutputFile(outputHandle.filePath);
      const deployStarted = isDeployStartedFlag(output);
      const trunkLandedRaw = (output.TRUNK_LANDED ?? "").trim().toLowerCase();
      const trunkLanded =
        trunkLandedRaw !== "" &&
        trunkLandedRaw !== "0" &&
        trunkLandedRaw !== "false" &&
        trunkLandedRaw !== "no";
      const mergedSha = output.MERGED_SHA?.trim() || undefined;
      const rollbackTargetSha = output.ROLLBACK_TARGET?.trim() || undefined;
      const minCompatibleRollbackSha = output.MIN_COMPATIBLE_ROLLBACK_SHA?.trim() || undefined;
      const reason = output.REASON?.trim() || "";

      const pendingNewSha = output.PENDING_SELF_UPDATE_SHA?.trim() || "";
      const pendingPrevSha = output.PENDING_SELF_UPDATE_PREV_SHA?.trim() || "";
      const pendingDir = output.PENDING_SELF_UPDATE_DIR?.trim() || "";
      const pendingSelfUpdate =
        pendingNewSha && pendingPrevSha && pendingDir
          ? {
              prev_sha: pendingPrevSha,
              new_sha: pendingNewSha,
              release_dir: pendingDir
            }
          : undefined;

      if (cmdRes.exitCode === 0 && output.STATUS === "ok") {
        return {
          outcome: "ok",
          rollbackTargetSha,
          minCompatibleRollbackSha,
          pendingSelfUpdate,
          deployStarted,
          trunkLanded,
          mergedSha,
          output,
          stdout: cmdRes.stdout,
          stderr: cmdRes.stderr,
          exitCode: 0
        };
      }

      if (cmdRes.exitCode === 4 && reason === "ship_lock_busy") {
        return {
          outcome: "busy",
          reason: "ship_lock_busy",
          deployStarted,
          trunkLanded,
          mergedSha,
          output,
          stdout: cmdRes.stdout,
          stderr: cmdRes.stderr,
          exitCode: 4
        };
      }

      if (cmdRes.exitCode === 5) {
        return {
          outcome: "migration_required",
          reason: reason || "migration_required",
          deployStarted,
          output,
          stdout: cmdRes.stdout,
          stderr: cmdRes.stderr,
          exitCode: 5
        };
      }

      if (!deployStarted && output.STATUS === "preflight_blocked") {
        return {
          outcome: "preflight_blocked",
          reason: reason || "ship_preflight_blocked",
          deployStarted: false,
          trunkLanded,
          mergedSha,
          output,
          stdout: cmdRes.stdout,
          stderr: cmdRes.stderr,
          exitCode: cmdRes.exitCode
        };
      }

      const unknownReason =
        cmdRes.exitCode === 0
          ? "SHIPQUEUE_OUTPUT missing explicit STATUS=ok (stdout is never trusted)"
          : reason ||
            (cmdRes.timedOut
              ? "ship_cmd timed out"
              : `ship_cmd exited with code=${String(cmdRes.exitCode)} signal=${String(cmdRes.signal)}`);

      return {
        outcome: "unknown",
        reason: unknownReason,
        deployStarted,
        trunkLanded,
        mergedSha,
        timedOut: Boolean(cmdRes.timedOut),
        rollbackTargetSha,
        minCompatibleRollbackSha,
        output,
        stdout: cmdRes.stdout,
        stderr: cmdRes.stderr,
        exitCode: cmdRes.exitCode
      };
    } catch (err) {
      const output = await readShipQueueOutputFile(outputHandle.filePath);
      return {
        outcome: "unknown",
        reason: err instanceof Error ? err.message : String(err),
        deployStarted: isDeployStartedFlag(output),
        rollbackTargetSha: output.ROLLBACK_TARGET?.trim() || undefined,
        minCompatibleRollbackSha: output.MIN_COMPATIBLE_ROLLBACK_SHA?.trim() || undefined,
        output,
        stdout: "",
        stderr: "",
        exitCode: null
      };
    } finally {
      await outputHandle.cleanup();
    }
  }

  async runMigrate(options: {
    scriptPath: string;
    expectedSha256?: string;
    worktreePath: string;
    headCommitSha: string;
    migrationFiles: readonly string[];
    noTxMigrationFiles?: readonly string[];
    runId: string;
    projectSlug: string;
    timeoutMs?: number;
    signal?: AbortSignal;
    onSpawn?: (pgid: number) => void;
  }): Promise<
    | { ok: true; output: ShipQueueOutputData }
    | {
        ok: false;
        reason: string;
        deployStarted: boolean;
        output: ShipQueueOutputData;
        stdout?: string;
        stderr?: string;
        exitCode: number | null;
      }
  > {
    const outputHandle = await createStepOutputFile("sq-migrate-out-");
    try {
      const cmdRes = await runTrustedCommand({
        scriptPath: options.scriptPath,
        args: [options.worktreePath, options.headCommitSha],
        cwd: path.dirname(options.scriptPath),
        expectedSha256: options.expectedSha256,
        worktreePathToExclude: options.worktreePath,
        timeoutMs: options.timeoutMs ?? 600_000,
        signal: options.signal,
        onSpawn: options.onSpawn,
        env: {
          SHIPQUEUE_OUTPUT: outputHandle.filePath,
          SHIPQUEUE_WORKTREE_PATH: options.worktreePath,
          SHIPQUEUE_HEAD_COMMIT_SHA: options.headCommitSha,
          SHIPQUEUE_MIGRATION_FILES: options.migrationFiles.join("\n"),
          SHIPQUEUE_MIGRATION_NO_TX_FILES: (options.noTxMigrationFiles ?? []).join("\n"),
          SHIPQUEUE_RUN_ID: options.runId,
          SHIPQUEUE_PROJECT_SLUG: options.projectSlug
        }
      });

      const output = await readShipQueueOutputFile(outputHandle.filePath);
      if (cmdRes.exitCode === 0 && output.STATUS === "ok") {
        return { ok: true, output };
      }
      return {
        ok: false,
        reason:
          output.REASON?.trim() ||
          (cmdRes.exitCode === 0
            ? "migrate_cmd missing STATUS=ok in SHIPQUEUE_OUTPUT"
            : `migrate_cmd exited with ${String(cmdRes.exitCode)}`),
        deployStarted: isDeployStartedFlag(output),
        output,
        stdout: cmdRes.stdout,
        stderr: cmdRes.stderr,
        exitCode: cmdRes.exitCode
      };
    } catch (err) {
      const output = await readShipQueueOutputFile(outputHandle.filePath);
      return {
        ok: false,
        reason: err instanceof Error ? err.message : String(err),
        deployStarted: isDeployStartedFlag(output),
        output,
        exitCode: null
      };
    } finally {
      await outputHandle.cleanup();
    }
  }

  async runPostShip(options: {
    scriptPath: string;
    expectedSha256?: string;
    worktreePath: string;
    headCommitSha: string;
    runId: string;
    projectSlug: string;
    rollbackTargetSha?: string | null;
    extraEnv?: Record<string, string>;
    timeoutMs?: number;
    signal?: AbortSignal;
    onSpawn?: (pgid: number) => void;
  }): Promise<{ ok: true; output: ShipQueueOutputData } | { ok: false; warning: string }> {
    const outputHandle = await createStepOutputFile("sq-postship-out-");
    try {
      const cmdRes = await runTrustedCommand({
        scriptPath: options.scriptPath,
        args: [options.worktreePath, options.headCommitSha],
        cwd: path.dirname(options.scriptPath),
        expectedSha256: options.expectedSha256,
        worktreePathToExclude: options.worktreePath,
        timeoutMs: options.timeoutMs ?? 300_000,
        signal: options.signal,
        onSpawn: options.onSpawn,
        env: {
          SHIPQUEUE_OUTPUT: outputHandle.filePath,
          SHIPQUEUE_WORKTREE_PATH: options.worktreePath,
          SHIPQUEUE_HEAD_COMMIT_SHA: options.headCommitSha,
          SHIPQUEUE_RUN_ID: options.runId,
          SHIPQUEUE_PROJECT_SLUG: options.projectSlug,
          SHIPQUEUE_ROLLBACK_TARGET: options.rollbackTargetSha ?? "",
          ...(options.extraEnv ?? {})
        }
      });
      const output = await readShipQueueOutputFile(outputHandle.filePath);
      if (cmdRes.exitCode === 0) {
        return { ok: true, output };
      }
      return {
        ok: false,
        warning: `post_ship_cmd exited with ${String(cmdRes.exitCode)}: ${cmdRes.stderr.trim().slice(0, 300)}`
      };
    } catch (err) {
      return {
        ok: false,
        warning: `post_ship_cmd error: ${err instanceof Error ? err.message : String(err)}`
      };
    } finally {
      await outputHandle.cleanup();
    }
  }

  async runRollback(options: {
    scriptPath: string;
    expectedSha256?: string;
    worktreePath: string;
    rollbackTargetSha: string;
    failedCommitSha: string;
    runId: string;
    projectSlug: string;
    timeoutMs?: number;
    signal?: AbortSignal;
    onSpawn?: (pgid: number) => void;
  }): Promise<
    | { ok: true; output: ShipQueueOutputData; stdout: string; stderr: string }
    | {
        ok: false;
        reason: string;
        output: ShipQueueOutputData;
        stdout: string;
        stderr: string;
        exitCode: number | null;
      }
  > {
    const outputHandle = await createStepOutputFile("sq-rollback-out-");
    try {
      const cmdRes = await runTrustedCommand({
        scriptPath: options.scriptPath,
        args: [options.worktreePath, options.rollbackTargetSha],
        cwd: path.dirname(options.scriptPath),
        expectedSha256: options.expectedSha256,
        worktreePathToExclude: options.worktreePath,
        timeoutMs: options.timeoutMs ?? 600_000,
        signal: options.signal,
        onSpawn: options.onSpawn,
        env: {
          SHIPQUEUE_OUTPUT: outputHandle.filePath,
          SHIPQUEUE_WORKTREE_PATH: options.worktreePath,
          SHIPQUEUE_ROLLBACK_TARGET: options.rollbackTargetSha,
          SHIPQUEUE_FAILED_COMMIT_SHA: options.failedCommitSha,
          SHIPQUEUE_RUN_ID: options.runId,
          SHIPQUEUE_PROJECT_SLUG: options.projectSlug
        }
      });
      const output = await readShipQueueOutputFile(outputHandle.filePath);
      if (cmdRes.exitCode === 0 && output.STATUS === "ok") {
        return {
          ok: true,
          output,
          stdout: cmdRes.stdout,
          stderr: cmdRes.stderr
        };
      }
      return {
        ok: false,
        reason:
          output.REASON?.trim() ||
          (cmdRes.exitCode === 0
            ? "rollback_cmd missing STATUS=ok in SHIPQUEUE_OUTPUT"
            : `rollback_cmd exited with ${String(cmdRes.exitCode)}`),
        output,
        stdout: cmdRes.stdout,
        stderr: cmdRes.stderr,
        exitCode: cmdRes.exitCode
      };
    } catch (err) {
      const output = await readShipQueueOutputFile(outputHandle.filePath);
      return {
        ok: false,
        reason: err instanceof Error ? err.message : String(err),
        output,
        stdout: "",
        stderr: "",
        exitCode: null
      };
    } finally {
      await outputHandle.cleanup();
    }
  }
}

export interface ExecuteShipFlowInput {
  apiClient: RunnerApiClient;
  prodAdapter?: ShellProdAdapter;
  project: PublicProjectDto;
  pkg: PublicPackageDto;
  run: PublicRunDto;
  projectConfig: ProjectConfig;
  worktreePath: string;
  checkpoints?: ReadonlyArray<{
    step_key: string;
    commit_sha: string | null;
    payload_json: Record<string, unknown> | null;
  }>;
  approvedProtectedCommitSha?: string | null;
  approvedDataMigration?: boolean;
  ownerApprovedExpandMigrations?: boolean;
  migrationPathRegexes?: readonly RegExp[];
  buildSemaphore?: BuildSemaphore;
  agentHomeBaseDir?: string;
  sandboxUser?: string;
  redactor?: SecretRedactor;
  timeoutMs?: number;
  drainingTimeoutMin?: number;
  signal?: AbortSignal;
  postShipSignal?: AbortSignal;
  onSpawn?: (pgid: number) => void;
  beforeLeaseRelease?: () => Promise<void>;
  beforePostShipHook?: () => Promise<void>;
  runnerBootId?: string | null;
  apiBaseUrl?: string;
  conflictResolver?: ShipConflictResolver;
}

export interface ShipConflictResolver {
  maxFixAttempts: number;
  runImplement: (input: {
    prompt: string;
    attempt: number;
  }) => Promise<
    | {
        kind: "ran";
        exitCode: number | null;
        stderr: string;
        model: string;
        family: string;
      }
    | {
        kind: "aborted_outcome";
        outcome: "wait_quota" | "blocked";
        reason: string;
      }
  >;
}

export type ExecuteShipFlowResult =
  | {
      outcome: "shipped";
      status: "SHIPPED";
      rollbackTargetSha?: string;
      minCompatibleRollbackSha?: string;
      postShipWarning?: string;
    }
  | {
      outcome: "conflict_blocked";
      status: "CONFLICT_BLOCKED";
      latestBaseSha: string;
      headCommitSha?: string | null;
      stderr: string;
    }
  | {
      outcome: "rebased_needs_reverify";
      status: "VERIFYING";
      newHeadCommitSha: string;
      newBaseTrunkSha: string;
    }
  | {
      outcome: "awaiting_owner_migration";
      status: "AWAITING_OWNER_MIGRATION";
      migrationFiles: string[];
    }
  | {
      outcome: "contract_migration_blocked";
      status: "BLOCKED";
      migrationFiles: string[];
      reasons: string[];
    }
  | {
      outcome: "ship_lock_busy";
      status: "SHIP_LOCK_BUSY";
      reason: string;
      autoRetrying?: boolean;
    }
  | {
      outcome: "auto_heal_revision_queued";
      status: "REVISION_QUEUED";
      round: number;
      reason: string;
    }
  | {
      outcome: "preflight_blocked";
      status: "BLOCKED";
      reason: string;
    }
  | {
      outcome: "deploy_unknown";
      status: "DEPLOY_UNKNOWN";
      deployStarted: boolean;
      rollbackTargetSha?: string;
      minCompatibleRollbackSha?: string;
      reason: string;
    };

/**
 * Orchestrates production shipping:
 * 1. Checks base_ref drift against base_trunk_sha (rebase -> CONFLICT_BLOCKED or re-verify).
 * 2. Analyzes pending SQL migrations (expand -> AWAITING_OWNER_MIGRATION -> migrate_cmd; contract -> blocked).
 * 3. Runs trusted ship_cmd via ShellProdAdapter.
 * 4. Calls completeShip (single SQL transaction: SHIPPED + active_staging_run_id = NULL).
 * 5. Runs post_ship_cmd as a separate recoverable post-step (never rolls back SHIPPED or re-locks staging).
 */
export async function executeShipFlow(input: ExecuteShipFlowInput): Promise<ExecuteShipFlowResult> {
  const adapter = input.prodAdapter ?? new ShellProdAdapter();
  const redactor = input.redactor ?? new SecretRedactor();

  // 1. Check base_ref drift against base_trunk_sha
  if (input.projectConfig.has_remote) {
    await runGit(input.projectConfig.repo_path, ["fetch", "--prune", "origin"], {
      allowFailure: true
    });
  }

  const latestBaseSha = await getRefSha(
    input.projectConfig.repo_path,
    input.projectConfig.base_ref
  );

  const checkpointLandedSha = getLandedMergedShaForCommit(
    input.checkpoints,
    input.run.head_commit_sha
  );
  const headAlreadyMergedIntoBase = Boolean(
    input.run.head_commit_sha &&
      (!input.run.base_trunk_sha || input.run.head_commit_sha !== input.run.base_trunk_sha) &&
      (await isAncestor(input.worktreePath, input.run.head_commit_sha, latestBaseSha))
  );
  const alreadyLandedMergedSha =
    checkpointLandedSha || (headAlreadyMergedIntoBase ? latestBaseSha : null);

  const baseMoved =
    Boolean(input.run.base_trunk_sha) && latestBaseSha !== input.run.base_trunk_sha;
  const baseNotAncestor = !(await isAncestor(input.worktreePath, latestBaseSha, "HEAD"));

  if (!alreadyLandedMergedSha && (baseMoved || baseNotAncestor)) {
    const isSelfImprove = isSelfImprovePackage(input.project.slug, input.pkg.key);
    const verifyCmdsForConflict =
      input.projectConfig.phase_verify_cmds.length > 0
        ? input.projectConfig.phase_verify_cmds
        : input.projectConfig.verify_cmds;

    const syncRes = await syncOrResolveOntoBase<{
      outcome: "wait_quota" | "blocked";
      reason: string;
    }>({
      worktreePath: input.worktreePath,
      repoPath: input.projectConfig.repo_path,
      baseRef: input.projectConfig.base_ref,
      hasRemote: false,
      currentBaseTrunkSha: input.run.base_trunk_sha,
      sharedMergeFiles: input.projectConfig.shared_merge_files ?? [],
      sharedMergeRegenerateCmds: input.projectConfig.shared_merge_regenerate_cmds ?? [],
      verifyCmds: verifyCmdsForConflict,
      maxFixAttempts: input.conflictResolver?.maxFixAttempts ?? 3,
      autoResolveConflicts: Boolean(
        input.conflictResolver && (input.projectConfig.auto_resolve_conflicts ?? true)
      ),
      packageKey: input.pkg.key,
      packageTitle: input.pkg.title,
      agentHomeBaseDir: input.agentHomeBaseDir ?? os.tmpdir(),
      sandboxUser: input.sandboxUser,
      buildSemaphore: input.buildSemaphore,
      redactor,
      signal: input.signal,
      onSpawn: input.onSpawn,
      eventPrefix: "ship",
      emitEvent: async (eventType, message, level, payload) => {
        await input.apiClient.appendEvent({
          run_id: input.run.id,
          project_id: input.project.id,
          event_type: eventType,
          level,
          message,
          payload_json: payload ? redactor.redactValue(payload) : null
        });
      },
      runImplement: input.conflictResolver
        ? async ({ prompt, attempt }) => {
            const res = await input.conflictResolver!.runImplement({ prompt, attempt });
            if (res.kind === "aborted_outcome") {
              return {
                kind: "aborted_outcome",
                outcome: { outcome: res.outcome, reason: res.reason }
              };
            }
            return res;
          }
        : undefined,
      validateResolvedTree: async ({
        worktreePath
      }): Promise<
        ConflictTreeValidationResult<{ outcome: "wait_quota" | "blocked"; reason: string }>
      > => {
        const diffRes = await runGit(worktreePath, [
          "diff",
          "-z",
          "--raw",
          "--no-abbrev",
          "--no-renames",
          `${input.projectConfig.base_ref}...HEAD`,
          "--"
        ]);
        const entries = parseGitDiffRawZ(diffRes.stdout).map((rec) => ({
          status: rec.status,
          path: rec.path,
          mode: rec.status === "D" ? rec.oldMode : rec.newMode
        }));
        if (isSelfImprove) {
          const check = checkSelfImproveAllowlist(entries);
          if (!check.ok) {
            return {
              ok: false,
              kind: "conflict_blocked",
              code: "SELF_IMPROVE_OUT_OF_ALLOWLIST",
              reason: `SELF_IMPROVE_OUT_OF_ALLOWLIST: ${check.violations.join(", ")}`
            };
          }
        }
        const changedPaths = entries.map((e) => e.path);
        const touchedProtected = matchProtectedPaths(
          changedPaths,
          input.projectConfig.protected_paths
        );
        if (touchedProtected.length > 0) {
          const curResolvedHead = await getRefSha(worktreePath, "HEAD");
          const protectedApproved = await areProtectedPathsApproved({
            worktreePath,
            baseRef: input.projectConfig.base_ref,
            protectedPatterns: input.projectConfig.protected_paths,
            touchedProtected,
            approvedProtectedCommitSha: input.approvedProtectedCommitSha,
            targetHeadSha: curResolvedHead
          });
          if (!protectedApproved) {
            return {
              ok: false,
              kind: "conflict_blocked",
              code: "PROTECTED_PATHS_MODIFIED",
              reason: `PROTECTED_PATHS_MODIFIED during ship conflict resolution: ${touchedProtected.join(", ")}`
            };
          }
        }
        return { ok: true };
      }
    });

    if (!syncRes.ok) {
      if (syncRes.kind === "aborted_outcome" && syncRes.outcome.outcome === "wait_quota") {
        // Release shipping lock into VERIFYING so HarnessRunner handles quota wait & post-recovery merge
        await input.apiClient.appendEvent({
          run_id: input.run.id,
          project_id: input.project.id,
          event_type: "ship.conflict.deferred_to_verifying",
          level: "warn",
          message: `Deferred ship conflict resolution to VERIFYING due to provider quota wait: ${redactor.redactString(syncRes.outcome.reason)}`
        });
        await input.beforeLeaseRelease?.();
        await input.apiClient.transition({
          run_id: input.run.id,
          to_status: "VERIFYING",
          head_commit_sha: input.run.head_commit_sha,
          base_trunk_sha: input.run.base_trunk_sha,
          reason: "SHIP_CONFLICT_QUOTA_DEFERRED"
        });
        return {
          outcome: "rebased_needs_reverify",
          status: "VERIFYING",
          newHeadCommitSha: input.run.head_commit_sha ?? "",
          newBaseTrunkSha: input.run.base_trunk_sha ?? latestBaseSha
        };
      }

      if (syncRes.kind === "regen_failed") {
        const safeReason = redactor.redactString(syncRes.reason);
        await input.apiClient.appendEvent({
          run_id: input.run.id,
          project_id: input.project.id,
          event_type: "ship.shared_merge_regenerate.failed",
          level: "error",
          message: safeReason
        });
        await input.beforeLeaseRelease?.();
        await input.apiClient.transition({
          run_id: input.run.id,
          to_status: "CONFLICT_BLOCKED",
          head_commit_sha: syncRes.headCommitSha,
          base_trunk_sha: syncRes.latestBaseSha,
          conflict_base_sha: syncRes.latestBaseSha,
          reason: safeReason
        });
        return {
          outcome: "conflict_blocked",
          status: "CONFLICT_BLOCKED",
          latestBaseSha: syncRes.latestBaseSha,
          headCommitSha: syncRes.headCommitSha,
          stderr: safeReason
        };
      }

      const safeStderr =
        syncRes.kind === "conflict_blocked"
          ? redactor.redactString(syncRes.stderr)
          : redactor.redactString(syncRes.outcome.reason);
      const conflictHead =
        syncRes.kind === "conflict_blocked" ? syncRes.headCommitSha : input.run.head_commit_sha;
      await input.beforeLeaseRelease?.();
      await input.apiClient.transition({
        run_id: input.run.id,
        to_status: "CONFLICT_BLOCKED",
        head_commit_sha: conflictHead,
        base_trunk_sha: input.run.base_trunk_sha,
        conflict_base_sha: latestBaseSha,
        reason: "REBASE_CONFLICT_ON_SHIP"
      });
      return {
        outcome: "conflict_blocked",
        status: "CONFLICT_BLOCKED",
        latestBaseSha,
        headCommitSha: conflictHead,
        stderr: safeStderr
      };
    }

    const finalRebasedSha = syncRes.headCommitSha;
    const mergedExecutorFamilies = Array.from(
      new Set([
        ...(input.run.executor_families_json ?? []),
        ...syncRes.addedExecutorFamilies
      ])
    );

    await input.apiClient.appendEvent({
      run_id: input.run.id,
      project_id: input.project.id,
      event_type: "ship.rebased.reverify_required",
      level: "warn",
      message: `Trunk ${input.projectConfig.base_ref} moved; synced (${syncRes.method}) and returning to VERIFYING/PREMERGE/STAGING`,
      payload_json: {
        method: syncRes.method,
        previous_base_sha: input.run.base_trunk_sha,
        new_base_sha: latestBaseSha,
        new_head_sha: finalRebasedSha
      }
    });
    await input.beforeLeaseRelease?.();
    await input.apiClient.transition({
      run_id: input.run.id,
      to_status: "VERIFYING",
      head_commit_sha: finalRebasedSha,
      base_trunk_sha: latestBaseSha,
      ...(mergedExecutorFamilies.length > 0
        ? { executor_families_json: mergedExecutorFamilies }
        : {}),
      reason: "REBASED_NEEDS_REVERIFY"
    });
    return {
      outcome: "rebased_needs_reverify",
      status: "VERIFYING",
      newHeadCommitSha: finalRebasedSha,
      newBaseTrunkSha: latestBaseSha
    };
  }

  // 1.5 Defence-in-depth: enforce Contour B protected_paths before migrations or ship_cmd
  const effectiveHeadForProtected = input.run.head_commit_sha ?? latestBaseSha;
  if (!alreadyLandedMergedSha && input.projectConfig.protected_paths.length > 0) {
    const rawDiff = await runGit(
      input.worktreePath,
      [
        "diff",
        "-z",
        "--raw",
        "--no-abbrev",
        "--no-renames",
        `${input.projectConfig.base_ref}...HEAD`,
        "--"
      ],
      { allowFailure: true }
    );
    if (rawDiff.exitCode === 0) {
      const changedPaths = parseGitDiffRawZ(rawDiff.stdout).map((r) => r.path);
      const touchedProtected = matchProtectedPaths(
        changedPaths,
        input.projectConfig.protected_paths
      );
      if (touchedProtected.length > 0) {
        const protectedApproved = await areProtectedPathsApproved({
          worktreePath: input.worktreePath,
          baseRef: input.projectConfig.base_ref,
          protectedPatterns: input.projectConfig.protected_paths,
          touchedProtected,
          approvedProtectedCommitSha: input.approvedProtectedCommitSha,
          targetHeadSha: effectiveHeadForProtected
        });
        if (!protectedApproved) {
          const reason = `PROTECTED_PATHS_MODIFIED: ${touchedProtected.join(", ")} (requires approve_protected_paths for ${effectiveHeadForProtected})`;
          await input.apiClient.appendEvent({
            run_id: input.run.id,
            project_id: input.project.id,
            event_type: "ship.protected_paths.blocked",
            level: "error",
            message: reason
          });
          await input.beforeLeaseRelease?.();
          await input.apiClient.transition({
            run_id: input.run.id,
            to_status: "BLOCKED",
            reason
          });
          return {
            outcome: "preflight_blocked",
            status: "BLOCKED",
            reason
          };
        }
      }
    }
  }

  // 2. Analyze pending SQL migrations via @shipqueue/contracts ddl-allowlist
  const emptyMigClassification = classifySqlMigrations([]);
  const migrationAnalysis: MigrationAnalysisResult = alreadyLandedMergedSha
    ? {
        files: [],
        txFiles: [],
        noTxFiles: [],
        reviewedTxFiles: [],
        reviewedNoTxFiles: [],
        postDeployFiles: [],
        hasMigrations: false,
        classification: emptyMigClassification,
        isSafeReviewedDataBackfill: false,
        hasContractMigration: false,
        destructiveGate: false,
        requiresExpandApproval: false,
        reasons: []
      }
    : await analyzePendingMigrations({
        worktreePath: input.worktreePath,
        baseRef: input.projectConfig.base_ref,
        migrationPathRegexes: input.migrationPathRegexes
      });

  const canApplyReviewedDataMigration =
    Boolean(input.approvedDataMigration) &&
    migrationAnalysis.isSafeReviewedDataBackfill &&
    !input.pkg.destructive_gate;

  if (
    (migrationAnalysis.hasContractMigration || input.run.has_contract_migration) &&
    !canApplyReviewedDataMigration
  ) {
    const reasons =
      migrationAnalysis.reasons.length > 0
        ? migrationAnalysis.reasons
        : ["Run flagged with has_contract_migration=true (manual runbook required)"];

    // If package is NOT marked destructive_gate, let ShipSelfHealer ask AI to rewrite the migration as additive expand DDL
    if (!input.pkg.destructive_gate && migrationAnalysis.hasContractMigration) {
      const healDdl = await enqueueShipAutoHealRevision({
        apiClient: input.apiClient,
        project: input.project,
        pkg: input.pkg,
        run: input.run,
        projectConfig: input.projectConfig,
        headCommitSha: input.run.head_commit_sha ?? latestBaseSha,
        stage: "ddl_allowlist",
        summary: `SQL migration failed additive DDL allowlist: ${reasons[0] ?? "non-additive SQL"}`,
        details: [
          `Migration files: ${migrationAnalysis.files.join(", ")}`,
          `Violations:\n- ${reasons.join("\n- ")}`
        ].join("\n\n"),
        checkpoints: input.checkpoints,
        redactor,
        beforeLeaseRelease: input.beforeLeaseRelease
      });
      if (healDdl.queued) {
        return {
          outcome: "auto_heal_revision_queued",
          status: "REVISION_QUEUED",
          round: healDdl.round,
          reason: healDdl.safeSummary
        };
      }
    }

    await input.apiClient.appendEvent({
      run_id: input.run.id,
      project_id: input.project.id,
      event_type: "ship.contract_migration.blocked",
      level: "error",
      message: "Contract SQL migration detected; auto migrate_cmd and simple rollback are blocked",
      payload_json: { files: migrationAnalysis.files, reasons }
    });
    if (input.run.status !== "BLOCKED") {
      await input.beforeLeaseRelease?.();
      await input.apiClient.transition({
        run_id: input.run.id,
        to_status: "BLOCKED",
        has_contract_migration: true,
        reason: `CONTRACT_MIGRATION_MANUAL_ONLY: ${reasons.join("; ")}`
      });
    }
    return {
      outcome: "contract_migration_blocked",
      status: "BLOCKED",
      migrationFiles: migrationAnalysis.files,
      reasons
    };
  }

  const headCommitSha = input.run.head_commit_sha ?? latestBaseSha;
  const alreadyAppliedForHeadCp = Boolean(
    input.checkpoints?.some(
      (cp) => cp.step_key === "expand_migrations_applied" && cp.commit_sha === headCommitSha
    )
  );
  const alreadyAppliedPostDeployCp = Boolean(
    input.checkpoints?.some(
      (cp) => cp.step_key === "post_deploy_migrations_applied" && cp.commit_sha === headCommitSha
    )
  );
  const savedPendingPostDeployCp = input.checkpoints?.find(
    (cp) => cp.step_key === "pending_post_deploy_migrations" && cp.commit_sha === headCommitSha
  );
  let migrationsApplied = alreadyAppliedForHeadCp;
  const effectiveTxFiles = canApplyReviewedDataMigration
    ? migrationAnalysis.reviewedTxFiles
    : migrationAnalysis.txFiles;
  const effectiveNoTxFiles = canApplyReviewedDataMigration
    ? migrationAnalysis.reviewedNoTxFiles
    : migrationAnalysis.noTxFiles;

  const postDeploySet = new Set(migrationAnalysis.postDeployFiles);
  const preDeployTxFiles = effectiveTxFiles.filter((f) => !postDeploySet.has(f));
  const preDeployNoTxFiles = effectiveNoTxFiles.filter((f) => !postDeploySet.has(f));
  const savedPostTx = Array.isArray(savedPendingPostDeployCp?.payload_json?.tx_files)
    ? (savedPendingPostDeployCp!.payload_json!.tx_files as unknown[]).filter(
        (v): v is string => typeof v === "string" && v.length > 0
      )
    : null;
  const savedPostNoTx = Array.isArray(savedPendingPostDeployCp?.payload_json?.no_tx_files)
    ? (savedPendingPostDeployCp!.payload_json!.no_tx_files as unknown[]).filter(
        (v): v is string => typeof v === "string" && v.length > 0
      )
    : null;
  const postDeployTxFiles =
    savedPostTx ?? effectiveTxFiles.filter((f) => postDeploySet.has(f));
  const postDeployNoTxFiles =
    savedPostNoTx ?? effectiveNoTxFiles.filter((f) => postDeploySet.has(f));
  const hasPostDeployMigrations =
    postDeployTxFiles.length > 0 || postDeployNoTxFiles.length > 0;
  const hasPreDeployMigrations =
    preDeployTxFiles.length > 0 || preDeployNoTxFiles.length > 0;

  if (
    migrationAnalysis.requiresExpandApproval ||
    canApplyReviewedDataMigration ||
    hasPostDeployMigrations
  ) {
    if (!input.ownerApprovedExpandMigrations && !canApplyReviewedDataMigration && !savedPendingPostDeployCp) {
      await input.apiClient.appendEvent({
        run_id: input.run.id,
        project_id: input.project.id,
        event_type: "ship.expand_migration.awaiting_owner",
        level: "info",
        message: `Safe expand SQL migrations detected: ${migrationAnalysis.files.join(", ")}`,
        payload_json: { files: migrationAnalysis.files }
      });
      if (input.run.status !== "AWAITING_OWNER_MIGRATION") {
        await input.beforeLeaseRelease?.();
        await input.apiClient.transition({
          run_id: input.run.id,
          to_status: "AWAITING_OWNER_MIGRATION",
          has_contract_migration: false,
          checkpoint: {
            step_key: "expand_migrations",
            commit_sha: input.run.head_commit_sha,
            payload_json: { files: migrationAnalysis.files }
          }
        });
      }
      return {
        outcome: "awaiting_owner_migration",
        status: "AWAITING_OWNER_MIGRATION",
        migrationFiles: migrationAnalysis.files
      };
    }

    const migrateCmd = input.projectConfig.trusted_scripts?.migrate_cmd;
    if (!migrateCmd) {
      await input.beforeLeaseRelease?.();
      await input.apiClient.transition({
        run_id: input.run.id,
        to_status: "DEPLOY_UNKNOWN",
        reason: "MIGRATE_CMD_NOT_CONFIGURED"
      });
      return {
        outcome: "deploy_unknown",
        status: "DEPLOY_UNKNOWN",
        deployStarted: false,
        reason: "MIGRATE_CMD_NOT_CONFIGURED"
      };
    }

    if (hasPreDeployMigrations) {
      const alreadyAppliedForHead = alreadyAppliedForHeadCp;
      if (alreadyAppliedForHead) {
        migrationsApplied = true;
      } else {
        const migRes = await adapter.runMigrate({
          scriptPath: migrateCmd,
          expectedSha256: input.projectConfig.trusted_scripts?.migrate_cmd_sha256,
          worktreePath: input.worktreePath,
          headCommitSha,
          migrationFiles: preDeployTxFiles,
          noTxMigrationFiles: preDeployNoTxFiles,
          runId: input.run.id,
          projectSlug: input.project.slug,
          timeoutMs: input.timeoutMs,
          signal: input.signal,
          onSpawn: input.onSpawn
        });

        if (!migRes.ok) {
          const safeReason = redactor.redactString(migRes.reason);
          const migDetails = [
            migRes.stderr ? `stderr:\n${migRes.stderr.slice(-3000)}` : "",
            migRes.stdout ? `stdout:\n${migRes.stdout.slice(-2000)}` : ""
          ]
            .filter(Boolean)
            .join("\n\n");

          if (!migRes.deployStarted && isTransientShipFailureReason(`${migRes.reason} ${migDetails}`)) {
            const retryMig = await scheduleTransientShipRetry({
              apiClient: input.apiClient,
              project: input.project,
              run: input.run,
              projectConfig: input.projectConfig,
              headCommitSha,
              reason: `migrate_transient:${safeReason}`,
              checkpoints: input.checkpoints,
              redactor,
              beforeLeaseRelease: input.beforeLeaseRelease
            });
            if (retryMig.scheduled) {
              return {
                outcome: "ship_lock_busy",
                status: "SHIP_LOCK_BUSY",
                reason: retryMig.safeReason,
                autoRetrying: true
              };
            }
          }

          // Pure transactional (--single-transaction) expand migration rolled back cleanly without partial DDL
          if (!migRes.deployStarted && preDeployNoTxFiles.length === 0) {
            const healMig = await enqueueShipAutoHealRevision({
              apiClient: input.apiClient,
              project: input.project,
              pkg: input.pkg,
              run: input.run,
              projectConfig: input.projectConfig,
              headCommitSha,
              stage: "tx_migration_rolled_back",
              summary: `Transactional expand SQL migration failed and rolled back cleanly: ${safeReason}`,
              details: [
                `Files: ${preDeployTxFiles.join(", ")}`,
                migDetails
              ]
                .filter(Boolean)
                .join("\n\n"),
              checkpoints: input.checkpoints,
              redactor,
              beforeLeaseRelease: input.beforeLeaseRelease
            });
            if (healMig.queued) {
              return {
                outcome: "auto_heal_revision_queued",
                status: "REVISION_QUEUED",
                round: healMig.round,
                reason: healMig.safeSummary
              };
            }
          }

          await input.apiClient.appendEvent({
            run_id: input.run.id,
            project_id: input.project.id,
            event_type: "ship.migrate.failed",
            level: "error",
            message: safeReason
          });
          await input.beforeLeaseRelease?.();
          await input.apiClient.transition({
            run_id: input.run.id,
            to_status: "DEPLOY_UNKNOWN",
            reason: safeReason
          });
          return {
            outcome: "deploy_unknown",
            status: "DEPLOY_UNKNOWN",
            deployStarted: migRes.deployStarted,
            reason: safeReason
          };
        }
        migrationsApplied = true;
        await input.apiClient.transition({
          run_id: input.run.id,
          to_status: "SHIPPING",
          checkpoint: {
            step_key: "expand_migrations_applied",
            commit_sha: headCommitSha,
            payload_json: {
              files: [...preDeployTxFiles, ...preDeployNoTxFiles],
              tx_files: preDeployTxFiles,
              no_tx_files: preDeployNoTxFiles
            }
          }
        });
      }
    }

    if (hasPostDeployMigrations) {
      migrationsApplied = true;
      if (!savedPendingPostDeployCp && !alreadyAppliedPostDeployCp) {
        await input.apiClient.transition({
          run_id: input.run.id,
          to_status: "SHIPPING",
          checkpoint: {
            step_key: "pending_post_deploy_migrations",
            commit_sha: headCommitSha,
            payload_json: {
              files: [...postDeployTxFiles, ...postDeployNoTxFiles],
              tx_files: postDeployTxFiles,
              no_tx_files: postDeployNoTxFiles
            }
          }
        });
      }
    }
  }

  // 3. Run trusted ship_cmd via ShellProdAdapter
  const shipCmd = input.projectConfig.trusted_scripts?.ship_cmd;
  if (!shipCmd) {
    await input.beforeLeaseRelease?.();
    await input.apiClient.transition({
      run_id: input.run.id,
      to_status: "DEPLOY_UNKNOWN",
      reason: "SHIP_CMD_NOT_CONFIGURED"
    });
    return {
      outcome: "deploy_unknown",
      status: "DEPLOY_UNKNOWN",
      deployStarted: false,
      reason: "SHIP_CMD_NOT_CONFIGURED"
    };
  }

  const configuredShipTimeoutMs = input.projectConfig.trusted_scripts?.ship_timeout_sec
    ? input.projectConfig.trusted_scripts.ship_timeout_sec * 1000
    : undefined;
  const shipExtraEnv: Record<string, string> = {};
  if (input.apiBaseUrl) {
    shipExtraEnv.SHIPQUEUE_API_URL = input.apiBaseUrl;
  }
  if (input.drainingTimeoutMin !== undefined) {
    shipExtraEnv.SHIPQUEUE_DRAIN_TIMEOUT_MIN = String(input.drainingTimeoutMin);
  }
  if (alreadyLandedMergedSha) {
    shipExtraEnv.SHIPQUEUE_LANDED_MERGED_SHA = alreadyLandedMergedSha;
  }
  const shipRes = await adapter.runShip({
    scriptPath: shipCmd,
    expectedSha256: input.projectConfig.trusted_scripts?.ship_cmd_sha256,
    worktreePath: input.worktreePath,
    headCommitSha,
    baseTrunkSha: input.run.base_trunk_sha ?? latestBaseSha,
    baseRef: input.projectConfig.base_ref,
    runId: input.run.id,
    projectSlug: input.project.slug,
    migrationsApplied,
    extraEnv: Object.keys(shipExtraEnv).length > 0 ? shipExtraEnv : undefined,
    timeoutMs: input.timeoutMs ?? configuredShipTimeoutMs,
    signal: input.signal,
    onSpawn: input.onSpawn
  });

  if (shipRes.outcome === "busy") {
    const retryLock = await scheduleTransientShipRetry({
      apiClient: input.apiClient,
      project: input.project,
      run: input.run,
      projectConfig: input.projectConfig,
      headCommitSha,
      reason: shipRes.reason,
      isLockBusy: true,
      checkpoints: input.checkpoints,
      redactor,
      beforeLeaseRelease: input.beforeLeaseRelease
    });
    if (retryLock.scheduled) {
      return {
        outcome: "ship_lock_busy",
        status: "SHIP_LOCK_BUSY",
        reason: shipRes.reason,
        autoRetrying: true
      };
    }

    await input.apiClient.appendEvent({
      run_id: input.run.id,
      project_id: input.project.id,
      event_type: "ship.auto_heal.exhausted",
      level: "error",
      message: `Ship lock remained busy after ${retryLock.attemptsUsed}/${retryLock.maxAttempts} automatic retries: ${shipRes.reason}`
    });
    await input.beforeLeaseRelease?.();
    await input.apiClient.transition({
      run_id: input.run.id,
      to_status: "SHIP_LOCK_BUSY",
      reason: shipRes.reason
    });
    return {
      outcome: "ship_lock_busy",
      status: "SHIP_LOCK_BUSY",
      reason: shipRes.reason,
      autoRetrying: false
    };
  }

  if (shipRes.outcome === "migration_required") {
    await input.apiClient.appendEvent({
      run_id: input.run.id,
      project_id: input.project.id,
      event_type: "ship.migration_required",
      level: "warn",
      message: `ship_cmd signaled migration_required (exit 5): ${shipRes.reason}`
    });
    await input.beforeLeaseRelease?.();
    await input.apiClient.transition({
      run_id: input.run.id,
      to_status: "AWAITING_OWNER_MIGRATION",
      has_contract_migration: false,
      reason: shipRes.reason
    });
    return {
      outcome: "awaiting_owner_migration",
      status: "AWAITING_OWNER_MIGRATION",
      migrationFiles: migrationAnalysis.files
    };
  }

  if (shipRes.outcome === "preflight_blocked") {
    const safeReason = redactor.redactString(shipRes.reason);
    const preflightDetails = [
      shipRes.stderr ? `stderr:\n${shipRes.stderr.slice(-3000)}` : "",
      shipRes.stdout ? `stdout:\n${shipRes.stdout.slice(-2000)}` : ""
    ]
      .filter(Boolean)
      .join("\n\n");

    if (isTransientShipFailureReason(shipRes.reason)) {
      const retryTransient = await scheduleTransientShipRetry({
        apiClient: input.apiClient,
        project: input.project,
        run: input.run,
        projectConfig: input.projectConfig,
        headCommitSha,
        reason: safeReason,
        checkpoints: input.checkpoints,
        redactor,
        beforeLeaseRelease: input.beforeLeaseRelease
      });
      if (retryTransient.scheduled) {
        return {
          outcome: "ship_lock_busy",
          status: "SHIP_LOCK_BUSY",
          reason: retryTransient.safeReason,
          autoRetrying: true
        };
      }

      await input.apiClient.appendEvent({
        run_id: input.run.id,
        project_id: input.project.id,
        event_type: "ship.auto_heal.exhausted",
        level: "error",
        message: `Transient ship preflight failure persisted after ${retryTransient.attemptsUsed}/${retryTransient.maxAttempts} automatic retries: ${safeReason}`
      });
      await input.beforeLeaseRelease?.();
      await input.apiClient.transition({
        run_id: input.run.id,
        to_status: "BLOCKED",
        reason: safeReason
      });
      return {
        outcome: "preflight_blocked",
        status: "BLOCKED",
        reason: safeReason
      };
    }

    if (isInfraOnlyShipFailureReason(shipRes.reason)) {
      await input.apiClient.appendEvent({
        run_id: input.run.id,
        project_id: input.project.id,
        event_type: "ship.preflight_blocked",
        level: "error",
        message: `Ship preflight blocked by infrastructure/environment invariant (not eligible for AI code revision): ${safeReason}`
      });
      await input.beforeLeaseRelease?.();
      await input.apiClient.transition({
        run_id: input.run.id,
        to_status: "BLOCKED",
        reason: safeReason
      });
      return {
        outcome: "preflight_blocked",
        status: "BLOCKED",
        reason: safeReason
      };
    }

    const healPreflight = await enqueueShipAutoHealRevision({
      apiClient: input.apiClient,
      project: input.project,
      pkg: input.pkg,
      run: input.run,
      projectConfig: input.projectConfig,
      headCommitSha,
      stage: "ship_preflight",
      summary: `Ship preflight failed before touching prod: ${safeReason}`,
      details: preflightDetails,
      checkpoints: input.checkpoints,
      redactor,
      beforeLeaseRelease: input.beforeLeaseRelease
    });
    if (healPreflight.queued) {
      return {
        outcome: "auto_heal_revision_queued",
        status: "REVISION_QUEUED",
        round: healPreflight.round,
        reason: healPreflight.safeSummary
      };
    }

    await input.apiClient.appendEvent({
      run_id: input.run.id,
      project_id: input.project.id,
      event_type:
        healPreflight.autoHealEnabled || isTransientShipFailureReason(shipRes.reason)
          ? "ship.auto_heal.exhausted"
          : "ship.preflight_blocked",
      level: "error",
      message: `Ship preflight stopped before touching prod (auto-heal exhausted): ${safeReason}`
    });
    await input.beforeLeaseRelease?.();
    await input.apiClient.transition({
      run_id: input.run.id,
      to_status: "BLOCKED",
      reason: safeReason
    });
    return {
      outcome: "preflight_blocked",
      status: "BLOCKED",
      reason: safeReason
    };
  }

  if (shipRes.outcome === "unknown") {
    const safeReason = redactor.redactString(shipRes.reason);
    const effectiveLandedSha =
      shipRes.mergedSha || (shipRes.trunkLanded ? latestBaseSha : null) || alreadyLandedMergedSha;
    const isPostLandBeforeDeploy = Boolean(
      (shipRes.trunkLanded || alreadyLandedMergedSha) && !shipRes.deployStarted
    );

    // Branch was already merged into trunk, and build/upload failed or timed out BEFORE touching live prod containers:
    // never run rollback_cmd and never queue an AI code revision (which would rebase onto trunk with an empty diff).
    if (isPostLandBeforeDeploy) {
      const retryPostLand = await scheduleTransientShipRetry({
        apiClient: input.apiClient,
        project: input.project,
        run: input.run,
        projectConfig: input.projectConfig,
        headCommitSha,
        reason: `post_land_deploy_retry:${safeReason}`,
        landedMergedSha: effectiveLandedSha,
        checkpoints: input.checkpoints,
        redactor,
        beforeLeaseRelease: input.beforeLeaseRelease
      });
      if (retryPostLand.scheduled) {
        return {
          outcome: "ship_lock_busy",
          status: "SHIP_LOCK_BUSY",
          reason: retryPostLand.safeReason,
          autoRetrying: true
        };
      }

      await input.apiClient.appendEvent({
        run_id: input.run.id,
        project_id: input.project.id,
        event_type: "ship.auto_heal.exhausted",
        level: "error",
        message: `Post-land image build/delivery failed after ${retryPostLand.attemptsUsed}/${retryPostLand.maxAttempts} retries (prod containers untouched): ${safeReason}`,
        payload_json: {
          landed_merged_sha: effectiveLandedSha ?? null
        }
      });
      await input.beforeLeaseRelease?.();
      await input.apiClient.transition({
        run_id: input.run.id,
        to_status: "BLOCKED",
        reason: `POST_LAND_DEPLOY_FAILED:${safeReason}`,
        ...(effectiveLandedSha
          ? {
              checkpoint: {
                step_key: "ship_trunk_landed",
                commit_sha: headCommitSha,
                payload_json: { merged_sha: effectiveLandedSha }
              }
            }
          : {})
      });
      return {
        outcome: "preflight_blocked",
        status: "BLOCKED",
        reason: safeReason
      };
    }

    const shipUnknownDetails = [
      shipRes.stderr ? `stderr:\n${shipRes.stderr.slice(-3000)}` : "",
      shipRes.stdout ? `stdout:\n${shipRes.stdout.slice(-2000)}` : ""
    ]
      .filter(Boolean)
      .join("\n\n");

    // Automatic image rollback + AI self-heal when post-deploy verification failed after DEPLOY_START=1
    const rollbackCmd = input.projectConfig.trusted_scripts?.rollback_cmd;
    if (
      shipRes.deployStarted &&
      rollbackCmd &&
      shipRes.rollbackTargetSha &&
      !(migrationAnalysis.hasContractMigration || input.run.has_contract_migration)
    ) {
      const minSha = shipRes.minCompatibleRollbackSha ?? shipRes.rollbackTargetSha;
      const canAutoRollback = await isRollbackCompatible(
        input.projectConfig.repo_path,
        minSha,
        shipRes.rollbackTargetSha,
        false
      );

      if (canAutoRollback) {
        const rbRes = await adapter.runRollback({
          scriptPath: rollbackCmd,
          expectedSha256: input.projectConfig.trusted_scripts?.rollback_cmd_sha256,
          worktreePath: input.worktreePath,
          rollbackTargetSha: shipRes.rollbackTargetSha,
          failedCommitSha: headCommitSha,
          runId: input.run.id,
          projectSlug: input.project.slug,
          timeoutMs: input.timeoutMs,
          signal: input.signal,
          onSpawn: input.onSpawn
        });

        await input.apiClient
          .appendEvent({
            run_id: input.run.id,
            project_id: input.project.id,
            event_type: "ship.auto_rollback.executed",
            level: rbRes.ok ? "warn" : "error",
            message: rbRes.ok
              ? `Automatic rollback restored prod to ${shipRes.rollbackTargetSha.slice(0, 12)} after deploy check failure (${safeReason})`
              : `Automatic rollback to ${shipRes.rollbackTargetSha.slice(0, 12)} failed: ${redactor.redactString(rbRes.reason)}`,
            payload_json: {
              ok: rbRes.ok,
              rollback_target_sha: shipRes.rollbackTargetSha,
              failed_commit_sha: headCommitSha,
              deploy_failure_reason: safeReason
            }
          })
          .catch(() => undefined);

        if (rbRes.ok) {
          const canCodeHealAfterRollback =
            !shipRes.timedOut &&
            !effectiveLandedSha &&
            !isTransientShipFailureReason(shipRes.reason) &&
            !isInfraOnlyShipFailureReason(shipRes.reason);

          if (canCodeHealAfterRollback) {
            const healAfterRb = await enqueueShipAutoHealRevision({
              apiClient: input.apiClient,
              project: input.project,
              pkg: input.pkg,
              run: input.run,
              projectConfig: input.projectConfig,
              headCommitSha,
              stage: "post_deploy_smoke_rolled_back",
              summary: `Post-deploy prod verification failed (${safeReason}); prod automatically rolled back to ${shipRes.rollbackTargetSha.slice(0, 12)}`,
              details: shipUnknownDetails,
              checkpoints: input.checkpoints,
              redactor,
              beforeLeaseRelease: input.beforeLeaseRelease
            });
            if (healAfterRb.queued) {
              return {
                outcome: "auto_heal_revision_queued",
                status: "REVISION_QUEUED",
                round: healAfterRb.round,
                reason: healAfterRb.safeSummary
              };
            }
          }

          await input.beforeLeaseRelease?.();
          await input.apiClient.transition({
            run_id: input.run.id,
            to_status: "BLOCKED",
            rollback_target_sha: shipRes.rollbackTargetSha,
            min_compatible_rollback_sha: shipRes.minCompatibleRollbackSha ?? null,
            reason: `AUTO_ROLLED_BACK_TO_${shipRes.rollbackTargetSha.slice(0, 12)}:${safeReason}`,
            ...(effectiveLandedSha
              ? {
                  checkpoint: {
                    step_key: "ship_trunk_landed",
                    commit_sha: headCommitSha,
                    payload_json: { merged_sha: effectiveLandedSha }
                  }
                }
              : {})
          });
          return {
            outcome: "preflight_blocked",
            status: "BLOCKED",
            reason: safeReason
          };
        }
      }
    }

    await input.apiClient.appendEvent({
      run_id: input.run.id,
      project_id: input.project.id,
      event_type: "ship.deploy_unknown",
      level: "error",
      message: `Production deploy outcome unknown (never auto-retried): ${safeReason}`,
      payload_json: {
        deploy_started: shipRes.deployStarted,
        rollback_target_sha: shipRes.rollbackTargetSha ?? null,
        min_compatible_rollback_sha: shipRes.minCompatibleRollbackSha ?? null
      }
    });
    await input.beforeLeaseRelease?.();
    await input.apiClient.transition({
      run_id: input.run.id,
      to_status: "DEPLOY_UNKNOWN",
      rollback_target_sha: shipRes.rollbackTargetSha ?? null,
      min_compatible_rollback_sha: shipRes.minCompatibleRollbackSha ?? null,
      reason: safeReason
    });
    return {
      outcome: "deploy_unknown",
      status: "DEPLOY_UNKNOWN",
      deployStarted: shipRes.deployStarted,
      rollbackTargetSha: shipRes.rollbackTargetSha,
      minCompatibleRollbackSha: shipRes.minCompatibleRollbackSha,
      reason: safeReason
    };
  }

  // 3.5. Apply post-deploy migrations AFTER ship_cmd succeeds and BEFORE completeShip
  if (hasPostDeployMigrations && !alreadyAppliedPostDeployCp) {
    const migrateCmd = input.projectConfig.trusted_scripts?.migrate_cmd;
    if (!migrateCmd) {
      await input.beforeLeaseRelease?.();
      await input.apiClient.transition({
        run_id: input.run.id,
        to_status: "DEPLOY_UNKNOWN",
        rollback_target_sha: shipRes.rollbackTargetSha ?? null,
        min_compatible_rollback_sha: shipRes.minCompatibleRollbackSha ?? null,
        reason: "MIGRATE_CMD_NOT_CONFIGURED"
      });
      return {
        outcome: "deploy_unknown",
        status: "DEPLOY_UNKNOWN",
        deployStarted: true,
        rollbackTargetSha: shipRes.rollbackTargetSha,
        minCompatibleRollbackSha: shipRes.minCompatibleRollbackSha,
        reason: "MIGRATE_CMD_NOT_CONFIGURED"
      };
    }

    const postMigRes = await adapter.runMigrate({
      scriptPath: migrateCmd,
      expectedSha256: input.projectConfig.trusted_scripts?.migrate_cmd_sha256,
      worktreePath: input.worktreePath,
      headCommitSha,
      migrationFiles: postDeployTxFiles,
      noTxMigrationFiles: postDeployNoTxFiles,
      runId: input.run.id,
      projectSlug: input.project.slug,
      timeoutMs: input.timeoutMs,
      signal: input.signal,
      onSpawn: input.onSpawn
    });

    if (!postMigRes.ok) {
      const safeReason = redactor.redactString(postMigRes.reason);
      const migDetails = [
        postMigRes.stderr ? `stderr:\n${postMigRes.stderr.slice(-3000)}` : "",
        postMigRes.stdout ? `stdout:\n${postMigRes.stdout.slice(-2000)}` : ""
      ]
        .filter(Boolean)
        .join("\n\n");

      if (!postMigRes.deployStarted && isTransientShipFailureReason(`${postMigRes.reason} ${migDetails}`)) {
        const effectiveLandedSha =
          shipRes.mergedSha || (shipRes.trunkLanded ? latestBaseSha : null) || alreadyLandedMergedSha;
        const retryPostMig = await scheduleTransientShipRetry({
          apiClient: input.apiClient,
          project: input.project,
          run: input.run,
          projectConfig: input.projectConfig,
          headCommitSha,
          reason: `post_deploy_migrate_transient:${safeReason}`,
          landedMergedSha: effectiveLandedSha,
          checkpoints: input.checkpoints,
          redactor,
          beforeLeaseRelease: input.beforeLeaseRelease
        });
        if (retryPostMig.scheduled) {
          return {
            outcome: "ship_lock_busy",
            status: "SHIP_LOCK_BUSY",
            reason: retryPostMig.safeReason,
            autoRetrying: true
          };
        }
      }

      await input.apiClient.appendEvent({
        run_id: input.run.id,
        project_id: input.project.id,
        event_type: "ship.post_deploy_migrate.failed",
        level: "error",
        message: safeReason,
        payload_json: {
          files: [...postDeployTxFiles, ...postDeployNoTxFiles]
        }
      });
      await input.beforeLeaseRelease?.();
      await input.apiClient.transition({
        run_id: input.run.id,
        to_status: "DEPLOY_UNKNOWN",
        rollback_target_sha: shipRes.rollbackTargetSha ?? null,
        min_compatible_rollback_sha: shipRes.minCompatibleRollbackSha ?? null,
        reason: `POST_DEPLOY_MIGRATE_FAILED:${safeReason}`
      });
      return {
        outcome: "deploy_unknown",
        status: "DEPLOY_UNKNOWN",
        deployStarted: true,
        rollbackTargetSha: shipRes.rollbackTargetSha,
        minCompatibleRollbackSha: shipRes.minCompatibleRollbackSha,
        reason: safeReason
      };
    }

    await input.apiClient.transition({
      run_id: input.run.id,
      to_status: "SHIPPING",
      checkpoint: {
        step_key: "post_deploy_migrations_applied",
        commit_sha: headCommitSha,
        payload_json: {
          files: [...postDeployTxFiles, ...postDeployNoTxFiles],
          tx_files: postDeployTxFiles,
          no_tx_files: postDeployNoTxFiles
        }
      }
    });
  }

  // 4. Stop heartbeat before atomic SHIPPED commit (which sets runner_id = NULL)
  await input.beforeLeaseRelease?.();
  await input.apiClient.completeShip({
    run_id: input.run.id,
    project_id: input.project.id,
    package_id: input.pkg.id,
    rollback_target_sha: shipRes.rollbackTargetSha ?? null,
    min_compatible_rollback_sha: shipRes.minCompatibleRollbackSha ?? null,
    ...(shipRes.pendingSelfUpdate
      ? {
          pending_self_update: {
            ...shipRes.pendingSelfUpdate,
            prev_boot_id: input.runnerBootId ?? null
          }
        }
      : {})
  });

  // 5. Independent recoverable post_ship_cmd: crash or failure NEVER rolls back SHIPPED or re-locks staging
  let postShipWarning: string | undefined;
  try {
    if (input.beforePostShipHook) {
      await input.beforePostShipHook();
    }
    const postShipCmd = input.projectConfig.trusted_scripts?.post_ship_cmd;
    if (postShipCmd) {
      const postShipExtraEnv: Record<string, string> = {};
      if (input.apiBaseUrl) {
        postShipExtraEnv.SHIPQUEUE_API_URL = input.apiBaseUrl;
      }
      if (input.drainingTimeoutMin !== undefined) {
        postShipExtraEnv.SHIPQUEUE_DRAIN_TIMEOUT_MIN = String(input.drainingTimeoutMin);
      }
      if (shipRes.pendingSelfUpdate) {
        postShipExtraEnv.PENDING_SELF_UPDATE_SHA = shipRes.pendingSelfUpdate.new_sha;
        postShipExtraEnv.PENDING_SELF_UPDATE_PREV_SHA = shipRes.pendingSelfUpdate.prev_sha;
        postShipExtraEnv.PENDING_SELF_UPDATE_DIR = shipRes.pendingSelfUpdate.release_dir;
      }
      if (input.runnerBootId) {
        postShipExtraEnv.SHIPQUEUE_PREV_BOOT_ID = input.runnerBootId;
      }
      const postRes = await adapter.runPostShip({
        scriptPath: postShipCmd,
        expectedSha256: input.projectConfig.trusted_scripts?.post_ship_cmd_sha256,
        worktreePath: input.worktreePath,
        headCommitSha,
        runId: input.run.id,
        projectSlug: input.project.slug,
        rollbackTargetSha: shipRes.rollbackTargetSha ?? null,
        extraEnv: postShipExtraEnv,
        timeoutMs: input.timeoutMs,
        signal: input.postShipSignal
      });
      if (!postRes.ok) {
        postShipWarning = redactor.redactString(postRes.warning);
      }
    }
  } catch (err) {
    postShipWarning = redactor.redactString(
      `post_ship_cmd interrupted after SHIPPED commit: ${err instanceof Error ? err.message : String(err)}`
    );
  }

  if (postShipWarning) {
    await input.apiClient
      .appendEvent({
        run_id: input.run.id,
        project_id: input.project.id,
        event_type: "ship.post_ship.warning",
        level: "warn",
        message: postShipWarning
      })
      .catch(() => undefined);
  }

  return {
    outcome: "shipped",
    status: "SHIPPED",
    rollbackTargetSha: shipRes.rollbackTargetSha,
    minCompatibleRollbackSha: shipRes.minCompatibleRollbackSha,
    postShipWarning
  };
}
