import crypto from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { and, eq, sql } from "drizzle-orm";
import { canTransition } from "@shipqueue/contracts";
import {
  createDbClient,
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
import { POST as decideRunPost } from "../app/api/cli/runs/decide/route";
import { POST as claimPost } from "../app/api/runner/claim/route";
import { POST as transitionPost } from "../app/api/runner/transition/route";
import { POST as wakeWaitingQuotaPost } from "../app/api/runner/providers/wake-waiting-quota/route";

const TEST_DATABASE_URL = getTestDatabaseUrl();
const CLI_TOKEN = `auto-conflict-cli-${crypto.randomBytes(8).toString("hex")}`;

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

describe("Phase 1: Automatic conflict-heal claim, state transitions, and WAITING_QUOTA/WAITING_SCOPE preservation", () => {
  const { db, pool } = createDbClient(TEST_DATABASE_URL);
  const createdProjectIds: string[] = [];
  const createdRunnerIds: string[] = [];
  const runnerToken = `auto-conflict-runner-${crypto.randomBytes(12).toString("hex")}`;

  const prevDbUrl = process.env.DATABASE_URL;
  const prevCliToken = process.env.SHIPQUEUE_CLI_TOKEN;

  beforeAll(async () => {
    process.env.DATABASE_URL = TEST_DATABASE_URL;
    process.env.SHIPQUEUE_CLI_TOKEN = CLI_TOKEN;
    await db.execute(sql`SELECT 1`);

    const [r] = await db
      .insert(runners)
      .values({
        name: `auto-conflict-runner-${Date.now()}-${Math.random().toString(16).slice(2, 6)}`,
        tokenHash: sha256(runnerToken)
      })
      .returning();
    if (!r) throw new Error("Failed to seed runner");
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
    await pool.end();
  });

  async function seedProjectWithClaimedRun(slugPrefix: string) {
    const slug = `${slugPrefix}-${Date.now()}-${Math.random().toString(16).slice(2, 6)}`;
    const regRes = await registerProjectPost(
      makeRequest("POST", "/api/cli/projects/register", { slug, name: slug }, CLI_TOKEN)
    );
    expect(regRes.status).toBe(200);
    const regJson = (await regRes.json()) as { project: { id: string; slug: string } };
    createdProjectIds.push(regJson.project.id);

    const impRes = await importPackagesPost(
      makeRequest(
        "POST",
        "/api/cli/packages/import",
        {
          project_slug: slug,
          packages: [{ key: "PKG-M01", title: "Module frame", plan_path: "plans/m01.md" }]
        },
        CLI_TOKEN
      )
    );
    expect(impRes.status).toBe(200);

    const claimRes = await claimPost(
      makeRequest(
        "POST",
        "/api/runner/claim",
        { project_slugs: [slug], max_concurrent_runs: 8 },
        runnerToken
      )
    );
    expect(claimRes.status).toBe(200);
    const claimJson = (await claimRes.json()) as {
      claimed: boolean;
      run: { id: string };
      package: { id: string };
      project: { id: string; slug: string };
    };
    expect(claimJson.claimed).toBe(true);
    return claimJson;
  }

  it("1. allows VERIFYING -> CONFLICT_BLOCKED and VERIFYING -> WAITING_SCOPE in state machine", () => {
    expect(canTransition("VERIFYING", "CONFLICT_BLOCKED")).toBe(true);
    expect(canTransition("VERIFYING", "WAITING_SCOPE")).toBe(true);
  });

  it("2. WAITING_QUOTA and WAITING_SCOPE wake runs with committed work (head_commit_sha !== null or revision_no > 0) into EXECUTING preserving work instead of CONFLICT_BLOCKED or wiping into AUDITING", async () => {
    const oldBase = "1111111111111111111111111111111111111111";
    const headSha = "2222222222222222222222222222222222222222";
    const newBase = "3333333333333333333333333333333333333333";

    // 2a. WAITING_QUOTA with revision_no = 1 AND head_commit_sha !== null + phase:1 checkpoint -> MUST preserve headCommitSha & phase:1 and wake into EXECUTING
    const wq = await seedProjectWithClaimedRun("wq-preserve-phases");
    await db.insert(stepCheckpoints).values({
      runId: wq.run.id,
      stepKey: "phase:1",
      commitSha: headSha,
      payloadJson: { title: "Phase 1" }
    });
    await db
      .update(runs)
      .set({
        status: "WAITING_QUOTA",
        quotaOriginStatus: "EXECUTING",
        revisionNo: 1,
        runnerId: null,
        leaseExpiresAt: null,
        baseTrunkSha: oldBase,
        headCommitSha: headSha,
        executorFamiliesJson: ["google"],
        scopeFilesJson: ["src/mod.ts"],
        resumeAt: new Date(Date.now() - 1000)
      })
      .where(eq(runs.id, wq.run.id));
    await db.update(packages).set({ status: "WAITING_QUOTA" }).where(eq(packages.id, wq.package.id));

    const wakeRes = await wakeWaitingQuotaPost(
      makeRequest(
        "POST",
        "/api/runner/providers/wake-waiting-quota",
        {
          project_slugs: [wq.project.slug],
          force: true,
          base_ref_sha_by_project: { [wq.project.slug]: newBase }
        },
        runnerToken
      )
    );
    expect(wakeRes.status).toBe(200);
    const wakeJson = (await wakeRes.json()) as {
      woken_run_ids: string[];
      re_audit_run_ids: string[];
    };
    expect(wakeJson.woken_run_ids).toContain(wq.run.id);
    expect(wakeJson.re_audit_run_ids).not.toContain(wq.run.id);

    const [wqRow] = await db.select().from(runs).where(eq(runs.id, wq.run.id));
    expect(wqRow?.status).toBe("EXECUTING");
    expect(wqRow?.headCommitSha).toBe(headSha);
    expect(wqRow?.executorFamiliesJson).toEqual(["google"]);
    const wqCps = await db
      .select()
      .from(stepCheckpoints)
      .where(and(eq(stepCheckpoints.runId, wq.run.id), eq(stepCheckpoints.stepKey, "phase:1")));
    expect(wqCps).toHaveLength(1);

    // 2b. WAITING_SCOPE with revision_no = 1 + trunkMoved -> claims directly into EXECUTING (mode="revision"), NOT CONFLICT_BLOCKED
    const ws = await seedProjectWithClaimedRun("ws-preserve-rev");
    await db
      .update(runs)
      .set({
        status: "WAITING_SCOPE",
        revisionNo: 1,
        runnerId: null,
        leaseExpiresAt: null,
        baseTrunkSha: oldBase,
        headCommitSha: headSha,
        executorFamiliesJson: ["google"],
        scopeFilesJson: ["src/rev.ts"]
      })
      .where(eq(runs.id, ws.run.id));
    await db.update(packages).set({ status: "WAITING_SCOPE" }).where(eq(packages.id, ws.package.id));

    const wsClaimRes = await claimPost(
      makeRequest(
        "POST",
        "/api/runner/claim",
        {
          project_slugs: [ws.project.slug],
          max_concurrent_runs: 8,
          base_ref_sha_by_project: { [ws.project.slug]: newBase }
        },
        runnerToken
      )
    );
    expect(wsClaimRes.status).toBe(200);
    const wsClaimJson = (await wsClaimRes.json()) as {
      claimed: boolean;
      mode?: string;
      run?: { id: string; status: string; head_commit_sha: string | null };
    };
    expect(wsClaimJson.claimed).toBe(true);
    expect(wsClaimJson.mode).toBe("revision");
    expect(wsClaimJson.run?.status).toBe("EXECUTING");
    expect(wsClaimJson.run?.head_commit_sha).toBe(headSha);
  });

  it("3. claimWork auto-heals pre-existing CONFLICT_BLOCKED once per (head_commit_sha, current_base_sha), blocks infinite retry loop on conflict_base_sha, re-tries on newer base_sha, and resets on owner retry", async () => {
    const oldBase = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const headSha = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
    const baseSha1 = "cccccccccccccccccccccccccccccccccccccccc";
    const baseSha2 = "dddddddddddddddddddddddddddddddddddddddd";

    const seeded = await seedProjectWithClaimedRun("auto-heal-cb");
    await db
      .update(runs)
      .set({
        status: "CONFLICT_BLOCKED",
        runnerId: null,
        leaseExpiresAt: null,
        baseTrunkSha: oldBase,
        headCommitSha: headSha,
        executorFamiliesJson: ["google"],
        scopeFilesJson: ["src/m01.ts"]
      })
      .where(eq(runs.id, seeded.run.id));
    await db
      .update(packages)
      .set({ status: "CONFLICT_BLOCKED" })
      .where(eq(packages.id, seeded.package.id));

    // Without base_ref_sha_by_project, does NOT blindly auto-claim
    const noBaseClaim = (await (
      await claimPost(
        makeRequest(
          "POST",
          "/api/runner/claim",
          { project_slugs: [seeded.project.slug], max_concurrent_runs: 8 },
          runnerToken
        )
      )
    ).json()) as { claimed: boolean };
    expect(noBaseClaim.claimed).toBe(false);

    // First claim WITH base_ref_sha_by_project -> auto-heals into EXECUTING and logs conflict.auto_heal.claimed
    const firstHeal = (await (
      await claimPost(
        makeRequest(
          "POST",
          "/api/runner/claim",
          {
            project_slugs: [seeded.project.slug],
            max_concurrent_runs: 8,
            base_ref_sha_by_project: { [seeded.project.slug]: baseSha1 }
          },
          runnerToken
        )
      )
    ).json()) as { claimed: boolean; mode?: string; run?: { status: string; head_commit_sha: string | null } };
    expect(firstHeal.claimed).toBe(true);
    expect(firstHeal.mode).toBe("plan");
    expect(firstHeal.run?.status).toBe("EXECUTING");
    expect(firstHeal.run?.head_commit_sha).toBe(headSha);

    const events = await db
      .select()
      .from(runEvents)
      .where(eq(runEvents.runId, seeded.run.id));
    expect(events.some((e) => e.eventType === "conflict.auto_heal.claimed")).toBe(true);

    // Runner fails auto-resolution against baseSha1 and transitions back to CONFLICT_BLOCKED with conflict_base_sha=baseSha1
    const backToConflict = await transitionPost(
      makeRequest(
        "POST",
        "/api/runner/transition",
        {
          run_id: seeded.run.id,
          to_status: "CONFLICT_BLOCKED",
          head_commit_sha: headSha,
          base_trunk_sha: oldBase,
          conflict_base_sha: baseSha1,
          reason: "AUTO_RESOLVE_FAILED"
        },
        runnerToken
      )
    );
    expect(backToConflict.status).toBe(200);

    // Next claim tick on SAME baseSha1 -> MUST NOT auto-claim again (prevents infinite loop!)
    const duplicateClaim = (await (
      await claimPost(
        makeRequest(
          "POST",
          "/api/runner/claim",
          {
            project_slugs: [seeded.project.slug],
            max_concurrent_runs: 8,
            base_ref_sha_by_project: { [seeded.project.slug]: baseSha1 }
          },
          runnerToken
        )
      )
    ).json()) as { claimed: boolean };
    expect(duplicateClaim.claimed).toBe(false);

    // Trunk advances to baseSha2 -> auto-heal tries ONCE for the new (headSha, baseSha2) pair
    const secondBaseHeal = (await (
      await claimPost(
        makeRequest(
          "POST",
          "/api/runner/claim",
          {
            project_slugs: [seeded.project.slug],
            max_concurrent_runs: 8,
            base_ref_sha_by_project: { [seeded.project.slug]: baseSha2 }
          },
          runnerToken
        )
      )
    ).json()) as { claimed: boolean; run?: { status: string } };
    expect(secondBaseHeal.claimed).toBe(true);
    expect(secondBaseHeal.run?.status).toBe("EXECUTING");

    // Transition back to CONFLICT_BLOCKED on baseSha2
    await transitionPost(
      makeRequest(
        "POST",
        "/api/runner/transition",
        {
          run_id: seeded.run.id,
          to_status: "CONFLICT_BLOCKED",
          head_commit_sha: headSha,
          base_trunk_sha: oldBase,
          conflict_base_sha: baseSha2,
          reason: "AUTO_RESOLVE_FAILED_2"
        },
        runnerToken
      )
    );

    // Owner clicks manual retry -> clears conflict_auto_heal checkpoint and moves to EXECUTING
    const ownerRetry = await decideRunPost(
      makeRequest(
        "POST",
        "/api/cli/runs/decide",
        {
          run_id: seeded.run.id,
          action: "retry",
          idempotency_key: `manual-retry-${Date.now()}`
        },
        CLI_TOKEN
      )
    );
    expect(ownerRetry.status).toBe(200);
    const remainingHealCp = await db
      .select()
      .from(stepCheckpoints)
      .where(
        and(
          eq(stepCheckpoints.runId, seeded.run.id),
          eq(stepCheckpoints.stepKey, "conflict_auto_heal")
        )
      );
    expect(remainingHealCp).toHaveLength(0);
  });

  it("4. first-pass runs (revision_no = 0) with committed branch work (head_commit_sha !== base_trunk_sha) preserve headCommitSha and phase:* checkpoints on trunk move in WAITING_QUOTA and WAITING_SCOPE", async () => {
    const oldBase = "1212121212121212121212121212121212121212";
    const headSha = "3434343434343434343434343434343434343434";
    const newBase = "5656565656565656565656565656565656565656";

    // 4a. WAITING_QUOTA with revision_no = 0 AND head_commit_sha !== base_trunk_sha -> wakes into EXECUTING preserving work
    const wq = await seedProjectWithClaimedRun("wq-rev0-preserve");
    await db.insert(stepCheckpoints).values({
      runId: wq.run.id,
      stepKey: "phase:1",
      commitSha: headSha,
      payloadJson: { title: "Phase 1" }
    });
    await db
      .update(runs)
      .set({
        status: "WAITING_QUOTA",
        quotaOriginStatus: "EXECUTING",
        revisionNo: 0,
        runnerId: null,
        leaseExpiresAt: null,
        baseTrunkSha: oldBase,
        headCommitSha: headSha,
        executorFamiliesJson: ["openai"],
        scopeFilesJson: ["src/rev0-mod.ts"],
        resumeAt: new Date(Date.now() - 1000)
      })
      .where(eq(runs.id, wq.run.id));
    await db
      .update(packages)
      .set({ status: "WAITING_QUOTA" })
      .where(eq(packages.id, wq.package.id));

    const wakeRes = await wakeWaitingQuotaPost(
      makeRequest(
        "POST",
        "/api/runner/providers/wake-waiting-quota",
        {
          project_slugs: [wq.project.slug],
          force: true,
          base_ref_sha_by_project: { [wq.project.slug]: newBase }
        },
        runnerToken
      )
    );
    expect(wakeRes.status).toBe(200);
    const wakeJson = (await wakeRes.json()) as {
      woken_run_ids: string[];
      re_audit_run_ids: string[];
    };
    expect(wakeJson.woken_run_ids).toContain(wq.run.id);
    expect(wakeJson.re_audit_run_ids).not.toContain(wq.run.id);

    const [wqRow] = await db.select().from(runs).where(eq(runs.id, wq.run.id));
    expect(wqRow?.status).toBe("EXECUTING");
    expect(wqRow?.headCommitSha).toBe(headSha);
    expect(wqRow?.executorFamiliesJson).toEqual(["openai"]);
    const wqCps = await db
      .select()
      .from(stepCheckpoints)
      .where(and(eq(stepCheckpoints.runId, wq.run.id), eq(stepCheckpoints.stepKey, "phase:1")));
    expect(wqCps).toHaveLength(1);

    // 4b. WAITING_SCOPE with revision_no = 0 AND head_commit_sha !== base_trunk_sha -> claims into EXECUTING (mode="plan") preserving work
    const ws = await seedProjectWithClaimedRun("ws-rev0-preserve");
    await db.insert(stepCheckpoints).values({
      runId: ws.run.id,
      stepKey: "phase:1",
      commitSha: headSha,
      payloadJson: { title: "Phase 1" }
    });
    await db
      .update(runs)
      .set({
        status: "WAITING_SCOPE",
        revisionNo: 0,
        runnerId: null,
        leaseExpiresAt: null,
        baseTrunkSha: oldBase,
        headCommitSha: headSha,
        executorFamiliesJson: ["openai"],
        scopeFilesJson: ["src/ws-rev0.ts"]
      })
      .where(eq(runs.id, ws.run.id));
    await db
      .update(packages)
      .set({ status: "WAITING_SCOPE" })
      .where(eq(packages.id, ws.package.id));

    const wsClaimRes = await claimPost(
      makeRequest(
        "POST",
        "/api/runner/claim",
        {
          project_slugs: [ws.project.slug],
          max_concurrent_runs: 8,
          base_ref_sha_by_project: { [ws.project.slug]: newBase }
        },
        runnerToken
      )
    );
    expect(wsClaimRes.status).toBe(200);
    const wsClaimJson = (await wsClaimRes.json()) as {
      claimed: boolean;
      mode?: string;
      run?: { id: string; status: string; head_commit_sha: string | null };
    };
    expect(wsClaimJson.claimed).toBe(true);
    expect(wsClaimJson.mode).toBe("plan");
    expect(wsClaimJson.run?.status).toBe("EXECUTING");
    expect(wsClaimJson.run?.head_commit_sha).toBe(headSha);

    const wsCps = await db
      .select()
      .from(stepCheckpoints)
      .where(and(eq(stepCheckpoints.runId, ws.run.id), eq(stepCheckpoints.stepKey, "phase:1")));
    expect(wsCps).toHaveLength(1);
  });

  it("5. resumed unassigned working run conflicting with an active/WAITING_QUOTA scope holder transitions cleanly to WAITING_SCOPE (no phantom EXECUTING) and wakes once unblocked", async () => {
    expect(canTransition("PREMERGE", "WAITING_SCOPE")).toBe(true);

    const slug = `resumed-defer-${Date.now()}-${Math.random().toString(16).slice(2, 6)}`;
    const regRes = await registerProjectPost(
      makeRequest("POST", "/api/cli/projects/register", { slug, name: slug }, CLI_TOKEN)
    );
    expect(regRes.status).toBe(200);
    const regJson = (await regRes.json()) as { project: { id: string; slug: string } };
    createdProjectIds.push(regJson.project.id);

    const impRes = await importPackagesPost(
      makeRequest(
        "POST",
        "/api/cli/packages/import",
        {
          project_slug: slug,
          packages: [
            { key: "PKG-HOLDER", title: "Quota holder", plan_path: "plans/holder.md" },
            { key: "PKG-RESUMED", title: "Resumed worker", plan_path: "plans/resumed.md" }
          ]
        },
        CLI_TOKEN
      )
    );
    expect(impRes.status).toBe(200);

    const baseSha = "7878787878787878787878787878787878787878";
    const resumedHeadSha = "9090909090909090909090909090909090909090";

    // Claim PKG-HOLDER and park it in WAITING_QUOTA holding ["src/shared-scope.ts"]
    const c1 = (await (
      await claimPost(
        makeRequest(
          "POST",
          "/api/runner/claim",
          { project_slugs: [slug], max_concurrent_runs: 8 },
          runnerToken
        )
      )
    ).json()) as { claimed: boolean; run: { id: string }; package: { id: string } };
    expect(c1.claimed).toBe(true);

    // Claim PKG-RESUMED while PKG-HOLDER is still AUDITING (no scope yet), then seed both states
    const c2 = (await (
      await claimPost(
        makeRequest(
          "POST",
          "/api/runner/claim",
          { project_slugs: [slug], max_concurrent_runs: 8 },
          runnerToken
        )
      )
    ).json()) as { claimed: boolean; run: { id: string }; package: { id: string } };
    expect(c2.claimed).toBe(true);

    await db
      .update(runs)
      .set({
        status: "WAITING_QUOTA",
        quotaOriginStatus: "EXECUTING",
        runnerId: null,
        leaseExpiresAt: null,
        baseTrunkSha: baseSha,
        scopeFilesJson: ["src/shared-scope.ts"],
        resumeAt: new Date(Date.now() + 3600_000)
      })
      .where(eq(runs.id, c1.run.id));
    await db
      .update(packages)
      .set({ status: "WAITING_QUOTA" })
      .where(eq(packages.id, c1.package.id));

    await db
      .update(runs)
      .set({
        status: "EXECUTING",
        runnerId: null,
        leaseExpiresAt: null,
        baseTrunkSha: baseSha,
        headCommitSha: resumedHeadSha,
        scopeFilesJson: ["src/shared-scope.ts"]
      })
      .where(eq(runs.id, c2.run.id));
    await db
      .update(packages)
      .set({ status: "EXECUTING" })
      .where(eq(packages.id, c2.package.id));

    // Claim tick while holder is in WAITING_QUOTA -> claimed=false AND c2 transitions from phantom EXECUTING to WAITING_SCOPE
    const blockedClaim = (await (
      await claimPost(
        makeRequest(
          "POST",
          "/api/runner/claim",
          {
            project_slugs: [slug],
            max_concurrent_runs: 8,
            base_ref_sha_by_project: { [slug]: baseSha }
          },
          runnerToken
        )
      )
    ).json()) as { claimed: boolean };
    expect(blockedClaim.claimed).toBe(false);

    const [c2Deferred] = await db.select().from(runs).where(eq(runs.id, c2.run.id));
    const [p2Deferred] = await db.select().from(packages).where(eq(packages.id, c2.package.id));
    expect(c2Deferred?.status).toBe("WAITING_SCOPE");
    expect(c2Deferred?.headCommitSha).toBe(resumedHeadSha);
    expect(p2Deferred?.status).toBe("WAITING_SCOPE");

    const deferEvents = await db
      .select()
      .from(runEvents)
      .where(eq(runEvents.runId, c2.run.id));
    expect(deferEvents.some((e) => e.eventType === "scope.resumed.conflict_deferred")).toBe(true);

    // Cancel holder -> next claim wakes c2 from WAITING_SCOPE back into EXECUTING preserving headCommitSha
    const cancelRes = await decideRunPost(
      makeRequest(
        "POST",
        "/api/cli/runs/decide",
        {
          run_id: c1.run.id,
          action: "cancel",
          idempotency_key: `cancel-holder-${Date.now()}`
        },
        CLI_TOKEN
      )
    );
    expect(cancelRes.status).toBe(200);

    const wokeClaim = (await (
      await claimPost(
        makeRequest(
          "POST",
          "/api/runner/claim",
          {
            project_slugs: [slug],
            max_concurrent_runs: 8,
            base_ref_sha_by_project: { [slug]: baseSha }
          },
          runnerToken
        )
      )
    ).json()) as {
      claimed: boolean;
      run?: { id: string; status: string; head_commit_sha: string | null };
    };
    expect(wokeClaim.claimed).toBe(true);
    expect(wokeClaim.run?.id).toBe(c2.run.id);
    expect(wokeClaim.run?.status).toBe("EXECUTING");
    expect(wokeClaim.run?.head_commit_sha).toBe(resumedHeadSha);
  });
});
