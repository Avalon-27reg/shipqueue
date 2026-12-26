import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq, sql } from "drizzle-orm";
import {
  appendRunEventTx,
  completePortalItemsOnPackageShipTx,
  completeShipTransaction,
  createDbClient,
  getTestDatabaseUrl,
  nextPortalItemNumberTx,
  packages,
  portalAttachments,
  portalItemCounters,
  portalItems,
  portalNotifications,
  portalSubscriptions,
  portalVotes,
  projectPortalSecrets,
  projects,
  runs,
  systemState,
  unlinkPortalItemsOnPackageCancelTx
} from "../index.js";

const DATABASE_URL = getTestDatabaseUrl();

function getPgErrorCode(err: unknown): string | undefined {
  if (!err || typeof err !== "object") return undefined;
  const e = err as { code?: string; cause?: { code?: string } };
  return e.code ?? e.cause?.code;
}

describe("Wave 2 Phase 1 DB schema, constraints, FOR NO KEY UPDATE, and portal tx helpers", () => {
  const { db, pool } = createDbClient(DATABASE_URL);
  const createdProjectIds: string[] = [];
  const createdVoterHashes: string[] = [];

  async function createProjectFixture(suffix: string) {
    const [project] = await db
      .insert(projects)
      .values({
        slug: `portal-test-${suffix}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`,
        name: `Portal Project ${suffix}`
      })
      .returning();
    if (!project) throw new Error("Failed to insert test project");
    createdProjectIds.push(project.id);
    return project;
  }

  async function createPackageFixture(projectId: string, key: string) {
    const [pkg] = await db
      .insert(packages)
      .values({
        projectId,
        key,
        title: `Package ${key}`,
        planPath: `plans/${key.toLowerCase()}.md`,
        status: "QUEUED",
        publishedPublicTitle: `Public feature ${key}`
      })
      .returning();
    if (!pkg) throw new Error("Failed to insert test package");
    return pkg;
  }

  beforeAll(async () => {
    await db.execute(sql`SELECT 1`);
  });

  afterAll(async () => {
    for (const projectId of createdProjectIds) {
      await db.delete(projects).where(eq(projects.id, projectId));
    }
    for (const voterHash of createdVoterHashes) {
      await db.delete(portalSubscriptions).where(eq(portalSubscriptions.voterHash, voterHash));
    }
    await pool.end();
  });

  it("applies default portal/queue columns on projects and enforces CHECK constraints on portal tables", async () => {
    const project = await createProjectFixture("constraints");
    expect(project.queueMode).toBe("runner");
    expect(project.portalAccessMode).toBe("disabled");
    expect(project.portalAutoPublishCards).toBe(false);

    // Invalid queue_mode rejected
    let badQueueErr: unknown;
    try {
      await db.execute(
        sql`UPDATE projects SET queue_mode = 'invalid_mode' WHERE id = ${project.id}`
      );
    } catch (err) {
      badQueueErr = err;
    }
    expect(getPgErrorCode(badQueueErr)).toBe("23514");

    // Valid portal_items row
    const [item1] = await db
      .insert(portalItems)
      .values({
        projectId: project.id,
        publicNumber: 1,
        kind: "idea",
        title: "Add keyboard shortcuts",
        body: "Would love j/k navigation.",
        visibility: "public",
        moderationStatus: "approved_public",
        authorVoterHash: "voter-hash-1"
      })
      .returning();
    expect(item1).toBeDefined();
    if (!item1) return;

    // Duplicate (project_id, public_number) rejected (23505)
    let dupNumErr: unknown;
    try {
      await db.insert(portalItems).values({
        projectId: project.id,
        publicNumber: 1,
        kind: "bug",
        title: "Another item",
        body: "Body",
        visibility: "owner_only",
        moderationStatus: "pending_triage",
        authorVoterHash: "voter-hash-2"
      });
    } catch (err) {
      dupNumErr = err;
    }
    expect(getPgErrorCode(dupNumErr)).toBe("23505");

    // Self-duplicate rejected (23514)
    let selfDupErr: unknown;
    try {
      await db
        .update(portalItems)
        .set({ duplicateOfItemId: item1.id })
        .where(eq(portalItems.id, item1.id));
    } catch (err) {
      selfDupErr = err;
    }
    expect(getPgErrorCode(selfDupErr)).toBe("23514");

    // Declined item with decision_note < 10 chars rejected (23514)
    let shortDeclineErr: unknown;
    try {
      await db.insert(portalItems).values({
        projectId: project.id,
        publicNumber: 2,
        kind: "idea",
        title: "Short note decline",
        body: "Body",
        visibility: "public",
        moderationStatus: "declined",
        decisionNote: "   too short",
        authorVoterHash: "voter-hash-2"
      });
    } catch (err) {
      shortDeclineErr = err;
    }
    expect(getPgErrorCode(shortDeclineErr)).toBe("23514");

    // Declined item with NULL decision_note rejected (23514)
    let nullDeclineErr: unknown;
    try {
      await db.insert(portalItems).values({
        projectId: project.id,
        publicNumber: 2,
        kind: "idea",
        title: "Null note decline",
        body: "Body",
        visibility: "public",
        moderationStatus: "declined",
        decisionNote: null,
        authorVoterHash: "voter-hash-2"
      });
    } catch (err) {
      nullDeclineErr = err;
    }
    expect(getPgErrorCode(nullDeclineErr)).toBe("23514");

    // Declined item with >= 10 trimmed chars succeeds
    const [declinedOk] = await db
      .insert(portalItems)
      .values({
        projectId: project.id,
        publicNumber: 2,
        kind: "idea",
        title: "Valid decline",
        body: "Body",
        visibility: "public",
        moderationStatus: "declined",
        decisionNote: "Out of scope for the current release roadmap.",
        authorVoterHash: "voter-hash-2"
      })
      .returning();
    expect(declinedOk?.moderationStatus).toBe("declined");

    // Attachment size > 3 MiB rejected (23514)
    let bigAttachErr: unknown;
    try {
      await db.insert(portalAttachments).values({
        itemId: item1.id,
        mimeType: "image/png",
        sizeBytes: 3145729,
        sha256: "a".repeat(64),
        contentBytes: Buffer.from([1, 2, 3])
      });
    } catch (err) {
      bigAttachErr = err;
    }
    expect(getPgErrorCode(bigAttachErr)).toBe("23514");

    // Attachment size <= 0 rejected (23514)
    let zeroAttachErr: unknown;
    try {
      await db.insert(portalAttachments).values({
        itemId: item1.id,
        mimeType: "image/png",
        sizeBytes: 0,
        sha256: "a".repeat(64),
        contentBytes: Buffer.alloc(0)
      });
    } catch (err) {
      zeroAttachErr = err;
    }
    expect(getPgErrorCode(zeroAttachErr)).toBe("23514");

    // Attachment disallowed mime_type (e.g. image/svg+xml) rejected (23514)
    let badMimeErr: unknown;
    try {
      await db.execute(
        sql`INSERT INTO portal_attachments (item_id, mime_type, size_bytes, sha256, content_bytes)
            VALUES (${item1.id}, 'image/svg+xml', 16, ${"b".repeat(64)}, ${Buffer.from("<svg/>")})`
      );
    } catch (err) {
      badMimeErr = err;
    }
    expect(getPgErrorCode(badMimeErr)).toBe("23514");

    // Portal secrets & counters & votes cascade on project delete
    await db.insert(portalItemCounters).values({ projectId: project.id, lastNo: 2 });
    await db
      .insert(projectPortalSecrets)
      .values({ projectId: project.id, bridgeSecret: "test-secret-0123456789" });
    await db.insert(portalVotes).values({ itemId: item1.id, voterHash: "voter-hash-1" });
  });

  it("increments portal_item_counters atomically via nextPortalItemNumberTx under concurrency", async () => {
    const project = await createProjectFixture("counter-atomic");

    const results = await Promise.all(
      Array.from({ length: 5 }, () =>
        db.transaction((tx) => nextPortalItemNumberTx(tx, project.id))
      )
    );

    expect(results.slice().sort((a, b) => a - b)).toEqual([1, 2, 3, 4, 5]);
  });

  it("does NOT block concurrent portal_item_counters increment or INSERT INTO portal_items while appendRunEventTx holds FOR NO KEY UPDATE on projects", async () => {
    const project = await createProjectFixture("no-key-update");
    const pkg = await createPackageFixture(project.id, "PKG-LOCK");
    const [run] = await db
      .insert(runs)
      .values({ packageId: pkg.id, projectId: project.id, status: "EXECUTING" })
      .returning();
    if (!run) throw new Error("Missing run");

    let releaseTx1!: () => void;
    let markTx1HoldingLock!: () => void;
    const tx1HoldingLock = new Promise<void>((resolve) => {
      markTx1HoldingLock = resolve;
    });
    const tx1CanCommit = new Promise<void>((resolve) => {
      releaseTx1 = resolve;
    });

    // Connection 1 holds uncommitted FOR NO KEY UPDATE on projects via appendRunEventTx
    const tx1Promise = db.transaction(async (tx) => {
      const ev = await appendRunEventTx(tx, {
        runId: run.id,
        projectId: project.id,
        eventType: "phase.started",
        message: "Holding FOR NO KEY UPDATE"
      });
      markTx1HoldingLock();
      await tx1CanCommit;
      return ev;
    });

    await tx1HoldingLock;

    // Connection 2 increments portal_item_counters and inserts into portal_items referencing projects(id) with a strict lock_timeout
    const client2 = await pool.connect();
    try {
      await client2.query("BEGIN");
      await client2.query("SET LOCAL lock_timeout = '1000ms'");
      const counterRes = await client2.query<{ last_no: number }>(
        `INSERT INTO portal_item_counters (project_id, last_no)
         VALUES ($1, 1)
         ON CONFLICT (project_id)
         DO UPDATE SET last_no = portal_item_counters.last_no + 1
         RETURNING last_no`,
        [project.id]
      );
      const nextNo = Number(counterRes.rows[0]?.last_no);
      expect(nextNo).toBe(1);
      const inserted = await client2.query<{ id: string }>(
        `INSERT INTO portal_items (
           project_id, public_number, kind, title, body, visibility, moderation_status, author_voter_hash
         ) VALUES ($1, $2, 'bug', 'Concurrent bug submission', 'Must not block on runner event lock', 'owner_only', 'pending_triage', 'voter-concurrent')
         RETURNING id`,
        [project.id, nextNo]
      );
      await client2.query("COMMIT");
      expect(inserted.rows[0]?.id).toBeTruthy();
    } catch (err) {
      await client2.query("ROLLBACK");
      throw err;
    } finally {
      client2.release();
      releaseTx1();
    }

    const ev = await tx1Promise;
    expect(Number(ev.seq)).toBe(1);
  });

  it("completePortalItemsOnPackageShipTx closes linked items and deduplicates subscriber notifications; unlinkPortalItemsOnPackageCancelTx restores items", async () => {
    const project = await createProjectFixture("tx-helpers");
    const pkgShip = await createPackageFixture(project.id, "PKG-SHIP");
    const pkgCancel = await createPackageFixture(project.id, "PKG-CANCEL");

    const voterA = `voter-a-${Date.now()}`;
    const voterB = `voter-b-${Date.now()}`;
    const voterUnsub = `voter-unsub-${Date.now()}`;
    createdVoterHashes.push(voterA, voterB);

    await db.insert(portalSubscriptions).values([
      { voterHash: voterA, telegramChatId: "100001", linkedAt: new Date() },
      { voterHash: voterB, telegramChatId: "100002", linkedAt: new Date() }
    ]);

    const [itemShip1] = await db
      .insert(portalItems)
      .values({
        projectId: project.id,
        publicNumber: 1,
        kind: "idea",
        title: "Primary idea linked to PKG-SHIP",
        body: "Body 1",
        visibility: "public",
        moderationStatus: "linked_to_queue",
        linkedPackageId: pkgShip.id,
        authorVoterHash: voterA,
        votesCount: 2
      })
      .returning();
    const [itemShipDup] = await db
      .insert(portalItems)
      .values({
        projectId: project.id,
        publicNumber: 2,
        kind: "idea",
        title: "Duplicate idea merged into #1",
        body: "Body 2",
        visibility: "public",
        moderationStatus: "duplicate",
        duplicateOfItemId: itemShip1!.id,
        authorVoterHash: voterB,
        votesCount: 1
      })
      .returning();
    expect(itemShipDup).toBeDefined();

    await db.insert(portalVotes).values([
      { itemId: itemShip1!.id, voterHash: voterA },
      { itemId: itemShip1!.id, voterHash: voterB },
      { itemId: itemShip1!.id, voterHash: voterUnsub }
    ]);

    // First ship completion call
    const shipRes1 = await db.transaction((tx) =>
      completePortalItemsOnPackageShipTx(tx, {
        projectId: project.id,
        packageId: pkgShip.id
      })
    );
    expect(shipRes1.completedItemIds).toEqual([itemShip1!.id]);
    expect(shipRes1.notificationsEnqueued).toBe(2);

    // Second idempotent call must enqueue 0 duplicates
    const shipRes2 = await db.transaction((tx) =>
      completePortalItemsOnPackageShipTx(tx, {
        projectId: project.id,
        packageId: pkgShip.id
      })
    );
    expect(shipRes2.completedItemIds).toEqual([]);
    expect(shipRes2.notificationsEnqueued).toBe(0);

    const [shippedItem] = await db
      .select()
      .from(portalItems)
      .where(eq(portalItems.id, itemShip1!.id));
    expect(shippedItem?.moderationStatus).toBe("shipped");

    const notifs = await db
      .select()
      .from(portalNotifications)
      .where(eq(portalNotifications.projectId, project.id));
    expect(notifs).toHaveLength(2);
    expect(notifs.map((n) => n.targetRef).sort()).toEqual(["100001", "100002"]);

    // Now test unlinkPortalItemsOnPackageCancelTx for both public idea & owner_only bug
    const [pubItem] = await db
      .insert(portalItems)
      .values({
        projectId: project.id,
        publicNumber: 3,
        kind: "idea",
        title: "Idea linked to cancelled pkg",
        body: "Body 3",
        visibility: "public",
        moderationStatus: "linked_to_queue",
        linkedPackageId: pkgCancel.id,
        authorVoterHash: voterA
      })
      .returning();
    const [privBug] = await db
      .insert(portalItems)
      .values({
        projectId: project.id,
        publicNumber: 4,
        kind: "bug",
        title: "Bug linked to cancelled pkg",
        body: "Body 4",
        severity: "blocker",
        visibility: "owner_only",
        moderationStatus: "linked_to_queue",
        linkedPackageId: pkgCancel.id,
        authorVoterHash: voterB
      })
      .returning();

    const unlinkRes = await db.transaction((tx) =>
      unlinkPortalItemsOnPackageCancelTx(tx, {
        projectId: project.id,
        packageId: pkgCancel.id
      })
    );
    expect(unlinkRes.unlinkedItemIds.sort()).toEqual([pubItem!.id, privBug!.id].sort());

    const [restoredPub] = await db
      .select()
      .from(portalItems)
      .where(eq(portalItems.id, pubItem!.id));
    const [restoredPriv] = await db
      .select()
      .from(portalItems)
      .where(eq(portalItems.id, privBug!.id));

    expect(restoredPub?.linkedPackageId).toBeNull();
    expect(restoredPub?.moderationStatus).toBe("approved_public");
    expect(restoredPriv?.linkedPackageId).toBeNull();
    expect(restoredPriv?.moderationStatus).toBe("owner_only_accepted");
  });

  it("completeShipTransaction sets shipped_at and completes portal items on normal ship, but defers both when pendingSelfUpdate is set", async () => {
    const project = await createProjectFixture("complete-ship-portal");
    const pkgNormal = await createPackageFixture(project.id, "PKG-SHIP-NORM");
    const pkgSelfUpd = await createPackageFixture(project.id, "PKG-SHIP-SELF");

    const [runNormal] = await db
      .insert(runs)
      .values({ packageId: pkgNormal.id, projectId: project.id, status: "SHIPPING" })
      .returning();
    const [itemNormal] = await db
      .insert(portalItems)
      .values({
        projectId: project.id,
        publicNumber: 1,
        kind: "idea",
        title: "Normal ship idea",
        body: "Should ship immediately",
        visibility: "public",
        moderationStatus: "linked_to_queue",
        linkedPackageId: pkgNormal.id,
        authorVoterHash: "voter-ship-norm"
      })
      .returning();

    await completeShipTransaction(db, {
      runId: runNormal!.id,
      projectId: project.id,
      packageId: pkgNormal.id
    });

    const [pkgNormalAfter] = await db
      .select()
      .from(packages)
      .where(eq(packages.id, pkgNormal.id));
    const [itemNormalAfter] = await db
      .select()
      .from(portalItems)
      .where(eq(portalItems.id, itemNormal!.id));
    expect(pkgNormalAfter?.status).toBe("SHIPPED");
    expect(pkgNormalAfter?.shippedAt).not.toBeNull();
    expect(itemNormalAfter?.moderationStatus).toBe("shipped");

    // Now test pendingSelfUpdate deferral (save/restore any pre-existing system_state row)
    const [prevState] = await db
      .select()
      .from(systemState)
      .where(eq(systemState.key, "pending_self_update"));

    try {
      const [runSelf] = await db
        .insert(runs)
        .values({ packageId: pkgSelfUpd.id, projectId: project.id, status: "SHIPPING" })
        .returning();
      const [itemSelf] = await db
        .insert(portalItems)
        .values({
          projectId: project.id,
          publicNumber: 2,
          kind: "bug",
          title: "Self-update deferred bug",
          body: "Must stay linked_to_queue until verified",
          visibility: "owner_only",
          moderationStatus: "linked_to_queue",
          linkedPackageId: pkgSelfUpd.id,
          authorVoterHash: "voter-ship-self"
        })
        .returning();

      await completeShipTransaction(db, {
        runId: runSelf!.id,
        projectId: project.id,
        packageId: pkgSelfUpd.id,
        pendingSelfUpdate: {
          prev_sha: "a".repeat(40),
          new_sha: "b".repeat(40),
          release_dir: "/tmp/release-b"
        }
      });

      const [pkgSelfAfter] = await db
        .select()
        .from(packages)
        .where(eq(packages.id, pkgSelfUpd.id));
      const [itemSelfAfter] = await db
        .select()
        .from(portalItems)
        .where(eq(portalItems.id, itemSelf!.id));
      expect(pkgSelfAfter?.status).toBe("SHIPPED");
      expect(pkgSelfAfter?.shippedAt).toBeNull();
      expect(itemSelfAfter?.moderationStatus).toBe("linked_to_queue");
    } finally {
      if (prevState) {
        await db
          .insert(systemState)
          .values(prevState)
          .onConflictDoUpdate({
            target: systemState.key,
            set: { valueJson: prevState.valueJson, updatedAt: prevState.updatedAt }
          });
      } else {
        await db.delete(systemState).where(eq(systemState.key, "pending_self_update"));
      }
    }
  });
});
