import crypto from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { and, eq, sql } from "drizzle-orm";
import {
  acquireStagingLock,
  createDbClient,
  externalGates,
  getTestDatabaseUrl,
  packages,
  projects,
  runEvents,
  runners,
  runs,
  stepCheckpoints
} from "@shipqueue/db";
import { POST as registerProjectPost } from "../app/api/cli/projects/register/route";
import { POST as importPackagesPost } from "../app/api/cli/packages/import/route";
import { POST as satisfyGatePost } from "../app/api/cli/gates/satisfy/route";
import { POST as decideRunPost } from "../app/api/cli/runs/decide/route";
import { POST as claimPost } from "../app/api/runner/claim/route";
import { POST as eventsPost } from "../app/api/runner/events/route";
import { POST as shipCompletePost } from "../app/api/runner/ship-complete/route";
import { POST as transitionPost } from "../app/api/runner/transition/route";
import { GET as getPendingCardsHandler } from "../app/api/runner/pending-cards/route";
import { claimNextRun, reapExpiredLeases } from "../lib/runner-service";
import { decideRun, importPackages } from "../lib/cli-service";

const TEST_DATABASE_URL = getTestDatabaseUrl();

const CLI_TOKEN = `audit-cli-token-${crypto.randomBytes(8).toString("hex")}`;
const BRIDGE_TOKEN = `audit-bridge-token-${crypto.randomBytes(8).toString("hex")}`;

const GREEN_VERDICT = {
  regression: { status: "pass" as const, evidence: "all tests passed" },
  side_effects: { status: "pass" as const, evidence: "no breaking change" },
  think_ahead: { status: "pass" as const, evidence: "edge cases verified" },
  compatibility: { status: "pass" as const, evidence: "backward compatible" },
  floor_guard: { status: "pass" as const, exit_code: 0 }
};

function sha256(val: string): string {
  return crypto.createHash("sha256").update(val).digest("hex");
}

function makeRequest(method: string, urlPath: string, body?: unknown, token?: string): Request {
  const headers: Record<string, string> = {};
  if (body !== undefined) {
    headers["content-type"] = "application/json";
  }
  if (token) {
    headers.authorization = `Bearer ${token}`;
  }
  return new Request(`http://127.0.0.1:3200${urlPath}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined
  });
}

describe("Phase 0A core audit fixes (Contour A security, locking, atomicity)", () => {
  const { db, pool } = createDbClient(TEST_DATABASE_URL);
  const createdProjectIds: string[] = [];
  const createdRunnerIds: string[] = [];
  const runnerToken = `audit-runner-token-${crypto.randomBytes(12).toString("hex")}`;
  let runnerId = "";

  const prevDbUrl = process.env.DATABASE_URL;
  const prevCliToken = process.env.SHIPQUEUE_CLI_TOKEN;
  const prevBridgeToken = process.env.SHIPQUEUE_BRIDGE_TOKEN;

  beforeAll(async () => {
    process.env.DATABASE_URL = TEST_DATABASE_URL;
    process.env.SHIPQUEUE_CLI_TOKEN = CLI_TOKEN;
    process.env.SHIPQUEUE_BRIDGE_TOKEN = BRIDGE_TOKEN;
    await db.execute(sql`SELECT 1`);

    const [r] = await db
      .insert(runners)
      .values({
        name: `audit-fixes-runner-${Date.now()}-${Math.random().toString(16).slice(2, 6)}`,
        tokenHash: sha256(runnerToken)
      })
      .returning();
    if (!r) throw new Error("Failed to seed runner");
    runnerId = r.id;
    createdRunnerIds.push(r.id);
  });

  afterAll(async () => {
    for (const id of createdProjectIds) {
      await db.delete(projects).where(eq(projects.id, id));
    }
    for (const id of createdRunnerIds) {
      await db.delete(runners).where(eq(runners.id, id));
    }
    if (prevDbUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = prevDbUrl;
    if (prevCliToken === undefined) delete process.env.SHIPQUEUE_CLI_TOKEN;
    else process.env.SHIPQUEUE_CLI_TOKEN = prevCliToken;
    if (prevBridgeToken === undefined) delete process.env.SHIPQUEUE_BRIDGE_TOKEN;
    else process.env.SHIPQUEUE_BRIDGE_TOKEN = prevBridgeToken;
    await pool.end();
  });

  async function seedProject(suffix: string) {
    const slug = `p0a-${suffix}-${Date.now()}-${Math.random().toString(16).slice(2, 6)}`;
    const [proj] = await db
      .insert(projects)
      .values({ slug, name: `Project ${suffix}` })
      .returning();
    if (!proj) throw new Error("Failed to seed project");
    createdProjectIds.push(proj.id);
    return proj;
  }

  it("1. blocks runner transition out of AWAITING_ACCEPTANCE / AWAITING_OWNER_MIGRATION into SHIPPING with 409 OWNER_DECISION_REQUIRED and clears lease on entry", async () => {
    const proj = await seedProject("p0-1");
    const [pkg1] = await db
      .insert(packages)
      .values({ projectId: proj.id, key: "P01-A", title: "P01 A", planPath: "p.md", status: "STAGING" })
      .returning();
    const [pkg2] = await db
      .insert(packages)
      .values({ projectId: proj.id, key: "P01-B", title: "P01 B", planPath: "p.md", status: "SHIPPING" })
      .returning();
    if (!pkg1 || !pkg2) throw new Error("Missing pkgs");

    const futureLease = new Date(Date.now() + 60_000);
    const sha = "a".repeat(40);
    const [run1] = await db
      .insert(runs)
      .values({
        packageId: pkg1.id,
        projectId: proj.id,
        status: "STAGING",
        runnerId,
        leaseExpiresAt: futureLease,
        activePgid: 12345,
        headCommitSha: sha,
        premergeVerdictJson: GREEN_VERDICT
      })
      .returning();
    const [run2] = await db
      .insert(runs)
      .values({
        packageId: pkg2.id,
        projectId: proj.id,
        status: "SHIPPING",
        runnerId,
        leaseExpiresAt: futureLease,
        activePgid: 54321,
        headCommitSha: sha,
        premergeVerdictJson: GREEN_VERDICT
      })
      .returning();
    if (!run1 || !run2) throw new Error("Missing runs");

    // STAGING -> AWAITING_ACCEPTANCE must clear runnerId, leaseExpiresAt, activePgid
    const enterAcc = await transitionPost(
      makeRequest(
        "POST",
        "/api/runner/transition",
        { run_id: run1.id, to_status: "AWAITING_ACCEPTANCE", stage_verified_sha: sha },
        runnerToken
      )
    );
    expect(enterAcc.status).toBe(200);
    const [accRow] = await db.select().from(runs).where(eq(runs.id, run1.id));
    expect(accRow?.runnerId).toBeNull();
    expect(accRow?.leaseExpiresAt).toBeNull();
    expect(accRow?.activePgid).toBeNull();

    // Bypass attempt: AWAITING_ACCEPTANCE -> SHIPPING via runner transition -> 409 OWNER_DECISION_REQUIRED
    const bypassAcc = await transitionPost(
      makeRequest(
        "POST",
        "/api/runner/transition",
        { run_id: run1.id, to_status: "SHIPPING" },
        runnerToken
      )
    );
    expect(bypassAcc.status).toBe(409);
    expect(((await bypassAcc.json()) as { code: string }).code).toBe("OWNER_DECISION_REQUIRED");

    // SHIPPING -> AWAITING_OWNER_MIGRATION must clear runnerId, leaseExpiresAt, activePgid
    const enterMig = await transitionPost(
      makeRequest(
        "POST",
        "/api/runner/transition",
        { run_id: run2.id, to_status: "AWAITING_OWNER_MIGRATION" },
        runnerToken
      )
    );
    expect(enterMig.status).toBe(200);
    const [migRow] = await db.select().from(runs).where(eq(runs.id, run2.id));
    expect(migRow?.runnerId).toBeNull();
    expect(migRow?.leaseExpiresAt).toBeNull();
    expect(migRow?.activePgid).toBeNull();

    // Bypass attempt: AWAITING_OWNER_MIGRATION -> SHIPPING via runner transition -> 409 OWNER_DECISION_REQUIRED
    const bypassMig = await transitionPost(
      makeRequest(
        "POST",
        "/api/runner/transition",
        { run_id: run2.id, to_status: "SHIPPING" },
        runnerToken
      )
    );
    expect(bypassMig.status).toBe(409);
    expect(((await bypassMig.json()) as { code: string }).code).toBe("OWNER_DECISION_REQUIRED");

    // Verify ship.post_ship.warning succeeds after completeShip releases lease (no 409 LEASE_LOST),
    // while any other event on SHIPPED run still fails with 409 LEASE_LOST.
    const approveMig = await decideRunPost(
      makeRequest(
        "POST",
        "/api/cli/runs/decide",
        { run_id: run2.id, action: "apply_expand_migrations", idempotency_key: `mig-ok-${Date.now()}` },
        CLI_TOKEN
      )
    );
    expect(approveMig.status).toBe(200);
    const claimShip = await claimPost(
      makeRequest("POST", "/api/runner/claim", { project_slugs: [proj.slug] }, runnerToken)
    );
    expect(claimShip.status).toBe(200);
    const completeRes = await shipCompletePost(
      makeRequest(
        "POST",
        "/api/runner/ship-complete",
        { run_id: run2.id, project_id: proj.id, package_id: pkg2.id },
        runnerToken
      )
    );
    expect(completeRes.status).toBe(200);
    const postShipWarn = await eventsPost(
      makeRequest(
        "POST",
        "/api/runner/events",
        {
          run_id: run2.id,
          project_id: proj.id,
          event_type: "ship.post_ship.warning",
          level: "warn",
          message: "post_ship_cmd exited 1"
        },
        runnerToken
      )
    );
    expect(postShipWarn.status).toBe(201);
    const otherEventAfterShip = await eventsPost(
      makeRequest(
        "POST",
        "/api/runner/events",
        {
          run_id: run2.id,
          project_id: proj.id,
          event_type: "phase.log",
          level: "info",
          message: "should be rejected after lease release"
        },
        runnerToken
      )
    );
    expect(otherEventAfterShip.status).toBe(409);
  });

  it("2. enforces strict token scopes: runner token rejected on all /api/cli/*, bridge token allowed on decide/satisfy (200) and forbidden on import/register (403)", async () => {
    const proj = await seedProject("p0-2");
    const [pkg] = await db
      .insert(packages)
      .values({ projectId: proj.id, key: "P02-1", title: "P02", planPath: "p.md", status: "EXECUTING" })
      .returning();
    if (!pkg) throw new Error("Missing pkg");
    const [run] = await db
      .insert(runs)
      .values({ packageId: pkg.id, projectId: proj.id, status: "EXECUTING" })
      .returning();
    const [gate] = await db
      .insert(externalGates)
      .values({ packageId: pkg.id, label: "Manual approval", status: "pending" })
      .returning();
    if (!run || !gate) throw new Error("Missing run or gate");

    // SHIPQUEUE_RUNNER_TOKEN must get 401/403 on ALL /api/cli/* endpoints
    const runnerRegister = await registerProjectPost(
      makeRequest("POST", "/api/cli/projects/register", { slug: "runner-nope", name: "Nope" }, runnerToken)
    );
    expect([401, 403]).toContain(runnerRegister.status);

    const runnerImport = await importPackagesPost(
      makeRequest(
        "POST",
        "/api/cli/packages/import",
        {
          project_slug: proj.slug,
          packages: [{ key: "R1", title: "R1", plan_path: "r1.md", depends_on: [] }]
        },
        runnerToken
      )
    );
    expect([401, 403]).toContain(runnerImport.status);

    const runnerDecide = await decideRunPost(
      makeRequest(
        "POST",
        "/api/cli/runs/decide",
        { run_id: run.id, action: "pause", idempotency_key: `runner-nope-${Date.now()}` },
        runnerToken
      )
    );
    expect([401, 403]).toContain(runnerDecide.status);

    const runnerSatisfy = await satisfyGatePost(
      makeRequest("POST", "/api/cli/gates/satisfy", { gate_id: gate.id }, runnerToken)
    );
    expect([401, 403]).toContain(runnerSatisfy.status);

    // SHIPQUEUE_BRIDGE_TOKEN: 403 on register and import
    const bridgeRegister = await registerProjectPost(
      makeRequest("POST", "/api/cli/projects/register", { slug: "bridge-nope", name: "Nope" }, BRIDGE_TOKEN)
    );
    expect(bridgeRegister.status).toBe(403);

    const bridgeImport = await importPackagesPost(
      makeRequest(
        "POST",
        "/api/cli/packages/import",
        {
          project_slug: proj.slug,
          packages: [{ key: "B1", title: "B1", plan_path: "b1.md", depends_on: [] }]
        },
        BRIDGE_TOKEN
      )
    );
    expect(bridgeImport.status).toBe(403);

    // SHIPQUEUE_BRIDGE_TOKEN: 200 on decide and satisfy
    const bridgeDecide = await decideRunPost(
      makeRequest(
        "POST",
        "/api/cli/runs/decide",
        { run_id: run.id, action: "pause", idempotency_key: `bridge-ok-${Date.now()}` },
        BRIDGE_TOKEN
      )
    );
    expect(bridgeDecide.status).toBe(200);

    const bridgeSatisfy = await satisfyGatePost(
      makeRequest("POST", "/api/cli/gates/satisfy", { gate_id: gate.id, satisfied_by: "telegram:1" }, BRIDGE_TOKEN)
    );
    expect(bridgeSatisfy.status).toBe(200);
  });

  it("3. prevents reapExpiredLeases TOCTOU race against renewed heartbeat (lease stays intact, zero phantom events)", async () => {
    const proj = await seedProject("reap-race");
    const [pkg] = await db
      .insert(packages)
      .values({ projectId: proj.id, key: "REAP-1", title: "Reap Race", planPath: "p.md", status: "EXECUTING" })
      .returning();
    if (!pkg) throw new Error("Missing pkg");

    const now = new Date();
    const expiredLease = new Date(now.getTime() - 5_000);
    const renewedLease = new Date(now.getTime() + 60_000);

    const [run] = await db
      .insert(runs)
      .values({
        packageId: pkg.id,
        projectId: proj.id,
        status: "EXECUTING",
        runnerId,
        leaseExpiresAt: expiredLease
      })
      .returning();
    if (!run) throw new Error("Missing run");

    // Hold FOR UPDATE lock on the run row while reapExpiredLeases selects the expired candidate,
    // then renew leaseExpiresAt (simulating heartbeat winning the lock) and commit.
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT id FROM runs WHERE id = $1 FOR UPDATE", [run.id]);

      const reapPromise = reapExpiredLeases(db, now);
      // Give reapExpiredLeases time to run its initial SELECT and block on the row lock
      await new Promise((r) => setTimeout(r, 80));

      await client.query("UPDATE runs SET lease_expires_at = $1 WHERE id = $2", [renewedLease, run.id]);
      await client.query("COMMIT");

      const reapRes = await reapPromise;
      expect(reapRes.recovered_run_ids).not.toContain(run.id);
    } finally {
      client.release();
    }

    const [afterRun] = await db.select().from(runs).where(eq(runs.id, run.id));
    expect(afterRun?.status).toBe("EXECUTING");
    expect(afterRun?.runnerId).toBe(runnerId);

    const events = await db.select().from(runEvents).where(eq(runEvents.runId, run.id));
    expect(events.filter((e) => e.eventType === "lease.expired.recovery")).toHaveLength(0);

    // Release runner lease so subsequent tests using the same runner are not blocked by max_concurrent_runs=1
    await db
      .update(runs)
      .set({ status: "CANCELLED", runnerId: null, leaseExpiresAt: null })
      .where(eq(runs.id, run.id));
  });

  it("4. rejects cyclic concurrent importPackages under project FOR UPDATE lock (at most one succeeds, the other returns 400 DAG_CYCLE)", async () => {
    const proj = await seedProject("dag-race");

    // Seed A and B with no dependencies first
    const initRes = await importPackages(db, {
      project_slug: proj.slug,
      packages: [
        { key: "A", title: "Pkg A", plan_path: "a.md", depends_on: [], external_gates: [], priority_score: 10, destructive_gate: false },
        { key: "B", title: "Pkg B", plan_path: "b.md", depends_on: [], external_gates: [], priority_score: 10, destructive_gate: false }
      ]
    });
    expect(initRes.ok).toBe(true);

    // Concurrently import A -> [B] and B -> [A] (together they form a cycle!)
    const [resAB, resBA] = await Promise.all([
      importPackages(db, {
        project_slug: proj.slug,
        packages: [
          { key: "A", title: "Pkg A", plan_path: "a.md", depends_on: ["B"], external_gates: [], priority_score: 10, destructive_gate: false }
        ]
      }),
      importPackages(db, {
        project_slug: proj.slug,
        packages: [
          { key: "B", title: "Pkg B", plan_path: "b.md", depends_on: ["A"], external_gates: [], priority_score: 10, destructive_gate: false }
        ]
      })
    ]);

    const okCount = [resAB, resBA].filter((r) => r.ok).length;
    const rejected = [resAB, resBA].filter((r) => !r.ok);
    expect(okCount).toBe(1);
    expect(rejected).toHaveLength(1);
    expect(rejected[0]?.status).toBe(400);
    expect(rejected[0]?.body.code).toBe("DAG_CYCLE");
  });

  it("5. runs concurrent claimNextRun + decideRun(cancel) without PostgreSQL deadlock (40P01)", async () => {
    const proj = await seedProject("no-deadlock");

    // Stress-test lock ordering across 10 rounds on two separate DB pools
    const secondClient = createDbClient(TEST_DATABASE_URL);
    try {
      for (let i = 0; i < 10; i += 1) {
        const [pkgA] = await db
          .insert(packages)
          .values({ projectId: proj.id, key: `DL-A-${i}`, title: "DL A", planPath: "a.md", status: "AWAITING_ACCEPTANCE" })
          .returning();
        const [pkgB] = await db
          .insert(packages)
          .values({ projectId: proj.id, key: `DL-B-${i}`, title: "DL B", planPath: "b.md", status: "QUEUED", priorityScore: 100 - i })
          .returning();
        if (!pkgA || !pkgB) throw new Error("Missing pkgs");

        const [runA] = await db
          .insert(runs)
          .values({
            packageId: pkgA.id,
            projectId: proj.id,
            status: "AWAITING_ACCEPTANCE",
            runnerId: null
          })
          .returning();
        if (!runA) throw new Error("Missing runA");

        await db
          .update(projects)
          .set({ activeStagingRunId: runA.id })
          .where(eq(projects.id, proj.id));

        const [claimRes, cancelRes] = await Promise.all([
          claimNextRun(db, runnerId, { project_slugs: [proj.slug], lease_ttl_sec: 90 }),
          decideRun(
            secondClient.db,
            {
              run_id: runA.id,
              action: "cancel",
              idempotency_key: `dl-cancel-${runA.id}-${i}`,
              source: "cli"
            },
            "owner"
          )
        ]);

        expect(cancelRes.ok).toBe(true);
        if (claimRes.claimed) {
          // Release claimed run so next round can claim again
          await db
            .update(runs)
            .set({ status: "CANCELLED", runnerId: null, leaseExpiresAt: null })
            .where(eq(runs.id, claimRes.run.id));
        }
      }
    } finally {
      await secondClient.pool.end();
    }
  });

  it("6. rejects rescope_restart after SHIPPED with 409, hides superseded NEEDS_RESCOPE in pending-cards, returns pending_gates and latest_event id/seq", async () => {
    const proj = await seedProject("rescope-cards");
    const [pkgShipped] = await db
      .insert(packages)
      .values({ projectId: proj.id, key: "RS-1", title: "Rescoped then shipped", planPath: "p.md", status: "SHIPPED" })
      .returning();
    const [pkgGated] = await db
      .insert(packages)
      .values({ projectId: proj.id, key: "GT-1", title: "Queued with gate", planPath: "g.md", status: "QUEUED" })
      .returning();
    const [pkgBlocked] = await db
      .insert(packages)
      .values({ projectId: proj.id, key: "BL-1", title: "Blocked card", planPath: "b.md", status: "BLOCKED" })
      .returning();
    if (!pkgShipped || !pkgGated || !pkgBlocked) throw new Error("Missing pkgs");

    // Attempt 1 = NEEDS_RESCOPE, Attempt 2 = SHIPPED
    const [oldRescopeRun] = await db
      .insert(runs)
      .values({ packageId: pkgShipped.id, projectId: proj.id, status: "NEEDS_RESCOPE", attemptNo: 1 })
      .returning();
    await db
      .insert(runs)
      .values({ packageId: pkgShipped.id, projectId: proj.id, status: "SHIPPED", attemptNo: 2 });

    const [gateRow] = await db
      .insert(externalGates)
      .values({ packageId: pkgGated.id, label: "Ops approval needed", status: "pending" })
      .returning();

    const [blockedRun] = await db
      .insert(runs)
      .values({ packageId: pkgBlocked.id, projectId: proj.id, status: "BLOCKED", attemptNo: 1 })
      .returning();
    if (!oldRescopeRun || !gateRow || !blockedRun) throw new Error("Missing rows");

    await db.insert(runEvents).values({
      runId: blockedRun.id,
      projectId: proj.id,
      seq: 1,
      eventType: "run.blocked",
      level: "error",
      message: "Blocked reason"
    });

    // rescope_restart on old NEEDS_RESCOPE after package is SHIPPED -> 409!
    const badRescope = await decideRunPost(
      makeRequest(
        "POST",
        "/api/cli/runs/decide",
        {
          run_id: oldRescopeRun.id,
          action: "rescope_restart",
          idempotency_key: `rescope-after-ship-${Date.now()}`
        },
        CLI_TOKEN
      )
    );
    expect(badRescope.status).toBe(409);

    const [pkgStillShipped] = await db.select().from(packages).where(eq(packages.id, pkgShipped.id));
    expect(pkgStillShipped?.status).toBe("SHIPPED");

    // pending-cards hides superseded oldRescopeRun, includes blockedRun with latest_event.id/seq, and includes pending_gates for QUEUED pkgGated
    const cardsRes = await getPendingCardsHandler(
      makeRequest("GET", `/api/runner/pending-cards?project_slugs=${proj.slug}`, undefined, runnerToken)
    );
    expect(cardsRes.status).toBe(200);
    const cardsBody = (await cardsRes.json()) as {
      cards: Array<{
        run: { id: string };
        package: { key: string };
        latest_event: { id?: number; seq?: number; event_type: string } | null;
      }>;
      pending_gates?: Array<{
        gate: { id: string; label: string; status: string };
        package: { key: string };
        project: { slug: string };
      }>;
    };

    expect(cardsBody.cards.map((c) => c.package.key)).toEqual(["BL-1"]);
    expect(cardsBody.cards[0]?.latest_event?.id).toBeTypeOf("number");
    expect(cardsBody.cards[0]?.latest_event?.seq).toBe(1);
    expect(cardsBody.pending_gates).toBeDefined();
    expect(cardsBody.pending_gates?.some((g) => g.gate.id === gateRow.id && g.package.key === "GT-1")).toBe(true);
  });

  it("7. records pause_origin so resume without target_status returns to AWAITING_OWNER_INPUT (not EXECUTING) and preserves premerge_verdict_json for AWAITING_ACCEPTANCE", async () => {
    const proj = await seedProject("pause-origin");
    const [pkg1] = await db
      .insert(packages)
      .values({ projectId: proj.id, key: "PO-1", title: "Owner input pause", planPath: "p1.md", status: "AWAITING_OWNER_INPUT" })
      .returning();
    const [pkg2] = await db
      .insert(packages)
      .values({ projectId: proj.id, key: "PO-2", title: "Acceptance pause", planPath: "p2.md", status: "AWAITING_ACCEPTANCE" })
      .returning();
    if (!pkg1 || !pkg2) throw new Error("Missing pkgs");

    const sha = "c".repeat(40);
    const [run1] = await db
      .insert(runs)
      .values({ packageId: pkg1.id, projectId: proj.id, status: "AWAITING_OWNER_INPUT" })
      .returning();
    const [run2] = await db
      .insert(runs)
      .values({
        packageId: pkg2.id,
        projectId: proj.id,
        status: "AWAITING_ACCEPTANCE",
        headCommitSha: sha,
        stageVerifiedSha: sha,
        premergeVerdictJson: GREEN_VERDICT
      })
      .returning();
    if (!run1 || !run2) throw new Error("Missing runs");

    // Pause run1 from AWAITING_OWNER_INPUT, then resume WITHOUT target_status
    const pause1 = await decideRunPost(
      makeRequest(
        "POST",
        "/api/cli/runs/decide",
        { run_id: run1.id, action: "pause", idempotency_key: `pause-1-${Date.now()}` },
        CLI_TOKEN
      )
    );
    expect(pause1.status).toBe(200);

    const resume1 = await decideRunPost(
      makeRequest(
        "POST",
        "/api/cli/runs/decide",
        { run_id: run1.id, action: "resume", idempotency_key: `resume-1-${Date.now()}` },
        CLI_TOKEN
      )
    );
    expect(resume1.status).toBe(200);
    const resume1Body = (await resume1.json()) as { run: { status: string } };
    expect(["AWAITING_OWNER_INPUT", "AUDITING"]).toContain(resume1Body.run.status);

    // Pause run2 from AWAITING_ACCEPTANCE, then resume WITHOUT target_status -> returns to AWAITING_ACCEPTANCE with premerge_verdict_json intact
    const pause2 = await decideRunPost(
      makeRequest(
        "POST",
        "/api/cli/runs/decide",
        { run_id: run2.id, action: "pause", idempotency_key: `pause-2-${Date.now()}` },
        CLI_TOKEN
      )
    );
    expect(pause2.status).toBe(200);

    const resume2 = await decideRunPost(
      makeRequest(
        "POST",
        "/api/cli/runs/decide",
        { run_id: run2.id, action: "resume", idempotency_key: `resume-2-${Date.now()}` },
        CLI_TOKEN
      )
    );
    expect(resume2.status).toBe(200);
    const resume2Body = (await resume2.json()) as {
      run: { status: string; premerge_verdict_json: unknown };
    };
    expect(resume2Body.run.status).toBe("AWAITING_ACCEPTANCE");
    expect(resume2Body.run.premerge_verdict_json).toEqual(GREEN_VERDICT);
  });

  it("8. with max_concurrent_runs=1, while run A is in AWAITING_ACCEPTANCE holding staging lock, run B is claimed and reaches READY_FOR_STAGING", async () => {
    const proj = await seedProject("conc-acceptance");
    const [pkgA] = await db
      .insert(packages)
      .values({ projectId: proj.id, key: "CA-A", title: "Pkg A", planPath: "a.md", status: "STAGING" })
      .returning();
    const [pkgB] = await db
      .insert(packages)
      .values({ projectId: proj.id, key: "CA-B", title: "Pkg B", planPath: "b.md", status: "QUEUED", priorityScore: 50 })
      .returning();
    if (!pkgA || !pkgB) throw new Error("Missing pkgs");

    const shaA = "a".repeat(40);
    const shaB = "b".repeat(40);
    const [runA] = await db
      .insert(runs)
      .values({
        packageId: pkgA.id,
        projectId: proj.id,
        status: "STAGING",
        runnerId,
        leaseExpiresAt: new Date(Date.now() + 60_000),
        headCommitSha: shaA,
        premergeVerdictJson: GREEN_VERDICT
      })
      .returning();
    if (!runA) throw new Error("Missing runA");

    expect((await acquireStagingLock(db, proj.id, runA.id)).acquired).toBe(true);

    // Transition runA to AWAITING_ACCEPTANCE -> releases runner lease while keeping staging lock
    const toAcc = await transitionPost(
      makeRequest(
        "POST",
        "/api/runner/transition",
        { run_id: runA.id, to_status: "AWAITING_ACCEPTANCE", stage_verified_sha: shaA },
        runnerToken
      )
    );
    expect(toAcc.status).toBe(200);

    // Same runner claims pkgB while runA is in AWAITING_ACCEPTANCE
    const claimB = await claimPost(
      makeRequest("POST", "/api/runner/claim", { project_slugs: [proj.slug] }, runnerToken)
    );
    expect(claimB.status).toBe(200);
    const claimBBody = (await claimB.json()) as {
      claimed: boolean;
      run?: { id: string };
      package?: { key: string };
    };
    expect(claimBBody.claimed).toBe(true);
    expect(claimBBody.package?.key).toBe("CA-B");

    const runBId = claimBBody.run!.id;
    for (const [to, extra] of [
      ["EXECUTING", {}],
      ["VERIFYING", { head_commit_sha: shaB }],
      ["PREMERGE", {}],
      ["READY_FOR_STAGING", { premerge_verdict_json: GREEN_VERDICT }]
    ] as const) {
      const tr = await transitionPost(
        makeRequest("POST", "/api/runner/transition", { run_id: runBId, to_status: to, ...extra }, runnerToken)
      );
      expect(tr.status).toBe(200);
    }

    // Staging lock is still held by A -> next claim does NOT claim B for stage
    const claimStage = await claimPost(
      makeRequest("POST", "/api/runner/claim", { project_slugs: [proj.slug] }, runnerToken)
    );
    expect(((await claimStage.json()) as { claimed: boolean }).claimed).toBe(false);
  });

  it("9. fails closed in getTestDatabaseUrl() when SHIPQUEUE_TEST_DATABASE_URL is missing or targets port 5434", () => {
    expect(typeof getTestDatabaseUrl).toBe("function");

    expect(() => getTestDatabaseUrl({})).toThrow(/SHIPQUEUE_TEST_DATABASE_URL/i);
    expect(() =>
      getTestDatabaseUrl({
        SHIPQUEUE_TEST_DATABASE_URL: "postgres://shipqueue:pw@127.0.0.1:5434/shipqueue"
      })
    ).toThrow(/5434|unsafe|isolated/i);
    expect(() =>
      getTestDatabaseUrl({
        SHIPQUEUE_TEST_DATABASE_URL: "postgres://u:p@127.0.0.1:55434/testdb",
        DATABASE_URL: "postgres://u:p@127.0.0.1:55434/testdb"
      })
    ).toThrow(/DATABASE_URL|same|isolated/i);

    expect(
      getTestDatabaseUrl({
        SHIPQUEUE_TEST_DATABASE_URL: "postgres://u:p@127.0.0.1:55434/testdb",
        DATABASE_URL: "postgres://u:p@127.0.0.1:5434/shipqueue"
      })
    ).toBe("postgres://u:p@127.0.0.1:55434/testdb");
  });

  it("10. clears pause_origin on exit, ignores stale pause_origin in CONFLICT_BLOCKED, and guards AWAITING_ACCEPTANCE resume with green premerge + verified stage SHA", async () => {
    const proj = await seedProject("pause-origin-guard");
    const sha = "d".repeat(40);
    const otherSha = "e".repeat(40);

    // 10a. Exiting PAUSED deletes pause_origin checkpoint
    const [pkgA] = await db
      .insert(packages)
      .values({ projectId: proj.id, key: "PG-A", title: "PG A", planPath: "a.md", status: "AWAITING_ACCEPTANCE" })
      .returning();
    if (!pkgA) throw new Error("Missing pkgA");
    const [runA] = await db
      .insert(runs)
      .values({
        packageId: pkgA.id,
        projectId: proj.id,
        status: "AWAITING_ACCEPTANCE",
        headCommitSha: sha,
        stageVerifiedSha: sha,
        premergeVerdictJson: GREEN_VERDICT
      })
      .returning();
    if (!runA) throw new Error("Missing runA");

    expect(
      (
        await decideRunPost(
          makeRequest(
            "POST",
            "/api/cli/runs/decide",
            { run_id: runA.id, action: "pause", idempotency_key: `pg-pause-a-${Date.now()}` },
            CLI_TOKEN
          )
        )
      ).status
    ).toBe(200);

    expect(
      (
        await decideRunPost(
          makeRequest(
            "POST",
            "/api/cli/runs/decide",
            { run_id: runA.id, action: "resume", idempotency_key: `pg-resume-a-${Date.now()}` },
            CLI_TOKEN
          )
        )
      ).status
    ).toBe(200);

    const remainingOrigin = await db
      .select()
      .from(stepCheckpoints)
      .where(and(eq(stepCheckpoints.runId, runA.id), eq(stepCheckpoints.stepKey, "pause_origin")));
    expect(remainingOrigin).toHaveLength(0);

    // 10b. Stale pause_origin=AWAITING_ACCEPTANCE on CONFLICT_BLOCKED with premerge=null MUST NOT jump to AWAITING_ACCEPTANCE
    const [pkgB] = await db
      .insert(packages)
      .values({ projectId: proj.id, key: "PG-B", title: "PG B", planPath: "b.md", status: "CONFLICT_BLOCKED" })
      .returning();
    if (!pkgB) throw new Error("Missing pkgB");
    const [runB] = await db
      .insert(runs)
      .values({
        packageId: pkgB.id,
        projectId: proj.id,
        status: "CONFLICT_BLOCKED",
        headCommitSha: sha,
        stageVerifiedSha: null,
        premergeVerdictJson: null
      })
      .returning();
    if (!runB) throw new Error("Missing runB");

    await db.insert(stepCheckpoints).values({
      runId: runB.id,
      stepKey: "pause_origin",
      commitSha: sha,
      payloadJson: { from_status: "AWAITING_ACCEPTANCE", to_status: "PAUSED" }
    });

    // Explicit target_status=AWAITING_ACCEPTANCE without green premerge + verified stage SHA -> 400
    const explicitBypass = await decideRunPost(
      makeRequest(
        "POST",
        "/api/cli/runs/decide",
        {
          run_id: runB.id,
          action: "retry",
          target_status: "AWAITING_ACCEPTANCE",
          idempotency_key: `pg-explicit-b-${Date.now()}`
        },
        CLI_TOKEN
      )
    );
    expect(explicitBypass.status).toBe(400);

    // retry without target_status on CONFLICT_BLOCKED ignores pause_origin -> goes to EXECUTING (never AWAITING_ACCEPTANCE)
    const retryConflict = await decideRunPost(
      makeRequest(
        "POST",
        "/api/cli/runs/decide",
        { run_id: runB.id, action: "retry", idempotency_key: `pg-retry-b-${Date.now()}` },
        CLI_TOKEN
      )
    );
    expect(retryConflict.status).toBe(200);
    expect(((await retryConflict.json()) as { run: { status: string } }).run.status).toBe("EXECUTING");

    // 10c. PAUSED with pause_origin=AWAITING_ACCEPTANCE but mismatched stageVerifiedSha falls back (not AWAITING_ACCEPTANCE)
    const [pkgC] = await db
      .insert(packages)
      .values({ projectId: proj.id, key: "PG-C", title: "PG C", planPath: "c.md", status: "PAUSED" })
      .returning();
    if (!pkgC) throw new Error("Missing pkgC");
    const [runC] = await db
      .insert(runs)
      .values({
        packageId: pkgC.id,
        projectId: proj.id,
        status: "PAUSED",
        headCommitSha: sha,
        stageVerifiedSha: otherSha,
        premergeVerdictJson: GREEN_VERDICT
      })
      .returning();
    if (!runC) throw new Error("Missing runC");
    await db.insert(stepCheckpoints).values({
      runId: runC.id,
      stepKey: "pause_origin",
      commitSha: sha,
      payloadJson: { from_status: "AWAITING_ACCEPTANCE", to_status: "PAUSED" }
    });

    const resumeC = await decideRunPost(
      makeRequest(
        "POST",
        "/api/cli/runs/decide",
        { run_id: runC.id, action: "resume", idempotency_key: `pg-resume-c-${Date.now()}` },
        CLI_TOKEN
      )
    );
    expect(resumeC.status).toBe(200);
    const resumeCStatus = ((await resumeC.json()) as { run: { status: string } }).run.status;
    expect(resumeCStatus).not.toBe("AWAITING_ACCEPTANCE");
    expect(["PREMERGE", "VERIFYING"]).toContain(resumeCStatus);
  });

  it("11. rejects reserved server checkpoint keys (pause_origin, destructive_ship_nonce, owner_input) in POST /api/runner/transition with RESERVED_CHECKPOINT_KEY", async () => {
    const proj = await seedProject("reserved-cp");
    const [pkg] = await db
      .insert(packages)
      .values({ projectId: proj.id, key: "RCP-1", title: "Reserved CP", planPath: "p.md", status: "EXECUTING" })
      .returning();
    if (!pkg) throw new Error("Missing pkg");

    const [run] = await db
      .insert(runs)
      .values({
        packageId: pkg.id,
        projectId: proj.id,
        status: "EXECUTING",
        runnerId,
        leaseExpiresAt: new Date(Date.now() + 60_000)
      })
      .returning();
    if (!run) throw new Error("Missing run");

    for (const reservedKey of ["pause_origin", "destructive_ship_nonce", "owner_input"] as const) {
      const res = await transitionPost(
        makeRequest(
          "POST",
          "/api/runner/transition",
          {
            run_id: run.id,
            to_status: "EXECUTING",
            checkpoint: {
              step_key: reservedKey,
              payload_json: { forged: true }
            }
          },
          runnerToken
        )
      );
      expect([400, 403]).toContain(res.status);
      expect(((await res.json()) as { code: string }).code).toBe("RESERVED_CHECKPOINT_KEY");
    }

    const stored = await db
      .select()
      .from(stepCheckpoints)
      .where(eq(stepCheckpoints.runId, run.id));
    expect(stored).toHaveLength(0);

    // Release lease for test cleanliness
    await db
      .update(runs)
      .set({ status: "CANCELLED", runnerId: null, leaseExpiresAt: null })
      .where(eq(runs.id, run.id));
  });

  it("12. listPendingCards.pending_gates still returns pending external_gates for QUEUED package after rescope_restart", async () => {
    const proj = await seedProject("rescope-gates");
    const [pkg] = await db
      .insert(packages)
      .values({ projectId: proj.id, key: "RG-1", title: "Rescoped with gate", planPath: "rg.md", status: "NEEDS_RESCOPE" })
      .returning();
    if (!pkg) throw new Error("Missing pkg");

    const [oldRun] = await db
      .insert(runs)
      .values({ packageId: pkg.id, projectId: proj.id, status: "NEEDS_RESCOPE", attemptNo: 1 })
      .returning();
    const [gate] = await db
      .insert(externalGates)
      .values({ packageId: pkg.id, label: "Security signoff after rescope", status: "pending" })
      .returning();
    if (!oldRun || !gate) throw new Error("Missing run or gate");

    const restartRes = await decideRunPost(
      makeRequest(
        "POST",
        "/api/cli/runs/decide",
        {
          run_id: oldRun.id,
          action: "rescope_restart",
          idempotency_key: `rg-restart-${Date.now()}`
        },
        CLI_TOKEN
      )
    );
    expect(restartRes.status).toBe(200);

    const cardsRes = await getPendingCardsHandler(
      makeRequest("GET", `/api/runner/pending-cards?project_slugs=${proj.slug}`, undefined, runnerToken)
    );
    expect(cardsRes.status).toBe(200);
    const body = (await cardsRes.json()) as {
      cards: Array<{ package: { key: string } }>;
      pending_gates: Array<{ gate: { id: string }; package: { key: string } }>;
    };
    expect(body.cards).toHaveLength(0);
    expect(body.pending_gates.some((g) => g.gate.id === gate.id && g.package.key === "RG-1")).toBe(true);
  });
});
