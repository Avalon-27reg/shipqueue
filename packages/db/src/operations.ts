import { and, eq, inArray, isNull, or, sql } from "drizzle-orm";
import type { ShipQueueDb } from "./client.js";
import { ownerDecisions, packages, projects, runEvents, runs, systemState } from "./schema.js";

export async function acquireStagingLock(
  db: ShipQueueDb,
  projectId: string,
  runId: string
): Promise<{ acquired: boolean }> {
  const updated = await db
    .update(projects)
    .set({ activeStagingRunId: runId })
    .where(
      and(
        eq(projects.id, projectId),
        or(isNull(projects.activeStagingRunId), eq(projects.activeStagingRunId, runId))
      )
    )
    .returning({ id: projects.id });

  return { acquired: updated.length > 0 };
}

export async function releaseStagingLock(
  db: ShipQueueDb,
  projectId: string,
  runId: string
): Promise<{ released: boolean }> {
  const updated = await db
    .update(projects)
    .set({ activeStagingRunId: null })
    .where(and(eq(projects.id, projectId), eq(projects.activeStagingRunId, runId)))
    .returning({ id: projects.id });

  return { released: updated.length > 0 };
}

export interface CompleteShipInput {
  runId: string;
  projectId: string;
  packageId: string;
  rollbackTargetSha?: string | null;
  minCompatibleRollbackSha?: string | null;
  pendingSelfUpdate?: {
    prev_sha: string;
    new_sha: string;
    release_dir: string;
    prev_boot_id?: string | null;
  } | null;
}

export interface CompleteShipResult {
  runId: string;
  packageId: string;
  stagingLockReleased: boolean;
}

/**
 * Atomically marks the run and package as SHIPPED and releases the project's
 * active_staging_run_id inside a single SQL transaction.
 */
export async function completeShipTransaction(
  db: ShipQueueDb,
  input: CompleteShipInput
): Promise<CompleteShipResult> {
  return db.transaction(async (tx) => {
    const now = new Date();

    // Canonical lock order: projects first, then runs
    const lockedProject = await tx.execute<{ id: string }>(
      sql`SELECT id FROM projects WHERE id = ${input.projectId} FOR UPDATE`
    );
    if (lockedProject.rows.length === 0) {
      throw new Error(`Project ${input.projectId} not found`);
    }

    const [lockedRun] = await tx
      .select()
      .from(runs)
      .where(
        and(
          eq(runs.id, input.runId),
          eq(runs.projectId, input.projectId),
          eq(runs.packageId, input.packageId)
        )
      )
      .for("update");

    if (!lockedRun || !["SHIPPING", "DEPLOY_UNKNOWN"].includes(lockedRun.status)) {
      throw new Error(
        `Run ${input.runId} not found in SHIPPING/DEPLOY_UNKNOWN state for project ${input.projectId}`
      );
    }

    const runUpdate: Partial<typeof runs.$inferInsert> = {
      status: "SHIPPED",
      runnerId: null,
      leaseExpiresAt: null,
      activePgid: null,
      updatedAt: now
    };
    if (input.rollbackTargetSha !== undefined) {
      runUpdate.rollbackTargetSha = input.rollbackTargetSha;
    }
    if (input.minCompatibleRollbackSha !== undefined) {
      runUpdate.minCompatibleRollbackSha = input.minCompatibleRollbackSha;
    }

    const updatedRuns = await tx
      .update(runs)
      .set(runUpdate)
      .where(
        and(
          eq(runs.id, input.runId),
          eq(runs.projectId, input.projectId),
          eq(runs.packageId, input.packageId),
          inArray(runs.status, ["SHIPPING", "DEPLOY_UNKNOWN"])
        )
      )
      .returning({ id: runs.id });

    if (updatedRuns.length === 0) {
      throw new Error(
        `Run ${input.runId} not found in SHIPPING/DEPLOY_UNKNOWN state for project ${input.projectId}`
      );
    }

    const updatedPackages = await tx
      .update(packages)
      .set({ status: "SHIPPED", updatedAt: now })
      .where(and(eq(packages.id, input.packageId), eq(packages.projectId, input.projectId)))
      .returning({ id: packages.id });

    if (updatedPackages.length === 0) {
      throw new Error(`Package ${input.packageId} not found for project ${input.projectId}`);
    }

    const releasedProjects = await tx
      .update(projects)
      .set({ activeStagingRunId: null })
      .where(
        and(eq(projects.id, input.projectId), eq(projects.activeStagingRunId, input.runId))
      )
      .returning({ id: projects.id });

    if (input.pendingSelfUpdate) {
      const pendingPayload = {
        run_id: input.runId,
        project_id: input.projectId,
        prev_sha: input.pendingSelfUpdate.prev_sha,
        new_sha: input.pendingSelfUpdate.new_sha,
        release_dir: input.pendingSelfUpdate.release_dir,
        prev_boot_id: input.pendingSelfUpdate.prev_boot_id ?? null,
        created_at: now.toISOString()
      };
      await tx
        .insert(systemState)
        .values({
          key: "pending_self_update",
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
      runId: input.runId,
      packageId: input.packageId,
      stagingLockReleased: releasedProjects.length > 0
    };
  });
}

export interface AppendRunEventInput {
  runId: string;
  projectId: string;
  eventType: string;
  level?: string;
  message: string;
  payloadJson?: Record<string, unknown> | null;
}

/**
 * Appends a run event inside an existing SQL transaction, locking projects.last_event_seq
 * via SELECT ... FOR UPDATE to guarantee gapless per-project sequencing.
 */
export async function appendRunEventTx(
  tx: Parameters<Parameters<ShipQueueDb["transaction"]>[0]>[0],
  input: AppendRunEventInput
) {
  const locked = await tx.execute<{ last_event_seq: string | number }>(
    sql`SELECT last_event_seq FROM projects WHERE id = ${input.projectId} FOR UPDATE`
  );

  if (locked.rows.length === 0) {
    throw new Error(`Project ${input.projectId} not found`);
  }

  const incremented = await tx.execute<{ last_event_seq: string | number }>(
    sql`UPDATE projects SET last_event_seq = last_event_seq + 1 WHERE id = ${input.projectId} RETURNING last_event_seq`
  );

  const nextSeq = Number(incremented.rows[0]?.last_event_seq);
  if (!Number.isSafeInteger(nextSeq) || nextSeq <= 0) {
    throw new Error("Failed to compute next project event sequence");
  }

  const [inserted] = await tx
    .insert(runEvents)
    .values({
      runId: input.runId,
      projectId: input.projectId,
      seq: nextSeq,
      eventType: input.eventType,
      level: input.level ?? "info",
      message: input.message,
      payloadJson: input.payloadJson ?? null
    })
    .returning();

  if (!inserted) {
    throw new Error("Failed to insert run event");
  }

  return inserted;
}

/**
 * Serializes per-project event sequence assignment via SELECT ... FOR UPDATE on
 * projects.last_event_seq, preventing sequence gaps under concurrent commits.
 */
export async function appendRunEvent(db: ShipQueueDb, input: AppendRunEventInput) {
  return db.transaction(async (tx) => appendRunEventTx(tx, input));
}

export interface RecordOwnerDecisionInput {
  runId: string;
  decisionType: string;
  expectedCommitSha?: string | null;
  idempotencyKey: string;
  actor: string;
  source: string;
  comment?: string | null;
}

export async function recordOwnerDecision(
  db: ShipQueueDb,
  input: RecordOwnerDecisionInput
): Promise<{
  inserted: boolean;
  decision: typeof ownerDecisions.$inferSelect;
}> {
  const [created] = await db
    .insert(ownerDecisions)
    .values({
      runId: input.runId,
      decisionType: input.decisionType,
      expectedCommitSha: input.expectedCommitSha ?? null,
      idempotencyKey: input.idempotencyKey,
      actor: input.actor,
      source: input.source,
      comment: input.comment ?? null
    })
    .onConflictDoNothing({ target: ownerDecisions.idempotencyKey })
    .returning();

  if (created) {
    return { inserted: true, decision: created };
  }

  const [existing] = await db
    .select()
    .from(ownerDecisions)
    .where(eq(ownerDecisions.idempotencyKey, input.idempotencyKey));

  if (!existing) {
    throw new Error(`Idempotent owner decision lookup failed for key ${input.idempotencyKey}`);
  }

  return { inserted: false, decision: existing };
}
