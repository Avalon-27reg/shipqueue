import type { PackageRunStatus } from "./state-machine.js";
import type { PremergeVerdict } from "./premerge-schema.js";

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
  created_at: string;
}

export interface PublicPackageDto {
  id: string;
  project_id: string;
  key: string;
  title: string;
  plan_path: string;
  audit_path: string | null;
  status: PackageRunStatus;
  priority_score: number;
  destructive_gate: boolean;
  created_at: string;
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
  return {
    id: String(row.id),
    slug: String(row.slug),
    name: String(row.name),
    stage_url_template: stageUrl == null ? null : String(stageUrl),
    active_staging_run_id: activeRunId == null ? null : String(activeRunId),
    last_event_seq: toNumber(pickField(row, "last_event_seq", "lastEventSeq") ?? 0),
    created_at: toIsoString(pickField(row, "created_at", "createdAt"))
  };
}

export function toPublicPackageDto(row: Record<string, unknown>): PublicPackageDto {
  const auditPath = pickField(row, "audit_path", "auditPath");
  return {
    id: String(row.id),
    project_id: String(pickField(row, "project_id", "projectId")),
    key: String(row.key),
    title: String(row.title),
    plan_path: String(pickField(row, "plan_path", "planPath")),
    audit_path: auditPath == null ? null : String(auditPath),
    status: String(row.status) as PackageRunStatus,
    priority_score: toNumber(pickField(row, "priority_score", "priorityScore") ?? 0),
    destructive_gate: Boolean(pickField(row, "destructive_gate", "destructiveGate")),
    created_at: toIsoString(pickField(row, "created_at", "createdAt")),
    updated_at: toIsoString(pickField(row, "updated_at", "updatedAt"))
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
    created_at: toIsoString(pickField(row, "created_at", "createdAt")),
    updated_at: toIsoString(pickField(row, "updated_at", "updatedAt"))
  };
}
