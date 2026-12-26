import crypto from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq, sql } from "drizzle-orm";
import {
  acquireStagingLock,
  createDbClient,
  externalGates,
  getTestDatabaseUrl,
  ownerDecisions,
  packages,
  projects,
  revisionDrafts,
  runEvents,
  runners,
  runs,
  stepCheckpoints
} from "@shipqueue/db";
import { POST as claimPost } from "../app/api/runner/claim/route";
import { GET as getRunnerRunHandler } from "../app/api/runner/runs/[id]/route";
import { GET as getPendingCardsHandler } from "../app/api/runner/pending-cards/route";

const DATABASE_URL = getTestDatabaseUrl();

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

const GREEN_VERDICT = {
  regression: { status: "pass" as const, evidence: "all tests passed" },
  side_effects: { status: "pass" as const, evidence: "no breaking change" },
  think_ahead: { status: "pass" as const, evidence: "edge cases verified" },
  compatibility: { status: "pass" as const, evidence: "backward compatible" },
  floor_guard: { status: "pass" as const, exit_code: 0 }
};

describe("Daemon server endpoints: GET /api/runner/runs/[id], claim priority, GET /api/runner/pending-cards", () => {
  const { db, pool } = createDbClient(DATABASE_URL);
  const createdProjectIds: string[] = [];
  const createdRunnerIds: string[] = [];
  const runnerToken = `daemon-runner-${crypto.randomBytes(12).toString("hex")}`;
  const otherRunnerToken = `daemon-runner-other-${crypto.randomBytes(12).toString("hex")}`;
  let runnerId = "";
  let otherRunnerId = "";
  const prevDbUrl = process.env.DATABASE_URL;

  beforeAll(async () => {
    process.env.DATABASE_URL = DATABASE_URL;
    await db.execute(sql`SELECT 1`);

    const [r1] = await db
      .insert(runners)
      .values({ name: `daemon-api-runner-${Date.now()}`, tokenHash: sha256(runnerToken) })
      .returning();
    const [r2] = await db
      .insert(runners)
      .values({ name: `daemon-api-other-${Date.now()}`, tokenHash: sha256(otherRunnerToken) })
      .returning();
    if (!r1 || !r2) throw new Error("Failed to seed runners");
    runnerId = r1.id;
    otherRunnerId = r2.id;
    createdRunnerIds.push(r1.id, r2.id);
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
    await pool.end();
  });

  it("GET /api/runner/runs/[id] enforces Bearer auth and returns allowlisted run context DTO", async () => {
    const [proj] = await db
      .insert(projects)
      .values({ slug: `daemon-ctx-${Date.now()}`, name: "Context Proj" })
      .returning();
    if (!proj) throw new Error("Missing proj");
    createdProjectIds.push(proj.id);

    const [pkg] = await db
      .insert(packages)
      .values({
        projectId: proj.id,
        key: "CTX-1",
        title: "Context Pkg",
        planPath: "plans/ctx.md",
        status: "AWAITING_ACCEPTANCE"
      })
      .returning();
    if (!pkg) throw new Error("Missing pkg");

    const headSha = "a".repeat(40);
    const [run] = await db
      .insert(runs)
      .values({
        packageId: pkg.id,
        projectId: proj.id,
        status: "AWAITING_ACCEPTANCE",
        headCommitSha: headSha,
        stageVerifiedSha: headSha,
        premergeVerdictJson: GREEN_VERDICT,
        runnerId
      })
      .returning();
    if (!run) throw new Error("Missing run");

    await db.insert(stepCheckpoints).values({
      runId: run.id,
      stepKey: "staging",
      commitSha: headSha,
      payloadJson: { stage_url: "https://stage.example.com" }
    });
    await db.insert(ownerDecisions).values({
      runId: run.id,
      decisionType: "approve_protected_paths",
      expectedCommitSha: headSha,
      idempotencyKey: `approve-${run.id}`,
      actor: "owner",
      source: "telegram"
    });
    await db.insert(externalGates).values({
      packageId: pkg.id,
      label: "Manual QA signoff",
      status: "satisfied",
      satisfiedBy: "owner",
      satisfiedAt: new Date()
    });
    await db.insert(revisionDrafts).values({
      runId: run.id,
      chatId: "chat-1",
      itemsJson: [{ type: "text", text: "Adjust button color", at: new Date().toISOString() }]
    });

    // 401 without auth
    const unauth = await getRunnerRunHandler(makeRequest("GET", `/api/runner/runs/${run.id}`), {
      params: Promise.resolve({ id: run.id })
    });
    expect(unauth.status).toBe(401);

    // 400 on invalid UUID
    const invalid = await getRunnerRunHandler(
      makeRequest("GET", "/api/runner/runs/not-a-uuid", undefined, runnerToken),
      { params: Promise.resolve({ id: "not-a-uuid" }) }
    );
    expect(invalid.status).toBe(400);

    // 409 for foreign runner while owned
    const foreign = await getRunnerRunHandler(
      makeRequest("GET", `/api/runner/runs/${run.id}`, undefined, otherRunnerToken),
      { params: Promise.resolve({ id: run.id }) }
    );
    expect(foreign.status).toBe(409);

    // 200 for owning runner
    const ok = await getRunnerRunHandler(
      makeRequest("GET", `/api/runner/runs/${run.id}`, undefined, runnerToken),
      { params: Promise.resolve({ id: run.id }) }
    );
    expect(ok.status).toBe(200);
    const body = (await ok.json()) as {
      run: { id: string; head_commit_sha: string };
      package: { key: string };
      project: { slug: string };
      checkpoints: Array<{ step_key: string }>;
      approved_protected_commit_sha: string | null;
      external_gates: Array<{ label: string; status: string }>;
      revision_draft: Array<{ type: string; text?: string }>;
    };
    expect(body.run.id).toBe(run.id);
    expect(body.run.head_commit_sha).toBe(headSha);
    expect(body.package.key).toBe("CTX-1");
    expect(body.project.slug).toBe(proj.slug);
    expect(body.checkpoints.map((c) => c.step_key)).toContain("staging");
    expect(body.approved_protected_commit_sha).toBe(headSha);
    expect(body.external_gates).toHaveLength(1);
    expect(body.external_gates[0]?.label).toBe("Manual QA signoff");
    expect(body.revision_draft).toHaveLength(1);
    expect(body.revision_draft[0]?.text).toBe("Adjust button color");
    expect("active_pgid" in body.run).toBe(false);
    expect(otherRunnerId).toBeTruthy();
  });

  it("claimNextRun enforces strict priority: (a) SHIPPING -> (b) READY_FOR_STAGING (only when staging free/owned) -> (c) REVISION_QUEUED -> (d) resumed working -> (e) QUEUED", async () => {
    const slug = `daemon-prio-${Date.now()}`;
    const [proj] = await db
      .insert(projects)
      .values({ slug, name: "Priority Proj" })
      .returning();
    if (!proj) throw new Error("Missing proj");
    createdProjectIds.push(proj.id);

    // Seed 5 packages representing every priority tier
    const [pkgShip] = await db
      .insert(packages)
      .values({ projectId: proj.id, key: "P-SHIP", title: "Ship", planPath: "p.md", status: "SHIPPING" })
      .returning();
    const [pkgStage] = await db
      .insert(packages)
      .values({ projectId: proj.id, key: "P-STAGE", title: "Stage", planPath: "p.md", status: "READY_FOR_STAGING" })
      .returning();
    const [pkgRev] = await db
      .insert(packages)
      .values({ projectId: proj.id, key: "P-REV", title: "Rev", planPath: "p.md", status: "REVISION_QUEUED" })
      .returning();
    const [pkgResumed] = await db
      .insert(packages)
      .values({ projectId: proj.id, key: "P-RES", title: "Resumed", planPath: "p.md", status: "VERIFYING" })
      .returning();
    const [pkgQueued] = await db
      .insert(packages)
      .values({ projectId: proj.id, key: "P-QUEUED", title: "Queued", planPath: "p.md", status: "QUEUED", priorityScore: 50 })
      .returning();
    if (!pkgShip || !pkgStage || !pkgRev || !pkgResumed || !pkgQueued) {
      throw new Error("Missing seeded packages");
    }

    const [runShip] = await db
      .insert(runs)
      .values({
        packageId: pkgShip.id,
        projectId: proj.id,
        status: "SHIPPING",
        headCommitSha: "1".repeat(40),
        runnerId: null
      })
      .returning();
    const [runStage] = await db
      .insert(runs)
      .values({
        packageId: pkgStage.id,
        projectId: proj.id,
        status: "READY_FOR_STAGING",
        headCommitSha: "2".repeat(40),
        premergeVerdictJson: GREEN_VERDICT,
        runnerId: null
      })
      .returning();
    const [runRev] = await db
      .insert(runs)
      .values({
        packageId: pkgRev.id,
        projectId: proj.id,
        status: "REVISION_QUEUED",
        headCommitSha: "3".repeat(40),
        runnerId: null
      })
      .returning();
    const [runResumed] = await db
      .insert(runs)
      .values({
        packageId: pkgResumed.id,
        projectId: proj.id,
        status: "VERIFYING",
        headCommitSha: "4".repeat(40),
        runnerId: null
      })
      .returning();
    if (!runShip || !runStage || !runRev || !runResumed) {
      throw new Error("Missing seeded runs");
    }

    // Record apply_expand_migrations decision for runShip -> owner_approved_expand_migrations must be true
    await db.insert(ownerDecisions).values({
      runId: runShip.id,
      decisionType: "apply_expand_migrations",
      idempotencyKey: `expand-${runShip.id}`,
      actor: "owner",
      source: "telegram"
    });

    // Lock staging to runShip initially -> so runStage cannot be claimed while runShip holds staging
    await db.update(projects).set({ activeStagingRunId: runShip.id }).where(eq(projects.id, proj.id));

    // (a) Must claim SHIPPING first with mode="ship" and owner_approved_expand_migrations=true
    const claimA = await claimPost(
      makeRequest("POST", "/api/runner/claim", { project_slugs: [slug] }, runnerToken)
    );
    expect(claimA.status).toBe(200);
    const bodyA = (await claimA.json()) as {
      claimed: boolean;
      mode: string;
      run: { id: string };
      owner_approved_expand_migrations: boolean;
    };
    expect(bodyA.claimed).toBe(true);
    expect(bodyA.mode).toBe("ship");
    expect(bodyA.run.id).toBe(runShip.id);
    expect(bodyA.owner_approved_expand_migrations).toBe(true);

    // Move runShip to AWAITING_ACCEPTANCE (still holding activeStagingRunId!) -> runStage MUST be skipped, claim (c) REVISION_QUEUED!
    await db
      .update(runs)
      .set({ status: "AWAITING_ACCEPTANCE", runnerId: null, leaseExpiresAt: null })
      .where(eq(runs.id, runShip.id));

    const claimC = await claimPost(
      makeRequest("POST", "/api/runner/claim", { project_slugs: [slug] }, runnerToken)
    );
    const bodyC = (await claimC.json()) as { claimed: boolean; mode: string; run: { id: string } };
    expect(bodyC.claimed).toBe(true);
    expect(bodyC.mode).toBe("revision");
    expect(bodyC.run.id).toBe(runRev.id);

    // Finish runRev -> mark SHIPPED
    await db
      .update(runs)
      .set({ status: "SHIPPED", runnerId: null, leaseExpiresAt: null })
      .where(eq(runs.id, runRev.id));

    // Now release staging lock from runShip (as if runShip shipped) -> (b) READY_FOR_STAGING must now be claimed with mode="stage"!
    await db
      .update(runs)
      .set({ status: "SHIPPED", runnerId: null, leaseExpiresAt: null })
      .where(eq(runs.id, runShip.id));
    await db.update(projects).set({ activeStagingRunId: null }).where(eq(projects.id, proj.id));

    const claimB = await claimPost(
      makeRequest("POST", "/api/runner/claim", { project_slugs: [slug] }, runnerToken)
    );
    const bodyB = (await claimB.json()) as { claimed: boolean; mode: string; run: { id: string } };
    expect(bodyB.claimed).toBe(true);
    expect(bodyB.mode).toBe("stage");
    expect(bodyB.run.id).toBe(runStage.id);

    // Move runStage to AWAITING_ACCEPTANCE and hold staging lock -> next claim should pick (d) resumed working run
    await acquireStagingLock(db, proj.id, runStage.id);
    await db
      .update(runs)
      .set({ status: "AWAITING_ACCEPTANCE", runnerId: null, leaseExpiresAt: null })
      .where(eq(runs.id, runStage.id));

    const claimD = await claimPost(
      makeRequest("POST", "/api/runner/claim", { project_slugs: [slug] }, runnerToken)
    );
    const bodyD = (await claimD.json()) as { claimed: boolean; mode: string; run: { id: string } };
    expect(bodyD.claimed).toBe(true);
    expect(bodyD.mode).toBe("plan");
    expect(bodyD.run.id).toBe(runResumed.id);

    // Complete runResumed -> next claim picks (e) QUEUED package
    await db
      .update(runs)
      .set({ status: "SHIPPED", runnerId: null, leaseExpiresAt: null })
      .where(eq(runs.id, runResumed.id));

    const claimE = await claimPost(
      makeRequest("POST", "/api/runner/claim", { project_slugs: [slug] }, runnerToken)
    );
    const bodyE = (await claimE.json()) as {
      claimed: boolean;
      mode: string;
      package: { key: string };
    };
    expect(bodyE.claimed).toBe(true);
    expect(bodyE.mode).toBe("plan");
    expect(bodyE.package.key).toBe("P-QUEUED");
  });

  it("GET /api/runner/pending-cards returns owner-attention runs filtered by project_slugs with Bearer auth", async () => {
    const slugA = `daemon-cards-a-${Date.now()}`;
    const slugB = `daemon-cards-b-${Date.now()}`;
    const [projA] = await db.insert(projects).values({ slug: slugA, name: "Cards A" }).returning();
    const [projB] = await db.insert(projects).values({ slug: slugB, name: "Cards B" }).returning();
    if (!projA || !projB) throw new Error("Missing projects");
    createdProjectIds.push(projA.id, projB.id);

    const [pkgInput] = await db
      .insert(packages)
      .values({ projectId: projA.id, key: "C1", title: "Owner Input", planPath: "p.md", status: "AWAITING_OWNER_INPUT" })
      .returning();
    const [pkgBlocked] = await db
      .insert(packages)
      .values({ projectId: projA.id, key: "C2", title: "Blocked", planPath: "p.md", status: "BLOCKED" })
      .returning();
    const [pkgExec] = await db
      .insert(packages)
      .values({ projectId: projA.id, key: "C3", title: "Executing", planPath: "p.md", status: "EXECUTING" })
      .returning();
    const [pkgOtherProj] = await db
      .insert(packages)
      .values({ projectId: projB.id, key: "C4", title: "Other Deploy Unknown", planPath: "p.md", status: "DEPLOY_UNKNOWN" })
      .returning();
    if (!pkgInput || !pkgBlocked || !pkgExec || !pkgOtherProj) throw new Error("Missing pkgs");

    const [runInput] = await db
      .insert(runs)
      .values({ packageId: pkgInput.id, projectId: projA.id, status: "AWAITING_OWNER_INPUT" })
      .returning();
    const [runBlocked] = await db
      .insert(runs)
      .values({ packageId: pkgBlocked.id, projectId: projA.id, status: "BLOCKED" })
      .returning();
    await db
      .insert(runs)
      .values({ packageId: pkgExec.id, projectId: projA.id, status: "EXECUTING" });
    await db
      .insert(runs)
      .values({ packageId: pkgOtherProj.id, projectId: projB.id, status: "DEPLOY_UNKNOWN" });
    if (!runInput || !runBlocked) throw new Error("Missing runs");

    await db.insert(runEvents).values({
      runId: runInput.id,
      projectId: projA.id,
      seq: 1,
      eventType: "audit.needs_owner_input",
      level: "warn",
      message: "Auditor requested clarification",
      payloadJson: { open_questions: ["Which retention period?"] }
    });

    // 401 without token
    const unauth = await getPendingCardsHandler(makeRequest("GET", "/api/runner/pending-cards"));
    expect(unauth.status).toBe(401);

    // Filtered by slugA -> returns only C1 and C2 (not EXECUTING C3, not slugB C4)
    const filtered = await getPendingCardsHandler(
      makeRequest("GET", `/api/runner/pending-cards?project_slugs=${slugA}`, undefined, runnerToken)
    );
    expect(filtered.status).toBe(200);
    const body = (await filtered.json()) as {
      cards: Array<{
        run: { id: string; status: string };
        package: { key: string };
        project: { slug: string };
        latest_event: { event_type: string; payload_json?: Record<string, unknown> | null } | null;
      }>;
    };
    const keys = body.cards.map((c) => c.package.key).sort();
    expect(keys).toEqual(["C1", "C2"]);
    const inputCard = body.cards.find((c) => c.package.key === "C1");
    expect(inputCard?.latest_event?.event_type).toBe("audit.needs_owner_input");
    expect(inputCard?.latest_event?.payload_json?.open_questions).toEqual(["Which retention period?"]);
  });

  it("claimNextRun prioritizes unassigned SHIPPING in a higher-UUID project over READY_FOR_STAGING in a lower-UUID project and surfaces approved_data_migration", async () => {
    const idLow = `00000000-0000-4000-8000-${crypto.randomBytes(6).toString("hex")}`;
    const idHigh = `ffffffff-ffff-4fff-8fff-${crypto.randomBytes(6).toString("hex")}`;
    const slugLow = `daemon-xproj-low-${Date.now()}`;
    const slugHigh = `daemon-xproj-high-${Date.now()}`;

    const [projLow] = await db
      .insert(projects)
      .values({ id: idLow, slug: slugLow, name: "Low UUID Proj" })
      .returning();
    const [projHigh] = await db
      .insert(projects)
      .values({ id: idHigh, slug: slugHigh, name: "High UUID Proj" })
      .returning();
    if (!projLow || !projHigh) throw new Error("Missing cross-project rows");
    createdProjectIds.push(projLow.id, projHigh.id);

    const [pkgLowStage] = await db
      .insert(packages)
      .values({
        projectId: projLow.id,
        key: "LOW-STAGE",
        title: "Low Stage",
        planPath: "p.md",
        status: "READY_FOR_STAGING"
      })
      .returning();
    const [pkgHighShip] = await db
      .insert(packages)
      .values({
        projectId: projHigh.id,
        key: "HIGH-SHIP",
        title: "High Ship",
        planPath: "p.md",
        status: "SHIPPING"
      })
      .returning();
    if (!pkgLowStage || !pkgHighShip) throw new Error("Missing cross-project packages");

    await db.insert(runs).values({
      packageId: pkgLowStage.id,
      projectId: projLow.id,
      status: "READY_FOR_STAGING",
      headCommitSha: "a".repeat(40),
      premergeVerdictJson: GREEN_VERDICT,
      runnerId: null
    });
    const [runHighShip] = await db
      .insert(runs)
      .values({
        packageId: pkgHighShip.id,
        projectId: projHigh.id,
        status: "SHIPPING",
        headCommitSha: "b".repeat(40),
        hasContractMigration: true,
        runnerId: null
      })
      .returning();
    if (!runHighShip) throw new Error("Missing runHighShip");

    await db.insert(ownerDecisions).values({
      runId: runHighShip.id,
      decisionType: "approve_data_migration",
      expectedCommitSha: "b".repeat(40),
      idempotencyKey: `adm-claim-${runHighShip.id}`,
      actor: "owner",
      source: "cli"
    });

    const claimRes = await claimPost(
      makeRequest(
        "POST",
        "/api/runner/claim",
        { project_slugs: [slugLow, slugHigh], max_concurrent_runs: 8 },
        runnerToken
      )
    );
    expect(claimRes.status).toBe(200);
    const body = (await claimRes.json()) as {
      claimed: boolean;
      mode: string;
      run: { id: string };
      project: { slug: string };
      approved_data_migration?: boolean;
      owner_approved_expand_migrations?: boolean;
    };
    expect(body.claimed).toBe(true);
    expect(body.mode).toBe("ship");
    expect(body.project.slug).toBe(slugHigh);
    expect(body.run.id).toBe(runHighShip.id);
    expect(body.approved_data_migration).toBe(true);
    expect(body.owner_approved_expand_migrations).toBe(true);
  });
});
