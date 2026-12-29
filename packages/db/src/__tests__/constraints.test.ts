import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq, sql } from "drizzle-orm";
import {
  acquireStagingLock,
  appendRunEvent,
  completeShipTransaction,
  createDbClient,
  getTestDatabaseUrl,
  packageDependencies,
  packages,
  projects,
  recordOwnerDecision,
  releaseStagingLock,
  runs
} from "../index.js";

const DATABASE_URL = getTestDatabaseUrl();

function getPgErrorCode(err: unknown): string | undefined {
  if (!err || typeof err !== "object") return undefined;
  const e = err as { code?: string; cause?: { code?: string } };
  return e.code ?? e.cause?.code;
}

describe("Wave 1 DB constraints and transactional operations", () => {
  const { db, pool } = createDbClient(DATABASE_URL);
  const createdProjectIds: string[] = [];

  async function createProjectFixture(suffix: string) {
    const [project] = await db
      .insert(projects)
      .values({
        slug: `test-proj-${suffix}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`,
        name: `Test Project ${suffix}`,
        stageUrlTemplate: "https://stage.example.com"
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
        priorityScore: 10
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
    await pool.end();
  });

  it("enforces runs_one_active_per_package_uniq and allows new run after terminal/inactive statuses", async () => {
    const project = await createProjectFixture("active-uniq");
    const pkg = await createPackageFixture(project.id, "PKG-ACTIVE");

    const [run1] = await db
      .insert(runs)
      .values({
        packageId: pkg.id,
        projectId: project.id,
        status: "EXECUTING",
        attemptNo: 1
      })
      .returning();
    if (!run1) throw new Error("Missing run1");
    expect(run1).toBeDefined();

    let duplicateErr: unknown;
    try {
      await db.insert(runs).values({
        packageId: pkg.id,
        projectId: project.id,
        status: "AUDITING",
        attemptNo: 2
      });
    } catch (err) {
      duplicateErr = err;
    }
    expect(getPgErrorCode(duplicateErr)).toBe("23505");

    let activeRunId = run1.id;
    for (const [idx, releaseStatus] of (
      ["NEEDS_RESCOPE", "FAILED", "CANCELLED", "SHIPPED"] as const
    ).entries()) {
      await db
        .update(runs)
        .set({ status: releaseStatus })
        .where(eq(runs.id, activeRunId));

      const [nextRun] = await db
        .insert(runs)
        .values({
          packageId: pkg.id,
          projectId: project.id,
          status: "QUEUED",
          attemptNo: idx + 2
        })
        .returning();
      if (!nextRun) throw new Error("Missing nextRun");
      expect(nextRun.status).toBe("QUEUED");
      activeRunId = nextRun.id;
    }
  });

  it("enforces runs_one_shipping_per_project_uniq across all 4 shipping lock states", async () => {
    const project = await createProjectFixture("ship-lock");
    const pkgA = await createPackageFixture(project.id, "PKG-SHIP-A");
    const pkgB = await createPackageFixture(project.id, "PKG-SHIP-B");

    const [runA] = await db
      .insert(runs)
      .values({
        packageId: pkgA.id,
        projectId: project.id,
        status: "SHIPPING",
        attemptNo: 1
      })
      .returning();
    if (!runA) throw new Error("Missing runA");

    for (const lockStatus of [
      "SHIPPING",
      "AWAITING_OWNER_MIGRATION",
      "DEPLOY_UNKNOWN",
      "SHIP_LOCK_BUSY"
    ] as const) {
      await db.update(runs).set({ status: lockStatus }).where(eq(runs.id, runA.id));

      let lockErr: unknown;
      try {
        await db.insert(runs).values({
          packageId: pkgB.id,
          projectId: project.id,
          status: "SHIPPING",
          attemptNo: 1
        });
      } catch (err) {
        lockErr = err;
      }
      expect(getPgErrorCode(lockErr)).toBe("23505");
    }
  });

  it("allows re-entrant staging lock for owner run A, blocks run B, and releases atomically on SHIPPED", async () => {
    const project = await createProjectFixture("staging-lock");
    const pkgA = await createPackageFixture(project.id, "PKG-STG-A");
    const pkgB = await createPackageFixture(project.id, "PKG-STG-B");

    const [runA] = await db
      .insert(runs)
      .values({ packageId: pkgA.id, projectId: project.id, status: "STAGING" })
      .returning();
    const [runB] = await db
      .insert(runs)
      .values({ packageId: pkgB.id, projectId: project.id, status: "READY_FOR_STAGING" })
      .returning();
    if (!runA || !runB) throw new Error("Missing runs");

    expect((await acquireStagingLock(db, project.id, runA.id)).acquired).toBe(true);
    expect((await acquireStagingLock(db, project.id, runA.id)).acquired).toBe(true);
    expect((await acquireStagingLock(db, project.id, runB.id)).acquired).toBe(false);

    // Explicit release ignores non-owner run B
    expect((await releaseStagingLock(db, project.id, runB.id)).released).toBe(false);

    // Negative: completeShipTransaction rejects non-shipping statuses (STAGING) without modifying DB
    await expect(
      completeShipTransaction(db, {
        runId: runA.id,
        projectId: project.id,
        packageId: pkgA.id
      })
    ).rejects.toThrow();

    const [unchangedProject] = await db
      .select()
      .from(projects)
      .where(eq(projects.id, project.id));
    const [unchangedRun] = await db.select().from(runs).where(eq(runs.id, runA.id));
    const [unchangedPkg] = await db.select().from(packages).where(eq(packages.id, pkgA.id));
    expect(unchangedProject?.activeStagingRunId).toBe(runA.id);
    expect(unchangedRun?.status).toBe("STAGING");
    expect(unchangedPkg?.status).toBe("QUEUED");

    // Transition runA to SHIPPING before completing ship transaction
    await db.update(runs).set({ status: "SHIPPING" }).where(eq(runs.id, runA.id));

    // Negative: mismatched projectId throws and leaves DB untouched
    const otherProject = await createProjectFixture("other-ship");
    await expect(
      completeShipTransaction(db, {
        runId: runA.id,
        projectId: otherProject.id,
        packageId: pkgA.id
      })
    ).rejects.toThrow();

    const [stillShippingRun] = await db.select().from(runs).where(eq(runs.id, runA.id));
    expect(stillShippingRun?.status).toBe("SHIPPING");

    // Atomic completeShipTransaction marks SHIPPED and clears active_staging_run_id
    const shipResult = await completeShipTransaction(db, {
      runId: runA.id,
      projectId: project.id,
      packageId: pkgA.id,
      rollbackTargetSha: "a".repeat(40)
    });
    expect(shipResult.stagingLockReleased).toBe(true);

    const [updatedProject] = await db
      .select()
      .from(projects)
      .where(eq(projects.id, project.id));
    const [updatedRun] = await db.select().from(runs).where(eq(runs.id, runA.id));
    const [updatedPkg] = await db.select().from(packages).where(eq(packages.id, pkgA.id));

    expect(updatedProject?.activeStagingRunId).toBeNull();
    expect(updatedRun?.status).toBe("SHIPPED");
    expect(updatedPkg?.status).toBe("SHIPPED");

    // Negative: completeShipTransaction also rejects CANCELLED status
    const pkgC = await createPackageFixture(project.id, "PKG-STG-C");
    const [cancelledRun] = await db
      .insert(runs)
      .values({ packageId: pkgC.id, projectId: project.id, status: "CANCELLED" })
      .returning();
    if (!cancelledRun) throw new Error("Missing cancelledRun");
    await expect(
      completeShipTransaction(db, {
        runId: cancelledRun.id,
        projectId: project.id,
        packageId: pkgC.id
      })
    ).rejects.toThrow();
    const [stillCancelledRun] = await db.select().from(runs).where(eq(runs.id, cancelledRun.id));
    expect(stillCancelledRun?.status).toBe("CANCELLED");

    // Simulate post-transaction crash: staging lock is already free for run B
    expect((await acquireStagingLock(db, project.id, runB.id)).acquired).toBe(true);
  });

  it("generates strictly monotonic run_events.seq without gaps under concurrent transactions with reverse commit order", async () => {
    const project = await createProjectFixture("seq-monotonic");
    const pkg = await createPackageFixture(project.id, "PKG-SEQ");
    const [run] = await db
      .insert(runs)
      .values({ packageId: pkg.id, projectId: project.id, status: "EXECUTING" })
      .returning();
    if (!run) throw new Error("Missing run");

    // Connection 1 begins transaction and locks project row via SELECT FOR UPDATE
    const client1 = await pool.connect();
    const client2 = await pool.connect();
    try {
      await client1.query("BEGIN");
      const lock1 = await client1.query<{ last_event_seq: string }>(
        "SELECT last_event_seq FROM projects WHERE id = $1 FOR UPDATE",
        [project.id]
      );
      expect(Number(lock1.rows[0]?.last_event_seq)).toBe(0);

      // Start concurrent append via helper (will block until client1 commits!)
      const concurrentAppendPromise = appendRunEvent(db, {
        runId: run.id,
        projectId: project.id,
        eventType: "phase.completed",
        level: "info",
        message: "Concurrent second event"
      });

      // Small delay to ensure concurrentAppendPromise is actively waiting on FOR UPDATE lock
      await new Promise((resolve) => setTimeout(resolve, 100));

      const upd1 = await client1.query<{ last_event_seq: string }>(
        "UPDATE projects SET last_event_seq = last_event_seq + 1 WHERE id = $1 RETURNING last_event_seq",
        [project.id]
      );
      const seq1 = Number(upd1.rows[0]?.last_event_seq);
      await client1.query(
        "INSERT INTO run_events (run_id, project_id, seq, event_type, level, message) VALUES ($1, $2, $3, $4, $5, $6)",
        [run.id, project.id, seq1, "phase.started", "info", "First event"]
      );
      await client1.query("COMMIT");

      const event2 = await concurrentAppendPromise;
      const event3 = await appendRunEvent(db, {
        runId: run.id,
        projectId: project.id,
        eventType: "phase.verified",
        level: "info",
        message: "Third event"
      });

      expect(seq1).toBe(1);
      expect(Number(event2.seq)).toBe(2);
      expect(Number(event3.seq)).toBe(3);
    } finally {
      client1.release();
      client2.release();
    }
  });

  it("self-heals projects.last_event_seq when run_events contains rows ahead of last_event_seq", async () => {
    const project = await createProjectFixture("seq-self-heal");
    const pkg = await createPackageFixture(project.id, "PKG-SEQ-HEAL");
    const [run] = await db
      .insert(runs)
      .values({ packageId: pkg.id, projectId: project.id, status: "EXECUTING" })
      .returning();
    if (!run) throw new Error("Missing run");

    const ev1 = await appendRunEvent(db, {
      runId: run.id,
      projectId: project.id,
      eventType: "phase.started",
      level: "info",
      message: "Normal event 1"
    });
    expect(Number(ev1.seq)).toBe(1);

    // Simulate out-of-band SQL repair / backfill inserting seq=2 and seq=3 without advancing projects.last_event_seq
    await pool.query(
      "INSERT INTO run_events (run_id, project_id, seq, event_type, level, message) VALUES ($1, $2, 2, 'ship.completed', 'info', 'Manual 2'), ($1, $2, 3, 'ship.completed', 'info', 'Manual 3')",
      [run.id, project.id]
    );
    const staleCounter = await pool.query<{ last_event_seq: string }>(
      "SELECT last_event_seq FROM projects WHERE id = $1",
      [project.id]
    );
    expect(Number(staleCounter.rows[0]?.last_event_seq)).toBe(1);

    const healedEv = await appendRunEvent(db, {
      runId: run.id,
      projectId: project.id,
      eventType: "phase.completed",
      level: "info",
      message: "Should self-heal to seq 4 without 23505 collision"
    });
    expect(Number(healedEv.seq)).toBe(4);

    const updatedCounter = await pool.query<{ last_event_seq: string }>(
      "SELECT last_event_seq FROM projects WHERE id = $1",
      [project.id]
    );
    expect(Number(updatedCounter.rows[0]?.last_event_seq)).toBe(4);
  });

  it("enforces owner_decisions idempotency by idempotency_key and blocks self-dependencies", async () => {
    const project = await createProjectFixture("idempotency");
    const pkg = await createPackageFixture(project.id, "PKG-IDEM");
    const [run] = await db
      .insert(runs)
      .values({ packageId: pkg.id, projectId: project.id, status: "AWAITING_ACCEPTANCE" })
      .returning();
    if (!run) throw new Error("Missing run");

    const idemKey = `ship-${run.id}-v1`;
    const first = await recordOwnerDecision(db, {
      runId: run.id,
      decisionType: "ship",
      expectedCommitSha: "a".repeat(40),
      idempotencyKey: idemKey,
      actor: "owner",
      source: "cli",
      comment: "Approved"
    });
    expect(first.inserted).toBe(true);
    expect(first.decision.idempotencyKey).toBe(idemKey);

    const second = await recordOwnerDecision(db, {
      runId: run.id,
      decisionType: "ship",
      expectedCommitSha: "a".repeat(40),
      idempotencyKey: idemKey,
      actor: "owner",
      source: "cli",
      comment: "Duplicate click"
    });
    expect(second.inserted).toBe(false);
    expect(second.decision.id).toBe(first.decision.id);

    let selfDepErr: unknown;
    try {
      await db.insert(packageDependencies).values({
        packageId: pkg.id,
        dependsOnPackageId: pkg.id
      });
    } catch (err) {
      selfDepErr = err;
    }
    expect(getPgErrorCode(selfDepErr)).toBe("23514");
  });
});
