import { and, asc, desc, eq, inArray, isNotNull, isNull, lt, or, sql } from "drizzle-orm";
import {
  canTransition,
  isPackageCoveredByFullAutoShip,
  isPremergeGreen,
  isSelfImprovePackage,
  isStagingLockReleasedOnTransition,
  isWorkingStateForRecovery,
  packageRunStatusSchema,
  premergeVerdictSchema,
  projectAutoShipPolicySchema,
  SELF_IMPROVE_PROJECT_SLUG,
  toPublicExternalGateDto as serializePublicExternalGateDto,
  toPublicPackageDto,
  toPublicProjectDto,
  toPublicProviderHealthDto,
  toPublicRunDto,
  WORKING_STATES_FOR_RECOVERY,
  type PackageRunStatus,
  type PendingSelfUpdateState,
  type ProjectAutoShipPolicy,
  type PublicExternalGateDto
} from "@shipqueue/contracts";
import {
  appendRunEventTx,
  completePortalItemsOnPackageShipTx,
  externalGates,
  ownerDecisions,
  packageDependencies,
  packages,
  projects,
  providerHealth,
  revisionDrafts,
  runEvents,
  runPhases,
  runners,
  runs,
  stepCheckpoints,
  systemState,
  unlinkPortalItemsOnPackageCancelTx,
  type ShipQueueDb
} from "@shipqueue/db";
import { z } from "zod";
import { getWebSecretRedactor } from "./auth";
import { getAutoShipPoliciesMap, makeDefaultProjectAutoShipPolicy } from "./auto-ship-service";
import {
  getEffectiveDrainingState,
  getPendingSelfUpdateState,
  getQueuePausedState,
  pendingSelfUpdateInputSchema,
  syncIncidentStatusOnRunTransitionTx,
  SYSTEM_STATE_PENDING_SELF_UPDATE_KEY
} from "./self-improve-service";

const DEFAULT_LEASE_TTL_SEC = 90;
const PENDING_CARDS_LIMIT = 200;
const PAUSE_ORIGIN_STEP_KEY = "pause_origin";
const CONFLICT_AUTO_HEAL_STEP_KEY = "conflict_auto_heal";
const SHIP_BLOCK_AUTO_HEAL_STEP_KEY = "ship_block_auto_heal";
const SHIP_AUTO_RETRY_STEP_KEY = "ship_auto_retry";
const RE_AUDIT_SCOPE_HINT_STEP_KEY = "re_audit_scope_hint";
const RESERVED_SERVER_CHECKPOINT_KEYS = new Set<string>([
  "pause_origin",
  "conflict_auto_heal",
  "ship_block_auto_heal",
  "re_audit_scope_hint",
  "destructive_ship_nonce",
  "owner_input"
]);
const ACTIVE_CONCURRENCY_STATES: readonly PackageRunStatus[] = [
  ...WORKING_STATES_FOR_RECOVERY,
  "SHIPPING"
];

const SCOPE_HOLDING_STATES: readonly PackageRunStatus[] = [
  ...ACTIVE_CONCURRENCY_STATES,
  "WAITING_QUOTA"
];

const PAUSE_ORIGIN_STATES = new Set<PackageRunStatus>([
  "PAUSED",
  "PAUSED_BUDGET",
  "PAUSED_RECOVERY",
  "BLOCKED"
]);

const OWNER_GATED_OR_TERMINAL_STATES = new Set<PackageRunStatus>([
  "BLOCKED",
  "FAILED",
  "CANCELLED",
  "NEEDS_RESCOPE",
  "PAUSED",
  "PAUSED_BUDGET",
  "PAUSED_RECOVERY",
  "CONFLICT_BLOCKED",
  "AWAITING_OWNER_INPUT",
  "AWAITING_ACCEPTANCE",
  "AWAITING_OWNER_MIGRATION",
  "SHIPPED",
  "DEPLOY_UNKNOWN",
  "SHIP_LOCK_BUSY"
]);

type DbTx = Parameters<Parameters<ShipQueueDb["transaction"]>[0]>[0];

async function recordPauseOriginTx(
  tx: DbTx,
  runId: string,
  fromStatus: PackageRunStatus,
  toStatus: PackageRunStatus,
  commitSha: string | null,
  now: Date
): Promise<void> {
  if (!PAUSE_ORIGIN_STATES.has(toStatus) || PAUSE_ORIGIN_STATES.has(fromStatus)) {
    return;
  }
  await tx
    .insert(stepCheckpoints)
    .values({
      runId,
      stepKey: PAUSE_ORIGIN_STEP_KEY,
      commitSha,
      payloadJson: {
        from_status: fromStatus,
        to_status: toStatus,
        at: now.toISOString()
      }
    })
    .onConflictDoUpdate({
      target: [stepCheckpoints.runId, stepCheckpoints.stepKey],
      set: {
        commitSha,
        payloadJson: {
          from_status: fromStatus,
          to_status: toStatus,
          at: now.toISOString()
        }
      }
    });
}

export const PENDING_CARD_STATUSES: readonly PackageRunStatus[] = [
  "AWAITING_OWNER_INPUT",
  "AWAITING_ACCEPTANCE",
  "AWAITING_OWNER_MIGRATION",
  "PAUSED_RECOVERY",
  "PAUSED_BUDGET",
  "BLOCKED",
  "CONFLICT_BLOCKED",
  "SHIP_LOCK_BUSY",
  "NEEDS_RESCOPE",
  "DEPLOY_UNKNOWN",
  "WAITING_QUOTA"
];

const PREMERGE_INVALIDATING_STATES = new Set<PackageRunStatus>([
  "REVISION_QUEUED",
  "AUDITING",
  "EXECUTING",
  "VERIFYING"
]);

const NON_BLOCKABLE_STATUSES = new Set<PackageRunStatus>([
  "SHIPPED",
  "CANCELLED",
  "FAILED",
  "SHIPPING",
  "SHIP_LOCK_BUSY",
  "DEPLOY_UNKNOWN"
]);

export const claimBodySchema = z
  .object({
    project_slugs: z.array(z.string().trim().min(1)).optional(),
    lease_ttl_sec: z.number().int().min(10).max(600).default(DEFAULT_LEASE_TTL_SEC),
    max_concurrent_runs: z.number().int().min(1).max(8).default(1),
    max_concurrent_runs_per_project: z.number().int().min(1).max(8).optional(),
    runner_git_sha: z.string().trim().min(1).max(120).optional(),
    exclude_run_ids: z.array(z.string().uuid()).max(64).optional(),
    default_auto_ship_by_project: z
      .record(z.string().trim().min(1), projectAutoShipPolicySchema)
      .optional(),
    shared_merge_files_by_project: z
      .record(z.string().trim().min(1), z.array(z.string().trim().min(1)))
      .optional(),
    base_ref_sha_by_project: z
      .record(z.string().trim().min(1), z.string().trim().min(1))
      .optional()
  })
  .strict();

export const checkScopeBodySchema = z
  .object({
    changed_files: z.array(z.string().trim().min(1)),
    shared_merge_files: z.array(z.string().trim().min(1)).optional()
  })
  .strict();

export const heartbeatBodySchema = z
  .object({
    run_id: z.string().uuid(),
    active_pgid: z.number().int().positive().nullable().optional(),
    lease_ttl_sec: z.number().int().min(10).max(600).default(DEFAULT_LEASE_TTL_SEC)
  })
  .strict();

export const eventBodySchema = z
  .object({
    run_id: z.string().uuid(),
    project_id: z.string().uuid(),
    event_type: z.string().trim().min(1),
    level: z.enum(["debug", "info", "warn", "error"]).default("info"),
    message: z.string(),
    payload_json: z.record(z.unknown()).nullable().optional()
  })
  .strict();

export const runPhaseInputSchema = z
  .object({
    phase_index: z.number().int().min(0),
    title: z.string().trim().min(1),
    status: z.string().trim().min(1),
    executor_model: z.string().nullable().optional(),
    reviewer_model: z.string().nullable().optional(),
    commit_sha: z.string().nullable().optional(),
    duration_ms: z.number().int().min(0).nullable().optional(),
    input_tokens: z.number().int().min(0).nullable().optional(),
    output_tokens: z.number().int().min(0).nullable().optional()
  })
  .strict();

export const stepCheckpointInputSchema = z
  .object({
    step_key: z.string().trim().min(1),
    commit_sha: z.string().nullable().optional(),
    payload_json: z.record(z.unknown()).nullable().optional()
  })
  .strict();

export const revisionDraftItemSchema = z
  .object({
    type: z.enum(["text", "photo"]),
    text: z.string().optional(),
    file_id: z.string().optional(),
    caption: z.string().optional(),
    at: z.string().optional()
  })
  .strict();

export const saveRevisionDraftBodySchema = z
  .object({
    run_id: z.string().uuid(),
    chat_id: z.string().trim().min(1),
    items: z.array(revisionDraftItemSchema),
    append: z.boolean().default(false)
  })
  .strict();

function isSafeHttpUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

export const transitionBodySchema = z
  .object({
    run_id: z.string().uuid(),
    to_status: packageRunStatusSchema,
    head_commit_sha: z.string().nullable().optional(),
    base_trunk_sha: z.string().nullable().optional(),
    stage_verified_sha: z.string().nullable().optional(),
    plan_sha256: z.string().nullable().optional(),
    stage_url: z
      .string()
      .trim()
      .min(1)
      .refine(isSafeHttpUrl, "stage_url must be an http:// or https:// URL")
      .nullable()
      .optional(),
    rollback_target_sha: z.string().nullable().optional(),
    min_compatible_rollback_sha: z.string().nullable().optional(),
    premerge_verdict_json: premergeVerdictSchema.nullable().optional(),
    has_contract_migration: z.boolean().optional(),
    resume_at: z.string().datetime({ offset: true }).nullable().optional(),
    active_pool_id: z.string().trim().min(1).nullable().optional(),
    active_model: z.string().trim().min(1).nullable().optional(),
    executor_families_json: z.array(z.string().trim().min(1)).optional(),
    scope_files_json: z.array(z.string().trim().min(1)).nullable().optional(),
    shared_merge_files: z.array(z.string().trim().min(1)).optional(),
    tier: z.enum(["standard", "complex"]).optional(),
    local_eligible: z.boolean().optional(),
    release_lease: z.boolean().optional(),
    conflict_base_sha: z.string().trim().min(1).nullable().optional(),
    phase: runPhaseInputSchema.optional(),
    checkpoint: stepCheckpointInputSchema.optional(),
    reason: z.string().optional()
  })
  .strict();

export const upsertProviderHealthBodySchema = z
  .object({
    pool_id: z.string().trim().min(1),
    adapter: z.string().trim().min(1),
    family: z.string().trim().min(1),
    status: z.enum(["healthy", "cooldown", "exhausted", "disabled"]),
    cooldown_until: z.string().datetime({ offset: true }).nullable().optional(),
    remaining_5h_pct: z.number().int().min(0).max(100).nullable().optional(),
    remaining_weekly_pct: z.number().int().min(0).max(100).nullable().optional(),
    consecutive_failures: z.number().int().min(0).optional(),
    last_error: z.string().nullable().optional(),
    last_probe_at: z.string().datetime({ offset: true }).nullable().optional(),
    clear_probe_request: z.boolean().optional()
  })
  .strict();

export const wakeWaitingQuotaRoutingSnapshotSchema = z
  .object({
    min_independent_review_families: z.number().int().min(0).max(10).default(1),
    non_disabled_cloud_review_families: z.array(z.string().trim().min(1)),
    non_disabled_cloud_premerge_families: z.array(z.string().trim().min(1)),
    healthy_pools: z.array(
      z
        .object({
          id: z.string().trim().min(1),
          family: z.string().trim().min(1),
          roles: z.array(z.enum(["implement", "audit", "review", "premerge"])),
          local_fallback: z.boolean()
        })
        .strict()
    )
  })
  .strict();

export const wakeWaitingQuotaBodySchema = z
  .object({
    project_slugs: z.array(z.string().trim().min(1)).optional(),
    recovered_pool_ids: z.array(z.string().trim().min(1)).optional(),
    base_ref_sha_by_project: z.record(z.string().trim().min(1), z.string().trim().min(1)).optional(),
    force: z.boolean().optional(),
    routing_snapshot: wakeWaitingQuotaRoutingSnapshotSchema.optional()
  })
  .strict();

export const stagingLockBodySchema = z
  .object({
    project_id: z.string().uuid(),
    run_id: z.string().uuid()
  })
  .strict();

export const reconcileBodySchema = z
  .object({
    git_sha: z.string().trim().min(1).max(64).nullable().optional(),
    boot_id: z.string().trim().min(1).max(200).nullable().optional()
  })
  .strict();

export const shipCompleteBodySchema = z
  .object({
    run_id: z.string().uuid(),
    project_id: z.string().uuid(),
    package_id: z.string().uuid(),
    rollback_target_sha: z.string().nullable().optional(),
    min_compatible_rollback_sha: z.string().nullable().optional(),
    pending_self_update: pendingSelfUpdateInputSchema.nullable().optional()
  })
  .strict();

export interface ReapResult {
  recovered_run_ids: string[];
  deploy_unknown_run_ids: string[];
}

export interface ReconcileRunnerResult extends ReapResult {
  pending_self_update: PendingSelfUpdateState | null;
}

export async function reapExpiredLeases(
  db: ShipQueueDb,
  now: Date = new Date()
): Promise<ReapResult> {
  const expired = await db
    .select()
    .from(runs)
    .where(
      and(
        isNotNull(runs.leaseExpiresAt),
        lt(runs.leaseExpiresAt, now),
        inArray(runs.status, [...ACTIVE_CONCURRENCY_STATES])
      )
    );

  const recovered: string[] = [];
  const deployUnknown: string[] = [];

  for (const run of expired) {
    const targetStatus: PackageRunStatus =
      run.status === "SHIPPING" ? "DEPLOY_UNKNOWN" : "PAUSED_RECOVERY";

    const didReap = await db.transaction(async (tx) => {
      // Canonical lock order: projects first (FOR NO KEY UPDATE), then runs
      await tx.execute(sql`SELECT id FROM projects WHERE id = ${run.projectId} FOR NO KEY UPDATE`);

      const updated = await tx
        .update(runs)
        .set({
          status: targetStatus,
          runnerId: null,
          leaseExpiresAt: null,
          activePgid: null,
          updatedAt: now
        })
        .where(
          and(
            eq(runs.id, run.id),
            eq(runs.status, run.status),
            isNotNull(runs.leaseExpiresAt),
            lt(runs.leaseExpiresAt, now)
          )
        )
        .returning({ id: runs.id });

      if (updated.length === 0) return false;

      await tx
        .update(packages)
        .set({ status: targetStatus, updatedAt: now })
        .where(eq(packages.id, run.packageId));

      await recordPauseOriginTx(tx, run.id, run.status, targetStatus, run.headCommitSha, now);

      await appendRunEventTx(tx, {
        runId: run.id,
        projectId: run.projectId,
        eventType:
          targetStatus === "DEPLOY_UNKNOWN"
            ? "lease.expired.deploy_unknown"
            : "lease.expired.recovery",
        level: "warn",
        message:
          targetStatus === "DEPLOY_UNKNOWN"
            ? "SHIPPING lease expired; moved to DEPLOY_UNKNOWN (never auto-retried)"
            : `Working lease expired in ${run.status}; moved to PAUSED_RECOVERY`,
        payloadJson: { previous_status: run.status }
      });

      return true;
    });

    if (didReap) {
      if (targetStatus === "DEPLOY_UNKNOWN") {
        deployUnknown.push(run.id);
      } else {
        recovered.push(run.id);
      }
    }
  }

  return {
    recovered_run_ids: recovered,
    deploy_unknown_run_ids: deployUnknown
  };
}

export async function reconcileRunnerRuns(
  db: ShipQueueDb,
  runnerId: string,
  options?: { git_sha?: string | null; boot_id?: string | null },
  now: Date = new Date()
): Promise<ReconcileRunnerResult> {
  await db.update(runners).set({ lastSeenAt: now }).where(eq(runners.id, runnerId));

  const ownedUnfinished = await db
    .select()
    .from(runs)
    .where(
      and(eq(runs.runnerId, runnerId), inArray(runs.status, [...ACTIVE_CONCURRENCY_STATES]))
    );

  const recovered: string[] = [];
  const deployUnknown: string[] = [];

  for (const run of ownedUnfinished) {
    const targetStatus: PackageRunStatus =
      run.status === "SHIPPING" ? "DEPLOY_UNKNOWN" : "PAUSED_RECOVERY";

    const didReconcile = await db.transaction(async (tx) => {
      // Canonical lock order: projects first (FOR NO KEY UPDATE), then runs
      await tx.execute(sql`SELECT id FROM projects WHERE id = ${run.projectId} FOR NO KEY UPDATE`);

      const updated = await tx
        .update(runs)
        .set({
          status: targetStatus,
          runnerId: null,
          leaseExpiresAt: null,
          activePgid: null,
          updatedAt: now
        })
        .where(and(eq(runs.id, run.id), eq(runs.runnerId, runnerId), eq(runs.status, run.status)))
        .returning({ id: runs.id });

      if (updated.length === 0) return false;

      await tx
        .update(packages)
        .set({ status: targetStatus, updatedAt: now })
        .where(eq(packages.id, run.packageId));

      await recordPauseOriginTx(tx, run.id, run.status, targetStatus, run.headCommitSha, now);

      await appendRunEventTx(tx, {
        runId: run.id,
        projectId: run.projectId,
        eventType:
          targetStatus === "DEPLOY_UNKNOWN"
            ? "runner.reconcile.deploy_unknown"
            : "runner.reconcile.recovery",
        level: "warn",
        message:
          targetStatus === "DEPLOY_UNKNOWN"
            ? "Runner startup reconcile moved interrupted SHIPPING run to DEPLOY_UNKNOWN"
            : `Runner startup reconcile moved interrupted ${run.status} run to PAUSED_RECOVERY`,
        payloadJson: { previous_status: run.status, runner_id: runnerId }
      });

      return true;
    });

    if (didReconcile) {
      if (targetStatus === "DEPLOY_UNKNOWN") {
        deployUnknown.push(run.id);
      } else {
        recovered.push(run.id);
      }
    }
  }

  // Release any leftover READY_FOR_STAGING handoff lease held by this restarting runner
  // so it can be immediately re-claimed in mode="stage" without waiting for TTL expiry
  await db
    .update(runs)
    .set({
      runnerId: null,
      leaseExpiresAt: null,
      activePgid: null,
      updatedAt: now
    })
    .where(and(eq(runs.runnerId, runnerId), eq(runs.status, "READY_FOR_STAGING")));

  // Strictly at the very end, after ALL recovery transitions completed cleanly:
  const reconcileCompletedAt = new Date();
  const runnerMetaUpdate: Partial<typeof runners.$inferInsert> = {
    lastSeenAt: reconcileCompletedAt,
    lastReconcileOkAt: reconcileCompletedAt
  };
  if (options?.git_sha !== undefined) {
    runnerMetaUpdate.gitSha = options.git_sha;
  }
  if (options?.boot_id !== undefined) {
    runnerMetaUpdate.bootId = options.boot_id;
  }
  await db.update(runners).set(runnerMetaUpdate).where(eq(runners.id, runnerId));

  const pendingSelfUpdate = await getPendingSelfUpdateState(db);

  return {
    recovered_run_ids: recovered,
    deploy_unknown_run_ids: deployUnknown,
    pending_self_update: pendingSelfUpdate
  };
}

async function fetchClaimExtras(db: ShipQueueDb, runId: string, packageId?: string) {
  let resolvedPackageId = packageId;
  if (!resolvedPackageId) {
    const [runRow] = await db
      .select({ packageId: runs.packageId })
      .from(runs)
      .where(eq(runs.id, runId))
      .limit(1);
    resolvedPackageId = runRow?.packageId;
  }

  const [
    [draft],
    checkpoints,
    [approvedProtected],
    [approvedDataMig],
    [latestShipOrExpandDecision],
    gates
  ] = await Promise.all([
    db.select().from(revisionDrafts).where(eq(revisionDrafts.runId, runId)).limit(1),
    db
      .select()
      .from(stepCheckpoints)
      .where(eq(stepCheckpoints.runId, runId))
      .orderBy(asc(stepCheckpoints.createdAt)),
    db
      .select()
      .from(ownerDecisions)
      .where(
        and(
          eq(ownerDecisions.runId, runId),
          eq(ownerDecisions.decisionType, "approve_protected_paths")
        )
      )
      .orderBy(desc(ownerDecisions.createdAt))
      .limit(1),
    db
      .select({ id: ownerDecisions.id })
      .from(ownerDecisions)
      .where(
        and(
          eq(ownerDecisions.runId, runId),
          eq(ownerDecisions.decisionType, "approve_data_migration")
        )
      )
      .orderBy(desc(ownerDecisions.createdAt))
      .limit(1),
    db
      .select({ decisionType: ownerDecisions.decisionType })
      .from(ownerDecisions)
      .where(
        and(
          eq(ownerDecisions.runId, runId),
          inArray(ownerDecisions.decisionType, ["ship", "apply_expand_migrations"])
        )
      )
      .orderBy(desc(ownerDecisions.createdAt))
      .limit(1),
    resolvedPackageId
      ? db
          .select()
          .from(externalGates)
          .where(eq(externalGates.packageId, resolvedPackageId))
          .orderBy(asc(externalGates.createdAt))
      : Promise.resolve([])
  ]);

  const hasApprovedDataMigration = Boolean(approvedDataMig);

  return {
    revision_draft: Array.isArray(draft?.itemsJson) ? draft.itemsJson : [],
    checkpoints: checkpoints.map((c) => ({
      step_key: c.stepKey,
      commit_sha: c.commitSha,
      payload_json: c.payloadJson
    })),
    external_gates: gates.map(toPublicExternalGateDto),
    approved_protected_commit_sha: approvedProtected?.expectedCommitSha ?? null,
    approved_data_migration: hasApprovedDataMigration,
    owner_approved_expand_migrations:
      hasApprovedDataMigration ||
      latestShipOrExpandDecision?.decisionType === "apply_expand_migrations"
  };
}

function normalizeScopePath(raw: string): string {
  let s = raw.trim().replace(/\\/g, "/");
  while (s.startsWith("./")) {
    s = s.slice(2);
  }
  s = s.replace(/\/{2,}/g, "/");
  if (s.length > 1 && s.endsWith("/")) {
    s = s.slice(0, -1);
  }
  return s;
}

function collectNormalizedScopePaths(list: unknown): string[] {
  if (!Array.isArray(list)) return [];
  const out: string[] = [];
  for (const item of list) {
    if (typeof item !== "string") continue;
    const norm = normalizeScopePath(item);
    if (norm) out.push(norm);
  }
  return out;
}

function buildNormalizedScopeSet(list: unknown): Set<string> {
  return new Set(collectNormalizedScopePaths(list));
}

function hasCommittedBranchWork(run: {
  revisionNo: number;
  headCommitSha: string | null;
  baseTrunkSha: string | null;
}): boolean {
  if (run.revisionNo > 0) return true;
  const head = run.headCommitSha?.trim() ?? "";
  if (!head) return false;
  const base = run.baseTrunkSha?.trim() ?? "";
  return head !== base;
}

function findScopeConflicts(
  candidateFiles: readonly string[],
  peerRuns: ReadonlyArray<{ id: string; scopeFilesJson: unknown }>,
  sharedMergeFiles: ReadonlySet<string>
): { conflictingFiles: string[]; conflictingRunIds: string[] } {
  const candidateFiltered = new Set<string>();
  for (const raw of candidateFiles) {
    const norm = normalizeScopePath(raw);
    if (norm && !sharedMergeFiles.has(norm)) {
      candidateFiltered.add(norm);
    }
  }
  if (candidateFiltered.size === 0) {
    return { conflictingFiles: [], conflictingRunIds: [] };
  }

  const conflictingFiles = new Set<string>();
  const conflictingRunIds = new Set<string>();
  for (const peer of peerRuns) {
    const peerPaths = collectNormalizedScopePaths(peer.scopeFilesJson);
    let peerMatched = false;
    for (const p of peerPaths) {
      if (sharedMergeFiles.has(p)) continue;
      if (candidateFiltered.has(p)) {
        conflictingFiles.add(p);
        peerMatched = true;
      }
    }
    if (peerMatched) {
      conflictingRunIds.add(peer.id);
    }
  }

  return {
    conflictingFiles: Array.from(conflictingFiles).sort(),
    conflictingRunIds: Array.from(conflictingRunIds)
  };
}

export async function claimNextRun(
  db: ShipQueueDb,
  runnerId: string,
  input: z.input<typeof claimBodySchema>
) {
  const now = new Date();
  const reaped = await reapExpiredLeases(db, now);
  await db.update(runners).set({ lastSeenAt: now }).where(eq(runners.id, runnerId));

  const leaseTtlSec = input.lease_ttl_sec ?? DEFAULT_LEASE_TTL_SEC;
  const leaseExpiresAt = new Date(now.getTime() + leaseTtlSec * 1000);
  const maxConcurrentRuns = input.max_concurrent_runs ?? 1;

  const claimed = await db.transaction(async (tx) => {
    // Respect global draining flag (Self-Improve switchover) and durable owner queue_paused flag
    const drainingState = await getEffectiveDrainingState(tx, now);
    const queuePausedState = await getQueuePausedState(tx);
    if (drainingState.draining || queuePausedState.paused) {
      return null;
    }
    const uiAutoShipPoliciesMap = await getAutoShipPoliciesMap(tx);

    // Serialize claims per runner to strictly enforce runner max_concurrent_runs across ALL projects
    await tx.execute(sql`SELECT id FROM runners WHERE id = ${runnerId} FOR UPDATE`);

    const runnerActiveRuns = await tx
      .select({ id: runs.id })
      .from(runs)
      .where(
        and(
          eq(runs.runnerId, runnerId),
          or(
            inArray(runs.status, [...ACTIVE_CONCURRENCY_STATES]),
            and(
              eq(runs.status, "READY_FOR_STAGING"),
              isNotNull(runs.leaseExpiresAt),
              sql`${runs.leaseExpiresAt} >= ${now}`
            )
          )
        )
      );

    if (runnerActiveRuns.length >= maxConcurrentRuns) {
      return null;
    }
    const excludedRunIds = new Set(input.exclude_run_ids ?? []);

    // Canonical lock order: lock runner-mode projects in deterministic id ASC order, re-reading fresh row under FOR NO KEY UPDATE
    const projectIds = input.project_slugs?.length
      ? await tx
          .select({ id: projects.id })
          .from(projects)
          .where(
            and(
              inArray(projects.slug, input.project_slugs),
              eq(projects.queueMode, "runner")
            )
          )
          .orderBy(asc(projects.id))
      : await tx
          .select({ id: projects.id })
          .from(projects)
          .where(eq(projects.queueMode, "runner"))
          .orderBy(asc(projects.id));

    const lockedProjects: Array<typeof projects.$inferSelect> = [];

    for (const { id: projectId } of projectIds) {
      // Lock AND re-read project row (FOR NO KEY UPDATE so FK inserts into portal_items do not block)
      const [project] = await tx
        .select()
        .from(projects)
        .where(eq(projects.id, projectId))
        .for("no key update");
      if (!project) continue;
      lockedProjects.push(project);
    }

    const resolveProjectAutoShipPolicy = (
      project: typeof projects.$inferSelect
    ): ProjectAutoShipPolicy => {
      const rawFallback = input.default_auto_ship_by_project?.[project.slug];
      return (
        uiAutoShipPoliciesMap[project.slug] ??
        (rawFallback ? projectAutoShipPolicySchema.parse(rawFallback) : null) ??
        makeDefaultProjectAutoShipPolicy()
      );
    };

    // (a) Global highest-priority unassigned SHIPPING runs across ALL locked projects
    // (prevents a lower-UUID project's READY_FOR_STAGING/EXECUTING work from starving a higher-UUID project's SHIPPING run)
    if (lockedProjects.length > 0) {
      const lockedProjectMap = new Map(lockedProjects.map((p) => [p.id, p]));
      const shippingCandidates = await tx
        .select({
          runId: runs.id,
          packageId: runs.packageId,
          projectId: runs.projectId
        })
        .from(runs)
        .innerJoin(packages, eq(runs.packageId, packages.id))
        .where(
          and(
            inArray(
              runs.projectId,
              lockedProjects.map((p) => p.id)
            ),
            eq(runs.status, "SHIPPING"),
            isNull(runs.runnerId)
          )
        )
        .orderBy(desc(packages.priorityScore), asc(runs.updatedAt), asc(runs.id));

      for (const cand of shippingCandidates) {
        if (excludedRunIds.has(cand.runId)) continue;
        const project = lockedProjectMap.get(cand.projectId);
        if (!project) continue;

        const [shippingRun] = await tx
          .select()
          .from(runs)
          .where(
            and(
              eq(runs.id, cand.runId),
              eq(runs.status, "SHIPPING"),
              isNull(runs.runnerId)
            )
          )
          .limit(1)
          .for("update");
        if (!shippingRun) continue;

        const [pkg] = await tx
          .select()
          .from(packages)
          .where(eq(packages.id, shippingRun.packageId))
          .limit(1);
        if (!pkg) continue;

        const [updatedRun] = await tx
          .update(runs)
          .set({
            runnerId,
            leaseExpiresAt,
            updatedAt: now
          })
          .where(eq(runs.id, shippingRun.id))
          .returning();

        if (updatedRun) {
          return {
            run: updatedRun,
            pkg,
            project,
            mode: "ship" as const,
            effectiveAutoShipPolicy: resolveProjectAutoShipPolicy(project)
          };
        }
      }
    }

    const maxPerProject = input.max_concurrent_runs_per_project;
    const overCapProjectIds = new Set<string>();

    for (const project of lockedProjects) {
      if (maxPerProject !== undefined) {
        const projectActiveLeased = await tx
          .select({ id: runs.id })
          .from(runs)
          .where(
            and(
              eq(runs.projectId, project.id),
              isNotNull(runs.runnerId),
              or(
                inArray(runs.status, [...ACTIVE_CONCURRENCY_STATES]),
                and(
                  eq(runs.status, "READY_FOR_STAGING"),
                  isNotNull(runs.leaseExpiresAt),
                  sql`${runs.leaseExpiresAt} >= ${now}`
                )
              )
            )
          );
        if (projectActiveLeased.length >= maxPerProject) {
          overCapProjectIds.add(project.id);
          continue;
        }
      }

      const sharedMergeSet = buildNormalizedScopeSet(
        input.shared_merge_files_by_project?.[project.slug]
      );
      const currentBaseSha = input.base_ref_sha_by_project?.[project.slug];
      const effectiveAutoShipPolicy = resolveProjectAutoShipPolicy(project);

      // All active working/shipping runs AND WAITING_QUOTA runs in this project hold their scope_files_json
      const scopeHoldingRuns = await tx
        .select({
          id: runs.id,
          status: runs.status,
          runnerId: runs.runnerId,
          scopeFilesJson: runs.scopeFilesJson
        })
        .from(runs)
        .where(
          and(
            eq(runs.projectId, project.id),
            inArray(runs.status, [...SCOPE_HOLDING_STATES])
          )
        );

      // Only runs actively holding a runner lease OR waiting on quota reserve scope against claims
      // (avoids mutual deadlock between unassigned runner_id IS NULL resumed runs in branches (c)/(d)/(d2))
      const rawActiveScopeHolders = scopeHoldingRuns.filter(
        (r) => r.runnerId !== null || r.status === "WAITING_QUOTA"
      );
      const auditingWithoutScopeIds = rawActiveScopeHolders
        .filter(
          (r) =>
            r.status === "AUDITING" &&
            collectNormalizedScopePaths(r.scopeFilesJson).length === 0
        )
        .map((r) => r.id);
      const reAuditHintScopeByRunId = new Map<string, string[]>();
      if (auditingWithoutScopeIds.length > 0) {
        const hintCps = await tx
          .select({
            runId: stepCheckpoints.runId,
            payloadJson: stepCheckpoints.payloadJson
          })
          .from(stepCheckpoints)
          .where(
            and(
              inArray(stepCheckpoints.runId, auditingWithoutScopeIds),
              eq(stepCheckpoints.stepKey, RE_AUDIT_SCOPE_HINT_STEP_KEY)
            )
          );
        for (const cp of hintCps) {
          const hintedPaths = collectNormalizedScopePaths(
            cp.payloadJson?.previous_scope_files
          );
          if (hintedPaths.length > 0) {
            reAuditHintScopeByRunId.set(cp.runId, hintedPaths);
          }
        }
      }
      const activeScopeHolders = rawActiveScopeHolders.map((r) => {
        const hinted = reAuditHintScopeByRunId.get(r.id);
        return hinted ? { ...r, scopeFilesJson: hinted } : r;
      });

      const hasActiveStagingRun = scopeHoldingRuns.some(
        (r) => r.status === "STAGING" && r.runnerId !== null
      );
      const leasedReadyStage = await tx
        .select({ id: runs.id })
        .from(runs)
        .where(
          and(
            eq(runs.projectId, project.id),
            eq(runs.status, "READY_FOR_STAGING"),
            isNotNull(runs.runnerId),
            isNotNull(runs.leaseExpiresAt),
            sql`${runs.leaseExpiresAt} >= ${now}`
          )
        )
        .limit(1);
      const hasActiveOrLeasedStaging = hasActiveStagingRun || leasedReadyStage.length > 0;

      const hasActiveLeasedShipping = scopeHoldingRuns.some(
        (r) => r.status === "SHIPPING" && r.runnerId !== null
      );

      // (a2) Automatic retry for transient SHIP_LOCK_BUSY runs once backoff elapses
      if (!hasActiveLeasedShipping) {
        const lockBusyRuns = await tx
          .select()
          .from(runs)
          .where(
            and(
              eq(runs.projectId, project.id),
              eq(runs.status, "SHIP_LOCK_BUSY"),
              isNull(runs.runnerId)
            )
          )
          .orderBy(asc(runs.updatedAt), asc(runs.id))
          .for("update");

        for (const busyRun of lockBusyRuns) {
          if (excludedRunIds.has(busyRun.id)) continue;
          const [retryCp] = await tx
            .select({ payloadJson: stepCheckpoints.payloadJson })
            .from(stepCheckpoints)
            .where(
              and(
                eq(stepCheckpoints.runId, busyRun.id),
                eq(stepCheckpoints.stepKey, SHIP_AUTO_RETRY_STEP_KEY)
              )
            )
            .limit(1);

          const attempt = Number(retryCp?.payloadJson?.attempt ?? 1);
          const maxAttempts = Number(retryCp?.payloadJson?.max_attempts ?? 10);
          if (!Number.isFinite(attempt) || attempt > maxAttempts) {
            continue;
          }

          const retryAfterRaw =
            typeof retryCp?.payloadJson?.retry_after_at === "string"
              ? retryCp.payloadJson.retry_after_at
              : null;
          const retryAfterMs = retryAfterRaw
            ? Date.parse(retryAfterRaw)
            : busyRun.updatedAt.getTime() + 30_000;
          if (Number.isFinite(retryAfterMs) && retryAfterMs > now.getTime()) {
            continue;
          }

          const [pkg] = await tx
            .select()
            .from(packages)
            .where(eq(packages.id, busyRun.packageId))
            .limit(1);
          if (!pkg) continue;

          const [reclaimedShipRun] = await tx
            .update(runs)
            .set({
              status: "SHIPPING",
              runnerId,
              leaseExpiresAt,
              updatedAt: now
            })
            .where(eq(runs.id, busyRun.id))
            .returning();

          await tx
            .update(packages)
            .set({ status: "SHIPPING", updatedAt: now })
            .where(eq(packages.id, pkg.id));

          await appendRunEventTx(tx, {
            runId: busyRun.id,
            projectId: project.id,
            eventType: "ship.auto_retry.claimed",
            level: "info",
            message: `Auto-reclaimed SHIP_LOCK_BUSY run into SHIPPING (attempt ${attempt}/${maxAttempts})`,
            payloadJson: {
              attempt,
              max_attempts: maxAttempts,
              head_commit_sha: busyRun.headCommitSha
            }
          });

          if (reclaimedShipRun) {
            return {
              run: reclaimedShipRun,
              pkg: { ...pkg, status: "SHIPPING" as PackageRunStatus, updatedAt: now },
              project,
              mode: "ship" as const,
              effectiveAutoShipPolicy
            };
          }
        }
      }

      // (a3) Single-shot auto-heal for pre-existing BLOCKED stage-verified runs covered by auto-ship
      if (
        !hasActiveLeasedShipping &&
        (effectiveAutoShipPolicy.mode === "auto_ship_patterns" ||
          effectiveAutoShipPolicy.mode === "auto_ship_all")
      ) {
        const blockedCandidates = await tx
          .select()
          .from(runs)
          .where(
            and(
              eq(runs.projectId, project.id),
              eq(runs.status, "BLOCKED"),
              isNull(runs.runnerId),
              isNotNull(runs.stageVerifiedSha)
            )
          )
          .orderBy(asc(runs.updatedAt), asc(runs.id))
          .for("update");

        for (const blockedRun of blockedCandidates) {
          if (excludedRunIds.has(blockedRun.id)) continue;
          if (!blockedRun.headCommitSha || blockedRun.stageVerifiedSha !== blockedRun.headCommitSha) {
            continue;
          }
          if (!blockedRun.premergeVerdictJson || !isPremergeGreen(blockedRun.premergeVerdictJson)) {
            continue;
          }

          const [pkg] = await tx
            .select()
            .from(packages)
            .where(eq(packages.id, blockedRun.packageId))
            .limit(1);
          if (!pkg) continue;
          if (isSelfImprovePackage(project.slug, pkg.key)) continue;

          const coverage = isPackageCoveredByFullAutoShip(
            pkg.key,
            effectiveAutoShipPolicy,
            pkg.destructiveGate
          );
          if (!coverage.covered) continue;

          const healGeneration = [
            input.runner_git_sha ?? "v1",
            effectiveAutoShipPolicy.updated_at ?? effectiveAutoShipPolicy.mode
          ].join("|");
          const attemptedKey = `${blockedRun.headCommitSha}:${healGeneration}`;

          const [healCp] = await tx
            .select({ payloadJson: stepCheckpoints.payloadJson })
            .from(stepCheckpoints)
            .where(
              and(
                eq(stepCheckpoints.runId, blockedRun.id),
                eq(stepCheckpoints.stepKey, SHIP_BLOCK_AUTO_HEAL_STEP_KEY)
              )
            )
            .limit(1);

          if (healCp?.payloadJson?.attempted_key === attemptedKey) {
            continue;
          }

          await tx
            .insert(stepCheckpoints)
            .values({
              runId: blockedRun.id,
              stepKey: SHIP_BLOCK_AUTO_HEAL_STEP_KEY,
              commitSha: blockedRun.headCommitSha,
              payloadJson: {
                attempted_key: attemptedKey,
                runner_git_sha: input.runner_git_sha ?? null,
                policy_mode: effectiveAutoShipPolicy.mode,
                at: now.toISOString()
              }
            })
            .onConflictDoUpdate({
              target: [stepCheckpoints.runId, stepCheckpoints.stepKey],
              set: {
                commitSha: blockedRun.headCommitSha,
                payloadJson: {
                  attempted_key: attemptedKey,
                  runner_git_sha: input.runner_git_sha ?? null,
                  policy_mode: effectiveAutoShipPolicy.mode,
                  at: now.toISOString()
                }
              }
            });

          const [healedShipRun] = await tx
            .update(runs)
            .set({
              status: "SHIPPING",
              hasContractMigration: false,
              runnerId,
              leaseExpiresAt,
              activePgid: null,
              updatedAt: now
            })
            .where(eq(runs.id, blockedRun.id))
            .returning();

          await tx
            .update(packages)
            .set({ status: "SHIPPING", updatedAt: now })
            .where(eq(packages.id, pkg.id));

          await appendRunEventTx(tx, {
            runId: blockedRun.id,
            projectId: project.id,
            eventType: "ship.block.auto_heal.claimed",
            level: "info",
            message: `Auto-healed stage-verified BLOCKED run into SHIPPING (${effectiveAutoShipPolicy.mode}${coverage.matchedPattern ? `, pattern ${coverage.matchedPattern}` : ""})`,
            payloadJson: {
              attempted_key: attemptedKey,
              head_commit_sha: blockedRun.headCommitSha,
              policy_mode: effectiveAutoShipPolicy.mode,
              matched_pattern: coverage.matchedPattern
            }
          });

          if (healedShipRun) {
            return {
              run: healedShipRun,
              pkg: { ...pkg, status: "SHIPPING" as PackageRunStatus, updatedAt: now },
              project,
              mode: "ship" as const,
              effectiveAutoShipPolicy
            };
          }
        }
      }

      // (b) READY_FOR_STAGING runs when staging lock is free or already owned by this run
      if (!hasActiveOrLeasedStaging) {
        const readyStageWhere = [
          eq(runs.projectId, project.id),
          eq(runs.status, "READY_FOR_STAGING"),
          or(
            isNull(runs.runnerId),
            eq(runs.runnerId, runnerId),
            isNull(runs.leaseExpiresAt),
            lt(runs.leaseExpiresAt, now)
          )
        ];
        if (project.activeStagingRunId !== null) {
          readyStageWhere.push(eq(runs.id, project.activeStagingRunId));
        }

        const [readyStageRun] = await tx
          .select()
          .from(runs)
          .where(and(...readyStageWhere))
          .orderBy(asc(runs.updatedAt), asc(runs.id))
          .limit(1)
          .for("update");

        if (readyStageRun && !excludedRunIds.has(readyStageRun.id)) {
          const [pkg] = await tx
            .select()
            .from(packages)
            .where(eq(packages.id, readyStageRun.packageId))
            .limit(1);
          if (pkg) {
            const [updatedRun] = await tx
              .update(runs)
              .set({
                runnerId,
                leaseExpiresAt,
                updatedAt: now
              })
              .where(eq(runs.id, readyStageRun.id))
              .returning();

            if (updatedRun) {
              return {
                run: updatedRun,
                pkg,
                project,
                mode: "stage" as const
              };
            }
          }
        }
      }

      // (c) REVISION_QUEUED runs (blocked if scope_files overlap any active or WAITING_QUOTA peer)
      const revisionCandidates = await tx
        .select()
        .from(runs)
        .where(and(eq(runs.projectId, project.id), eq(runs.status, "REVISION_QUEUED")))
        .orderBy(asc(runs.updatedAt), asc(runs.id))
        .for("update");

      for (const revisionRun of revisionCandidates) {
        if (excludedRunIds.has(revisionRun.id)) continue;
        const revConflicts = findScopeConflicts(
          collectNormalizedScopePaths(revisionRun.scopeFilesJson),
          activeScopeHolders.filter((r) => r.id !== revisionRun.id),
          sharedMergeSet
        );
        if (revConflicts.conflictingFiles.length > 0) {
          continue;
        }
        const [pkg] = await tx
          .select()
          .from(packages)
          .where(eq(packages.id, revisionRun.packageId))
          .limit(1);
        if (!pkg) continue;

        const nextRevisionNo = revisionRun.revisionNo + 1;
        const [updatedRun] = await tx
          .update(runs)
          .set({
            status: "EXECUTING",
            revisionNo: nextRevisionNo,
            runnerId,
            leaseExpiresAt,
            premergeVerdictJson: null,
            updatedAt: now
          })
          .where(eq(runs.id, revisionRun.id))
          .returning();

        await tx
          .update(packages)
          .set({ status: "EXECUTING", updatedAt: now })
          .where(eq(packages.id, pkg.id));

        if (updatedRun) {
          return {
            run: updatedRun,
            pkg: { ...pkg, status: "EXECUTING" as PackageRunStatus, updatedAt: now },
            project,
            mode: "revision" as const
          };
        }
      }

      // (d) Resumed unassigned working runs (runner_id IS NULL after owner decide / wake-waiting-quota)
      const resumedCandidates = await tx
        .select()
        .from(runs)
        .where(
          and(
            eq(runs.projectId, project.id),
            inArray(runs.status, [...WORKING_STATES_FOR_RECOVERY]),
            isNull(runs.runnerId)
          )
        )
        .orderBy(asc(runs.updatedAt), asc(runs.id))
        .for("update");

      for (const resumedRun of resumedCandidates) {
        if (excludedRunIds.has(resumedRun.id)) continue;
        if (
          resumedRun.status === "STAGING" &&
          (hasActiveStagingRun ||
            (project.activeStagingRunId !== null && project.activeStagingRunId !== resumedRun.id))
        ) {
          continue;
        }
        const resumedConflicts = findScopeConflicts(
          collectNormalizedScopePaths(resumedRun.scopeFilesJson),
          activeScopeHolders.filter((r) => r.id !== resumedRun.id),
          sharedMergeSet
        );
        if (resumedConflicts.conflictingFiles.length > 0) {
          if (canTransition(resumedRun.status as PackageRunStatus, "WAITING_SCOPE")) {
            await tx
              .update(runs)
              .set({
                status: "WAITING_SCOPE",
                activePgid: null,
                premergeVerdictJson: null,
                updatedAt: now
              })
              .where(eq(runs.id, resumedRun.id));

            await tx
              .update(packages)
              .set({ status: "WAITING_SCOPE", updatedAt: now })
              .where(eq(packages.id, resumedRun.packageId));

            await appendRunEventTx(tx, {
              runId: resumedRun.id,
              projectId: project.id,
              eventType: "scope.resumed.conflict_deferred",
              level: "info",
              message: `Deferred resumed ${resumedRun.status} run into WAITING_SCOPE due to overlapping scope (${resumedConflicts.conflictingFiles.slice(0, 5).join(", ")})`,
              payloadJson: {
                from_status: resumedRun.status,
                conflicting_run_ids: resumedConflicts.conflictingRunIds,
                conflicting_files: resumedConflicts.conflictingFiles
              }
            });
          }
          continue;
        }
        const [pkg] = await tx
          .select()
          .from(packages)
          .where(eq(packages.id, resumedRun.packageId))
          .limit(1);
        if (!pkg) continue;

        const [updatedRun] = await tx
          .update(runs)
          .set({
            runnerId,
            leaseExpiresAt,
            updatedAt: now
          })
          .where(eq(runs.id, resumedRun.id))
          .returning();

        if (updatedRun) {
          const mode =
            updatedRun.status === "STAGING"
              ? ("stage" as const)
              : updatedRun.status === "AUDITING"
                ? ("plan" as const)
                : updatedRun.revisionNo > 0
                  ? ("revision" as const)
                  : ("plan" as const);
          return {
            run: updatedRun,
            pkg,
            project,
            mode
          };
        }
      }

      // (d2) WAITING_SCOPE runs (strictly HIGHER priority than (e) QUEUED so unblocked runs never starve)
      const waitingScopeCandidates = await tx
        .select()
        .from(runs)
        .where(and(eq(runs.projectId, project.id), eq(runs.status, "WAITING_SCOPE")))
        .orderBy(asc(runs.updatedAt), asc(runs.id))
        .for("update");

      for (const waitingRun of waitingScopeCandidates) {
        if (excludedRunIds.has(waitingRun.id)) continue;
        const wsConflicts = findScopeConflicts(
          collectNormalizedScopePaths(waitingRun.scopeFilesJson),
          activeScopeHolders.filter((r) => r.id !== waitingRun.id),
          sharedMergeSet
        );
        if (wsConflicts.conflictingFiles.length > 0) {
          continue;
        }

        const [pkg] = await tx
          .select()
          .from(packages)
          .where(eq(packages.id, waitingRun.packageId))
          .limit(1);
        if (!pkg) continue;

        const trunkMoved = Boolean(
          currentBaseSha &&
            waitingRun.baseTrunkSha &&
            waitingRun.baseTrunkSha !== currentBaseSha
        );

        if (trunkMoved) {
          if (hasCommittedBranchWork(waitingRun)) {
            const [syncExecRun] = await tx
              .update(runs)
              .set({
                status: "EXECUTING",
                runnerId,
                leaseExpiresAt,
                activePgid: null,
                premergeVerdictJson: null,
                stageVerifiedSha: null,
                stageUrl: null,
                updatedAt: now
              })
              .where(eq(runs.id, waitingRun.id))
              .returning();

            await tx
              .update(packages)
              .set({ status: "EXECUTING", updatedAt: now })
              .where(eq(packages.id, pkg.id));

            await appendRunEventTx(tx, {
              runId: waitingRun.id,
              projectId: project.id,
              eventType: "scope.wake.auto_sync_scheduled",
              level: "info",
              message: `Woke from WAITING_SCOPE into EXECUTING for automatic trunk sync (${waitingRun.baseTrunkSha?.slice(0, 12)} -> ${currentBaseSha?.slice(0, 12)})`,
              payloadJson: {
                revision_no: waitingRun.revisionNo,
                previous_base_sha: waitingRun.baseTrunkSha,
                current_base_sha: currentBaseSha,
                head_commit_sha: waitingRun.headCommitSha
              }
            });

            if (syncExecRun) {
              return {
                run: syncExecRun,
                pkg: { ...pkg, status: "EXECUTING" as PackageRunStatus, updatedAt: now },
                project,
                mode: syncExecRun.revisionNo > 0 ? ("revision" as const) : ("plan" as const)
              };
            }
            continue;
          }

          const previousScopeFiles = collectNormalizedScopePaths(waitingRun.scopeFilesJson);
          const previousBaseSha = waitingRun.baseTrunkSha;
          const previousPlanSha256 = waitingRun.planSha256;

          const [reAuditRun] = await tx
            .update(runs)
            .set({
              status: "AUDITING",
              runnerId,
              leaseExpiresAt,
              activePgid: null,
              baseTrunkSha: null,
              headCommitSha: null,
              planSha256: null,
              premergeVerdictJson: null,
              stageVerifiedSha: null,
              stageUrl: null,
              hasContractMigration: false,
              scopeFilesJson: null,
              executorFamiliesJson: [],
              updatedAt: now
            })
            .where(eq(runs.id, waitingRun.id))
            .returning();

          await tx
            .update(packages)
            .set({ status: "AUDITING", updatedAt: now })
            .where(eq(packages.id, pkg.id));

          await tx
            .delete(stepCheckpoints)
            .where(
              and(
                eq(stepCheckpoints.runId, waitingRun.id),
                sql`(${stepCheckpoints.stepKey} = 'audit' OR ${stepCheckpoints.stepKey} LIKE 'phase:%')`
              )
            );

          if (previousScopeFiles.length > 0 && previousBaseSha) {
            const hintPayload = {
              previous_base_sha: previousBaseSha,
              previous_plan_sha256: previousPlanSha256,
              previous_scope_files: previousScopeFiles,
              previous_tier: waitingRun.tier ?? "standard",
              previous_local_eligible: Boolean(waitingRun.localEligible),
              at: now.toISOString()
            };
            await tx
              .insert(stepCheckpoints)
              .values({
                runId: waitingRun.id,
                stepKey: RE_AUDIT_SCOPE_HINT_STEP_KEY,
                commitSha: previousBaseSha,
                payloadJson: hintPayload
              })
              .onConflictDoUpdate({
                target: [stepCheckpoints.runId, stepCheckpoints.stepKey],
                set: {
                  commitSha: previousBaseSha,
                  payloadJson: hintPayload
                }
              });
          }

          await appendRunEventTx(tx, {
            runId: waitingRun.id,
            projectId: project.id,
            eventType: "scope.wake.re_audit",
            level: "info",
            message: `Woke from WAITING_SCOPE into AUDITING because base_ref moved (${waitingRun.baseTrunkSha?.slice(0, 12)} -> ${currentBaseSha?.slice(0, 12)})`,
            payloadJson: {
              previous_base_sha: waitingRun.baseTrunkSha,
              current_base_sha: currentBaseSha
            }
          });

          if (reAuditRun) {
            return {
              run: reAuditRun,
              pkg: { ...pkg, status: "AUDITING" as PackageRunStatus, updatedAt: now },
              project,
              mode: "plan" as const
            };
          }
          continue;
        }

        const [execRun] = await tx
          .update(runs)
          .set({
            status: "EXECUTING",
            runnerId,
            leaseExpiresAt,
            activePgid: null,
            updatedAt: now
          })
          .where(eq(runs.id, waitingRun.id))
          .returning();

        await tx
          .update(packages)
          .set({ status: "EXECUTING", updatedAt: now })
          .where(eq(packages.id, pkg.id));

        await appendRunEventTx(tx, {
          runId: waitingRun.id,
          projectId: project.id,
          eventType: "scope.wake.resumed",
          level: "info",
          message: "Woke from WAITING_SCOPE directly into EXECUTING (trunk unchanged)",
          payloadJson: {
            base_trunk_sha: waitingRun.baseTrunkSha
          }
        });

        if (execRun) {
          return {
            run: execRun,
            pkg: { ...pkg, status: "EXECUTING" as PackageRunStatus, updatedAt: now },
            project,
            mode: execRun.revisionNo > 0 ? ("revision" as const) : ("plan" as const)
          };
        }
      }

      // (d3) Single-shot auto-heal for CONFLICT_BLOCKED runs when currentBaseSha is known
      if (currentBaseSha) {
        const conflictCandidates = await tx
          .select()
          .from(runs)
          .where(
            and(
              eq(runs.projectId, project.id),
              eq(runs.status, "CONFLICT_BLOCKED"),
              isNull(runs.runnerId)
            )
          )
          .orderBy(asc(runs.updatedAt), asc(runs.id))
          .for("update");

        for (const conflictRun of conflictCandidates) {
          const cbConflicts = findScopeConflicts(
            collectNormalizedScopePaths(conflictRun.scopeFilesJson),
            activeScopeHolders.filter((r) => r.id !== conflictRun.id),
            sharedMergeSet
          );
          if (cbConflicts.conflictingFiles.length > 0) {
            continue;
          }

          const attemptedKey = `${conflictRun.headCommitSha ?? "null"}:${currentBaseSha}`;
          const [healCp] = await tx
            .select({ payloadJson: stepCheckpoints.payloadJson })
            .from(stepCheckpoints)
            .where(
              and(
                eq(stepCheckpoints.runId, conflictRun.id),
                eq(stepCheckpoints.stepKey, CONFLICT_AUTO_HEAL_STEP_KEY)
              )
            )
            .limit(1);

          if (healCp?.payloadJson?.attempted_key === attemptedKey) {
            continue;
          }

          const [pkg] = await tx
            .select()
            .from(packages)
            .where(eq(packages.id, conflictRun.packageId))
            .limit(1);
          if (!pkg) continue;

          await tx
            .insert(stepCheckpoints)
            .values({
              runId: conflictRun.id,
              stepKey: CONFLICT_AUTO_HEAL_STEP_KEY,
              commitSha: conflictRun.headCommitSha,
              payloadJson: {
                attempted_key: attemptedKey,
                current_base_sha: currentBaseSha,
                at: now.toISOString()
              }
            })
            .onConflictDoUpdate({
              target: [stepCheckpoints.runId, stepCheckpoints.stepKey],
              set: {
                commitSha: conflictRun.headCommitSha,
                payloadJson: {
                  attempted_key: attemptedKey,
                  current_base_sha: currentBaseSha,
                  at: now.toISOString()
                }
              }
            });

          const shouldResetToAuditing =
            conflictRun.headCommitSha === null && conflictRun.revisionNo === 0;
          const healTargetStatus: PackageRunStatus = shouldResetToAuditing
            ? "AUDITING"
            : "EXECUTING";

          const [healedRun] = await tx
            .update(runs)
            .set({
              status: healTargetStatus,
              runnerId,
              leaseExpiresAt,
              activePgid: null,
              premergeVerdictJson: null,
              stageVerifiedSha: null,
              stageUrl: null,
              ...(shouldResetToAuditing
                ? {
                    baseTrunkSha: null,
                    planSha256: null,
                    scopeFilesJson: null
                  }
                : {}),
              updatedAt: now
            })
            .where(eq(runs.id, conflictRun.id))
            .returning();

          await tx
            .update(packages)
            .set({ status: healTargetStatus, updatedAt: now })
            .where(eq(packages.id, pkg.id));

          if (shouldResetToAuditing) {
            await tx
              .delete(stepCheckpoints)
              .where(
                and(
                  eq(stepCheckpoints.runId, conflictRun.id),
                  eq(stepCheckpoints.stepKey, "audit")
                )
              );
          }

          await appendRunEventTx(tx, {
            runId: conflictRun.id,
            projectId: project.id,
            eventType: "conflict.auto_heal.claimed",
            level: "info",
            message: `Auto-claimed CONFLICT_BLOCKED run into ${healTargetStatus} for automatic conflict resolution against ${currentBaseSha.slice(0, 12)}`,
            payloadJson: {
              attempted_key: attemptedKey,
              target_status: healTargetStatus,
              previous_base_sha: conflictRun.baseTrunkSha,
              current_base_sha: currentBaseSha,
              head_commit_sha: conflictRun.headCommitSha
            }
          });

          if (healedRun) {
            return {
              run: healedRun,
              pkg: { ...pkg, status: healTargetStatus, updatedAt: now },
              project,
              mode:
                healTargetStatus === "AUDITING"
                  ? ("plan" as const)
                  : healedRun.revisionNo > 0
                    ? ("revision" as const)
                    : ("plan" as const)
            };
          }
        }
      }

      // in-flight branches (a)..(d3) handled per project before claiming brand-new QUEUED packages
    }

    // (e) Global highest-priority QUEUED package across all locked projects
    const eligibleQueuedProjects = lockedProjects.filter((p) => !overCapProjectIds.has(p.id));
    if (eligibleQueuedProjects.length > 0) {
      const lockedProjectMap = new Map(eligibleQueuedProjects.map((p) => [p.id, p]));
      const queuedPackages = await tx
        .select()
        .from(packages)
        .where(
          and(
            inArray(
              packages.projectId,
              eligibleQueuedProjects.map((p) => p.id)
            ),
            eq(packages.status, "QUEUED")
          )
        )
        .orderBy(desc(packages.priorityScore), asc(packages.createdAt), asc(packages.key));

      for (const pkg of queuedPackages) {
        const project = lockedProjectMap.get(pkg.projectId);
        if (!project) continue;

        const deps = await tx
          .select({ dependsOnId: packageDependencies.dependsOnPackageId })
          .from(packageDependencies)
          .where(eq(packageDependencies.packageId, pkg.id));

        if (deps.length > 0) {
          const depIds = deps.map((d) => d.dependsOnId);
          const depRows = await tx
            .select({ id: packages.id, status: packages.status })
            .from(packages)
            .where(inArray(packages.id, depIds));

          const allDepsShipped =
            depRows.length === depIds.length && depRows.every((d) => d.status === "SHIPPED");
          if (!allDepsShipped) continue;
        }

        const pendingGates = await tx
          .select({ id: externalGates.id })
          .from(externalGates)
          .where(and(eq(externalGates.packageId, pkg.id), eq(externalGates.status, "pending")))
          .limit(1);

        if (pendingGates.length > 0) continue;

        // Check if an existing QUEUED run exists for this package, otherwise create a new run
        const [existingQueuedRun] = await tx
          .select()
          .from(runs)
          .where(and(eq(runs.packageId, pkg.id), eq(runs.status, "QUEUED")))
          .limit(1);

        let claimedRun: typeof runs.$inferSelect | undefined;
        if (existingQueuedRun) {
          const [upd] = await tx
            .update(runs)
            .set({
              status: "AUDITING",
              runnerId,
              leaseExpiresAt,
              premergeVerdictJson: null,
              updatedAt: now
            })
            .where(eq(runs.id, existingQueuedRun.id))
            .returning();
          claimedRun = upd;
        } else {
          const [lastAttempt] = await tx
            .select({ maxAttempt: sql<number>`COALESCE(MAX(${runs.attemptNo}), 0)` })
            .from(runs)
            .where(eq(runs.packageId, pkg.id));
          const nextAttempt = Number(lastAttempt?.maxAttempt ?? 0) + 1;

          const [inserted] = await tx
            .insert(runs)
            .values({
              packageId: pkg.id,
              projectId: project.id,
              status: "AUDITING",
              attemptNo: nextAttempt,
              revisionNo: 0,
              runnerId,
              leaseExpiresAt
            })
            .returning();
          claimedRun = inserted;
        }

        if (!claimedRun) continue;

        await tx
          .update(packages)
          .set({ status: "AUDITING", updatedAt: now })
          .where(eq(packages.id, pkg.id));

        return {
          run: claimedRun,
          pkg: { ...pkg, status: "AUDITING" as PackageRunStatus, updatedAt: now },
          project,
          mode: "plan" as const
        };
      }
    }

    return null;
  });

  if (!claimed) {
    return { claimed: false as const, reaped };
  }

  const extras = await fetchClaimExtras(db, claimed.run.id, claimed.run.packageId);
  const rawPostClaimFallback = input.default_auto_ship_by_project?.[claimed.project.slug];
  const resolvedPolicy: ProjectAutoShipPolicy =
    "effectiveAutoShipPolicy" in claimed && claimed.effectiveAutoShipPolicy
      ? claimed.effectiveAutoShipPolicy
      : (await getAutoShipPoliciesMap(db))[claimed.project.slug] ??
        (rawPostClaimFallback ? projectAutoShipPolicySchema.parse(rawPostClaimFallback) : null) ??
        makeDefaultProjectAutoShipPolicy();

  const policyAutoApprovesExpand =
    Boolean(resolvedPolicy.auto_approve_expand_migrations) &&
    !isSelfImprovePackage(claimed.project.slug, claimed.pkg.key) &&
    isPackageCoveredByFullAutoShip(
      claimed.pkg.key,
      resolvedPolicy,
      claimed.pkg.destructiveGate
    ).covered;

  return {
    claimed: true as const,
    reaped,
    mode: claimed.mode,
    run: toPublicRunDto(claimed.run as unknown as Record<string, unknown>),
    package: toPublicPackageDto(claimed.pkg as unknown as Record<string, unknown>),
    project: toPublicProjectDto(claimed.project as unknown as Record<string, unknown>),
    project_auto_ship_policy: resolvedPolicy,
    ...extras,
    owner_approved_expand_migrations:
      extras.owner_approved_expand_migrations || policyAutoApprovesExpand
  };
}

export async function recordRunnerHeartbeat(
  db: ShipQueueDb,
  runnerId: string,
  input: z.infer<typeof heartbeatBodySchema>
): Promise<
  | { ok: true; lease_expires_at: string }
  | { ok: false; status: number; code: string; error: string }
> {
  const now = new Date();
  await db.update(runners).set({ lastSeenAt: now }).where(eq(runners.id, runnerId));

  return db.transaction(async (tx) => {
    const [run] = await tx
      .select()
      .from(runs)
      .where(eq(runs.id, input.run_id))
      .for("update");
    if (!run) {
      return { ok: false as const, status: 404, code: "RUN_NOT_FOUND", error: "Run not found" };
    }

    const isOwnedWorking =
      run.runnerId === runnerId &&
      (ACTIVE_CONCURRENCY_STATES.includes(run.status) || run.status === "READY_FOR_STAGING") &&
      run.leaseExpiresAt !== null &&
      run.leaseExpiresAt.getTime() >= now.getTime();

    if (!isOwnedWorking) {
      return {
        ok: false as const,
        status: 409,
        code: "LEASE_LOST",
        error: "Runner no longer holds an active lease for this run"
      };
    }

    const nextLease = new Date(now.getTime() + input.lease_ttl_sec * 1000);
    const updateData: Partial<typeof runs.$inferInsert> = {
      leaseExpiresAt: nextLease,
      updatedAt: now
    };
    if (input.active_pgid !== undefined) {
      updateData.activePgid = input.active_pgid;
    }

    await tx.update(runs).set(updateData).where(eq(runs.id, run.id));

    return { ok: true as const, lease_expires_at: nextLease.toISOString() };
  });
}

function checkRunnerOwnershipAndLease(
  run: { runnerId: string | null; status: PackageRunStatus; leaseExpiresAt: Date | null },
  runnerId: string,
  now: Date
): { ok: true } | { ok: false; status: number; code: string; error: string } {
  if (run.runnerId === null) {
    return {
      ok: false,
      status: 409,
      code: "LEASE_LOST",
      error: "Run is no longer assigned to any runner"
    };
  }
  if (run.runnerId !== runnerId) {
    return {
      ok: false,
      status: 409,
      code: "RUNNER_MISMATCH",
      error: "Run is owned by a different runner"
    };
  }
  if (
    ACTIVE_CONCURRENCY_STATES.includes(run.status) &&
    (run.leaseExpiresAt === null || run.leaseExpiresAt.getTime() < now.getTime())
  ) {
    return {
      ok: false,
      status: 409,
      code: "LEASE_LOST",
      error: "Runner lease has expired for this active run"
    };
  }
  return { ok: true };
}

export async function appendRedactedRunEvent(
  db: ShipQueueDb,
  runnerId: string,
  input: z.infer<typeof eventBodySchema>
): Promise<
  | { ok: true; event: Awaited<ReturnType<typeof appendRunEventTx>> }
  | { ok: false; status: number; code: string; error: string }
> {
  const now = new Date();
  const redactor = getWebSecretRedactor();

  return db.transaction(async (tx) => {
    // Canonical lock order: projects first, then runs
    const lockedProj = await tx.execute<{ id: string }>(
      sql`SELECT id FROM projects WHERE id = ${input.project_id} FOR NO KEY UPDATE`
    );
    if (lockedProj.rows.length === 0) {
      return { ok: false as const, status: 404, code: "RUN_NOT_FOUND", error: "Run not found for project" };
    }

    const [run] = await tx
      .select({
        id: runs.id,
        projectId: runs.projectId,
        runnerId: runs.runnerId,
        status: runs.status,
        leaseExpiresAt: runs.leaseExpiresAt
      })
      .from(runs)
      .where(and(eq(runs.id, input.run_id), eq(runs.projectId, input.project_id)))
      .for("update");

    if (!run) {
      return { ok: false as const, status: 404, code: "RUN_NOT_FOUND", error: "Run not found for project" };
    }

    // Allow post_ship.warning audit event on SHIPPED runs after atomic completeShipTransaction released lease,
    // and stage.auto_ship.triggered right after decideRun("ship") moved run into unassigned SHIPPING
    const isPostShipWarningAfterShip =
      run.status === "SHIPPED" &&
      run.runnerId === null &&
      input.event_type === "ship.post_ship.warning";
    const isAutoShipTriggeredEvent =
      run.status === "SHIPPING" &&
      run.runnerId === null &&
      input.event_type === "stage.auto_ship.triggered";

    if (!isPostShipWarningAfterShip && !isAutoShipTriggeredEvent) {
      const ownership = checkRunnerOwnershipAndLease(run, runnerId, now);
      if (!ownership.ok) return ownership;
    }

    const sanitizedMessage = redactor.redactString(input.message);
    const sanitizedPayload =
      input.payload_json != null ? redactor.redactValue(input.payload_json) : null;

    const event = await appendRunEventTx(tx, {
      runId: input.run_id,
      projectId: input.project_id,
      eventType: input.event_type,
      level: input.level,
      message: sanitizedMessage,
      payloadJson: sanitizedPayload
    });

    return { ok: true as const, event };
  });
}

export async function acquireRunnerStagingLock(
  db: ShipQueueDb,
  runnerId: string,
  input: z.infer<typeof stagingLockBodySchema>
): Promise<
  | { ok: true; acquired: boolean }
  | { ok: false; status: number; code: string; error: string }
> {
  const now = new Date();
  return db.transaction(async (tx) => {
    // Canonical lock order: projects first (FOR NO KEY UPDATE), then runs
    const [project] = await tx
      .select()
      .from(projects)
      .where(eq(projects.id, input.project_id))
      .for("no key update");
    if (!project) {
      return { ok: false as const, status: 404, code: "RUN_NOT_FOUND", error: "Run not found for project" };
    }

    const [run] = await tx
      .select({
        id: runs.id,
        projectId: runs.projectId,
        runnerId: runs.runnerId,
        status: runs.status,
        leaseExpiresAt: runs.leaseExpiresAt
      })
      .from(runs)
      .where(and(eq(runs.id, input.run_id), eq(runs.projectId, input.project_id)))
      .for("update");

    if (!run) {
      return { ok: false as const, status: 404, code: "RUN_NOT_FOUND", error: "Run not found for project" };
    }
    const ownership = checkRunnerOwnershipAndLease(run, runnerId, now);
    if (!ownership.ok) return ownership;

    if (run.status !== "READY_FOR_STAGING" && run.status !== "STAGING") {
      return {
        ok: false as const,
        status: 409,
        code: "INVALID_STATE_FOR_OPERATION",
        error: `Operation is not allowed in run status ${run.status}`
      };
    }

    if (project.activeStagingRunId !== null && project.activeStagingRunId !== run.id) {
      return { ok: true as const, acquired: false };
    }

    await tx
      .update(projects)
      .set({ activeStagingRunId: run.id })
      .where(eq(projects.id, project.id));

    return { ok: true as const, acquired: true };
  });
}

export async function releaseRunnerStagingLock(
  db: ShipQueueDb,
  runnerId: string,
  input: z.infer<typeof stagingLockBodySchema>
): Promise<
  | { ok: true; released: boolean }
  | { ok: false; status: number; code: string; error: string }
> {
  const now = new Date();
  return db.transaction(async (tx) => {
    // Canonical lock order: projects first (FOR NO KEY UPDATE), then runs
    const [project] = await tx
      .select()
      .from(projects)
      .where(eq(projects.id, input.project_id))
      .for("no key update");
    if (!project) {
      return { ok: false as const, status: 404, code: "RUN_NOT_FOUND", error: "Run not found for project" };
    }

    const [run] = await tx
      .select({
        id: runs.id,
        projectId: runs.projectId,
        runnerId: runs.runnerId,
        status: runs.status,
        leaseExpiresAt: runs.leaseExpiresAt
      })
      .from(runs)
      .where(and(eq(runs.id, input.run_id), eq(runs.projectId, input.project_id)))
      .for("update");

    if (!run) {
      return { ok: false as const, status: 404, code: "RUN_NOT_FOUND", error: "Run not found for project" };
    }
    const ownership = checkRunnerOwnershipAndLease(run, runnerId, now);
    if (!ownership.ok) return ownership;

    if (project.activeStagingRunId !== run.id) {
      return { ok: true as const, released: false };
    }

    await tx
      .update(projects)
      .set({ activeStagingRunId: null })
      .where(eq(projects.id, project.id));

    return { ok: true as const, released: true };
  });
}

export async function completeRunnerShip(
  db: ShipQueueDb,
  runnerId: string,
  input: z.infer<typeof shipCompleteBodySchema>
): Promise<
  | { ok: true; run_id: string; package_id: string; staging_lock_released: boolean }
  | { ok: false; status: number; code: string; error: string }
> {
  const now = new Date();
  return db.transaction(async (tx) => {
    // Canonical lock order: projects first (FOR NO KEY UPDATE), then runs
    const [project] = await tx
      .select()
      .from(projects)
      .where(eq(projects.id, input.project_id))
      .for("no key update");
    if (!project) {
      return { ok: false as const, status: 404, code: "RUN_NOT_FOUND", error: "Run not found for project" };
    }

    const [run] = await tx
      .select()
      .from(runs)
      .where(and(eq(runs.id, input.run_id), eq(runs.projectId, input.project_id)))
      .for("update");

    if (!run) {
      return { ok: false as const, status: 404, code: "RUN_NOT_FOUND", error: "Run not found for project" };
    }
    const ownership = checkRunnerOwnershipAndLease(run, runnerId, now);
    if (!ownership.ok) return ownership;

    if (run.packageId !== input.package_id || !["SHIPPING", "DEPLOY_UNKNOWN"].includes(run.status)) {
      return {
        ok: false as const,
        status: 409,
        code: "SHIP_COMPLETE_REJECTED",
        error: `Run ${input.run_id} is not in SHIPPING/DEPLOY_UNKNOWN state for package ${input.package_id}`
      };
    }

    if (input.pending_self_update && project.slug !== SELF_IMPROVE_PROJECT_SLUG) {
      return {
        ok: false as const,
        status: 400,
        code: "INVALID_PENDING_SELF_UPDATE_PROJECT",
        error: `pending_self_update is only allowed for project "${SELF_IMPROVE_PROJECT_SLUG}"`
      };
    }

    const runUpdate: Partial<typeof runs.$inferInsert> = {
      status: "SHIPPED",
      runnerId: null,
      leaseExpiresAt: null,
      activePgid: null,
      updatedAt: now
    };
    if (input.rollback_target_sha !== undefined) {
      runUpdate.rollbackTargetSha = input.rollback_target_sha;
    }
    if (input.min_compatible_rollback_sha !== undefined) {
      runUpdate.minCompatibleRollbackSha = input.min_compatible_rollback_sha;
    }

    await tx.update(runs).set(runUpdate).where(eq(runs.id, run.id));
    await tx
      .update(packages)
      .set({
        status: "SHIPPED",
        shippedAt: input.pending_self_update ? null : now,
        updatedAt: now
      })
      .where(and(eq(packages.id, input.package_id), eq(packages.projectId, input.project_id)));
    if (!input.pending_self_update) {
      await completePortalItemsOnPackageShipTx(tx, {
        projectId: input.project_id,
        packageId: input.package_id,
        projectName: project.name,
        now
      });
    }
    await tx.delete(revisionDrafts).where(eq(revisionDrafts.runId, run.id));

    let stagingLockReleased = false;
    if (project.activeStagingRunId === run.id) {
      await tx
        .update(projects)
        .set({ activeStagingRunId: null })
        .where(eq(projects.id, project.id));
      stagingLockReleased = true;
    }

    if (input.pending_self_update) {
      const pendingPayload = {
        run_id: run.id,
        project_id: project.id,
        prev_sha: input.pending_self_update.prev_sha,
        new_sha: input.pending_self_update.new_sha,
        release_dir: input.pending_self_update.release_dir,
        prev_boot_id: input.pending_self_update.prev_boot_id ?? null,
        created_at: now.toISOString()
      };
      await tx
        .insert(systemState)
        .values({
          key: SYSTEM_STATE_PENDING_SELF_UPDATE_KEY,
          valueJson: pendingPayload,
          updatedAt: now
        })
        .onConflictDoUpdate({
          target: systemState.key,
          set: {
            valueJson: pendingPayload,
            updatedAt: now
          }
        });
    }

    return {
      ok: true as const,
      run_id: run.id,
      package_id: input.package_id,
      staging_lock_released: stagingLockReleased
    };
  });
}

export async function assertRunnerOwnsRun(
  db: ShipQueueDb,
  runnerId: string,
  runId: string,
  projectId: string,
  allowedStatuses?: readonly PackageRunStatus[]
): Promise<{ ok: true } | { ok: false; status: number; code: string; error: string }> {
  const now = new Date();
  const [run] = await db
    .select({
      id: runs.id,
      projectId: runs.projectId,
      runnerId: runs.runnerId,
      status: runs.status,
      leaseExpiresAt: runs.leaseExpiresAt
    })
    .from(runs)
    .where(and(eq(runs.id, runId), eq(runs.projectId, projectId)))
    .limit(1);

  if (!run) {
    return { ok: false, status: 404, code: "RUN_NOT_FOUND", error: "Run not found for project" };
  }
  const ownership = checkRunnerOwnershipAndLease(run, runnerId, now);
  if (!ownership.ok) return ownership;

  if (allowedStatuses && !allowedStatuses.includes(run.status)) {
    return {
      ok: false,
      status: 409,
      code: "INVALID_STATE_FOR_OPERATION",
      error: `Operation is not allowed in run status ${run.status}`
    };
  }
  return { ok: true };
}

export async function checkRunScopeConflicts(
  db: ShipQueueDb,
  runnerId: string,
  runId: string,
  input: z.infer<typeof checkScopeBodySchema>
): Promise<
  | {
      ok: true;
      data: {
        conflict: boolean;
        out_of_scope_files: string[];
        conflicting_files: string[];
        conflicting_run_ids: string[];
        merged_scope_files: string[];
      };
    }
  | { ok: false; status: number; code: string; error: string }
> {
  const now = new Date();
  return db.transaction(async (tx) => {
    const [runMeta] = await tx
      .select({ id: runs.id, projectId: runs.projectId })
      .from(runs)
      .where(eq(runs.id, runId))
      .limit(1);

    if (!runMeta) {
      return { ok: false as const, status: 404, code: "RUN_NOT_FOUND", error: "Run not found" };
    }

    // Canonical lock order: projects first (FOR NO KEY UPDATE), then runs
    await tx.execute(sql`SELECT id FROM projects WHERE id = ${runMeta.projectId} FOR NO KEY UPDATE`);

    const [run] = await tx.select().from(runs).where(eq(runs.id, runId)).for("update");
    if (!run) {
      return { ok: false as const, status: 404, code: "RUN_NOT_FOUND", error: "Run not found" };
    }

    const ownership = checkRunnerOwnershipAndLease(run, runnerId, now);
    if (!ownership.ok) return ownership;

    const reserved = buildNormalizedScopeSet(run.scopeFilesJson);
    const shared = buildNormalizedScopeSet(input.shared_merge_files);
    const outOfScopeSet = new Set<string>();
    for (const raw of input.changed_files) {
      const norm = normalizeScopePath(raw);
      if (!norm || shared.has(norm)) continue;
      if (!reserved.has(norm)) {
        outOfScopeSet.add(norm);
      }
    }

    const outOfScopeFiles = Array.from(outOfScopeSet).sort();
    if (outOfScopeFiles.length === 0) {
      return {
        ok: true as const,
        data: {
          conflict: false,
          out_of_scope_files: [],
          conflicting_files: [],
          conflicting_run_ids: [],
          merged_scope_files: Array.from(reserved).sort()
        }
      };
    }

    const peerRuns = await tx
      .select({ id: runs.id, scopeFilesJson: runs.scopeFilesJson })
      .from(runs)
      .where(
        and(
          eq(runs.projectId, run.projectId),
          inArray(runs.status, [...SCOPE_HOLDING_STATES]),
          sql`${runs.id} <> ${run.id}`
        )
      );

    const conflicts = findScopeConflicts(outOfScopeFiles, peerRuns, shared);
    const mergedScopeFiles = Array.from(new Set([...reserved, ...outOfScopeFiles])).sort();

    return {
      ok: true as const,
      data: {
        conflict: conflicts.conflictingFiles.length > 0,
        out_of_scope_files: outOfScopeFiles,
        conflicting_files: conflicts.conflictingFiles,
        conflicting_run_ids: conflicts.conflictingRunIds,
        merged_scope_files: mergedScopeFiles
      }
    };
  });
}

export async function transitionRun(
  db: ShipQueueDb,
  runnerId: string,
  input: z.infer<typeof transitionBodySchema>
): Promise<
  | { ok: true; run: ReturnType<typeof toPublicRunDto>; staging_lock_released: boolean }
  | {
      ok: false;
      status: number;
      code: string;
      error: string;
      details?: Record<string, unknown>;
    }
> {
  if (input.checkpoint && RESERVED_SERVER_CHECKPOINT_KEYS.has(input.checkpoint.step_key)) {
    return {
      ok: false,
      status: 403,
      code: "RESERVED_CHECKPOINT_KEY",
      error: `Checkpoint step_key "${input.checkpoint.step_key}" is reserved for server-side state`
    };
  }

  const now = new Date();
  const redactor = getWebSecretRedactor();

  return db.transaction(async (tx) => {
    const [runMeta] = await tx
      .select({ id: runs.id, projectId: runs.projectId })
      .from(runs)
      .where(eq(runs.id, input.run_id))
      .limit(1);

    if (!runMeta) {
      return { ok: false, status: 404, code: "RUN_NOT_FOUND", error: "Run not found" };
    }

    // Canonical lock order: projects first (FOR NO KEY UPDATE), then runs
    await tx.execute(sql`SELECT id FROM projects WHERE id = ${runMeta.projectId} FOR NO KEY UPDATE`);

    const [run] = await tx
      .select()
      .from(runs)
      .where(eq(runs.id, input.run_id))
      .for("update");

    if (!run) {
      return { ok: false, status: 404, code: "RUN_NOT_FOUND", error: "Run not found" };
    }

    if (OWNER_GATED_OR_TERMINAL_STATES.has(run.status)) {
      return {
        ok: false,
        status: 409,
        code: "OWNER_DECISION_REQUIRED",
        error: `Runner cannot transition directly out of ${run.status}; owner decision is required`
      };
    }

    const ownership = checkRunnerOwnershipAndLease(run, runnerId, now);
    if (!ownership.ok) {
      return ownership;
    }

    if (input.to_status === "SHIPPED") {
      return {
        ok: false,
        status: 409,
        code: "USE_SHIP_COMPLETE_ENDPOINT",
        error: "Direct transition to SHIPPED is forbidden; use /api/runner/ship-complete"
      };
    }

    const headChanged =
      input.head_commit_sha !== undefined && input.head_commit_sha !== run.headCommitSha;

    const sameStateMetadataUpdate =
      run.status === input.to_status &&
      (Boolean(input.release_lease) ||
        headChanged ||
        input.phase !== undefined ||
        input.checkpoint !== undefined ||
        input.active_pool_id !== undefined ||
        input.active_model !== undefined ||
        input.executor_families_json !== undefined ||
        input.scope_files_json !== undefined ||
        input.tier !== undefined ||
        input.local_eligible !== undefined);

    if (!sameStateMetadataUpdate && !canTransition(run.status, input.to_status)) {
      return {
        ok: false,
        status: 400,
        code: "INVALID_TRANSITION",
        error: `Transition ${run.status} -> ${input.to_status} is not allowed`
      };
    }

    if (input.to_status === "READY_FOR_STAGING" || input.to_status === "STAGING") {
      const verdictToCheck =
        input.premerge_verdict_json !== undefined
          ? input.premerge_verdict_json
          : headChanged
            ? null
            : run.premergeVerdictJson;
      if (!verdictToCheck || !isPremergeGreen(verdictToCheck)) {
        return {
          ok: false,
          status: 400,
          code: "PREMERGE_NOT_GREEN",
          error: `Transition to ${input.to_status} requires a green premerge_verdict_json`
        };
      }
    }

    // Atomic scope conflict check under project FOR UPDATE when entering EXECUTING from AUDITING
    if (run.status === "AUDITING" && input.to_status === "EXECUTING") {
      const effectiveScope = collectNormalizedScopePaths(
        input.scope_files_json !== undefined ? input.scope_files_json : run.scopeFilesJson
      );
      if (effectiveScope.length > 0) {
        const peerRuns = await tx
          .select({ id: runs.id, scopeFilesJson: runs.scopeFilesJson })
          .from(runs)
          .where(
            and(
              eq(runs.projectId, run.projectId),
              inArray(runs.status, [...SCOPE_HOLDING_STATES]),
              sql`${runs.id} <> ${run.id}`
            )
          );
        const conflicts = findScopeConflicts(
          effectiveScope,
          peerRuns,
          buildNormalizedScopeSet(input.shared_merge_files)
        );
        if (conflicts.conflictingFiles.length > 0) {
          return {
            ok: false,
            status: 409,
            code: "SCOPE_CONFLICT",
            error: `Scope overlaps active/waiting peer run(s) on: ${conflicts.conflictingFiles.join(", ")}`,
            details: {
              conflicting_files: conflicts.conflictingFiles,
              conflicting_run_ids: conflicts.conflictingRunIds
            }
          };
        }
      }
    }

    const staysActiveWithLease =
      isWorkingStateForRecovery(input.to_status) ||
      input.to_status === "SHIPPING" ||
      (input.to_status === "READY_FOR_STAGING" && !input.release_lease);
    const releasesLeaseForReclaim =
      Boolean(input.release_lease && input.to_status === "READY_FOR_STAGING") ||
      OWNER_GATED_OR_TERMINAL_STATES.has(input.to_status) ||
      input.to_status === "REVISION_QUEUED" ||
      input.to_status === "WAITING_QUOTA" ||
      input.to_status === "WAITING_SCOPE" ||
      (run.status === "SHIPPING" && input.to_status === "VERIFYING");

    const runUpdate: Partial<typeof runs.$inferInsert> = {
      status: input.to_status,
      updatedAt: now
    };
    if (releasesLeaseForReclaim) {
      runUpdate.runnerId = null;
      runUpdate.leaseExpiresAt = null;
      runUpdate.activePgid = null;
    } else if (!staysActiveWithLease) {
      runUpdate.leaseExpiresAt = null;
      runUpdate.activePgid = null;
    } else {
      if (input.to_status === "READY_FOR_STAGING") {
        runUpdate.activePgid = null;
      }
      if (run.leaseExpiresAt === null) {
        // Entering an active working/shipping/ready-stage state from a waiting state refreshes lease
        runUpdate.leaseExpiresAt = new Date(now.getTime() + DEFAULT_LEASE_TTL_SEC * 1000);
      }
    }
    if (input.to_status === "WAITING_QUOTA") {
      runUpdate.quotaOriginStatus = run.status === "WAITING_QUOTA" ? run.quotaOriginStatus : run.status;
      runUpdate.resumeAt = input.resume_at ? new Date(input.resume_at) : null;
    } else if (run.status === "WAITING_QUOTA") {
      runUpdate.quotaOriginStatus = null;
      runUpdate.resumeAt = null;
    } else if (input.resume_at !== undefined) {
      runUpdate.resumeAt = input.resume_at ? new Date(input.resume_at) : null;
    }
    if (input.active_pool_id !== undefined) runUpdate.activePoolId = input.active_pool_id;
    if (input.active_model !== undefined) runUpdate.activeModel = input.active_model;
    if (input.executor_families_json !== undefined) {
      runUpdate.executorFamiliesJson = Array.from(
        new Set(input.executor_families_json.map((f) => f.trim().toLowerCase()).filter(Boolean))
      );
    }
    if (input.scope_files_json !== undefined) {
      if (input.scope_files_json === null) {
        runUpdate.scopeFilesJson = null;
      } else if (input.to_status === "WAITING_SCOPE") {
        // Atomically merge existing scope_files_json + newly added/breaching paths (normalized, deduplicated)
        const existingNorm = collectNormalizedScopePaths(run.scopeFilesJson);
        const incomingNorm = collectNormalizedScopePaths(input.scope_files_json);
        runUpdate.scopeFilesJson = Array.from(new Set([...existingNorm, ...incomingNorm])).sort();
      } else {
        runUpdate.scopeFilesJson = Array.from(
          new Set(collectNormalizedScopePaths(input.scope_files_json))
        ).sort();
      }
    }
    if (input.tier !== undefined) runUpdate.tier = input.tier;
    if (input.local_eligible !== undefined) runUpdate.localEligible = input.local_eligible;
    if (input.head_commit_sha !== undefined) runUpdate.headCommitSha = input.head_commit_sha;
    if (input.base_trunk_sha !== undefined) runUpdate.baseTrunkSha = input.base_trunk_sha;
    if (input.stage_verified_sha !== undefined) {
      runUpdate.stageVerifiedSha = input.stage_verified_sha;
    } else if (
      input.to_status === "REVISION_QUEUED" ||
      (run.status === "SHIPPING" && input.to_status === "VERIFYING")
    ) {
      runUpdate.stageVerifiedSha = null;
    }
    if (input.plan_sha256 !== undefined) runUpdate.planSha256 = input.plan_sha256;
    if (input.stage_url !== undefined) {
      runUpdate.stageUrl =
        input.stage_url === null ? null : redactor.redactString(input.stage_url);
    }
    if (input.rollback_target_sha !== undefined) {
      runUpdate.rollbackTargetSha = input.rollback_target_sha;
    }
    if (input.min_compatible_rollback_sha !== undefined) {
      runUpdate.minCompatibleRollbackSha = input.min_compatible_rollback_sha;
    }
    if (input.premerge_verdict_json !== undefined) {
      runUpdate.premergeVerdictJson =
        input.premerge_verdict_json === null
          ? null
          : redactor.redactValue(input.premerge_verdict_json);
    } else if (PREMERGE_INVALIDATING_STATES.has(input.to_status) || headChanged) {
      runUpdate.premergeVerdictJson = null;
    }
    if (input.has_contract_migration !== undefined) {
      runUpdate.hasContractMigration = input.has_contract_migration;
    }

    const [updatedRun] = await tx
      .update(runs)
      .set(runUpdate)
      .where(eq(runs.id, run.id))
      .returning();

    if (!updatedRun) {
      return { ok: false, status: 500, code: "UPDATE_FAILED", error: "Failed to update run" };
    }

    if (run.status !== input.to_status) {
      if (run.status === "AUDITING") {
        await tx
          .delete(stepCheckpoints)
          .where(
            and(
              eq(stepCheckpoints.runId, run.id),
              eq(stepCheckpoints.stepKey, RE_AUDIT_SCOPE_HINT_STEP_KEY)
            )
          );
      }

      await tx
        .update(packages)
        .set({ status: input.to_status, updatedAt: now })
        .where(eq(packages.id, run.packageId));

      await recordPauseOriginTx(
        tx,
        run.id,
        run.status,
        input.to_status,
        updatedRun.headCommitSha,
        now
      );

      await syncIncidentStatusOnRunTransitionTx(tx, {
        packageId: run.packageId,
        runId: run.id,
        toStatus: input.to_status,
        reason: input.reason ?? null
      });

      if (input.to_status === "WAITING_QUOTA") {
        const [latestQuotaEv] = await tx
          .select({ eventType: runEvents.eventType })
          .from(runEvents)
          .where(
            and(
              eq(runEvents.runId, run.id),
              sql`${runEvents.eventType} IN ('quota.wait', 'quota.wake.resumed', 'quota.wake.re_audit', 'quota.wake.auto_sync_scheduled')`
            )
          )
          .orderBy(desc(runEvents.seq))
          .limit(1);

        if (latestQuotaEv?.eventType !== "quota.wait") {
          const safeReason = redactor.redactString(
            input.reason?.trim() || "Entered WAITING_QUOTA"
          );
          await appendRunEventTx(tx, {
            runId: run.id,
            projectId: run.projectId,
            eventType: "quota.wait",
            level: "warn",
            message: safeReason,
            payloadJson: {
              resume_at: input.resume_at ?? null,
              from_status: run.status
            }
          });
        }
      }

      if (input.to_status === "CANCELLED") {
        await unlinkPortalItemsOnPackageCancelTx(tx, {
          projectId: run.projectId,
          packageId: run.packageId,
          now
        });
      }
    }

    if (input.phase) {
      await tx
        .insert(runPhases)
        .values({
          runId: run.id,
          phaseIndex: input.phase.phase_index,
          title: input.phase.title,
          status: input.phase.status,
          executorModel: input.phase.executor_model ?? null,
          reviewerModel: input.phase.reviewer_model ?? null,
          commitSha: input.phase.commit_sha ?? null,
          durationMs: input.phase.duration_ms ?? null,
          inputTokens: input.phase.input_tokens ?? null,
          outputTokens: input.phase.output_tokens ?? null,
          updatedAt: now
        })
        .onConflictDoUpdate({
          target: [runPhases.runId, runPhases.phaseIndex],
          set: {
            title: input.phase.title,
            status: input.phase.status,
            executorModel: input.phase.executor_model ?? null,
            reviewerModel: input.phase.reviewer_model ?? null,
            commitSha: input.phase.commit_sha ?? null,
            durationMs: input.phase.duration_ms ?? null,
            inputTokens: input.phase.input_tokens ?? null,
            outputTokens: input.phase.output_tokens ?? null,
            updatedAt: now
          }
        });
    }

    if (input.to_status === "CONFLICT_BLOCKED" && input.conflict_base_sha) {
      const attemptedKey = `${updatedRun.headCommitSha ?? "null"}:${input.conflict_base_sha}`;
      await tx
        .insert(stepCheckpoints)
        .values({
          runId: run.id,
          stepKey: CONFLICT_AUTO_HEAL_STEP_KEY,
          commitSha: updatedRun.headCommitSha,
          payloadJson: {
            attempted_key: attemptedKey,
            current_base_sha: input.conflict_base_sha,
            at: now.toISOString()
          }
        })
        .onConflictDoUpdate({
          target: [stepCheckpoints.runId, stepCheckpoints.stepKey],
          set: {
            commitSha: updatedRun.headCommitSha,
            payloadJson: {
              attempted_key: attemptedKey,
              current_base_sha: input.conflict_base_sha,
              at: now.toISOString()
            }
          }
        });
    }

    if (input.checkpoint) {
      const safePayload =
        input.checkpoint.payload_json != null
          ? redactor.redactValue(input.checkpoint.payload_json)
          : null;
      await tx
        .insert(stepCheckpoints)
        .values({
          runId: run.id,
          stepKey: input.checkpoint.step_key,
          commitSha: input.checkpoint.commit_sha ?? null,
          payloadJson: safePayload
        })
        .onConflictDoUpdate({
          target: [stepCheckpoints.runId, stepCheckpoints.stepKey],
          set: {
            commitSha: input.checkpoint.commit_sha ?? null,
            payloadJson: safePayload
          }
        });
    }

    const shouldClearRevisionDraft =
      (run.status === "EXECUTING" &&
        input.to_status === "VERIFYING" &&
        (run.revisionNo > 0 || Boolean(input.checkpoint?.step_key?.startsWith("revision:")))) ||
      input.to_status === "SHIPPING" ||
      input.to_status === "CANCELLED" ||
      input.to_status === "FAILED" ||
      input.to_status === "NEEDS_RESCOPE";

    if (shouldClearRevisionDraft) {
      await tx.delete(revisionDrafts).where(eq(revisionDrafts.runId, run.id));
    }

    let stagingLockReleased = false;
    if (isStagingLockReleasedOnTransition(input.to_status)) {
      const released = await tx
        .update(projects)
        .set({ activeStagingRunId: null })
        .where(and(eq(projects.id, run.projectId), eq(projects.activeStagingRunId, run.id)))
        .returning({ id: projects.id });
      stagingLockReleased = released.length > 0;
    }

    return {
      ok: true,
      run: toPublicRunDto(updatedRun as unknown as Record<string, unknown>),
      staging_lock_released: stagingLockReleased
    };
  });
}

const REVISION_DRAFT_MUTABLE_STATES: readonly PackageRunStatus[] = [
  "STAGING",
  "AWAITING_ACCEPTANCE",
  "REVISION_QUEUED",
  "SHIPPING",
  "BLOCKED",
  "DEPLOY_UNKNOWN"
];

export interface RevisionDraftDto {
  run_id: string;
  chat_id: string | null;
  items: unknown[];
  updated_at: string | null;
}

export async function getRevisionDraft(
  db: ShipQueueDb,
  query: { runId?: string; chatId?: string; runnerId: string }
): Promise<
  | { ok: true; draft: RevisionDraftDto }
  | { ok: false; status: number; code: string; error: string }
> {
  if (query.runId) {
    const [run] = await db
      .select({ id: runs.id, runnerId: runs.runnerId })
      .from(runs)
      .where(eq(runs.id, query.runId))
      .limit(1);
    if (!run) {
      return { ok: false, status: 404, code: "RUN_NOT_FOUND", error: "Run not found" };
    }
    if (run.runnerId !== null && run.runnerId !== query.runnerId) {
      return {
        ok: false,
        status: 409,
        code: "RUNNER_MISMATCH",
        error: "Run is owned by a different runner"
      };
    }

    const [draft] = await db
      .select()
      .from(revisionDrafts)
      .where(eq(revisionDrafts.runId, query.runId))
      .limit(1);

    return {
      ok: true,
      draft: {
        run_id: query.runId,
        chat_id: draft?.chatId ?? null,
        items: Array.isArray(draft?.itemsJson) ? draft.itemsJson : [],
        updated_at: draft?.updatedAt ? draft.updatedAt.toISOString() : null
      }
    };
  }

  if (query.chatId) {
    const rows = await db
      .select({
        runId: revisionDrafts.runId,
        chatId: revisionDrafts.chatId,
        itemsJson: revisionDrafts.itemsJson,
        updatedAt: revisionDrafts.updatedAt
      })
      .from(revisionDrafts)
      .innerJoin(runs, eq(revisionDrafts.runId, runs.id))
      .where(
        and(
          eq(revisionDrafts.chatId, query.chatId),
          eq(runs.status, "AWAITING_ACCEPTANCE"),
          or(isNull(runs.runnerId), eq(runs.runnerId, query.runnerId))
        )
      )
      .orderBy(desc(revisionDrafts.updatedAt))
      .limit(1);

    const draft = rows[0];
    if (!draft) {
      return {
        ok: false,
        status: 404,
        code: "DRAFT_NOT_FOUND",
        error: "No active revision draft found for chat"
      };
    }

    return {
      ok: true,
      draft: {
        run_id: draft.runId,
        chat_id: draft.chatId,
        items: Array.isArray(draft.itemsJson) ? draft.itemsJson : [],
        updated_at: draft.updatedAt.toISOString()
      }
    };
  }

  return {
    ok: false,
    status: 400,
    code: "QUERY_REQUIRED",
    error: "Either run_id or chat_id query parameter is required"
  };
}

export async function saveRevisionDraft(
  db: ShipQueueDb,
  runnerId: string,
  input: z.infer<typeof saveRevisionDraftBodySchema>
): Promise<
  | { ok: true; draft: RevisionDraftDto }
  | { ok: false; status: number; code: string; error: string }
> {
  const now = new Date();
  const redactor = getWebSecretRedactor();
  const sanitizedIncoming = input.items.map((item) => {
    const redacted = redactor.redactValue(item);
    return {
      ...redacted,
      at: redacted.at ?? now.toISOString()
    };
  });

  return db.transaction(async (tx) => {
    const [run] = await tx
      .select({ id: runs.id, runnerId: runs.runnerId, status: runs.status })
      .from(runs)
      .where(eq(runs.id, input.run_id))
      .limit(1);

    if (!run) {
      return { ok: false as const, status: 404, code: "RUN_NOT_FOUND", error: "Run not found" };
    }
    if (run.runnerId !== null && run.runnerId !== runnerId) {
      return {
        ok: false as const,
        status: 409,
        code: "RUNNER_MISMATCH",
        error: "Run is owned by a different runner"
      };
    }
    if (!REVISION_DRAFT_MUTABLE_STATES.includes(run.status)) {
      return {
        ok: false as const,
        status: 409,
        code: "INVALID_STATE_FOR_OPERATION",
        error: `Revision drafts cannot be modified in run status ${run.status}`
      };
    }

    let nextItems: unknown[] = sanitizedIncoming;
    if (input.append) {
      const [existing] = await tx
        .select()
        .from(revisionDrafts)
        .where(eq(revisionDrafts.runId, input.run_id))
        .for("update");
      const prevItems = Array.isArray(existing?.itemsJson) ? existing.itemsJson : [];
      nextItems = [...prevItems, ...sanitizedIncoming];
    }

    const [saved] = await tx
      .insert(revisionDrafts)
      .values({
        runId: input.run_id,
        chatId: input.chat_id,
        itemsJson: nextItems,
        updatedAt: now
      })
      .onConflictDoUpdate({
        target: revisionDrafts.runId,
        set: {
          chatId: input.chat_id,
          itemsJson: nextItems,
          updatedAt: now
        }
      })
      .returning();

    if (!saved) {
      return {
        ok: false as const,
        status: 500,
        code: "DRAFT_SAVE_FAILED",
        error: "Failed to persist revision draft"
      };
    }

    return {
      ok: true as const,
      draft: {
        run_id: saved.runId,
        chat_id: saved.chatId,
        items: Array.isArray(saved.itemsJson) ? saved.itemsJson : [],
        updated_at: saved.updatedAt.toISOString()
      }
    };
  });
}

export async function deleteRevisionDraft(
  db: ShipQueueDb,
  runnerId: string,
  runId: string
): Promise<
  | { ok: true; deleted: boolean; run_id: string }
  | { ok: false; status: number; code: string; error: string }
> {
  const [run] = await db
    .select({ id: runs.id, runnerId: runs.runnerId, status: runs.status })
    .from(runs)
    .where(eq(runs.id, runId))
    .limit(1);

  if (!run) {
    return { ok: false, status: 404, code: "RUN_NOT_FOUND", error: "Run not found" };
  }
  if (run.runnerId !== null && run.runnerId !== runnerId) {
    return {
      ok: false,
      status: 409,
      code: "RUNNER_MISMATCH",
      error: "Run is owned by a different runner"
    };
  }
  if (!REVISION_DRAFT_MUTABLE_STATES.includes(run.status)) {
    return {
      ok: false,
      status: 409,
      code: "INVALID_STATE_FOR_OPERATION",
      error: `Revision drafts cannot be deleted in run status ${run.status}`
    };
  }

  const removed = await db
    .delete(revisionDrafts)
    .where(eq(revisionDrafts.runId, runId))
    .returning({ runId: revisionDrafts.runId });

  return {
    ok: true,
    deleted: removed.length > 0,
    run_id: runId
  };
}

export type { PublicExternalGateDto };

export interface PublicRunEventSummaryDto {
  id: number;
  seq: number;
  event_type: string;
  level: string;
  message: string;
  payload_json: Record<string, unknown> | null;
  created_at: string;
}

export interface EnrichedPublicExternalGateDto extends PublicExternalGateDto {
  waiting_on_keys: string[];
  is_blocking_now: boolean;
}

export interface PendingGateCardDto {
  gate: EnrichedPublicExternalGateDto;
  package: ReturnType<typeof toPublicPackageDto>;
  project: ReturnType<typeof toPublicProjectDto>;
  waiting_on_keys: string[];
  is_blocking_now: boolean;
}

async function computeWaitingOnKeysByPackage(
  db: ShipQueueDb,
  packageIds: readonly string[]
): Promise<Map<string, string[]>> {
  const result = new Map<string, string[]>();
  if (packageIds.length === 0) return result;

  const uniqueIds = Array.from(new Set(packageIds));
  const depRows = await db
    .select({
      packageId: packageDependencies.packageId,
      depKey: packages.key,
      depStatus: packages.status
    })
    .from(packageDependencies)
    .innerJoin(packages, eq(packageDependencies.dependsOnPackageId, packages.id))
    .where(inArray(packageDependencies.packageId, uniqueIds))
    .orderBy(asc(packages.createdAt), asc(packages.key));

  for (const row of depRows) {
    if (row.depStatus === "SHIPPED") continue;
    const list = result.get(row.packageId) ?? [];
    if (!list.includes(row.depKey)) {
      list.push(row.depKey);
    }
    result.set(row.packageId, list);
  }
  return result;
}

export function toPublicExternalGateDto(
  row: typeof externalGates.$inferSelect
): PublicExternalGateDto {
  return serializePublicExternalGateDto(
    row as unknown as Record<string, unknown>,
    getWebSecretRedactor()
  );
}

export async function getRunnerRunContext(
  db: ShipQueueDb,
  runnerId: string,
  runId: string
): Promise<
  | {
      ok: true;
      data: {
        run: ReturnType<typeof toPublicRunDto>;
        package: ReturnType<typeof toPublicPackageDto>;
        project: ReturnType<typeof toPublicProjectDto>;
        checkpoints: Array<{
          step_key: string;
          commit_sha: string | null;
          payload_json: Record<string, unknown> | null;
        }>;
        approved_protected_commit_sha: string | null;
        approved_data_migration: boolean;
        external_gates: PublicExternalGateDto[];
        revision_draft: unknown[];
      };
    }
  | { ok: false; status: number; code: string; error: string }
> {
  const [run] = await db.select().from(runs).where(eq(runs.id, runId)).limit(1);
  if (!run) {
    return { ok: false, status: 404, code: "RUN_NOT_FOUND", error: "Run not found" };
  }
  if (run.runnerId !== null && run.runnerId !== runnerId) {
    return {
      ok: false,
      status: 409,
      code: "RUNNER_MISMATCH",
      error: "Run is owned by a different runner"
    };
  }

  const [[pkg], [project], extras] = await Promise.all([
    db.select().from(packages).where(eq(packages.id, run.packageId)).limit(1),
    db.select().from(projects).where(eq(projects.id, run.projectId)).limit(1),
    fetchClaimExtras(db, run.id, run.packageId)
  ]);

  if (!pkg || !project) {
    return { ok: false, status: 404, code: "RUN_CONTEXT_INCOMPLETE", error: "Run package or project missing" };
  }

  return {
    ok: true,
    data: {
      run: toPublicRunDto(run as unknown as Record<string, unknown>),
      package: toPublicPackageDto(pkg as unknown as Record<string, unknown>),
      project: toPublicProjectDto(project as unknown as Record<string, unknown>),
      checkpoints: extras.checkpoints,
      approved_protected_commit_sha: extras.approved_protected_commit_sha,
      approved_data_migration: extras.approved_data_migration,
      external_gates: extras.external_gates,
      revision_draft: extras.revision_draft
    }
  };
}

export interface PendingCardDto {
  run: ReturnType<typeof toPublicRunDto>;
  package: ReturnType<typeof toPublicPackageDto>;
  project: ReturnType<typeof toPublicProjectDto>;
  checkpoints: Array<{
    step_key: string;
    commit_sha: string | null;
    payload_json: Record<string, unknown> | null;
  }>;
  external_gates: EnrichedPublicExternalGateDto[];
  latest_event: PublicRunEventSummaryDto | null;
}

export async function listPendingCards(
  db: ShipQueueDb,
  runnerId: string,
  projectSlugs?: readonly string[],
  options?: { include_future_gates?: boolean }
): Promise<{
  cards: PendingCardDto[];
  pending_gates: PendingGateCardDto[];
  future_gates_count: number;
}> {
  const projectRows =
    projectSlugs && projectSlugs.length > 0
      ? await db.select().from(projects).where(inArray(projects.slug, [...projectSlugs]))
      : await db.select().from(projects);

  if (projectRows.length === 0) {
    return { cards: [], pending_gates: [], future_gates_count: 0 };
  }

  const projectById = new Map(projectRows.map((p) => [p.id, p]));
  const projectIds = projectRows.map((p) => p.id);

  // Select strictly the latest run per package (DISTINCT ON package_id ORDER BY attempt_no DESC, created_at DESC)
  // excluding SHIPPED / CANCELLED packages and runs, capped at PENDING_CARDS_LIMIT.
  const latestRunRows = await db.execute<{ id: string }>(sql`
    SELECT latest.id
    FROM (
      SELECT DISTINCT ON (r.package_id)
        r.id,
        r.package_id,
        r.project_id,
        r.status,
        r.runner_id,
        r.updated_at
      FROM runs r
      WHERE r.project_id IN (${sql.join(
        projectIds.map((id) => sql`${id}`),
        sql`, `
      )})
      ORDER BY r.package_id, r.attempt_no DESC, r.created_at DESC
    ) latest
    INNER JOIN packages p ON p.id = latest.package_id
    WHERE latest.status IN (${sql.join(
      PENDING_CARD_STATUSES.map((s) => sql`${s}`),
      sql`, `
    )})
      AND latest.status NOT IN ('SHIPPED', 'CANCELLED', 'PAUSED')
      AND p.status NOT IN ('SHIPPED', 'CANCELLED', 'PAUSED')
      AND (latest.runner_id IS NULL OR latest.runner_id = ${runnerId})
    ORDER BY latest.updated_at ASC
    LIMIT ${PENDING_CARDS_LIMIT}
  `);

  const latestRunIds = latestRunRows.rows.map((r) => r.id);
  const cards: PendingCardDto[] = [];

  if (latestRunIds.length > 0) {
    const candidateRuns = await db
      .select()
      .from(runs)
      .where(inArray(runs.id, latestRunIds))
      .orderBy(asc(runs.updatedAt));

    const pkgIds = Array.from(new Set(candidateRuns.map((r) => r.packageId)));
    const runIds = candidateRuns.map((r) => r.id);

    // Batch queries (0 N+1)
    const [pkgRows, checkpointRows, gateRows, latestEventRows] = await Promise.all([
      db.select().from(packages).where(inArray(packages.id, pkgIds)),
      db
        .select()
        .from(stepCheckpoints)
        .where(inArray(stepCheckpoints.runId, runIds))
        .orderBy(asc(stepCheckpoints.createdAt)),
      db
        .select()
        .from(externalGates)
        .where(inArray(externalGates.packageId, pkgIds))
        .orderBy(asc(externalGates.createdAt)),
      db.execute<{
        id: number | string;
        run_id: string;
        seq: number | string;
        event_type: string;
        level: string;
        message: string;
        payload_json: Record<string, unknown> | null;
        created_at: Date | string;
      }>(sql`
        SELECT DISTINCT ON (re.run_id)
          re.id,
          re.run_id,
          re.seq,
          re.event_type,
          re.level,
          re.message,
          re.payload_json,
          re.created_at
        FROM run_events re
        WHERE re.run_id IN (${sql.join(
          runIds.map((id) => sql`${id}`),
          sql`, `
        )})
        ORDER BY re.run_id, re.seq DESC
      `)
    ]);

    const pkgById = new Map(pkgRows.map((p) => [p.id, p]));
    const checkpointsByRun = new Map<string, typeof checkpointRows>();
    for (const cp of checkpointRows) {
      const list = checkpointsByRun.get(cp.runId) ?? [];
      list.push(cp);
      checkpointsByRun.set(cp.runId, list);
    }

    const gatesByPkg = new Map<string, typeof gateRows>();
    for (const gate of gateRows) {
      const list = gatesByPkg.get(gate.packageId) ?? [];
      list.push(gate);
      gatesByPkg.set(gate.packageId, list);
    }

    const latestEventByRun = new Map<string, PublicRunEventSummaryDto>();
    for (const ev of latestEventRows.rows) {
      const createdAtIso =
        ev.created_at instanceof Date
          ? ev.created_at.toISOString()
          : new Date(String(ev.created_at)).toISOString();
      latestEventByRun.set(ev.run_id, {
        id: Number(ev.id),
        seq: Number(ev.seq),
        event_type: ev.event_type,
        level: ev.level,
        message: ev.message,
        payload_json: ev.payload_json ?? null,
        created_at: createdAtIso
      });
    }

    const waitingOnByRunPkg = await computeWaitingOnKeysByPackage(db, pkgIds);

    for (const run of candidateRuns) {
      const project = projectById.get(run.projectId);
      const pkg = pkgById.get(run.packageId);
      if (!project || !pkg) continue;

      const cps = checkpointsByRun.get(run.id) ?? [];
      const gates = gatesByPkg.get(run.packageId) ?? [];
      const waitingOnKeys = waitingOnByRunPkg.get(run.packageId) ?? [];
      const isRunNonBlockable =
        NON_BLOCKABLE_STATUSES.has(run.status) || NON_BLOCKABLE_STATUSES.has(pkg.status);
      cards.push({
        run: toPublicRunDto(run as unknown as Record<string, unknown>),
        package: toPublicPackageDto(pkg as unknown as Record<string, unknown>),
        project: toPublicProjectDto(project as unknown as Record<string, unknown>),
        checkpoints: cps.map((c) => ({
          step_key: c.stepKey,
          commit_sha: c.commitSha,
          payload_json: c.payloadJson
        })),
        external_gates: gates.map((g) => {
          const baseDto = toPublicExternalGateDto(g);
          return {
            ...baseDto,
            waiting_on_keys: waitingOnKeys,
            is_blocking_now:
              !isRunNonBlockable && baseDto.status === "pending" && waitingOnKeys.length === 0
          };
        }),
        latest_event: latestEventByRun.get(run.id) ?? null
      });
    }
  }

  // Pending external_gates for QUEUED packages without an active run
  const pendingGateRows = await db
    .select({
      gate: externalGates,
      pkg: packages
    })
    .from(externalGates)
    .innerJoin(packages, eq(externalGates.packageId, packages.id))
    .where(
      and(
        inArray(packages.projectId, projectIds),
        eq(packages.status, "QUEUED"),
        eq(externalGates.status, "pending"),
        sql`NOT EXISTS (
          SELECT 1 FROM runs r
          WHERE r.package_id = ${packages.id}
            AND r.status NOT IN ('QUEUED', 'SHIPPED', 'CANCELLED', 'FAILED', 'NEEDS_RESCOPE')
        )`
      )
    )
    .orderBy(asc(externalGates.createdAt));

  const waitingOnByGatePkg = await computeWaitingOnKeysByPackage(
    db,
    pendingGateRows.map((r) => r.pkg.id)
  );

  const blockingGates: PendingGateCardDto[] = [];
  const futureGates: PendingGateCardDto[] = [];
  for (const row of pendingGateRows) {
    const project = projectById.get(row.pkg.projectId);
    if (!project) continue;
    const waitingOnKeys = waitingOnByGatePkg.get(row.pkg.id) ?? [];
    const baseGate = toPublicExternalGateDto(row.gate);
    const isBlockingNow = baseGate.status === "pending" && waitingOnKeys.length === 0;
    const cardItem: PendingGateCardDto = {
      gate: {
        ...baseGate,
        waiting_on_keys: waitingOnKeys,
        is_blocking_now: isBlockingNow
      },
      package: toPublicPackageDto(row.pkg as unknown as Record<string, unknown>),
      project: toPublicProjectDto(project as unknown as Record<string, unknown>),
      waiting_on_keys: waitingOnKeys,
      is_blocking_now: isBlockingNow
    };
    if (isBlockingNow) {
      blockingGates.push(cardItem);
    } else {
      futureGates.push(cardItem);
    }
  }

  let futureGatesInRunCards = 0;
  for (const c of cards) {
    if (NON_BLOCKABLE_STATUSES.has(c.run.status) || NON_BLOCKABLE_STATUSES.has(c.package.status)) {
      continue;
    }
    for (const g of c.external_gates) {
      if (g.status === "pending" && !g.is_blocking_now) {
        futureGatesInRunCards += 1;
      }
    }
  }

  const pendingGates = options?.include_future_gates
    ? [...blockingGates, ...futureGates].slice(0, PENDING_CARDS_LIMIT)
    : blockingGates.slice(0, PENDING_CARDS_LIMIT);

  return {
    cards,
    pending_gates: pendingGates,
    future_gates_count: futureGates.length + futureGatesInRunCards
  };
}

export async function listProviderHealth(db: ShipQueueDb) {
  const redactor = getWebSecretRedactor();
  const rows = await db.select().from(providerHealth).orderBy(asc(providerHealth.poolId));
  return rows.map((row) => {
    const dto = toPublicProviderHealthDto(row as unknown as Record<string, unknown>);
    return {
      ...dto,
      last_error: dto.last_error == null ? null : redactor.redactString(dto.last_error)
    };
  });
}

export async function upsertProviderHealth(
  db: ShipQueueDb,
  input: z.infer<typeof upsertProviderHealthBodySchema>
) {
  const now = new Date();
  const redactor = getWebSecretRedactor();
  const safeLastError =
    input.last_error == null ? null : redactor.redactString(input.last_error).slice(0, 2000);

  const insertValues: typeof providerHealth.$inferInsert = {
    poolId: input.pool_id,
    adapter: input.adapter,
    family: input.family,
    status: input.status,
    cooldownUntil: input.cooldown_until ? new Date(input.cooldown_until) : null,
    remaining5hPct: input.remaining_5h_pct ?? null,
    remainingWeeklyPct: input.remaining_weekly_pct ?? null,
    consecutiveFailures: input.consecutive_failures ?? 0,
    lastError: safeLastError,
    lastProbeAt: input.last_probe_at ? new Date(input.last_probe_at) : null,
    probeRequestedAt: null,
    updatedAt: now
  };

  const updateSet: Partial<typeof providerHealth.$inferInsert> = {
    adapter: input.adapter,
    family: input.family,
    status: input.status,
    updatedAt: now
  };
  if (input.cooldown_until !== undefined) {
    updateSet.cooldownUntil = input.cooldown_until ? new Date(input.cooldown_until) : null;
  }
  if (input.remaining_5h_pct !== undefined) {
    updateSet.remaining5hPct = input.remaining_5h_pct;
  }
  if (input.remaining_weekly_pct !== undefined) {
    updateSet.remainingWeeklyPct = input.remaining_weekly_pct;
  }
  if (input.consecutive_failures !== undefined) {
    updateSet.consecutiveFailures = input.consecutive_failures;
  }
  if (input.last_error !== undefined) {
    updateSet.lastError = safeLastError;
  }
  if (input.last_probe_at !== undefined) {
    updateSet.lastProbeAt = input.last_probe_at ? new Date(input.last_probe_at) : null;
  }
  if (input.clear_probe_request) {
    updateSet.probeRequestedAt = null;
  }

  const [row] = await db
    .insert(providerHealth)
    .values(insertValues)
    .onConflictDoUpdate({
      target: providerHealth.poolId,
      set: updateSet
    })
    .returning();

  if (!row) {
    throw new Error(`Failed to upsert provider_health for pool ${input.pool_id}`);
  }

  return toPublicProviderHealthDto(row as unknown as Record<string, unknown>);
}

type WaitingQuotaRole = "implement" | "audit" | "review" | "premerge";

function inferWaitingQuotaRole(
  quotaOriginStatus: PackageRunStatus | null,
  eventPayload: Record<string, unknown> | null,
  eventMessage: string | null
): WaitingQuotaRole {
  const explicitRole = eventPayload?.waiting_role;
  if (
    explicitRole === "implement" ||
    explicitRole === "audit" ||
    explicitRole === "review" ||
    explicitRole === "premerge"
  ) {
    return explicitRole;
  }

  if (eventMessage) {
    const forRoleMatch = /\bfor\s+(implement|audit)\//i.exec(eventMessage);
    if (forRoleMatch?.[1]) {
      return forRoleMatch[1].toLowerCase() as WaitingQuotaRole;
    }
    const cloudRevMatch = /\b(?:cloud|independent)\s+(review|premerge)\s+pools\b/i.exec(
      eventMessage
    );
    if (cloudRevMatch?.[1]) {
      return cloudRevMatch[1].toLowerCase() as WaitingQuotaRole;
    }
  }

  if (quotaOriginStatus === "AUDITING") return "audit";
  if (quotaOriginStatus === "PREMERGE") return "premerge";
  return "implement";
}

function canSnapshotSatisfyRole(params: {
  role: WaitingQuotaRole;
  tier: "standard" | "complex";
  localEligible: boolean;
  executorFamilies: ReadonlySet<string>;
  snapshot: z.infer<typeof wakeWaitingQuotaRoutingSnapshotSchema>;
}): boolean {
  const { role, tier, localEligible, executorFamilies, snapshot } = params;
  const minIndependent = snapshot.min_independent_review_families;
  const cloudReviewFamilies = new Set(
    snapshot.non_disabled_cloud_review_families.map((f) => f.trim().toLowerCase()).filter(Boolean)
  );
  const cloudPremergeFamilies = new Set(
    snapshot.non_disabled_cloud_premerge_families.map((f) => f.trim().toLowerCase()).filter(Boolean)
  );

  if (role === "review" || role === "premerge") {
    return snapshot.healthy_pools.some((pool) => {
      if (!pool.roles.includes(role)) return false;
      const fam = pool.family.trim().toLowerCase();
      return !executorFamilies.has(fam);
    });
  }

  return snapshot.healthy_pools.some((pool) => {
    if (!pool.roles.includes(role)) return false;
    if (pool.local_fallback && role === "implement") {
      if (tier === "complex" || !localEligible) return false;
    }
    if (role === "implement") {
      const fam = pool.family.trim().toLowerCase();
      if (!executorFamilies.has(fam)) {
        const nextExec = new Set([...executorFamilies, fam]);
        const remRev = Array.from(cloudReviewFamilies).filter((f) => !nextExec.has(f));
        const remPm = Array.from(cloudPremergeFamilies).filter((f) => !nextExec.has(f));
        if (remRev.length < minIndependent || remPm.length < minIndependent) {
          return false;
        }
      }
    }
    return true;
  });
}

export async function wakeWaitingQuotaRuns(
  db: ShipQueueDb,
  input: z.infer<typeof wakeWaitingQuotaBodySchema> = {}
): Promise<{ woken_run_ids: string[]; re_audit_run_ids: string[] }> {
  const now = new Date();
  const hasRecoveredPools = Boolean(input.recovered_pool_ids && input.recovered_pool_ids.length > 0);
  const wakeAllEligible = Boolean(input.force || hasRecoveredPools);

  return db.transaction(async (tx) => {
    const projectRows = input.project_slugs?.length
      ? await tx
          .select()
          .from(projects)
          .where(inArray(projects.slug, input.project_slugs))
          .orderBy(asc(projects.id))
      : await tx.select().from(projects).orderBy(asc(projects.id));

    const wokenRunIds: string[] = [];
    const reAuditRunIds: string[] = [];

    for (const projMeta of projectRows) {
      // Canonical lock order: projects first, then runs
      const [project] = await tx
        .select()
        .from(projects)
        .where(eq(projects.id, projMeta.id))
        .for("update");
      if (!project) continue;

      const waitingRuns = await tx
        .select()
        .from(runs)
        .where(and(eq(runs.projectId, project.id), eq(runs.status, "WAITING_QUOTA")))
        .orderBy(asc(runs.updatedAt), asc(runs.id))
        .for("update");

      const currentBaseSha = input.base_ref_sha_by_project?.[project.slug];

      for (const run of waitingRuns) {
        const trunkMoved = Boolean(
          currentBaseSha &&
            run.baseTrunkSha &&
            run.baseTrunkSha !== currentBaseSha
        );

        if (!input.force && input.routing_snapshot) {
          // Level-triggered evaluation against live healthy pools: wakes immediately whenever a
          // compatible pool is healthy (even across runner restarts where recovered_pool_ids is empty
          // or resume_at was null/future), and stays asleep when no compatible pool is healthy.
          const [latestQuotaLifecycleEvent] = await tx
            .select({
              eventType: runEvents.eventType,
              message: runEvents.message,
              payloadJson: runEvents.payloadJson
            })
            .from(runEvents)
            .where(
              and(
                eq(runEvents.runId, run.id),
                sql`${runEvents.eventType} IN ('quota.wait', 'quota.wake.resumed', 'quota.wake.re_audit', 'quota.wake.auto_sync_scheduled')`
              )
            )
            .orderBy(desc(runEvents.seq))
            .limit(1);

          const activeQuotaWaitEvent =
            latestQuotaLifecycleEvent?.eventType === "quota.wait"
              ? latestQuotaLifecycleEvent
              : null;

          const waitingRole = inferWaitingQuotaRole(
            run.quotaOriginStatus,
            activeQuotaWaitEvent?.payloadJson ?? null,
            activeQuotaWaitEvent?.message ?? null
          );
          const runTier = run.tier === "complex" ? "complex" : "standard";
          const runLocalEligible = Boolean(run.localEligible);
          const execFamilies = new Set(
            (Array.isArray(run.executorFamiliesJson) ? run.executorFamiliesJson : [])
              .map((f) => String(f).trim().toLowerCase())
              .filter(Boolean)
          );

          let canRunNow = false;
          if (trunkMoved && run.revisionNo === 0) {
            // Re-audit resets executorFamilies to [] and runs AUDITING (or 0-token clean-scope skip into EXECUTING)
            const auditOk = canSnapshotSatisfyRole({
              role: "audit",
              tier: runTier,
              localEligible: false,
              executorFamilies: new Set(),
              snapshot: input.routing_snapshot
            });
            const nextStepOk =
              waitingRole === "implement"
                ? canSnapshotSatisfyRole({
                    role: "implement",
                    tier: runTier,
                    localEligible: runLocalEligible,
                    executorFamilies: new Set(),
                    snapshot: input.routing_snapshot
                  })
                : true;
            canRunNow = auditOk && nextStepOk;
          } else {
            canRunNow = canSnapshotSatisfyRole({
              role: waitingRole,
              tier: runTier,
              localEligible: runLocalEligible,
              executorFamilies: execFamilies,
              snapshot: input.routing_snapshot
            });
          }

          if (!canRunNow) {
            continue;
          }
        } else {
          // Legacy timer/recovered_pool_ids behavior when routing_snapshot is omitted (or force=true)
          // runs with resume_at IS NULL (e.g. exhausted / 402) only wake on explicit force or recovered_pool_ids
          const resumeReady =
            wakeAllEligible ||
            (run.resumeAt !== null && run.resumeAt.getTime() <= now.getTime());
          if (!resumeReady) continue;
        }

        if (trunkMoved) {
          if (hasCommittedBranchWork(run)) {
            // Preserve committed branch work and owner feedback; wake into EXECUTING (or VERIFYING) for automatic trunk sync
            const syncTargetStatus: PackageRunStatus =
              run.quotaOriginStatus === "VERIFYING" || run.quotaOriginStatus === "PREMERGE"
                ? "VERIFYING"
                : "EXECUTING";

            await tx
              .update(runs)
              .set({
                status: syncTargetStatus,
                runnerId: null,
                leaseExpiresAt: null,
                activePgid: null,
                quotaOriginStatus: null,
                resumeAt: null,
                premergeVerdictJson: null,
                stageVerifiedSha: null,
                stageUrl: null,
                updatedAt: now
              })
              .where(eq(runs.id, run.id));

            await tx
              .update(packages)
              .set({ status: syncTargetStatus, updatedAt: now })
              .where(eq(packages.id, run.packageId));

            await appendRunEventTx(tx, {
              runId: run.id,
              projectId: project.id,
              eventType: "quota.wake.auto_sync_scheduled",
              level: "info",
              message: `Woke from WAITING_QUOTA into ${syncTargetStatus} for automatic trunk sync (${run.baseTrunkSha?.slice(0, 12)} -> ${currentBaseSha?.slice(0, 12)})`,
              payloadJson: {
                revision_no: run.revisionNo,
                target_status: syncTargetStatus,
                previous_base_sha: run.baseTrunkSha,
                current_base_sha: currentBaseSha,
                head_commit_sha: run.headCommitSha,
                recovered_pool_ids: input.recovered_pool_ids ?? []
              }
            });

            wokenRunIds.push(run.id);
            continue;
          }

          const previousScopeFiles = collectNormalizedScopePaths(run.scopeFilesJson);
          const previousBaseSha = run.baseTrunkSha;
          const previousPlanSha256 = run.planSha256;

          await tx
            .update(runs)
            .set({
              status: "AUDITING",
              runnerId: null,
              leaseExpiresAt: null,
              activePgid: null,
              quotaOriginStatus: null,
              resumeAt: null,
              baseTrunkSha: null,
              headCommitSha: null,
              planSha256: null,
              premergeVerdictJson: null,
              scopeFilesJson: null,
              executorFamiliesJson: [],
              stageVerifiedSha: null,
              stageUrl: null,
              hasContractMigration: false,
              updatedAt: now
            })
            .where(eq(runs.id, run.id));

          await tx
            .update(packages)
            .set({ status: "AUDITING", updatedAt: now })
            .where(eq(packages.id, run.packageId));

          // Clear stale audit and phase:* checkpoints when trunk moved
          await tx
            .delete(stepCheckpoints)
            .where(
              and(
                eq(stepCheckpoints.runId, run.id),
                sql`(${stepCheckpoints.stepKey} = 'audit' OR ${stepCheckpoints.stepKey} LIKE 'phase:%')`
              )
            );

          if (previousScopeFiles.length > 0 && previousBaseSha) {
            const hintPayload = {
              previous_base_sha: previousBaseSha,
              previous_plan_sha256: previousPlanSha256,
              previous_scope_files: previousScopeFiles,
              previous_tier: run.tier ?? "standard",
              previous_local_eligible: Boolean(run.localEligible),
              at: now.toISOString()
            };
            await tx
              .insert(stepCheckpoints)
              .values({
                runId: run.id,
                stepKey: RE_AUDIT_SCOPE_HINT_STEP_KEY,
                commitSha: previousBaseSha,
                payloadJson: hintPayload
              })
              .onConflictDoUpdate({
                target: [stepCheckpoints.runId, stepCheckpoints.stepKey],
                set: {
                  commitSha: previousBaseSha,
                  payloadJson: hintPayload
                }
              });
          }

          await appendRunEventTx(tx, {
            runId: run.id,
            projectId: project.id,
            eventType: "quota.wake.re_audit",
            level: "info",
            message: `Woke from WAITING_QUOTA into AUDITING because base_ref moved (${run.baseTrunkSha?.slice(0, 12)} -> ${currentBaseSha?.slice(0, 12)})`,
            payloadJson: {
              previous_base_sha: run.baseTrunkSha,
              current_base_sha: currentBaseSha,
              recovered_pool_ids: input.recovered_pool_ids ?? []
            }
          });

          wokenRunIds.push(run.id);
          reAuditRunIds.push(run.id);
          continue;
        }

        const originStatus: PackageRunStatus =
          run.quotaOriginStatus && canTransition("WAITING_QUOTA", run.quotaOriginStatus)
            ? run.quotaOriginStatus
            : "EXECUTING";

        await tx
          .update(runs)
          .set({
            status: originStatus,
            runnerId: null,
            leaseExpiresAt: null,
            activePgid: null,
            quotaOriginStatus: null,
            resumeAt: null,
            updatedAt: now
          })
          .where(eq(runs.id, run.id));

        await tx
          .update(packages)
          .set({ status: originStatus, updatedAt: now })
          .where(eq(packages.id, run.packageId));

        await appendRunEventTx(tx, {
          runId: run.id,
          projectId: project.id,
          eventType: "quota.wake.resumed",
          level: "info",
          message: `Woke from WAITING_QUOTA back to ${originStatus}`,
          payloadJson: {
            target_status: originStatus,
            recovered_pool_ids: input.recovered_pool_ids ?? []
          }
        });

        wokenRunIds.push(run.id);
      }
    }

    return {
      woken_run_ids: wokenRunIds,
      re_audit_run_ids: reAuditRunIds
    };
  });
}
