import type { PackageRunStatus } from "./state-machine.js";
import type { PremergeVerdict } from "./premerge-schema.js";
import type { PortalAccessMode, ProjectQueueMode } from "./portal-schema.js";
import { defaultSecretRedactor } from "./secret-redactor.js";

function toIsoString(value: unknown): string {
  if (value instanceof Date) {
    return value.toISOString();
  }
  if (typeof value === "string") {
    return value;
  }
  throw new TypeError("Expected Date or ISO string");
}

function toNullableIsoString(value: unknown): string | null {
  if (value === null || value === undefined) {
    return null;
  }
  return toIsoString(value);
}

function toNumber(value: unknown): number {
  if (typeof value === "number") return value;
  if (typeof value === "bigint") return Number(value);
  if (typeof value === "string" && value.trim() !== "") return Number(value);
  throw new TypeError("Expected numeric value");
}

function pickField(record: Record<string, unknown>, snake: string, camel: string): unknown {
  if (snake in record) return record[snake];
  if (camel in record) return record[camel];
  return undefined;
}

export interface PublicProjectDto {
  id: string;
  slug: string;
  name: string;
  stage_url_template: string | null;
  active_staging_run_id: string | null;
  last_event_seq: number;
  queue_mode?: ProjectQueueMode;
  portal_access_mode?: PortalAccessMode;
  portal_auto_publish_cards?: boolean;
  portal_tagline?: string | null;
  created_at: string;
}

export interface PublicPackageDto {
  id: string;
  project_id: string;
  key: string;
  title: string;
  outcome_summary?: string | null;
  plan_path: string;
  audit_path: string | null;
  inline_plan_md?: string | null;
  draft_public_title?: string | null;
  draft_public_summary?: string | null;
  published_public_title?: string | null;
  published_public_summary?: string | null;
  published_at?: string | null;
  shipped_at?: string | null;
  status: PackageRunStatus;
  priority_score: number;
  destructive_gate: boolean;
  created_at: string;
  updated_at: string;
}

export type SystemIncidentCategory =
  | "adapter_parse"
  | "quota_pattern"
  | "git_worktree"
  | "runner_crash"
  | "circuit_breaker"
  | "deploy_contract"
  | "other";

export type SystemIncidentStatus =
  | "open"
  | "fix_in_progress"
  | "ready_for_approval"
  | "applied"
  | "rolled_back"
  | "ignored";

export interface PublicSystemIncidentDto {
  id: string;
  signature: string;
  category: SystemIncidentCategory;
  status: SystemIncidentStatus;
  occurrences: number;
  first_seen_at: string;
  last_seen_at: string;
  sample_run_id: string | null;
  redacted_context_json: Record<string, unknown> | null;
  fix_package_id: string | null;
  fix_run_id: string | null;
  cooldown_until: string | null;
  resolution_note: string | null;
}

export interface PendingSelfUpdateState {
  run_id: string;
  project_id: string;
  prev_sha: string;
  new_sha: string;
  release_dir: string;
  prev_boot_id: string | null;
  created_at: string;
}

export interface QueuePausedStateSnapshot {
  paused: boolean;
  paused_by: string | null;
  paused_at: string | null;
  reason: string | null;
}

export interface PublicExternalGateDto {
  id: string;
  package_id: string;
  label: string;
  description: string | null;
  default_decision: string | null;
  options: string[];
  status: "pending" | "satisfied";
  satisfied_by: string | null;
  satisfied_at: string | null;
  resolution_note: string | null;
  created_at: string;
}

export type ProviderHealthStatus = "healthy" | "cooldown" | "exhausted" | "disabled";

export interface PublicProviderHealthDto {
  pool_id: string;
  adapter: string;
  family: string;
  status: ProviderHealthStatus;
  cooldown_until: string | null;
  remaining_5h_pct: number | null;
  remaining_weekly_pct: number | null;
  consecutive_failures: number;
  last_error: string | null;
  last_probe_at: string | null;
  probe_requested_at: string | null;
  updated_at: string;
}

export interface PublicRunDto {
  id: string;
  package_id: string;
  project_id: string;
  status: PackageRunStatus;
  attempt_no: number;
  revision_no: number;
  runner_id: string | null;
  lease_expires_at: string | null;
  base_trunk_sha: string | null;
  head_commit_sha: string | null;
  stage_verified_sha: string | null;
  plan_sha256: string | null;
  stage_url: string | null;
  rollback_target_sha: string | null;
  min_compatible_rollback_sha: string | null;
  has_contract_migration: boolean;
  premerge_verdict_json: PremergeVerdict | null;
  quota_origin_status?: PackageRunStatus | null;
  resume_at?: string | null;
  active_pool_id?: string | null;
  active_model?: string | null;
  executor_families_json?: string[];
  scope_files_json?: string[] | null;
  tier?: "standard" | "complex";
  local_eligible?: boolean;
  created_at: string;
  updated_at: string;
}

/**
 * Strict allowlist serializer for projects: explicitly copies only public fields,
 * guaranteeing internal paths, shell commands, or tokens are never leaked.
 */
export function toPublicProjectDto(row: Record<string, unknown>): PublicProjectDto {
  const stageUrl = pickField(row, "stage_url_template", "stageUrlTemplate");
  const activeRunId = pickField(row, "active_staging_run_id", "activeStagingRunId");
  const queueMode = pickField(row, "queue_mode", "queueMode");
  const portalAccessMode = pickField(row, "portal_access_mode", "portalAccessMode");
  const portalAutoPublish = pickField(row, "portal_auto_publish_cards", "portalAutoPublishCards");
  const portalTagline = pickField(row, "portal_tagline", "portalTagline");

  const dto: PublicProjectDto = {
    id: String(row.id),
    slug: String(row.slug),
    name: String(row.name),
    stage_url_template: stageUrl == null ? null : String(stageUrl),
    active_staging_run_id: activeRunId == null ? null : String(activeRunId),
    last_event_seq: toNumber(pickField(row, "last_event_seq", "lastEventSeq") ?? 0),
    created_at: toIsoString(pickField(row, "created_at", "createdAt"))
  };

  if (queueMode !== undefined) {
    dto.queue_mode = queueMode === "manual" ? "manual" : "runner";
  }
  if (portalAccessMode !== undefined) {
    dto.portal_access_mode =
      portalAccessMode === "public" || portalAccessMode === "team_bridge"
        ? portalAccessMode
        : "disabled";
  }
  if (portalAutoPublish !== undefined) {
    dto.portal_auto_publish_cards = Boolean(portalAutoPublish);
  }
  if (portalTagline !== undefined) {
    dto.portal_tagline = portalTagline == null ? null : String(portalTagline);
  }

  return dto;
}

export function toPublicPackageDto(row: Record<string, unknown>): PublicPackageDto {
  const outcomeSummary = pickField(row, "outcome_summary", "outcomeSummary");
  const auditPath = pickField(row, "audit_path", "auditPath");
  const inlinePlanMd = pickField(row, "inline_plan_md", "inlinePlanMd");
  const draftPublicTitle = pickField(row, "draft_public_title", "draftPublicTitle");
  const draftPublicSummary = pickField(row, "draft_public_summary", "draftPublicSummary");
  const publishedPublicTitle = pickField(row, "published_public_title", "publishedPublicTitle");
  const publishedPublicSummary = pickField(
    row,
    "published_public_summary",
    "publishedPublicSummary"
  );
  const publishedAt = pickField(row, "published_at", "publishedAt");
  const shippedAt = pickField(row, "shipped_at", "shippedAt");

  const dto: PublicPackageDto = {
    id: String(row.id),
    project_id: String(pickField(row, "project_id", "projectId")),
    key: String(row.key),
    title: String(row.title),
    outcome_summary: outcomeSummary == null ? null : String(outcomeSummary),
    plan_path: String(pickField(row, "plan_path", "planPath")),
    audit_path: auditPath == null ? null : String(auditPath),
    inline_plan_md: inlinePlanMd == null ? null : String(inlinePlanMd),
    status: String(row.status) as PackageRunStatus,
    priority_score: toNumber(pickField(row, "priority_score", "priorityScore") ?? 0),
    destructive_gate: Boolean(pickField(row, "destructive_gate", "destructiveGate")),
    created_at: toIsoString(pickField(row, "created_at", "createdAt")),
    updated_at: toIsoString(pickField(row, "updated_at", "updatedAt"))
  };

  if (draftPublicTitle !== undefined) {
    dto.draft_public_title = draftPublicTitle == null ? null : String(draftPublicTitle);
  }
  if (draftPublicSummary !== undefined) {
    dto.draft_public_summary = draftPublicSummary == null ? null : String(draftPublicSummary);
  }
  if (publishedPublicTitle !== undefined) {
    dto.published_public_title = publishedPublicTitle == null ? null : String(publishedPublicTitle);
  }
  if (publishedPublicSummary !== undefined) {
    dto.published_public_summary =
      publishedPublicSummary == null ? null : String(publishedPublicSummary);
  }
  if (publishedAt !== undefined) {
    dto.published_at = toNullableIsoString(publishedAt);
  }
  if (shippedAt !== undefined) {
    dto.shipped_at = toNullableIsoString(shippedAt);
  }

  return dto;
}

export function toPublicSystemIncidentDto(
  row: Record<string, unknown>
): PublicSystemIncidentDto {
  const sampleRunId = pickField(row, "sample_run_id", "sampleRunId");
  const redactedContext = pickField(row, "redacted_context_json", "redactedContextJson");
  const fixPackageId = pickField(row, "fix_package_id", "fixPackageId");
  const fixRunId = pickField(row, "fix_run_id", "fixRunId");
  const resolutionNote = pickField(row, "resolution_note", "resolutionNote");

  return {
    id: String(row.id),
    signature: String(row.signature),
    category: String(row.category) as SystemIncidentCategory,
    status: String(row.status) as SystemIncidentStatus,
    occurrences: toNumber(row.occurrences ?? 1),
    first_seen_at: toIsoString(pickField(row, "first_seen_at", "firstSeenAt")),
    last_seen_at: toIsoString(pickField(row, "last_seen_at", "lastSeenAt")),
    sample_run_id: sampleRunId == null ? null : String(sampleRunId),
    redacted_context_json: (redactedContext ?? null) as Record<string, unknown> | null,
    fix_package_id: fixPackageId == null ? null : String(fixPackageId),
    fix_run_id: fixRunId == null ? null : String(fixRunId),
    cooldown_until: toNullableIsoString(pickField(row, "cooldown_until", "cooldownUntil")),
    resolution_note: resolutionNote == null ? null : String(resolutionNote)
  };
}

export function toPublicRunDto(row: Record<string, unknown>): PublicRunDto {
  const runnerId = pickField(row, "runner_id", "runnerId");
  const baseTrunkSha = pickField(row, "base_trunk_sha", "baseTrunkSha");
  const headCommitSha = pickField(row, "head_commit_sha", "headCommitSha");
  const stageVerifiedSha = pickField(row, "stage_verified_sha", "stageVerifiedSha");
  const planSha256 = pickField(row, "plan_sha256", "planSha256");
  const stageUrl = pickField(row, "stage_url", "stageUrl");
  const rollbackTargetSha = pickField(row, "rollback_target_sha", "rollbackTargetSha");
  const minCompatibleRollbackSha = pickField(
    row,
    "min_compatible_rollback_sha",
    "minCompatibleRollbackSha"
  );
  const premergeVerdict = pickField(row, "premerge_verdict_json", "premergeVerdictJson");
  const quotaOriginStatus = pickField(row, "quota_origin_status", "quotaOriginStatus");
  const resumeAt = pickField(row, "resume_at", "resumeAt");
  const activePoolId = pickField(row, "active_pool_id", "activePoolId");
  const activeModel = pickField(row, "active_model", "activeModel");
  const rawExecutorFamilies = pickField(row, "executor_families_json", "executorFamiliesJson");
  const rawScopeFiles = pickField(row, "scope_files_json", "scopeFilesJson");
  const rawTier = pickField(row, "tier", "tier");
  const rawLocalEligible = pickField(row, "local_eligible", "localEligible");

  const executorFamilies = Array.isArray(rawExecutorFamilies)
    ? rawExecutorFamilies.filter((item): item is string => typeof item === "string")
    : [];
  const scopeFiles = Array.isArray(rawScopeFiles)
    ? rawScopeFiles.filter((item): item is string => typeof item === "string")
    : null;
  const tier: "standard" | "complex" = rawTier === "complex" ? "complex" : "standard";

  return {
    id: String(row.id),
    package_id: String(pickField(row, "package_id", "packageId")),
    project_id: String(pickField(row, "project_id", "projectId")),
    status: String(row.status) as PackageRunStatus,
    attempt_no: toNumber(pickField(row, "attempt_no", "attemptNo") ?? 1),
    revision_no: toNumber(pickField(row, "revision_no", "revisionNo") ?? 0),
    runner_id: runnerId == null ? null : String(runnerId),
    lease_expires_at: toNullableIsoString(pickField(row, "lease_expires_at", "leaseExpiresAt")),
    base_trunk_sha: baseTrunkSha == null ? null : String(baseTrunkSha),
    head_commit_sha: headCommitSha == null ? null : String(headCommitSha),
    stage_verified_sha: stageVerifiedSha == null ? null : String(stageVerifiedSha),
    plan_sha256: planSha256 == null ? null : String(planSha256),
    stage_url: stageUrl == null ? null : String(stageUrl),
    rollback_target_sha: rollbackTargetSha == null ? null : String(rollbackTargetSha),
    min_compatible_rollback_sha:
      minCompatibleRollbackSha == null ? null : String(minCompatibleRollbackSha),
    has_contract_migration: Boolean(
      pickField(row, "has_contract_migration", "hasContractMigration")
    ),
    premerge_verdict_json: (premergeVerdict ?? null) as PremergeVerdict | null,
    quota_origin_status:
      quotaOriginStatus == null ? null : (String(quotaOriginStatus) as PackageRunStatus),
    resume_at: toNullableIsoString(resumeAt),
    active_pool_id: activePoolId == null ? null : String(activePoolId),
    active_model: activeModel == null ? null : String(activeModel),
    executor_families_json: executorFamilies,
    scope_files_json: scopeFiles,
    tier,
    local_eligible: Boolean(rawLocalEligible),
    created_at: toIsoString(pickField(row, "created_at", "createdAt")),
    updated_at: toIsoString(pickField(row, "updated_at", "updatedAt"))
  };
}

export type RunArtifactKind = "screenshot_desktop" | "screenshot_mobile";

export const MAX_RUN_ARTIFACT_BYTES = 5 * 1024 * 1024;

export interface PublicRunArtifactDto {
  id: string;
  run_id: string;
  kind: RunArtifactKind;
  mime_type: "image/png";
  size_bytes: number;
  created_at: string;
}

export interface PublicRunPhaseDto {
  id: string;
  run_id: string;
  phase_index: number;
  title: string;
  status: string;
  executor_model: string | null;
  reviewer_model: string | null;
  commit_sha: string | null;
  duration_ms: number | null;
  input_tokens: number | null;
  output_tokens: number | null;
  created_at: string;
  updated_at: string;
}

export interface PublicRunEventDto {
  id: number;
  run_id: string;
  project_id: string;
  seq: number;
  event_type: string;
  level: string;
  message: string;
  payload_json: Record<string, unknown> | null;
  created_at: string;
}

export function toPublicRunArtifactDto(row: Record<string, unknown>): PublicRunArtifactDto {
  return {
    id: String(row.id),
    run_id: String(pickField(row, "run_id", "runId")),
    kind: String(row.kind) as RunArtifactKind,
    mime_type: "image/png",
    size_bytes: toNumber(pickField(row, "size_bytes", "sizeBytes")),
    created_at: toIsoString(pickField(row, "created_at", "createdAt"))
  };
}

export function toPublicRunPhaseDto(row: Record<string, unknown>): PublicRunPhaseDto {
  const executorModel = pickField(row, "executor_model", "executorModel");
  const reviewerModel = pickField(row, "reviewer_model", "reviewerModel");
  const commitSha = pickField(row, "commit_sha", "commitSha");
  const durationMs = pickField(row, "duration_ms", "durationMs");
  const inputTokens = pickField(row, "input_tokens", "inputTokens");
  const outputTokens = pickField(row, "output_tokens", "outputTokens");

  return {
    id: String(row.id),
    run_id: String(pickField(row, "run_id", "runId")),
    phase_index: toNumber(pickField(row, "phase_index", "phaseIndex")),
    title: String(row.title),
    status: String(row.status),
    executor_model: executorModel == null ? null : String(executorModel),
    reviewer_model: reviewerModel == null ? null : String(reviewerModel),
    commit_sha: commitSha == null ? null : String(commitSha),
    duration_ms: durationMs == null ? null : toNumber(durationMs),
    input_tokens: inputTokens == null ? null : toNumber(inputTokens),
    output_tokens: outputTokens == null ? null : toNumber(outputTokens),
    created_at: toIsoString(pickField(row, "created_at", "createdAt")),
    updated_at: toIsoString(pickField(row, "updated_at", "updatedAt"))
  };
}

export function toPublicRunEventDto(row: Record<string, unknown>): PublicRunEventDto {
  const payload = pickField(row, "payload_json", "payloadJson");
  return {
    id: toNumber(row.id),
    run_id: String(pickField(row, "run_id", "runId")),
    project_id: String(pickField(row, "project_id", "projectId")),
    seq: toNumber(row.seq),
    event_type: String(pickField(row, "event_type", "eventType")),
    level: String(row.level),
    message: String(row.message),
    payload_json: (payload ?? null) as Record<string, unknown> | null,
    created_at: toIsoString(pickField(row, "created_at", "createdAt"))
  };
}

export function toPublicExternalGateDto(
  row: Record<string, unknown>,
  redactor?: { redactString(input: string): string }
): PublicExternalGateDto {
  const activeRedactor =
    redactor && typeof redactor === "object" && typeof redactor.redactString === "function"
      ? redactor
      : defaultSecretRedactor;
  const rawDescription = pickField(row, "description", "description");
  const rawDefaultDecision = pickField(row, "default_decision", "defaultDecision");
  const rawOptions =
    pickField(row, "options_json", "optionsJson") ?? pickField(row, "options", "options");
  const satisfiedBy = pickField(row, "satisfied_by", "satisfiedBy");
  const resolutionNote = pickField(row, "resolution_note", "resolutionNote");

  const trimmedDescription =
    rawDescription == null ? "" : String(rawDescription).trim();
  const trimmedDefaultDecision =
    rawDefaultDecision == null ? "" : String(rawDefaultDecision).trim();
  const options = Array.isArray(rawOptions)
    ? rawOptions
        .filter((item): item is string => typeof item === "string" && item.trim().length > 0)
        .map((item) => activeRedactor.redactString(item.trim()))
    : [];

  return {
    id: String(row.id),
    package_id: String(pickField(row, "package_id", "packageId")),
    label: activeRedactor.redactString(String(row.label)),
    description:
      trimmedDescription.length > 0
        ? activeRedactor.redactString(trimmedDescription)
        : null,
    default_decision:
      trimmedDefaultDecision.length > 0
        ? activeRedactor.redactString(trimmedDefaultDecision)
        : null,
    options,
    status: String(row.status) as "pending" | "satisfied",
    satisfied_by:
      satisfiedBy == null ? null : activeRedactor.redactString(String(satisfiedBy)),
    satisfied_at: toNullableIsoString(pickField(row, "satisfied_at", "satisfiedAt")),
    resolution_note:
      resolutionNote == null ? null : activeRedactor.redactString(String(resolutionNote)),
    created_at: toIsoString(pickField(row, "created_at", "createdAt"))
  };
}

export function toPublicProviderHealthDto(
  row: Record<string, unknown>
): PublicProviderHealthDto {
  const remaining5h = pickField(row, "remaining_5h_pct", "remaining5hPct");
  const remainingWeekly = pickField(row, "remaining_weekly_pct", "remainingWeeklyPct");
  const lastError = pickField(row, "last_error", "lastError");

  return {
    pool_id: String(pickField(row, "pool_id", "poolId")),
    adapter: String(row.adapter),
    family: String(row.family),
    status: String(row.status) as ProviderHealthStatus,
    cooldown_until: toNullableIsoString(pickField(row, "cooldown_until", "cooldownUntil")),
    remaining_5h_pct: remaining5h == null ? null : toNumber(remaining5h),
    remaining_weekly_pct: remainingWeekly == null ? null : toNumber(remainingWeekly),
    consecutive_failures: toNumber(
      pickField(row, "consecutive_failures", "consecutiveFailures") ?? 0
    ),
    last_error: lastError == null ? null : String(lastError),
    last_probe_at: toNullableIsoString(pickField(row, "last_probe_at", "lastProbeAt")),
    probe_requested_at: toNullableIsoString(
      pickField(row, "probe_requested_at", "probeRequestedAt")
    ),
    updated_at: toIsoString(pickField(row, "updated_at", "updatedAt"))
  };
}
