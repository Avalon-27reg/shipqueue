import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq, sql } from "drizzle-orm";
import {
  createDbClient,
  externalGates,
  getTestDatabaseUrl,
  packageDependencies,
  packages,
  projects,
  runEvents,
  runners,
  runs
} from "@shipqueue/db";
import { POST as registerProjectPost } from "../app/api/cli/projects/register/route";
import { POST as importPackagesPost } from "../app/api/cli/packages/import/route";
import { POST as satisfyGatePost } from "../app/api/cli/gates/satisfy/route";
import { POST as decideRunPost } from "../app/api/cli/runs/decide/route";
import { POST as claimPost } from "../app/api/runner/claim/route";
import { POST as reconcilePost } from "../app/api/runner/reconcile/route";
import { POST as heartbeatPost } from "../app/api/runner/heartbeat/route";
import { POST as eventsPost } from "../app/api/runner/events/route";
import { POST as transitionPost } from "../app/api/runner/transition/route";
import { POST as acquireStagingPost } from "../app/api/runner/staging-lock/acquire/route";
import { POST as releaseStagingPost } from "../app/api/runner/staging-lock/release/route";
import { POST as shipCompletePost } from "../app/api/runner/ship-complete/route";

const DATABASE_URL = getTestDatabaseUrl();

const CLI_TOKEN = `test-cli-token-${crypto.randomBytes(8).toString("hex")}`;

function sha256(val: string): string {
  return crypto.createHash("sha256").update(val).digest("hex");
}

function makeJsonRequest(urlPath: string, body: unknown, token?: string): Request {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (token) {
    headers.authorization = `Bearer ${token}`;
  }
  return new Request(`http://127.0.0.1:3200${urlPath}`, {
    method: "POST",
    headers,
    body: JSON.stringify(body)
  });
}

describe("HTTP JSON API routes: /api/runner/* and /api/cli/* on real PostgreSQL", () => {
  const { db, pool } = createDbClient(DATABASE_URL);
  const createdProjectIds: string[] = [];
  const createdRunnerIds: string[] = [];
  const activeRunnerToken = `runner-active-${crypto.randomBytes(12).toString("hex")}`;
  const revokedRunnerToken = `runner-revoked-${crypto.randomBytes(12).toString("hex")}`;
  let activeRunnerId = "";
  const prevDbUrl = process.env.DATABASE_URL;
  const prevCliToken = process.env.SHIPQUEUE_CLI_TOKEN;

  beforeAll(async () => {
    process.env.DATABASE_URL = DATABASE_URL;
    process.env.SHIPQUEUE_CLI_TOKEN = CLI_TOKEN;
    await db.execute(sql`SELECT 1`);

    const [active] = await db
      .insert(runners)
      .values({
        name: `runner-api-test-${Date.now()}`,
        tokenHash: sha256(activeRunnerToken)
      })
      .returning();
    if (!active) throw new Error("Failed to seed active runner");
    activeRunnerId = active.id;
    createdRunnerIds.push(active.id);

    const [revoked] = await db
      .insert(runners)
      .values({
        name: `runner-revoked-test-${Date.now()}`,
        tokenHash: sha256(revokedRunnerToken),
        revokedAt: new Date()
      })
      .returning();
    if (!revoked) throw new Error("Failed to seed revoked runner");
    createdRunnerIds.push(revoked.id);
  });

  afterAll(async () => {
    for (const projectId of createdProjectIds) {
      await db.delete(projects).where(eq(projects.id, projectId));
    }
    for (const runnerId of createdRunnerIds) {
      await db.delete(runners).where(eq(runners.id, runnerId));
    }
    if (prevDbUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = prevDbUrl;
    if (prevCliToken === undefined) delete process.env.SHIPQUEUE_CLI_TOKEN;
    else process.env.SHIPQUEUE_CLI_TOKEN = prevCliToken;
    await pool.end();
  });

  it("enforces Bearer auth (401 without token, with wrong token, and with revoked runner token)", async () => {
    const noToken = await claimPost(makeJsonRequest("/api/runner/claim", {}));
    expect(noToken.status).toBe(401);

    const badToken = await claimPost(makeJsonRequest("/api/runner/claim", {}, "wrong-token"));
    expect(badToken.status).toBe(401);

    const revoked = await claimPost(makeJsonRequest("/api/runner/claim", {}, revokedRunnerToken));
    expect(revoked.status).toBe(401);

    const cliNoToken = await registerProjectPost(
      makeJsonRequest("/api/cli/projects/register", { slug: "unauth-proj", name: "Unauth" })
    );
    expect(cliNoToken.status).toBe(401);

    const cliRevoked = await registerProjectPost(
      makeJsonRequest(
        "/api/cli/projects/register",
        { slug: "unauth-proj", name: "Unauth" },
        revokedRunnerToken
      )
    );
    expect(cliRevoked.status).toBe(401);
  });

  it("registers project, rejects DAG_CYCLE with 400, imports sample fixture with deps/gates/destructive_gate, and enforces claim order", async () => {
    const slug = `api-dag-${Date.now()}`;
    const regRes = await registerProjectPost(
      makeJsonRequest(
        "/api/cli/projects/register",
        { slug, name: "API DAG Test", stage_url_template: "https://stage.example.com" },
        CLI_TOKEN
      )
    );
    expect(regRes.status).toBe(200);
    const regBody = (await regRes.json()) as { project: { id: string; slug: string } };
    createdProjectIds.push(regBody.project.id);

    // Reject DAG cycle with 400 { code: "DAG_CYCLE", cycle }
    const cycleRes = await importPackagesPost(
      makeJsonRequest(
        "/api/cli/packages/import",
        {
          project_slug: slug,
          packages: [
            { key: "A", title: "Pkg A", plan_path: "plans/a.md", depends_on: ["B"] },
            { key: "B", title: "Pkg B", plan_path: "plans/b.md", depends_on: ["A"] }
          ]
        },
        CLI_TOKEN
      )
    );
    expect(cycleRes.status).toBe(400);
    const cycleBody = (await cycleRes.json()) as { code: string; cycle: string[] };
    expect(cycleBody.code).toBe("DAG_CYCLE");
    expect(cycleBody.cycle.length).toBeGreaterThanOrEqual(2);

    // Import packages-sample.json (adapted to unique project slug) + unknown textual dependency -> pending external_gate
    const sampleRaw = await fs.readFile(
      path.resolve(process.cwd(), "../../packages/contracts/fixtures/packages-sample.json"),
      "utf8"
    );
    const samplePayload = JSON.parse(sampleRaw) as {
      project_slug: string;
      packages: Array<Record<string, unknown>>;
    };
    samplePayload.project_slug = slug;
    // Also add textual condition inside depends_on on PKG-02 to verify fail-closed external_gate creation
    (samplePayload.packages[1]!.depends_on as string[]).push("Security review sign-off");

    const importRes = await importPackagesPost(
      makeJsonRequest("/api/cli/packages/import", samplePayload, CLI_TOKEN)
    );
    expect(importRes.status).toBe(200);
    const importBody = (await importRes.json()) as {
      imported_count: number;
      external_gates: Array<{ id: string; package_key: string; label: string; status: string }>;
    };
    expect(importBody.imported_count).toBe(3);

    const dbPkgs = await db
      .select()
      .from(packages)
      .where(eq(packages.projectId, regBody.project.id));
    const pkg1 = dbPkgs.find((p) => p.key === "PKG-01")!;
    const pkg2 = dbPkgs.find((p) => p.key === "PKG-02")!;
    const pkg3 = dbPkgs.find((p) => p.key === "PKG-03")!;
    expect(pkg3.destructiveGate).toBe(true);

    const deps = await db
      .select()
      .from(packageDependencies)
      .where(eq(packageDependencies.packageId, pkg2.id));
    expect(deps.map((d) => d.dependsOnPackageId)).toEqual([pkg1.id]);

    const pkg2Gates = await db
      .select()
      .from(externalGates)
      .where(eq(externalGates.packageId, pkg2.id));
    expect(pkg2Gates.length).toBe(2);
    expect(pkg2Gates.every((g) => g.status === "pending")).toBe(true);

    // Claim 1: must pick PKG-01 (PKG-02 blocked by dep+gates, PKG-03 blocked by dep+gate)
    const claim1 = await claimPost(
      makeJsonRequest("/api/runner/claim", { project_slugs: [slug] }, activeRunnerToken)
    );
    expect(claim1.status).toBe(200);
    const claim1Body = (await claim1.json()) as {
      claimed: boolean;
      run: { id: string; status: string };
      package: { id: string; key: string };
    };
    expect(claim1Body.claimed).toBe(true);
    expect(claim1Body.package.key).toBe("PKG-01");
    expect(claim1Body.run.status).toBe("AUDITING");

    // Claim 2 while PKG-01 is active: max_concurrent_runs = 1 -> claimed: false
    const claim2 = await claimPost(
      makeJsonRequest("/api/runner/claim", { project_slugs: [slug] }, activeRunnerToken)
    );
    expect(claim2.status).toBe(200);
    expect(((await claim2.json()) as { claimed: boolean }).claimed).toBe(false);

    // Heartbeat succeeds for owner runner
    const hbRes = await heartbeatPost(
      makeJsonRequest(
        "/api/runner/heartbeat",
        { run_id: claim1Body.run.id, active_pgid: 42424 },
        activeRunnerToken
      )
    );
    expect(hbRes.status).toBe(200);

    // Events route redacts secrets before persisting
    const canarySecret = "Bearer super_secret_token_9999999999";
    const evRes = await eventsPost(
      makeJsonRequest(
        "/api/runner/events",
        {
          run_id: claim1Body.run.id,
          project_id: regBody.project.id,
          event_type: "phase.log",
          level: "info",
          message: `Auth header was ${canarySecret}`,
          payload_json: { raw: `postgres://admin:topsecretpw@127.0.0.1:5432/db` }
        },
        activeRunnerToken
      )
    );
    expect(evRes.status).toBe(201);
    const storedEvents = await db
      .select()
      .from(runEvents)
      .where(eq(runEvents.runId, claim1Body.run.id));
    expect(storedEvents[0]?.message).not.toContain("super_secret_token_9999999999");
    expect(JSON.stringify(storedEvents[0]?.payloadJson)).not.toContain("topsecretpw");

    // Complete PKG-01 via full legal transition chain -> SHIPPED
    const validPremerge = {
      regression: { status: "pass", evidence: "pnpm test 53/53 passed" },
      side_effects: { status: "pass", evidence: "no public API contract changed" },
      think_ahead: { status: "pass", evidence: "empty/large/concurrent cases checked" },
      compatibility: { status: "pass", evidence: "additive schema only" },
      floor_guard: { status: "pass", exit_code: 0 }
    };
    for (const [to, extra] of [
      ["EXECUTING", {}],
      ["VERIFYING", { head_commit_sha: "a".repeat(40) }],
      ["PREMERGE", {}]
    ] as const) {
      const tr = await transitionPost(
        makeJsonRequest(
          "/api/runner/transition",
          { run_id: claim1Body.run.id, to_status: to, ...extra },
          activeRunnerToken
        )
      );
      expect(tr.status).toBe(200);
    }

    // Negative: READY_FOR_STAGING without green premerge_verdict_json is rejected (400)
    const missingPremerge = await transitionPost(
      makeJsonRequest(
        "/api/runner/transition",
        { run_id: claim1Body.run.id, to_status: "READY_FOR_STAGING" },
        activeRunnerToken
      )
    );
    expect(missingPremerge.status).toBe(400);

    const redPremerge = await transitionPost(
      makeJsonRequest(
        "/api/runner/transition",
        {
          run_id: claim1Body.run.id,
          to_status: "READY_FOR_STAGING",
          premerge_verdict_json: {
            ...validPremerge,
            compatibility: { status: "unchecked", evidence: "not checked" }
          }
        },
        activeRunnerToken
      )
    );
    expect(redPremerge.status).toBe(400);

    for (const [to, extra] of [
      ["READY_FOR_STAGING", { premerge_verdict_json: validPremerge }],
      ["STAGING", {}]
    ] as const) {
      const tr = await transitionPost(
        makeJsonRequest(
          "/api/runner/transition",
          { run_id: claim1Body.run.id, to_status: to, ...extra },
          activeRunnerToken
        )
      );
      expect(tr.status).toBe(200);
    }

    // Acquire staging lock while in STAGING
    const acq = await acquireStagingPost(
      makeJsonRequest(
        "/api/runner/staging-lock/acquire",
        { project_id: regBody.project.id, run_id: claim1Body.run.id },
        activeRunnerToken
      )
    );
    expect(acq.status).toBe(200);
    expect(((await acq.json()) as { acquired: boolean }).acquired).toBe(true);

    const enterAcceptance = await transitionPost(
      makeJsonRequest(
        "/api/runner/transition",
        {
          run_id: claim1Body.run.id,
          to_status: "AWAITING_ACCEPTANCE",
          stage_verified_sha: "a".repeat(40)
        },
        activeRunnerToken
      )
    );
    expect(enterAcceptance.status).toBe(200);

    // Owner must approve AWAITING_ACCEPTANCE -> SHIPPING via /api/cli/runs/decide (P0-1)
    const approveShip = await decideRunPost(
      makeJsonRequest(
        "/api/cli/runs/decide",
        {
          run_id: claim1Body.run.id,
          action: "ship",
          expected_commit_sha: "a".repeat(40),
          idempotency_key: `ship-pkg1-${Date.now()}`
        },
        CLI_TOKEN
      )
    );
    expect(approveShip.status).toBe(200);

    // Runner claims the owner-approved SHIPPING run before calling ship-complete
    const claimShip = await claimPost(
      makeJsonRequest("/api/runner/claim", { project_slugs: [slug] }, activeRunnerToken)
    );
    expect(claimShip.status).toBe(200);
    const claimShipBody = (await claimShip.json()) as { claimed: boolean; mode?: string };
    expect(claimShipBody.claimed).toBe(true);
    expect(claimShipBody.mode).toBe("ship");

    const ship = await shipCompletePost(
      makeJsonRequest(
        "/api/runner/ship-complete",
        {
          run_id: claim1Body.run.id,
          project_id: regBody.project.id,
          package_id: pkg1.id,
          rollback_target_sha: "b".repeat(40)
        },
        activeRunnerToken
      )
    );
    expect(ship.status).toBe(200);
    expect(((await ship.json()) as { staging_lock_released: boolean }).staging_lock_released).toBe(
      true
    );

    // completeShipTransaction cleared runnerId/leaseExpiresAt, and SHIPPED run cannot acquire staging-lock
    const [shippedRun] = await db.select().from(runs).where(eq(runs.id, claim1Body.run.id));
    expect(shippedRun?.runnerId).toBeNull();
    expect(shippedRun?.leaseExpiresAt).toBeNull();
    const acqAfterShip = await acquireStagingPost(
      makeJsonRequest(
        "/api/runner/staging-lock/acquire",
        { project_id: regBody.project.id, run_id: claim1Body.run.id },
        activeRunnerToken
      )
    );
    expect(acqAfterShip.status).toBeGreaterThanOrEqual(400);

    // PKG-02 still cannot be claimed because external_gates are pending!
    const claimBlockedByGate = await claimPost(
      makeJsonRequest("/api/runner/claim", { project_slugs: [slug] }, activeRunnerToken)
    );
    expect(((await claimBlockedByGate.json()) as { claimed: boolean }).claimed).toBe(false);

    // Satisfy both external gates on PKG-02
    for (const gate of pkg2Gates) {
      const sat = await satisfyGatePost(
        makeJsonRequest(
          "/api/cli/gates/satisfy",
          { gate_id: gate.id, satisfied_by: "owner" },
          CLI_TOKEN
        )
      );
      expect(sat.status).toBe(200);
    }

    // Now PKG-02 is claimable!
    const claimPkg2 = await claimPost(
      makeJsonRequest("/api/runner/claim", { project_slugs: [slug] }, activeRunnerToken)
    );
    const claimPkg2Body = (await claimPkg2.json()) as {
      claimed: boolean;
      package: { key: string };
    };
    expect(claimPkg2Body.claimed).toBe(true);
    expect(claimPkg2Body.package.key).toBe("PKG-02");
  });

  it("reconciles runner runs, reaps expired leases (working -> PAUSED_RECOVERY, SHIPPING -> DEPLOY_UNKNOWN), and atomically releases staging lock on BLOCKED/CANCELLED/FAILED/NEEDS_RESCOPE", async () => {
    const slug = `api-rec-${Date.now()}`;
    const regRes = await registerProjectPost(
      makeJsonRequest("/api/cli/projects/register", { slug, name: "Reconcile Test" }, CLI_TOKEN)
    );
    const { project } = (await regRes.json()) as { project: { id: string } };
    createdProjectIds.push(project.id);

    const [pkgExec] = await db
      .insert(packages)
      .values({ projectId: project.id, key: "R1", title: "R1", planPath: "p1.md", status: "EXECUTING" })
      .returning();
    const [pkgShip] = await db
      .insert(packages)
      .values({ projectId: project.id, key: "R2", title: "R2", planPath: "p2.md", status: "SHIPPING" })
      .returning();
    if (!pkgExec || !pkgShip) throw new Error("Missing pkgs");

    // Seed active EXECUTING and SHIPPING runs owned by activeRunnerId with fresh future lease
    const futureLease = new Date(Date.now() + 60_000);
    const [runExec] = await db
      .insert(runs)
      .values({
        packageId: pkgExec.id,
        projectId: project.id,
        status: "EXECUTING",
        runnerId: activeRunnerId,
        leaseExpiresAt: futureLease
      })
      .returning();
    const [runShip] = await db
      .insert(runs)
      .values({
        packageId: pkgShip.id,
        projectId: project.id,
        status: "SHIPPING",
        runnerId: activeRunnerId,
        leaseExpiresAt: futureLease
      })
      .returning();
    if (!runExec || !runShip) throw new Error("Missing runs");

    // Fast startup reconcile releases ALL unfinished runs of this runner regardless of remaining lease
    const recRes = await reconcilePost(
      makeJsonRequest("/api/runner/reconcile", {}, activeRunnerToken)
    );
    expect(recRes.status).toBe(200);
    const recBody = (await recRes.json()) as {
      recovered_run_ids: string[];
      deploy_unknown_run_ids: string[];
    };
    expect(recBody.recovered_run_ids).toContain(runExec.id);
    expect(recBody.deploy_unknown_run_ids).toContain(runShip.id);

    // Heartbeat after reconcile returns 409 LEASE_LOST
    const lostHb = await heartbeatPost(
      makeJsonRequest("/api/runner/heartbeat", { run_id: runExec.id }, activeRunnerToken)
    );
    expect(lostHb.status).toBe(409);

    // Decide resume on PAUSED_RECOVERY works idempotently
    const decideRes = await decideRunPost(
      makeJsonRequest(
        "/api/cli/runs/decide",
        {
          run_id: runExec.id,
          action: "resume",
          target_status: "EXECUTING",
          idempotency_key: `resume-${runExec.id}-1`,
          actor: "owner",
          source: "cli"
        },
        CLI_TOKEN
      )
    );
    expect(decideRes.status).toBe(200);
    const decideDup = await decideRunPost(
      makeJsonRequest(
        "/api/cli/runs/decide",
        {
          run_id: runExec.id,
          action: "resume",
          target_status: "EXECUTING",
          idempotency_key: `resume-${runExec.id}-1`,
          actor: "owner",
          source: "cli"
        },
        CLI_TOKEN
      )
    );
    expect(((await decideDup.json()) as { idempotent: boolean }).idempotent).toBe(true);

    // Expired lease reaping on claim: set expired lease on runExec
    const pastLease = new Date(Date.now() - 5_000);
    await db
      .update(runs)
      .set({ status: "VERIFYING", runnerId: activeRunnerId, leaseExpiresAt: pastLease })
      .where(eq(runs.id, runExec.id));

    await claimPost(makeJsonRequest("/api/runner/claim", { project_slugs: [slug] }, activeRunnerToken));
    const [reapedExec] = await db.select().from(runs).where(eq(runs.id, runExec.id));
    expect(reapedExec?.status).toBe("PAUSED_RECOVERY");

    // Atomic staging lock release on BLOCKED / FAILED / CANCELLED / NEEDS_RESCOPE
    for (const releaseStatus of ["BLOCKED", "FAILED", "CANCELLED", "NEEDS_RESCOPE"] as const) {
      const [pkgT] = await db
        .insert(packages)
        .values({
          projectId: project.id,
          key: `REL-${releaseStatus}`,
          title: `Release ${releaseStatus}`,
          planPath: "p.md",
          status: "EXECUTING"
        })
        .returning();
      if (!pkgT) throw new Error("Missing pkgT");
      const [runT] = await db
        .insert(runs)
        .values({
          packageId: pkgT.id,
          projectId: project.id,
          status: "EXECUTING",
          runnerId: activeRunnerId,
          leaseExpiresAt: futureLease
        })
        .returning();
      if (!runT) throw new Error("Missing runT");

      // Simulate staging lock already held by this run from earlier STAGING step
      await db
        .update(projects)
        .set({ activeStagingRunId: runT.id })
        .where(eq(projects.id, project.id));

      const tr = await transitionPost(
        makeJsonRequest(
          "/api/runner/transition",
          { run_id: runT.id, to_status: releaseStatus },
          activeRunnerToken
        )
      );
      expect(tr.status).toBe(200);
      const [projRow] = await db.select().from(projects).where(eq(projects.id, project.id));
      expect(projRow?.activeStagingRunId).toBeNull();
    }

    // Explicit releaseStagingLock route works on owned run and rejects zombie run with 409
    const relZombie = await releaseStagingPost(
      makeJsonRequest(
        "/api/runner/staging-lock/release",
        { project_id: project.id, run_id: runExec.id },
        activeRunnerToken
      )
    );
    expect(relZombie.status).toBe(409);
  });

  it("blocks zombie runners without active lease, enforces green premerge for ANY transition to STAGING, handles EXECUTING->NEEDS_RESCOPE, replaces package_dependencies on re-import, and enforces max_concurrent_runs=1 across projects", async () => {
    const slugA = `api-zomb-a-${Date.now()}`;
    const slugB = `api-zomb-b-${Date.now()}`;
    const regA = await registerProjectPost(
      makeJsonRequest("/api/cli/projects/register", { slug: slugA, name: "Zombie A" }, CLI_TOKEN)
    );
    const regB = await registerProjectPost(
      makeJsonRequest("/api/cli/projects/register", { slug: slugB, name: "Zombie B" }, CLI_TOKEN)
    );
    const projA = ((await regA.json()) as { project: { id: string } }).project;
    const projB = ((await regB.json()) as { project: { id: string } }).project;
    createdProjectIds.push(projA.id, projB.id);

    // 7. Re-import package_dependencies replaces old deps (no hidden cycle in DB)
    const imp1 = await importPackagesPost(
      makeJsonRequest(
        "/api/cli/packages/import",
        {
          project_slug: slugA,
          packages: [
            { key: "A", title: "Pkg A", plan_path: "a.md", depends_on: ["B"] },
            { key: "B", title: "Pkg B", plan_path: "b.md", depends_on: [] }
          ]
        },
        CLI_TOKEN
      )
    );
    expect(imp1.status).toBe(200);

    // Reverse dependency direction in second import: A -> [], B -> [A]
    const imp2 = await importPackagesPost(
      makeJsonRequest(
        "/api/cli/packages/import",
        {
          project_slug: slugA,
          packages: [
            { key: "A", title: "Pkg A", plan_path: "a.md", depends_on: [] },
            { key: "B", title: "Pkg B", plan_path: "b.md", depends_on: ["A"] }
          ]
        },
        CLI_TOKEN
      )
    );
    expect(imp2.status).toBe(200);
    const pkgsA = await db.select().from(packages).where(eq(packages.projectId, projA.id));
    const pkgA = pkgsA.find((p) => p.key === "A")!;
    const pkgB = pkgsA.find((p) => p.key === "B")!;
    const depsOfA = await db
      .select()
      .from(packageDependencies)
      .where(eq(packageDependencies.packageId, pkgA.id));
    const depsOfB = await db
      .select()
      .from(packageDependencies)
      .where(eq(packageDependencies.packageId, pkgB.id));
    expect(depsOfA).toHaveLength(0);
    expect(depsOfB.map((d) => d.dependsOnPackageId)).toEqual([pkgA.id]);

    // Real cycle against DB (now that DB has B -> A, importing A -> [B] must fail 400 DAG_CYCLE)
    const impCycle = await importPackagesPost(
      makeJsonRequest(
        "/api/cli/packages/import",
        {
          project_slug: slugA,
          packages: [{ key: "A", title: "Pkg A", plan_path: "a.md", depends_on: ["B"] }]
        },
        CLI_TOKEN
      )
    );
    expect(impCycle.status).toBe(400);
    expect(((await impCycle.json()) as { code: string }).code).toBe("DAG_CYCLE");

    // 9c. max_concurrent_runs = 1 across projects for the same runner
    await importPackagesPost(
      makeJsonRequest(
        "/api/cli/packages/import",
        {
          project_slug: slugB,
          packages: [{ key: "PB1", title: "Pkg B1", plan_path: "pb1.md", depends_on: [] }]
        },
        CLI_TOKEN
      )
    );
    const claimA = await claimPost(
      makeJsonRequest("/api/runner/claim", { project_slugs: [slugA] }, activeRunnerToken)
    );
    const claimABody = (await claimA.json()) as { claimed: boolean; run: { id: string } };
    expect(claimABody.claimed).toBe(true);

    // Same runner cannot claim projB while holding active run on projA
    const claimB = await claimPost(
      makeJsonRequest("/api/runner/claim", { project_slugs: [slugB] }, activeRunnerToken)
    );
    expect(((await claimB.json()) as { claimed: boolean }).claimed).toBe(false);

    // 3a. Expired lease blocks zombie runner on transition & events even before reaper runs
    await db
      .update(runs)
      .set({ leaseExpiresAt: new Date(Date.now() - 10_000) })
      .where(eq(runs.id, claimABody.run.id));

    const zombieTransition = await transitionPost(
      makeJsonRequest(
        "/api/runner/transition",
        { run_id: claimABody.run.id, to_status: "EXECUTING" },
        activeRunnerToken
      )
    );
    expect(zombieTransition.status).toBe(409);

    const zombieEvent = await eventsPost(
      makeJsonRequest(
        "/api/runner/events",
        {
          run_id: claimABody.run.id,
          project_id: projA.id,
          event_type: "zombie.ping",
          message: "should be rejected"
        },
        activeRunnerToken
      )
    );
    expect(zombieEvent.status).toBe(409);

    // 3b. Reconcile clears runnerId = null and rejects STAGING bypass via decide without green premerge
    await db
      .update(runs)
      .set({ leaseExpiresAt: new Date(Date.now() + 60_000) })
      .where(eq(runs.id, claimABody.run.id));
    await reconcilePost(makeJsonRequest("/api/runner/reconcile", {}, activeRunnerToken));
    const [reconciledRun] = await db.select().from(runs).where(eq(runs.id, claimABody.run.id));
    expect(reconciledRun?.status).toBe("PAUSED_RECOVERY");
    expect(reconciledRun?.runnerId).toBeNull();

    // Bypass attempt: PAUSED_RECOVERY -> STAGING via decide without green premerge -> 400 PREMERGE_NOT_GREEN
    const bypassStagingDecide = await decideRunPost(
      makeJsonRequest(
        "/api/cli/runs/decide",
        {
          run_id: claimABody.run.id,
          action: "resume",
          target_status: "STAGING",
          idempotency_key: `bypass-staging-${Date.now()}`
        },
        CLI_TOKEN
      )
    );
    expect(bypassStagingDecide.status).toBe(400);
    expect(((await bypassStagingDecide.json()) as { code: string }).code).toBe("PREMERGE_NOT_GREEN");

    // 4. EXECUTING -> NEEDS_RESCOPE succeeds and releases active_staging_run_id atomically
    await db
      .update(runs)
      .set({
        status: "EXECUTING",
        runnerId: activeRunnerId,
        leaseExpiresAt: new Date(Date.now() + 60_000)
      })
      .where(eq(runs.id, claimABody.run.id));
    await db
      .update(projects)
      .set({ activeStagingRunId: claimABody.run.id })
      .where(eq(projects.id, projA.id));
    const toRescope = await transitionPost(
      makeJsonRequest(
        "/api/runner/transition",
        { run_id: claimABody.run.id, to_status: "NEEDS_RESCOPE" },
        activeRunnerToken
      )
    );
    expect(toRescope.status).toBe(200);
    const [projAAfter] = await db.select().from(projects).where(eq(projects.id, projA.id));
    expect(projAAfter?.activeStagingRunId).toBeNull();
  });

  it("prevents runner self-unblocking from BLOCKED, restricts staging-lock/acquire to READY_FOR_STAGING|STAGING, invalidates stale premerge_verdict_json on revision/head change, and rejects explicit premerge_verdict_json: null", async () => {
    const slug = `api-integrity-${Date.now()}`;
    const reg = await registerProjectPost(
      makeJsonRequest("/api/cli/projects/register", { slug, name: "Integrity Test" }, CLI_TOKEN)
    );
    const proj = ((await reg.json()) as { project: { id: string } }).project;
    createdProjectIds.push(proj.id);

    const [pkg] = await db
      .insert(packages)
      .values({ projectId: proj.id, key: "INT-1", title: "Integrity", planPath: "p.md", status: "EXECUTING" })
      .returning();
    if (!pkg) throw new Error("Missing pkg");

    const greenVerdict = {
      regression: { status: "pass" as const, evidence: "tests pass" },
      side_effects: { status: "pass" as const, evidence: "none" },
      think_ahead: { status: "pass" as const, evidence: "edge cases ok" },
      compatibility: { status: "pass" as const, evidence: "backward compat" },
      floor_guard: { status: "pass" as const, exit_code: 0 }
    };

    const futureLease = new Date(Date.now() + 60_000);
    const [run] = await db
      .insert(runs)
      .values({
        packageId: pkg.id,
        projectId: proj.id,
        status: "EXECUTING",
        runnerId: activeRunnerId,
        leaseExpiresAt: futureLease,
        headCommitSha: "1".repeat(40),
        premergeVerdictJson: greenVerdict
      })
      .returning();
    if (!run) throw new Error("Missing run");

    // 1a. Transition to BLOCKED clears runnerId; runner CANNOT self-unblock BLOCKED -> EXECUTING
    const toBlocked = await transitionPost(
      makeJsonRequest(
        "/api/runner/transition",
        { run_id: run.id, to_status: "BLOCKED" },
        activeRunnerToken
      )
    );
    expect(toBlocked.status).toBe(200);
    const [blockedRow] = await db.select().from(runs).where(eq(runs.id, run.id));
    expect(blockedRow?.runnerId).toBeNull();

    const selfUnblock = await transitionPost(
      makeJsonRequest(
        "/api/runner/transition",
        { run_id: run.id, to_status: "EXECUTING" },
        activeRunnerToken
      )
    );
    expect(selfUnblock.status).toBeGreaterThanOrEqual(400);

    // 1b. staging-lock/acquire rejected for CANCELLED/BLOCKED/EXECUTING runs
    const acqBlocked = await acquireStagingPost(
      makeJsonRequest(
        "/api/runner/staging-lock/acquire",
        { project_id: proj.id, run_id: run.id },
        activeRunnerToken
      )
    );
    expect(acqBlocked.status).toBeGreaterThanOrEqual(400);

    // Even if an active runner owns a CANCELLED run, staging-lock/acquire is rejected
    await db
      .update(runs)
      .set({ status: "CANCELLED", runnerId: activeRunnerId, leaseExpiresAt: futureLease })
      .where(eq(runs.id, run.id));
    const acqCancelled = await acquireStagingPost(
      makeJsonRequest(
        "/api/runner/staging-lock/acquire",
        { project_id: proj.id, run_id: run.id },
        activeRunnerToken
      )
    );
    expect(acqCancelled.status).toBe(409);

    // 2a. Explicit premerge_verdict_json: null on READY_FOR_STAGING -> STAGING MUST fail 400 PREMERGE_NOT_GREEN
    await db
      .update(runs)
      .set({
        status: "READY_FOR_STAGING",
        runnerId: activeRunnerId,
        leaseExpiresAt: futureLease,
        premergeVerdictJson: greenVerdict
      })
      .where(eq(runs.id, run.id));

    const nullVerdictToStaging = await transitionPost(
      makeJsonRequest(
        "/api/runner/transition",
        { run_id: run.id, to_status: "STAGING", premerge_verdict_json: null },
        activeRunnerToken
      )
    );
    expect(nullVerdictToStaging.status).toBe(400);
    expect(((await nullVerdictToStaging.json()) as { code: string }).code).toBe(
      "PREMERGE_NOT_GREEN"
    );

    // 2b. request_revision clears stale premerge_verdict_json
    await db
      .update(runs)
      .set({ status: "AWAITING_ACCEPTANCE", premergeVerdictJson: greenVerdict })
      .where(eq(runs.id, run.id));

    const revDecide = await decideRunPost(
      makeJsonRequest(
        "/api/cli/runs/decide",
        {
          run_id: run.id,
          action: "request_revision",
          idempotency_key: `rev-clear-${Date.now()}`,
          comment: "Adjust layout"
        },
        CLI_TOKEN
      )
    );
    expect(revDecide.status).toBe(200);
    const [afterRev] = await db.select().from(runs).where(eq(runs.id, run.id));
    expect(afterRev?.status).toBe("REVISION_QUEUED");
    expect(afterRev?.premergeVerdictJson).toBeNull();

    // 2c. Changing head_commit_sha during transition clears stale premerge_verdict_json
    await db
      .update(runs)
      .set({
        status: "VERIFYING",
        runnerId: activeRunnerId,
        leaseExpiresAt: futureLease,
        headCommitSha: "1".repeat(40),
        premergeVerdictJson: greenVerdict
      })
      .where(eq(runs.id, run.id));

    const headChanged = await transitionPost(
      makeJsonRequest(
        "/api/runner/transition",
        { run_id: run.id, to_status: "PREMERGE", head_commit_sha: "2".repeat(40) },
        activeRunnerToken
      )
    );
    expect(headChanged.status).toBe(200);
    const [afterHeadChange] = await db.select().from(runs).where(eq(runs.id, run.id));
    expect(afterHeadChange?.premergeVerdictJson).toBeNull();

    // 2d. SHIPPING -> BLOCKED (preflight stop before deploy) + retry returns directly to AWAITING_ACCEPTANCE preserving green premerge & verified stage SHA
    const verifiedSha = "3".repeat(40);
    await db
      .update(runs)
      .set({
        status: "SHIPPING",
        runnerId: activeRunnerId,
        leaseExpiresAt: futureLease,
        headCommitSha: verifiedSha,
        stageVerifiedSha: verifiedSha,
        premergeVerdictJson: greenVerdict
      })
      .where(eq(runs.id, run.id));

    const toPreflightBlocked = await transitionPost(
      makeJsonRequest(
        "/api/runner/transition",
        {
          run_id: run.id,
          to_status: "BLOCKED",
          reason: "preflight_status_drift_rc_4"
        },
        activeRunnerToken
      )
    );
    expect(toPreflightBlocked.status).toBe(200);

    const retryAfterPreflight = await decideRunPost(
      makeJsonRequest(
        "/api/cli/runs/decide",
        {
          run_id: run.id,
          action: "retry",
          idempotency_key: `retry-preflight-${Date.now()}`
        },
        CLI_TOKEN
      )
    );
    expect(retryAfterPreflight.status).toBe(200);
    const [afterPreflightRetry] = await db.select().from(runs).where(eq(runs.id, run.id));
    expect(afterPreflightRetry?.status).toBe("AWAITING_ACCEPTANCE");
    expect(afterPreflightRetry?.premergeVerdictJson).not.toBeNull();
    expect(afterPreflightRetry?.stageVerifiedSha).toBe(verifiedSha);

    // 2e. DEPLOY_UNKNOWN -> rollback(target_status: BLOCKED) -> retry returns directly to AWAITING_ACCEPTANCE
    await db
      .update(runs)
      .set({
        status: "DEPLOY_UNKNOWN",
        headCommitSha: verifiedSha,
        stageVerifiedSha: verifiedSha,
        premergeVerdictJson: greenVerdict
      })
      .where(eq(runs.id, run.id));

    const rollbackToBlocked = await decideRunPost(
      makeJsonRequest(
        "/api/cli/runs/decide",
        {
          run_id: run.id,
          action: "rollback",
          target_status: "BLOCKED",
          idempotency_key: `rb-blocked-${Date.now()}`
        },
        CLI_TOKEN
      )
    );
    expect(rollbackToBlocked.status).toBe(200);

    const retryFromDeployUnknownBlocked = await decideRunPost(
      makeJsonRequest(
        "/api/cli/runs/decide",
        {
          run_id: run.id,
          action: "retry",
          idempotency_key: `retry-du-blocked-${Date.now()}`
        },
        CLI_TOKEN
      )
    );
    expect(retryFromDeployUnknownBlocked.status).toBe(200);
    const [afterDuRetry] = await db.select().from(runs).where(eq(runs.id, run.id));
    expect(afterDuRetry?.status).toBe("AWAITING_ACCEPTANCE");
    expect(afterDuRetry?.premergeVerdictJson).not.toBeNull();
  });
});
