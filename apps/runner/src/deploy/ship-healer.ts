import {
  isSelfImprovePackage,
  type PublicPackageDto,
  type PublicProjectDto,
  type PublicRunDto
} from "@shipqueue/contracts";
import type { ProjectConfig } from "../config.js";
import type { RunnerApiClient } from "../engine/api-client.js";
import { SecretRedactor } from "../security/redactor.js";

export const SHIP_AUTO_RETRY_STEP_KEY = "ship_auto_retry";
export const SHIP_AUTO_HEAL_STEP_KEY = "ship_auto_heal";

export const DEFAULT_MAX_SHIP_HEAL_ROUNDS = 2;
export const DEFAULT_MAX_SHIP_TRANSIENT_RETRIES = 5;
export const DEFAULT_MAX_SHIP_LOCK_RETRIES = 10;
export const DEFAULT_SHIP_RETRY_BACKOFF_SEC = 30;

export interface RunCheckpointItem {
  step_key: string;
  commit_sha: string | null;
  payload_json: Record<string, unknown> | null;
}

const TRANSIENT_SHIP_REASON_PATTERNS: readonly RegExp[] = [
  /^ship_lock_busy$/i,
  /^git_push_failed/i,
  /^gh_pr_create_failed/i,
  /^pr_number_missing/i,
  /^handoff_status_failed(?:_rc_3\b|$)/i,
  /^handoff_land_failed(?:_rc_3\b|$)/i,
  /worktree_setup/i,
  /\b(?:ECONNRESET|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN)\b/i,
  /\bfetch failed\b/i,
  /\bConnection timed out\b/i,
  /\bssh:\s*connect to host\b/i
];

const INFRA_ONLY_SHIP_REASON_PATTERNS: readonly RegExp[] = [
  /^handoff_status_failed/i,
  /^missing_smoke_secrets$/i,
  /^missing_handoff_script$/i,
  /^invalid_worktree$/i,
  /^detached_or_main_branch$/i,
  /^git_fetch_origin_main_failed$/i
];

const DETERMINISTIC_CODE_OR_CHECK_REASON_PATTERNS: readonly RegExp[] = [
  /^handoff_check_failed/i,
  /^handoff_preflight_failed/i,
  /^verdict_/i,
  /^STAGE_CMD_FAILED/i,
  /^STAGE_VERIFIED_SHA_MISMATCH/i,
  /CONTRACT_MIGRATION/i
];

export function isTransientShipFailureReason(reason: string): boolean {
  const trimmed = reason.trim();
  if (!trimmed) return false;
  if (DETERMINISTIC_CODE_OR_CHECK_REASON_PATTERNS.some((re) => re.test(trimmed))) {
    return false;
  }
  return TRANSIENT_SHIP_REASON_PATTERNS.some((re) => re.test(trimmed));
}

export function isInfraOnlyShipFailureReason(reason: string): boolean {
  const trimmed = reason.trim();
  if (!trimmed) return false;
  if (isTransientShipFailureReason(trimmed)) {
    return false;
  }
  return INFRA_ONLY_SHIP_REASON_PATTERNS.some((re) => re.test(trimmed));
}

export function getTransientRetryAttemptForCommit(
  checkpoints: readonly RunCheckpointItem[] | undefined,
  headCommitSha: string | null | undefined
): number {
  if (!checkpoints || checkpoints.length === 0) return 0;
  const cp = checkpoints.find((c) => c.step_key === SHIP_AUTO_RETRY_STEP_KEY);
  if (!cp) return 0;
  if (headCommitSha && cp.commit_sha && cp.commit_sha !== headCommitSha) {
    return 0;
  }
  const raw = Number(cp.payload_json?.attempt ?? 0);
  return Number.isFinite(raw) && raw > 0 ? raw : 0;
}

export function getLandedMergedShaForCommit(
  checkpoints: readonly RunCheckpointItem[] | undefined,
  headCommitSha: string | null | undefined
): string | null {
  if (!checkpoints || checkpoints.length === 0) return null;
  for (const cp of checkpoints) {
    if (cp.step_key !== SHIP_AUTO_RETRY_STEP_KEY && cp.step_key !== "ship_trunk_landed") {
      continue;
    }
    if (headCommitSha && cp.commit_sha && cp.commit_sha !== headCommitSha) {
      continue;
    }
    const sha =
      typeof cp.payload_json?.landed_merged_sha === "string"
        ? cp.payload_json.landed_merged_sha.trim()
        : typeof cp.payload_json?.merged_sha === "string"
          ? cp.payload_json.merged_sha.trim()
          : "";
    if (/^[0-9a-f]{7,40}$/i.test(sha)) {
      return sha;
    }
  }
  return null;
}

export function getTotalShipHealRounds(
  checkpoints: readonly RunCheckpointItem[] | undefined
): number {
  if (!checkpoints || checkpoints.length === 0) return 0;
  const cp = checkpoints.find((c) => c.step_key === SHIP_AUTO_HEAL_STEP_KEY);
  if (!cp) return 0;
  const raw = Number(cp.payload_json?.round ?? 0);
  return Number.isFinite(raw) && raw > 0 ? raw : 0;
}

export async function scheduleTransientShipRetry(params: {
  apiClient: RunnerApiClient;
  project: PublicProjectDto;
  run: PublicRunDto;
  projectConfig: ProjectConfig;
  headCommitSha: string | null;
  reason: string;
  isLockBusy?: boolean;
  landedMergedSha?: string | null;
  checkpoints?: readonly RunCheckpointItem[];
  redactor?: SecretRedactor;
  beforeLeaseRelease?: () => Promise<void>;
}): Promise<
  | {
      scheduled: true;
      attempt: number;
      maxAttempts: number;
      retryAfterAt: string;
      safeReason: string;
    }
  | {
      scheduled: false;
      attemptsUsed: number;
      maxAttempts: number;
      safeReason: string;
    }
> {
  const redactor = params.redactor ?? new SecretRedactor();
  const safeReason = redactor.redactString(params.reason);
  const maxAttempts = params.isLockBusy
    ? (params.projectConfig.max_ship_transient_retries ?? DEFAULT_MAX_SHIP_LOCK_RETRIES)
    : (params.projectConfig.max_ship_transient_retries ?? DEFAULT_MAX_SHIP_TRANSIENT_RETRIES);

  const prevAttempt = getTransientRetryAttemptForCommit(params.checkpoints, params.headCommitSha);
  if (maxAttempts <= 0 || prevAttempt >= maxAttempts) {
    return {
      scheduled: false,
      attemptsUsed: prevAttempt,
      maxAttempts,
      safeReason
    };
  }

  const nextAttempt = prevAttempt + 1;
  const backoffSec = params.projectConfig.ship_retry_backoff_sec ?? DEFAULT_SHIP_RETRY_BACKOFF_SEC;
  const retryAfterAt = new Date(Date.now() + backoffSec * 1000).toISOString();
  const preservedLandedSha =
    params.landedMergedSha?.trim() ||
    getLandedMergedShaForCommit(params.checkpoints, params.headCommitSha);

  await params.apiClient.appendEvent({
    run_id: params.run.id,
    project_id: params.project.id,
    event_type: "ship.auto_retry.scheduled",
    level: "warn",
    message: `Transient ship obstacle (${safeReason}); scheduled automatic retry ${nextAttempt}/${maxAttempts} in ${backoffSec}s`,
    payload_json: {
      attempt: nextAttempt,
      max_attempts: maxAttempts,
      backoff_sec: backoffSec,
      retry_after_at: retryAfterAt,
      reason: safeReason,
      head_commit_sha: params.headCommitSha,
      ...(preservedLandedSha ? { landed_merged_sha: preservedLandedSha } : {})
    }
  });

  await params.beforeLeaseRelease?.();
  await params.apiClient.transition({
    run_id: params.run.id,
    to_status: "SHIP_LOCK_BUSY",
    reason: safeReason,
    checkpoint: {
      step_key: SHIP_AUTO_RETRY_STEP_KEY,
      commit_sha: params.headCommitSha,
      payload_json: {
        attempt: nextAttempt,
        max_attempts: maxAttempts,
        retry_after_at: retryAfterAt,
        reason: safeReason,
        ...(preservedLandedSha ? { landed_merged_sha: preservedLandedSha } : {})
      }
    }
  });

  return {
    scheduled: true,
    attempt: nextAttempt,
    maxAttempts,
    retryAfterAt,
    safeReason
  };
}

export async function enqueueShipAutoHealRevision(params: {
  apiClient: RunnerApiClient;
  project: PublicProjectDto;
  pkg: PublicPackageDto;
  run: PublicRunDto;
  projectConfig: ProjectConfig;
  headCommitSha: string | null;
  stage:
    | "staging"
    | "ship_preflight"
    | "ddl_allowlist"
    | "tx_migration_rolled_back"
    | "post_deploy_smoke_rolled_back";
  summary: string;
  details: string;
  checkpoints?: readonly RunCheckpointItem[];
  redactor?: SecretRedactor;
  beforeLeaseRelease?: () => Promise<void>;
}): Promise<
  | {
      queued: true;
      round: number;
      maxRounds: number;
      safeSummary: string;
    }
  | {
      queued: false;
      roundsUsed: number;
      maxRounds: number;
      autoHealEnabled: boolean;
      safeSummary: string;
    }
> {
  const redactor = params.redactor ?? new SecretRedactor();
  const safeSummary = redactor.redactString(params.summary).slice(0, 800);
  const safeDetails = redactor.redactString(params.details).slice(0, 6000);

  const autoHealEnabled =
    (params.projectConfig.auto_heal_ship_failures ?? true) &&
    !isSelfImprovePackage(params.project.slug, params.pkg.key) &&
    typeof params.apiClient.putRevisionDraft === "function";

  const maxRounds = params.projectConfig.max_ship_heal_rounds ?? DEFAULT_MAX_SHIP_HEAL_ROUNDS;
  const prevRound = getTotalShipHealRounds(params.checkpoints);

  if (!autoHealEnabled || maxRounds <= 0 || prevRound >= maxRounds) {
    return {
      queued: false,
      roundsUsed: prevRound,
      maxRounds,
      autoHealEnabled,
      safeSummary
    };
  }

  const nextRound = prevRound + 1;
  const protectedNotice =
    params.projectConfig.protected_paths.length > 0
      ? `CRITICAL GUARDRAIL: Do NOT create, modify, or delete any file matching protected_paths (${params.projectConfig.protected_paths.join(", ")}). Any edit to protected_paths will be automatically reverted and rejected.`
      : "";
  const revisionText = [
    `[AUTONOMOUS DEPLOY SELF-HEAL ROUND ${nextRound}/${maxRounds} - stage=${params.stage}]`,
    `Package: ${params.pkg.key} (${params.pkg.title})`,
    `Failure summary: ${safeSummary}`,
    safeDetails ? `Diagnostic details:\n${safeDetails}` : "",
    protectedNotice,
    "Instructions: Fix the root cause of this deployment/verification failure cleanly in the repository without weakening any tests, lint rules, or security guards. If a SQL migration triggered the additive DDL allowlist, rewrite it strictly as an additive expand-only PostgreSQL 16 migration (avoiding non-concurrent CREATE INDEX or UPDATE on existing tables, or moving CREATE INDEX CONCURRENTLY to its own migration file)."
  ]
    .filter(Boolean)
    .join("\n\n");

  await params.apiClient.putRevisionDraft!({
    run_id: params.run.id,
    chat_id: "shipqueue:auto-healer",
    append: false,
    items: [
      {
        type: "text",
        text: revisionText
      }
    ]
  });

  await params.apiClient.appendEvent({
    run_id: params.run.id,
    project_id: params.project.id,
    event_type: "ship.auto_heal.revision_queued",
    level: "warn",
    message: `Autonomous self-heal (${params.stage}, round ${nextRound}/${maxRounds}): queued AI revision for "${safeSummary}"`,
    payload_json: {
      stage: params.stage,
      round: nextRound,
      max_rounds: maxRounds,
      head_commit_sha: params.headCommitSha,
      summary: safeSummary
    }
  });

  await params.beforeLeaseRelease?.();
  await params.apiClient.transition({
    run_id: params.run.id,
    to_status: "REVISION_QUEUED",
    has_contract_migration: false,
    reason: `SHIP_AUTO_HEAL:${params.stage}:${safeSummary.slice(0, 200)}`,
    checkpoint: {
      step_key: SHIP_AUTO_HEAL_STEP_KEY,
      commit_sha: params.headCommitSha,
      payload_json: {
        round: nextRound,
        max_rounds: maxRounds,
        stage: params.stage,
        summary: safeSummary,
        at: new Date().toISOString()
      }
    }
  });

  return {
    queued: true,
    round: nextRound,
    maxRounds,
    safeSummary
  };
}
