import crypto from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { and, eq, sql } from "drizzle-orm";
import {
  acquireStagingLock,
  createDbClient,
  getTestDatabaseUrl,
  packages,
  projects,
  runners,
  runs,
  stepCheckpoints
} from "@shipqueue/db";
import { POST as decideRunPost } from "../app/api/cli/runs/decide/route";
import {
  DELETE as deleteRevisionDraftHandler,
  GET as getRevisionDraftHandler,
  PUT as putRevisionDraftHandler
} from "../app/api/runner/revision-drafts/route";

const DATABASE_URL = getTestDatabaseUrl();

const CLI_TOKEN = `phase3-cli-token-${crypto.randomBytes(8).toString("hex")}`;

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
  side_effects: { status: "pass" as const, evidence: "none" },
  think_ahead: { status: "pass" as const, evidence: "edge cases verified" },
  compatibility: { status: "pass" as const, evidence: "additive only" },
  floor_guard: { status: "pass" as const, exit_code: 0 }
};

describe("Phase 3 HTTP API: /api/runner/revision-drafts and extended /api/cli/runs/decide", () => {
  const { db, pool } = createDbClient(DATABASE_URL);
  const createdProjectIds: string[] = [];
  const createdRunnerIds: string[] = [];
  const runnerToken = `phase3-runner-${crypto.randomBytes(12).toString("hex")}`;
  const otherRunnerToken = `phase3-runner-other-${crypto.randomBytes(12).toString("hex")}`;
  let runnerId = "";
  let otherRunnerId = "";
  const prevDbUrl = process.env.DATABASE_URL;
  const prevCliToken = process.env.SHIPQUEUE_CLI_TOKEN;

  beforeAll(async () => {
    process.env.DATABASE_URL = DATABASE_URL;
    process.env.SHIPQUEUE_CLI_TOKEN = CLI_TOKEN;
    await db.execute(sql`SELECT 1`);
    const [r1] = await db
      .insert(runners)
      .values({ name: `phase3-api-runner-${Date.now()}`, tokenHash: sha256(runnerToken) })
      .returning();
    const [r2] = await db
      .insert(runners)
      .values({ name: `phase3-api-runner-other-${Date.now()}`, tokenHash: sha256(otherRunnerToken) })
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
    if (prevCliToken === undefined) delete process.env.SHIPQUEUE_CLI_TOKEN;
    else process.env.SHIPQUEUE_CLI_TOKEN = prevCliToken;
    await pool.end();
  });

  it("supports GET/PUT/DELETE /api/runner/revision-drafts with Bearer auth, ownership, state checks, and secret redaction", async () => {
    const [proj] = await db
      .insert(projects)
      .values({ slug: `p3-draft-${Date.now()}`, name: "Draft API" })
      .returning();
    if (!proj) throw new Error("Missing proj");
    createdProjectIds.push(proj.id);

    const [pkg] = await db
      .insert(packages)
      .values({ projectId: proj.id, key: "D1", title: "D1", planPath: "p.md", status: "AWAITING_ACCEPTANCE" })
      .returning();
    if (!pkg) throw new Error("Missing pkg");
    const [run] = await db
      .insert(runs)
      .values({
        packageId: pkg.id,
        projectId: proj.id,
        status: "AWAITING_ACCEPTANCE",
        runnerId
      })
      .returning();
    if (!run) throw new Error("Missing run");

    // Unauthorized -> 401
    const unauth = await getRevisionDraftHandler(
      makeRequest("GET", `/api/runner/revision-drafts?run_id=${run.id}`)
    );
    expect(unauth.status).toBe(401);

    // Defect 5: foreign runner cannot GET/PUT/DELETE a run owned by runnerId -> 409 RUNNER_MISMATCH
    const foreignGet = await getRevisionDraftHandler(
      makeRequest("GET", `/api/runner/revision-drafts?run_id=${run.id}`, undefined, otherRunnerToken)
    );
    expect(foreignGet.status).toBe(409);
    expect(((await foreignGet.json()) as { code: string }).code).toBe("RUNNER_MISMATCH");

    const foreignPut = await putRevisionDraftHandler(
      makeRequest(
        "PUT",
        "/api/runner/revision-drafts",
        { run_id: run.id, chat_id: "chat-42", items: [{ type: "text", text: "Hijack" }] },
        otherRunnerToken
      )
    );
    expect(foreignPut.status).toBe(409);
    expect(((await foreignPut.json()) as { code: string }).code).toBe("RUNNER_MISMATCH");

    const foreignDel = await deleteRevisionDraftHandler(
      makeRequest("DELETE", `/api/runner/revision-drafts?run_id=${run.id}`, undefined, otherRunnerToken)
    );
    expect(foreignDel.status).toBe(409);

    // PUT initial item + secret redaction by owning runner
    const put1 = await putRevisionDraftHandler(
      makeRequest(
        "PUT",
        "/api/runner/revision-drafts",
        {
          run_id: run.id,
          chat_id: "chat-42",
          items: [{ type: "text", text: "Fix Bearer leaked_secret_99999999" }]
        },
        runnerToken
      )
    );
    expect(put1.status).toBe(200);

    // PUT append photo
    const put2 = await putRevisionDraftHandler(
      makeRequest(
        "PUT",
        "/api/runner/revision-drafts",
        {
          run_id: run.id,
          chat_id: "chat-42",
          append: true,
          items: [{ type: "photo", file_id: "file_abc", caption: "Bug screen" }]
        },
        runnerToken
      )
    );
    expect(put2.status).toBe(200);

    // GET by run_id
    const getByRun = await getRevisionDraftHandler(
      makeRequest("GET", `/api/runner/revision-drafts?run_id=${run.id}`, undefined, runnerToken)
    );
    expect(getByRun.status).toBe(200);
    const body = (await getByRun.json()) as {
      run_id: string;
      chat_id: string;
      items: Array<{ type: string; text?: string; file_id?: string }>;
    };
    expect(body.chat_id).toBe("chat-42");
    expect(body.items).toHaveLength(2);
    expect(body.items[0]?.text).not.toContain("leaked_secret_99999999");

    // GET by chat_id (restart survival lookup)
    const getByChat = await getRevisionDraftHandler(
      makeRequest("GET", "/api/runner/revision-drafts?chat_id=chat-42", undefined, runnerToken)
    );
    expect(getByChat.status).toBe(200);
    expect(((await getByChat.json()) as { run_id: string }).run_id).toBe(run.id);

    // Defect 5: PUT/DELETE on terminal/non-acceptance status (SHIPPED / CANCELLED) -> 409 INVALID_STATE_FOR_OPERATION
    await db
      .update(runs)
      .set({ status: "SHIPPED", runnerId: null })
      .where(eq(runs.id, run.id));

    const putShipped = await putRevisionDraftHandler(
      makeRequest(
        "PUT",
        "/api/runner/revision-drafts",
        { run_id: run.id, chat_id: "chat-42", items: [{ type: "text", text: "Late edit" }] },
        runnerToken
      )
    );
    expect(putShipped.status).toBe(409);
    expect(((await putShipped.json()) as { code: string }).code).toBe("INVALID_STATE_FOR_OPERATION");

    const delShipped = await deleteRevisionDraftHandler(
      makeRequest("DELETE", `/api/runner/revision-drafts?run_id=${run.id}`, undefined, runnerToken)
    );
    expect(delShipped.status).toBe(409);
    expect(((await delShipped.json()) as { code: string }).code).toBe("INVALID_STATE_FOR_OPERATION");

    // Restore AWAITING_ACCEPTANCE (unassigned runnerId=null is allowed for any authenticated runner) -> DELETE succeeds
    await db
      .update(runs)
      .set({ status: "AWAITING_ACCEPTANCE", runnerId: null })
      .where(eq(runs.id, run.id));
    const del = await deleteRevisionDraftHandler(
      makeRequest("DELETE", `/api/runner/revision-drafts?run_id=${run.id}`, undefined, runnerToken)
    );
    expect(del.status).toBe(200);
    expect(((await del.json()) as { deleted: boolean }).deleted).toBe(true);
    expect(otherRunnerId).toBeTruthy();
  });

  it("enforces server-issued single-use confirm_nonce for destructive_gate, blocks ship on has_contract_migration=true and unverified staging, and enforces migration/rollback/mark_shipped/owner_input guards", async () => {
    const [proj] = await db
      .insert(projects)
      .values({ slug: `p3-decide-${Date.now()}`, name: "Decide P3" })
      .returning();
    if (!proj) throw new Error("Missing proj");
    createdProjectIds.push(proj.id);

    const sha = "a".repeat(40);
    const [pkg1] = await db
      .insert(packages)
      .values({
        projectId: proj.id,
        key: "P3-1",
        title: "DROP old data",
        planPath: "p.md",
        status: "AWAITING_ACCEPTANCE",
        destructiveGate: true
      })
      .returning();
    if (!pkg1) throw new Error("Missing pkg1");
    const [run1] = await db
      .insert(runs)
      .values({
        packageId: pkg1.id,
        projectId: proj.id,
        status: "AWAITING_ACCEPTANCE",
        headCommitSha: sha,
        stageVerifiedSha: null, // initially unverified
        hasContractMigration: true,
        premergeVerdictJson: GREEN_VERDICT
      })
      .returning();
    if (!run1) throw new Error("Missing run1");

    // Defect 1: ship MUST be rejected with 409 CONTRACT_MIGRATION_MANUAL_ONLY when has_contract_migration=true
    const contractShip = await decideRunPost(
      makeRequest(
        "POST",
        "/api/cli/runs/decide",
        {
          run_id: run1.id,
          action: "ship",
          expected_commit_sha: sha,
          idempotency_key: `ship-contract-${Date.now()}`
        },
        CLI_TOKEN
      )
    );
    expect(contractShip.status).toBe(409);
    expect(((await contractShip.json()) as { code: string }).code).toBe(
      "CONTRACT_MIGRATION_MANUAL_ONLY"
    );

    // Clear contract migration flag, keep stage_verified_sha=null -> Defect 7: 409 STAGING_NOT_VERIFIED
    await db
      .update(runs)
      .set({ hasContractMigration: false, stageVerifiedSha: null })
      .where(eq(runs.id, run1.id));

    const unverifiedNull = await decideRunPost(
      makeRequest(
        "POST",
        "/api/cli/runs/decide",
        {
          run_id: run1.id,
          action: "ship",
          expected_commit_sha: sha,
          idempotency_key: `ship-unverified-null-${Date.now()}`
        },
        CLI_TOKEN
      )
    );
    expect(unverifiedNull.status).toBe(409);
    expect(((await unverifiedNull.json()) as { code: string }).code).toBe("STAGING_NOT_VERIFIED");

    // Stale stage_verified_sha !== head_commit_sha -> Defect 7: 409 STAGING_NOT_VERIFIED
    await db
      .update(runs)
      .set({ stageVerifiedSha: "b".repeat(40) })
      .where(eq(runs.id, run1.id));

    const unverifiedStale = await decideRunPost(
      makeRequest(
        "POST",
        "/api/cli/runs/decide",
        {
          run_id: run1.id,
          action: "ship",
          expected_commit_sha: sha,
          idempotency_key: `ship-unverified-stale-${Date.now()}`
        },
        CLI_TOKEN
      )
    );
    expect(unverifiedStale.status).toBe(409);
    expect(((await unverifiedStale.json()) as { code: string }).code).toBe("STAGING_NOT_VERIFIED");

    // Now set matching stage_verified_sha === head_commit_sha
    await db
      .update(runs)
      .set({ stageVerifiedSha: sha })
      .where(eq(runs.id, run1.id));

    // Defect 1: arbitrary confirm_nonce="anything" MUST fail with 409 DESTRUCTIVE_CONFIRMATION_INVALID
    const arbitraryNonce = await decideRunPost(
      makeRequest(
        "POST",
        "/api/cli/runs/decide",
        {
          run_id: run1.id,
          action: "ship",
          expected_commit_sha: sha,
          confirm_nonce: "anything",
          confirm_nonce_expires_at: "2099-01-01T00:00:00.000Z",
          idempotency_key: `ship-arbitrary-nonce-${Date.now()}`
        },
        CLI_TOKEN
      )
    );
    expect(arbitraryNonce.status).toBe(409);
    expect(((await arbitraryNonce.json()) as { code: string }).code).toBe(
      "DESTRUCTIVE_CONFIRMATION_INVALID"
    );

    // 1. ship without confirm_nonce when destructive_gate=true -> server issues confirm_nonce + expires_at
    const noNonce = await decideRunPost(
      makeRequest(
        "POST",
        "/api/cli/runs/decide",
        {
          run_id: run1.id,
          action: "ship",
          expected_commit_sha: sha,
          idempotency_key: `ship-no-nonce-${Date.now()}`
        },
        CLI_TOKEN
      )
    );
    expect(noNonce.status).toBe(409);
    const challengeBody = (await noNonce.json()) as {
      code: string;
      confirm_nonce?: string;
      expires_at?: string;
    };
    expect(challengeBody.code).toBe("DESTRUCTIVE_CONFIRMATION_REQUIRED");
    expect(challengeBody.confirm_nonce).toMatch(/^[0-9a-f]{16}$/);
    expect(challengeBody.expires_at).toBeTruthy();

    // Verify expired server checkpoint is rejected EVEN IF client passes far-future confirm_nonce_expires_at
    await db
      .update(stepCheckpoints)
      .set({
        payloadJson: {
          nonce_hash: sha256(challengeBody.confirm_nonce!),
          commit_sha: sha,
          actor: "cli",
          expires_at: new Date(Date.now() - 5_000).toISOString()
        }
      })
      .where(
        and(
          eq(stepCheckpoints.runId, run1.id),
          eq(stepCheckpoints.stepKey, "destructive_ship_nonce")
        )
      );

    const expiredServerNonce = await decideRunPost(
      makeRequest(
        "POST",
        "/api/cli/runs/decide",
        {
          run_id: run1.id,
          action: "ship",
          expected_commit_sha: sha,
          confirm_nonce: challengeBody.confirm_nonce,
          confirm_nonce_expires_at: "2099-01-01T00:00:00.000Z",
          idempotency_key: `ship-expired-server-nonce-${Date.now()}`
        },
        CLI_TOKEN
      )
    );
    expect(expiredServerNonce.status).toBe(409);
    expect(((await expiredServerNonce.json()) as { code: string }).code).toBe(
      "DESTRUCTIVE_CONFIRMATION_EXPIRED"
    );

    // Issue a fresh server confirm_nonce
    const challenge2 = await decideRunPost(
      makeRequest(
        "POST",
        "/api/cli/runs/decide",
        {
          run_id: run1.id,
          action: "ship",
          expected_commit_sha: sha,
          idempotency_key: `ship-challenge-2-${Date.now()}`
        },
        CLI_TOKEN
      )
    );
    expect(challenge2.status).toBe(409);
    const freshNonce = ((await challenge2.json()) as { confirm_nonce: string }).confirm_nonce;

    // Wrong confirm_nonce against pending challenge -> 409 DESTRUCTIVE_CONFIRMATION_INVALID
    const wrongNonce = await decideRunPost(
      makeRequest(
        "POST",
        "/api/cli/runs/decide",
        {
          run_id: run1.id,
          action: "ship",
          expected_commit_sha: sha,
          confirm_nonce: "0000000000000000",
          idempotency_key: `ship-wrong-nonce-${Date.now()}`
        },
        CLI_TOKEN
      )
    );
    expect(wrongNonce.status).toBe(409);
    expect(((await wrongNonce.json()) as { code: string }).code).toBe(
      "DESTRUCTIVE_CONFIRMATION_INVALID"
    );

    // 2. ship with valid server-issued confirm_nonce + requires_expand_migration=true -> AWAITING_OWNER_MIGRATION
    const toMig = await decideRunPost(
      makeRequest(
        "POST",
        "/api/cli/runs/decide",
        {
          run_id: run1.id,
          action: "ship",
          expected_commit_sha: sha,
          confirm_nonce: freshNonce,
          requires_expand_migration: true,
          idempotency_key: `ship-to-mig-${Date.now()}`
        },
        CLI_TOKEN
      )
    );
    expect(toMig.status).toBe(200);
    expect(((await toMig.json()) as { run: { status: string } }).run.status).toBe(
      "AWAITING_OWNER_MIGRATION"
    );

    // Verify single-use nonce checkpoint was atomically deleted on consumption
    const remainingNonce = await db
      .select()
      .from(stepCheckpoints)
      .where(
        and(
          eq(stepCheckpoints.runId, run1.id),
          eq(stepCheckpoints.stepKey, "destructive_ship_nonce")
        )
      );
    expect(remainingNonce).toHaveLength(0);

    // 3. apply_expand_migrations blocked with 409 CONTRACT_MIGRATION_MANUAL_ONLY when has_contract_migration=true
    await db
      .update(runs)
      .set({ hasContractMigration: true })
      .where(eq(runs.id, run1.id));
    const blockedExpand = await decideRunPost(
      makeRequest(
        "POST",
        "/api/cli/runs/decide",
        {
          run_id: run1.id,
          action: "apply_expand_migrations",
          idempotency_key: `expand-blocked-${Date.now()}`
        },
        CLI_TOKEN
      )
    );
    expect(blockedExpand.status).toBe(409);
    expect(((await blockedExpand.json()) as { code: string }).code).toBe(
      "CONTRACT_MIGRATION_MANUAL_ONLY"
    );

    // When has_contract_migration=false -> transitions AWAITING_OWNER_MIGRATION -> SHIPPING
    await db
      .update(runs)
      .set({ hasContractMigration: false })
      .where(eq(runs.id, run1.id));
    const okExpand = await decideRunPost(
      makeRequest(
        "POST",
        "/api/cli/runs/decide",
        {
          run_id: run1.id,
          action: "apply_expand_migrations",
          idempotency_key: `expand-ok-${Date.now()}`
        },
        CLI_TOKEN
      )
    );
    expect(okExpand.status).toBe(200);
    expect(((await okExpand.json()) as { run: { status: string } }).run.status).toBe("SHIPPING");

    // 4. DEPLOY_UNKNOWN -> rollback blocked when has_contract_migration=true; mark_shipped atomically clears staging lock
    await acquireStagingLock(db, proj.id, run1.id);
    await db
      .update(runs)
      .set({ status: "DEPLOY_UNKNOWN", hasContractMigration: true })
      .where(eq(runs.id, run1.id));
    const blockedRollback = await decideRunPost(
      makeRequest(
        "POST",
        "/api/cli/runs/decide",
        {
          run_id: run1.id,
          action: "rollback",
          idempotency_key: `rb-blocked-${Date.now()}`
        },
        CLI_TOKEN
      )
    );
    expect(blockedRollback.status).toBe(409);

    const markShipped = await decideRunPost(
      makeRequest(
        "POST",
        "/api/cli/runs/decide",
        {
          run_id: run1.id,
          action: "mark_shipped",
          idempotency_key: `mark-shipped-${Date.now()}`
        },
        CLI_TOKEN
      )
    );
    expect(markShipped.status).toBe(200);
    const markBody = (await markShipped.json()) as {
      run: { status: string };
      staging_lock_released: boolean;
    };
    expect(markBody.run.status).toBe("SHIPPED");
    expect(markBody.staging_lock_released).toBe(true);
    const [projAfterMark] = await db.select().from(projects).where(eq(projects.id, proj.id));
    expect(projAfterMark?.activeStagingRunId).toBeNull();

    // 5. submit_owner_input transitions AWAITING_OWNER_INPUT -> AUDITING with runnerId=null
    const [pkg2] = await db
      .insert(packages)
      .values({ projectId: proj.id, key: "P3-2", title: "Owner Input", planPath: "p2.md", status: "AWAITING_OWNER_INPUT" })
      .returning();
    if (!pkg2) throw new Error("Missing pkg2");
    const [run2] = await db
      .insert(runs)
      .values({ packageId: pkg2.id, projectId: proj.id, status: "AWAITING_OWNER_INPUT" })
      .returning();
    if (!run2) throw new Error("Missing run2");

    const inputRes = await decideRunPost(
      makeRequest(
        "POST",
        "/api/cli/runs/decide",
        {
          run_id: run2.id,
          action: "submit_owner_input",
          comment: "Use option B for pagination",
          idempotency_key: `owner-input-${Date.now()}`
        },
        CLI_TOKEN
      )
    );
    expect(inputRes.status).toBe(200);
    const inputBody = (await inputRes.json()) as { run: { status: string; runner_id: string | null } };
    expect(inputBody.run.status).toBe("AUDITING");
    expect(inputBody.run.runner_id).toBeNull();
  });

  it("blocks target_status gate bypasses via resume/retry/approve_protected_paths across AWAITING_ACCEPTANCE, AWAITING_OWNER_MIGRATION, DEPLOY_UNKNOWN, and SHIP_LOCK_BUSY", async () => {
    const [proj] = await db
      .insert(projects)
      .values({ slug: `p3-bypass-${Date.now()}`, name: "Bypass Guard" })
      .returning();
    if (!proj) throw new Error("Missing proj");
    createdProjectIds.push(proj.id);

    const sha = "f".repeat(40);
    const [pkg] = await db
      .insert(packages)
      .values({
        projectId: proj.id,
        key: "BYP-1",
        title: "DROP bypass target",
        planPath: "p.md",
        status: "AWAITING_ACCEPTANCE",
        destructiveGate: true
      })
      .returning();
    if (!pkg) throw new Error("Missing pkg");
    const [run] = await db
      .insert(runs)
      .values({
        packageId: pkg.id,
        projectId: proj.id,
        status: "AWAITING_ACCEPTANCE",
        headCommitSha: sha,
        stageVerifiedSha: null,
        hasContractMigration: true,
        premergeVerdictJson: null
      })
      .returning();
    if (!run) throw new Error("Missing run");

    // 1a. AWAITING_ACCEPTANCE -> SHIPPING via resume/retry MUST be rejected (cannot bypass ship gates)
    for (const action of ["resume", "retry"] as const) {
      const bypassShip = await decideRunPost(
        makeRequest(
          "POST",
          "/api/cli/runs/decide",
          {
            run_id: run.id,
            action,
            target_status: "SHIPPING",
            idempotency_key: `byp-acc-ship-${action}-${Date.now()}`
          },
          CLI_TOKEN
        )
      );
      expect(bypassShip.status).toBeGreaterThanOrEqual(400);
      expect(bypassShip.status).toBeLessThan(500);

      const bypassMig = await decideRunPost(
        makeRequest(
          "POST",
          "/api/cli/runs/decide",
          {
            run_id: run.id,
            action,
            target_status: "AWAITING_OWNER_MIGRATION",
            idempotency_key: `byp-acc-mig-${action}-${Date.now()}`
          },
          CLI_TOKEN
        )
      );
      expect(bypassMig.status).toBeGreaterThanOrEqual(400);
      expect(bypassMig.status).toBeLessThan(500);
    }

    // 1b. approve_protected_paths from AWAITING_ACCEPTANCE (not BLOCKED) or with target_status=SHIPPING MUST be rejected
    const bypassApproveNonBlocked = await decideRunPost(
      makeRequest(
        "POST",
        "/api/cli/runs/decide",
        {
          run_id: run.id,
          action: "approve_protected_paths",
          expected_commit_sha: sha,
          target_status: "SHIPPING",
          idempotency_key: `byp-approve-acc-${Date.now()}`
        },
        CLI_TOKEN
      )
    );
    expect(bypassApproveNonBlocked.status).toBe(400);

    // 2. AWAITING_OWNER_MIGRATION -> SHIPPING via resume/retry MUST be rejected (cannot bypass apply_expand_migrations)
    await db
      .update(runs)
      .set({ status: "AWAITING_OWNER_MIGRATION", hasContractMigration: true })
      .where(eq(runs.id, run.id));

    for (const action of ["resume", "retry"] as const) {
      const bypassExpand = await decideRunPost(
        makeRequest(
          "POST",
          "/api/cli/runs/decide",
          {
            run_id: run.id,
            action,
            target_status: "SHIPPING",
            idempotency_key: `byp-mig-ship-${action}-${Date.now()}`
          },
          CLI_TOKEN
        )
      );
      expect(bypassExpand.status).toBe(400);
    }

    // 3. DEPLOY_UNKNOWN -> SHIPPED / FAILED / BLOCKED via resume/retry MUST be rejected (cannot bypass mark_shipped / rollback)
    await db
      .update(runs)
      .set({ status: "DEPLOY_UNKNOWN", hasContractMigration: true })
      .where(eq(runs.id, run.id));

    for (const target of ["SHIPPED", "FAILED", "BLOCKED"] as const) {
      const bypassUnknown = await decideRunPost(
        makeRequest(
          "POST",
          "/api/cli/runs/decide",
          {
            run_id: run.id,
            action: "resume",
            target_status: target,
            idempotency_key: `byp-unk-${target}-${Date.now()}`
          },
          CLI_TOKEN
        )
      );
      expect(bypassUnknown.status).toBe(400);
    }

    // 4. SHIP_LOCK_BUSY -> SHIPPING blocked if hasContractMigration=true, allowed if false
    await db
      .update(runs)
      .set({ status: "SHIP_LOCK_BUSY", hasContractMigration: true })
      .where(eq(runs.id, run.id));
    const busyContract = await decideRunPost(
      makeRequest(
        "POST",
        "/api/cli/runs/decide",
        {
          run_id: run.id,
          action: "resume",
          idempotency_key: `busy-contract-${Date.now()}`
        },
        CLI_TOKEN
      )
    );
    expect(busyContract.status).toBe(409);
    expect(((await busyContract.json()) as { code: string }).code).toBe(
      "CONTRACT_MIGRATION_MANUAL_ONLY"
    );

    await db
      .update(runs)
      .set({ hasContractMigration: false })
      .where(eq(runs.id, run.id));
    const busyOk = await decideRunPost(
      makeRequest(
        "POST",
        "/api/cli/runs/decide",
        {
          run_id: run.id,
          action: "resume",
          idempotency_key: `busy-ok-${Date.now()}`
        },
        CLI_TOKEN
      )
    );
    expect(busyOk.status).toBe(200);
    expect(((await busyOk.json()) as { run: { status: string } }).run.status).toBe("SHIPPING");
  });

  it("approve_data_migration requires 2-step nonce, forbids self-improve, preserves has_contract_migration=true, and unlocks post-rebase ship", async () => {
    const slug = `p3-data-mig-${Date.now()}`;
    const [proj] = await db.insert(projects).values({ slug, name: "Data Mig Proj" }).returning();
    if (!proj) throw new Error("Missing proj");
    createdProjectIds.push(proj.id);

    const sha1 = "d".repeat(40);
    const sha2 = "e".repeat(40);

    const [pkg] = await db
      .insert(packages)
      .values({
        projectId: proj.id,
        key: "DATA-MIG-1",
        title: "Reviewed bounded UPDATE backfill",
        planPath: "p.md",
        status: "AWAITING_ACCEPTANCE",
        destructiveGate: false
      })
      .returning();
    if (!pkg) throw new Error("Missing pkg");

    const [run] = await db
      .insert(runs)
      .values({
        packageId: pkg.id,
        projectId: proj.id,
        status: "AWAITING_ACCEPTANCE",
        headCommitSha: sha1,
        stageVerifiedSha: sha1,
        hasContractMigration: true,
        premergeVerdictJson: GREEN_VERDICT
      })
      .returning();
    if (!run) throw new Error("Missing run");

    // Step 1 without confirm_nonce -> 409 DESTRUCTIVE_CONFIRMATION_REQUIRED with server nonce
    const step1 = await decideRunPost(
      makeRequest(
        "POST",
        "/api/cli/runs/decide",
        {
          run_id: run.id,
          action: "approve_data_migration",
          expected_commit_sha: sha1,
          idempotency_key: `adm-step1-${Date.now()}`
        },
        CLI_TOKEN
      )
    );
    expect(step1.status).toBe(409);
    const step1Body = (await step1.json()) as { code: string; confirm_nonce?: string };
    expect(step1Body.code).toBe("DESTRUCTIVE_CONFIRMATION_REQUIRED");
    expect(typeof step1Body.confirm_nonce).toBe("string");

    // Step 2 with confirm_nonce -> 200 SHIPPING while preserving has_contract_migration = true
    const step2 = await decideRunPost(
      makeRequest(
        "POST",
        "/api/cli/runs/decide",
        {
          run_id: run.id,
          action: "approve_data_migration",
          expected_commit_sha: sha1,
          confirm_nonce: step1Body.confirm_nonce,
          idempotency_key: `adm-step2-${Date.now()}`
        },
        CLI_TOKEN
      )
    );
    expect(step2.status).toBe(200);
    const step2Body = (await step2.json()) as {
      run: { status: string; has_contract_migration: boolean };
    };
    expect(step2Body.run.status).toBe("SHIPPING");
    expect(step2Body.run.has_contract_migration).toBe(true);

    // Simulate post-rebase re-verification at sha2 -> auto-ship decide("ship") is now permitted for this run
    await db
      .update(runs)
      .set({
        status: "AWAITING_ACCEPTANCE",
        headCommitSha: sha2,
        stageVerifiedSha: sha2,
        hasContractMigration: true,
        premergeVerdictJson: GREEN_VERDICT
      })
      .where(eq(runs.id, run.id));

    const postRebaseShip = await decideRunPost(
      makeRequest(
        "POST",
        "/api/cli/runs/decide",
        {
          run_id: run.id,
          action: "ship",
          expected_commit_sha: sha2,
          idempotency_key: `adm-post-rebase-ship-${Date.now()}`
        },
        CLI_TOKEN
      )
    );
    expect(postRebaseShip.status).toBe(200);
    const postRebaseBody = (await postRebaseShip.json()) as {
      run: { status: string; has_contract_migration: boolean };
    };
    expect(postRebaseBody.run.status).toBe("SHIPPING");
    expect(postRebaseBody.run.has_contract_migration).toBe(true);
  });
});
