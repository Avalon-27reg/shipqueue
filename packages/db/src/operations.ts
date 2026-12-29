import { and, asc, eq, inArray, isNotNull, isNull, or, sql } from "drizzle-orm";
import type { ShipQueueDb } from "./client.js";
import {
  ownerDecisions,
  packages,
  portalItems,
  portalNotifications,
  portalSubscriptions,
  portalVotes,
  projects,
  runEvents,
  runs,
  systemState
} from "./schema.js";

export type ShipQueueTx = Parameters<Parameters<ShipQueueDb["transaction"]>[0]>[0];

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

    // Canonical lock order: projects first (FOR NO KEY UPDATE so FK inserts do not block), then runs
    const lockedProject = await tx.execute<{ id: string }>(
      sql`SELECT id FROM projects WHERE id = ${input.projectId} FOR NO KEY UPDATE`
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
      .for("no key update");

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
      .set({
        status: "SHIPPED",
        shippedAt: input.pendingSelfUpdate ? null : now,
        updatedAt: now
      })
      .where(and(eq(packages.id, input.packageId), eq(packages.projectId, input.projectId)))
      .returning({ id: packages.id });

    if (updatedPackages.length === 0) {
      throw new Error(`Package ${input.packageId} not found for project ${input.projectId}`);
    }

    if (!input.pendingSelfUpdate) {
      await completePortalItemsOnPackageShipTx(tx, {
        projectId: input.projectId,
        packageId: input.packageId,
        now
      });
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
 * via SELECT ... FOR NO KEY UPDATE to guarantee gapless per-project sequencing without
 * blocking concurrent FK INSERTs into child tables (e.g. portal_items).
 */
export async function appendRunEventTx(
  tx: ShipQueueTx,
  input: AppendRunEventInput
) {
  const locked = await tx.execute<{ last_event_seq: string | number }>(
    sql`SELECT last_event_seq FROM projects WHERE id = ${input.projectId} FOR NO KEY UPDATE`
  );

  if (locked.rows.length === 0) {
    throw new Error(`Project ${input.projectId} not found`);
  }

  const incremented = await tx.execute<{ last_event_seq: string | number }>(
    sql`UPDATE projects p
           SET last_event_seq = GREATEST(
                 p.last_event_seq,
                 COALESCE((SELECT MAX(e.seq) FROM run_events e WHERE e.project_id = p.id), 0)
               ) + 1
         WHERE p.id = ${input.projectId}
     RETURNING last_event_seq`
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
 * Serializes per-project event sequence assignment via SELECT ... FOR NO KEY UPDATE on
 * projects.last_event_seq, preventing sequence gaps under concurrent commits without
 * blocking concurrent FK INSERTs into child tables (e.g. portal_items).
 */
export async function appendRunEvent(db: ShipQueueDb, input: AppendRunEventInput) {
  return db.transaction(async (tx) => appendRunEventTx(tx, input));
}

/**
 * Atomically allocates the next sequential public_number (#1, #2, ...) for a project's
 * portal items using portal_item_counters without locking the projects row for update.
 */
export async function nextPortalItemNumberTx(
  tx: ShipQueueTx,
  projectId: string
): Promise<number> {
  const result = await tx.execute<{ last_no: string | number }>(
    sql`INSERT INTO portal_item_counters (project_id, last_no)
        VALUES (${projectId}, 1)
        ON CONFLICT (project_id)
        DO UPDATE SET last_no = portal_item_counters.last_no + 1
        RETURNING last_no`
  );
  const nextNo = Number(result.rows[0]?.last_no);
  if (!Number.isSafeInteger(nextNo) || nextNo <= 0) {
    throw new Error(`Failed to allocate next portal item number for project ${projectId}`);
  }
  return nextNo;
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

export interface CompletePortalItemsOnPackageShipInput {
  projectId: string;
  packageId: string;
  projectName?: string;
  publicTitle?: string;
  now?: Date;
}

export interface CompletePortalItemsOnPackageShipResult {
  completedItemIds: string[];
  notificationsEnqueued: number;
}

/**
 * Atomically marks linked portal_items as 'shipped' (locking rows in canonical
 * ORDER BY id ASC FOR NO KEY UPDATE so child FK inserts never block while still
 * serializing against concurrent writes/votes) and enqueues strictly one deduplicated
 * Telegram notification per subscribed voter/author for the shipped package.
 */
export async function completePortalItemsOnPackageShipTx(
  tx: ShipQueueTx,
  input: CompletePortalItemsOnPackageShipInput
): Promise<CompletePortalItemsOnPackageShipResult> {
  const now = input.now ?? new Date();

  // Lock linked portal_items strictly in ORDER BY id ASC FOR NO KEY UPDATE
  const lockedItems = await tx
    .select()
    .from(portalItems)
    .where(
      and(
        eq(portalItems.projectId, input.projectId),
        eq(portalItems.linkedPackageId, input.packageId)
      )
    )
    .orderBy(asc(portalItems.id))
    .for("no key update");

  const itemsToComplete = lockedItems.filter(
    (item) =>
      item.moderationStatus !== "shipped" &&
      item.moderationStatus !== "declined" &&
      item.moderationStatus !== "duplicate"
  );

  if (itemsToComplete.length === 0) {
    return { completedItemIds: [], notificationsEnqueued: 0 };
  }

  const completedItemIds = itemsToComplete.map((item) => item.id);

  await tx
    .update(portalItems)
    .set({
      moderationStatus: "shipped",
      updatedAt: now
    })
    .where(inArray(portalItems.id, completedItemIds));

  // Include duplicate items pointing to any completed item so their authors/voters are notified too
  const duplicateItems = await tx
    .select({
      id: portalItems.id,
      authorVoterHash: portalItems.authorVoterHash
    })
    .from(portalItems)
    .where(
      and(
        eq(portalItems.projectId, input.projectId),
        inArray(portalItems.duplicateOfItemId, completedItemIds)
      )
    );

  const allRelevantItemIds = [
    ...completedItemIds,
    ...duplicateItems.map((dup) => dup.id)
  ];

  const voteRows = await tx
    .select({ voterHash: portalVotes.voterHash })
    .from(portalVotes)
    .where(inArray(portalVotes.itemId, allRelevantItemIds));

  const voterHashes = Array.from(
    new Set<string>([
      ...itemsToComplete.map((item) => item.authorVoterHash),
      ...duplicateItems.map((dup) => dup.authorVoterHash),
      ...voteRows.map((v) => v.voterHash)
    ])
  );

  if (voterHashes.length === 0) {
    return { completedItemIds, notificationsEnqueued: 0 };
  }

  const subscribers = await tx
    .select({
      voterHash: portalSubscriptions.voterHash,
      telegramChatId: portalSubscriptions.telegramChatId
    })
    .from(portalSubscriptions)
    .where(
      and(
        inArray(portalSubscriptions.voterHash, voterHashes),
        isNotNull(portalSubscriptions.telegramChatId)
      )
    );

  const uniqueChatIds = Array.from(
    new Set(
      subscribers
        .map((sub) => sub.telegramChatId)
        .filter((chatId): chatId is string => typeof chatId === "string" && chatId.length > 0)
    )
  ).sort();

  if (uniqueChatIds.length === 0) {
    return { completedItemIds, notificationsEnqueued: 0 };
  }

  let projectName = input.projectName;
  if (!projectName) {
    const [proj] = await tx
      .select({ name: projects.name })
      .from(projects)
      .where(eq(projects.id, input.projectId));
    projectName = proj?.name ?? "ShipQueue";
  }

  let displayTitle = input.publicTitle;
  if (!displayTitle) {
    const [pkg] = await tx
      .select({
        publishedPublicTitle: packages.publishedPublicTitle,
        title: packages.title
      })
      .from(packages)
      .where(eq(packages.id, input.packageId));
    displayTitle = pkg?.publishedPublicTitle ?? itemsToComplete[0]?.title ?? pkg?.title ?? "Обновление";
  }

  const itemRefs = itemsToComplete.map((item) => `#${item.publicNumber}`).join(", ");
  const messageText = `Сделано в ${projectName}: ${displayTitle} (${itemRefs}). Изменение уже выкачено.`;
  const primaryItemId = completedItemIds[0] ?? null;

  let notificationsEnqueued = 0;
  for (const chatId of uniqueChatIds) {
    const dedupKey = `portal:shipped:${input.packageId}:${chatId}`;
    const inserted = await tx
      .insert(portalNotifications)
      .values({
        projectId: input.projectId,
        itemId: primaryItemId,
        targetKind: "subscriber_telegram",
        targetRef: chatId,
        eventKind: "item_shipped",
        messageText,
        dedupKey,
        status: "pending",
        createdAt: now
      })
      .onConflictDoNothing({ target: portalNotifications.dedupKey })
      .returning({ id: portalNotifications.id });

    if (inserted.length > 0) {
      notificationsEnqueued += 1;
    }
  }

  return { completedItemIds, notificationsEnqueued };
}

export interface UnlinkPortalItemsOnPackageCancelInput {
  projectId: string;
  packageId: string;
  now?: Date;
}

export interface UnlinkPortalItemsOnPackageCancelResult {
  unlinkedItemIds: string[];
}

/**
 * Unlinks portal_items from a cancelled/rolled-back package (locking rows in canonical
 * ORDER BY id ASC FOR NO KEY UPDATE) and restores items in 'linked_to_queue' back to
 * 'approved_public' or 'owner_only_accepted' based on visibility.
 */
export async function unlinkPortalItemsOnPackageCancelTx(
  tx: ShipQueueTx,
  input: UnlinkPortalItemsOnPackageCancelInput
): Promise<UnlinkPortalItemsOnPackageCancelResult> {
  const now = input.now ?? new Date();

  const lockedItems = await tx
    .select()
    .from(portalItems)
    .where(
      and(
        eq(portalItems.projectId, input.projectId),
        eq(portalItems.linkedPackageId, input.packageId)
      )
    )
    .orderBy(asc(portalItems.id))
    .for("no key update");

  if (lockedItems.length === 0) {
    return { unlinkedItemIds: [] };
  }

  const unlinkedItemIds: string[] = [];
  for (const item of lockedItems) {
    const nextStatus =
      item.moderationStatus === "linked_to_queue"
        ? item.visibility === "public"
          ? "approved_public"
          : "owner_only_accepted"
        : item.moderationStatus;

    await tx
      .update(portalItems)
      .set({
        linkedPackageId: null,
        moderationStatus: nextStatus,
        updatedAt: now
      })
      .where(eq(portalItems.id, item.id));

    unlinkedItemIds.push(item.id);
  }

  return { unlinkedItemIds };
}
