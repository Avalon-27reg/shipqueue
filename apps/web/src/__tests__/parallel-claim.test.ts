import crypto from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { and, eq, sql } from "drizzle-orm";
import { auditReportSchema, canTransition } from "@shipqueue/contracts";
import {
  createDbClient,
  getTestDatabaseUrl,
  packages,
  projects,
  runners,
  runs,
  stepCheckpoints
} from "@shipqueue/db";
import { POST as registerProjectPost } from "../app/api/cli/projects/register/route";
import { POST as importPackagesPost } from "../app/api/cli/packages/import/route";
import { POST as decideRunPost } from "../app/api/cli/runs/decide/route";
import { POST as claimPost } from "../app/api/runner/claim/route";
import { POST as transitionPost } from "../app/api/runner/transition/route";
import { GET as pendingCardsGet } from "../app/api/runner/pending-cards/route";
import { POST as wakeWaitingQuotaPost } from "../app/api/runner/providers/wake-waiting-quota/route";
import { POST as checkScopePost } from "../app/api/runner/runs/[id]/check-scope/route";

const TEST_DATABASE_URL = getTestDatabaseUrl();
const CLI_TOKEN = `parallel-cli-token-${crypto.randomBytes(8).toString("hex")}`;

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

describe("Phase 1B: parallel claim, WAITING_SCOPE, (d2) priority & trunk reset, check-scope", () => {
  const { db, pool } = createDbClient(TEST_DATABASE_URL);
  const createdProjectIds: string[] = [];
  const createdRunnerIds: string[] = [];
  const runnerToken = `parallel-runner-token-${crypto.randomBytes(12).toString("hex")}`;

  const prevDbUrl = process.env.DATABASE_URL;
  const prevCliToken = process.env.SHIPQUEUE_CLI_TOKEN;

  beforeAll(async () => {
    process.env.DATABASE_URL = TEST_DATABASE_URL;
    process.env.SHIPQUEUE_CLI_TOKEN = CLI_TOKEN;
    await db.execute(sql`SELECT 1`);

    const [r] = await db
      .insert(runners)
      .values({
        name: `parallel-api-runner-${Date.now()}-${Math.random().toString(16).slice(2, 6)}`,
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

  async function seedProjectWithPackages(
    slugPrefix: string,
    pkgs: Array<{ key: string; title: string; plan_path: string; priority_score: number }>
  ) {
    const slug = `${slugPrefix}-${Date.now()}-${Math.random().toString(16).slice(2, 6)}`;
    const regRes = await registerProjectPost(
      makeRequest("POST", "/api/cli/projects/register", { slug, name: `Proj ${slug}` }, CLI_TOKEN)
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
          packages: pkgs
        },
        CLI_TOKEN
      )
    );
    expect(impRes.status).toBe(200);
    const impJson = (await impRes.json()) as {
      packages: Array<{ id: string; key: string }>;
    };
    return { project: regJson.project, packages: impJson.packages };
  }

  async function cancelRun(runId: string) {
    const res = await decideRunPost(
      makeRequest(
        "POST",
        "/api/cli/runs/decide",
        {
          run_id: runId,
          action: "cancel",
          idempotency_key: `cancel-${runId}-${Date.now()}-${Math.random()}`
        },
        CLI_TOKEN
      )
    );
    expect(res.status).toBe(200);
  }

  it("1. concurrent POST /api/runner/claim with max_concurrent_runs=2 claims 2 independent runs across projects AND within same project with disjoint scopes, 3rd returns claimed:false", async () => {
    const p1 = await seedProjectWithPackages("par-cross-a", [
      { key: "PA-1", title: "Cross A1", plan_path: "plans/a1.md", priority_score: 100 }
    ]);
    const p2 = await seedProjectWithPackages("par-cross-b", [
      { key: "PB-1", title: "Cross B1", plan_path: "plans/b1.md", priority_score: 100 }
    ]);
    const p3 = await seedProjectWithPackages("par-cross-c", [
      { key: "PC-1", title: "Cross C1", plan_path: "plans/c1.md", priority_score: 100 }
    ]);

    const slugs = [p1.project.slug, p2.project.slug, p3.project.slug];

    // Fire 3 concurrent claims with max_concurrent_runs=2
    const [r1, r2, r3] = await Promise.all([
      claimPost(
        makeRequest(
          "POST",
          "/api/runner/claim",
          { project_slugs: slugs, lease_ttl_sec: 120, max_concurrent_runs: 2 },
          runnerToken
        )
      ),
      claimPost(
        makeRequest(
          "POST",
          "/api/runner/claim",
          { project_slugs: slugs, lease_ttl_sec: 120, max_concurrent_runs: 2 },
          runnerToken
        )
      ),
      claimPost(
        makeRequest(
          "POST",
          "/api/runner/claim",
          { project_slugs: slugs, lease_ttl_sec: 120, max_concurrent_runs: 2 },
          runnerToken
        )
      )
    ]);

    expect(r1.status).toBe(200);
    expect(r2.status).toBe(200);
    expect(r3.status).toBe(200);

    const results = (await Promise.all([r1.json(), r2.json(), r3.json()])) as Array<{
      claimed: boolean;
      run?: { id: string };
    }>;

    const claimedRuns = results.filter((x) => x.claimed);
    const unclaimed = results.filter((x) => !x.claimed);
    expect(claimedRuns).toHaveLength(2);
    expect(unclaimed).toHaveLength(1);
    expect(new Set(claimedRuns.map((x) => x.run!.id)).size).toBe(2);

    // Clean up runner leases before same-project disjoint test
    for (const c of claimedRuns) {
      await cancelRun(c.run!.id);
    }

    // Same project: 2 packages with disjoint scope_files (plus a shared_merge_file) both enter EXECUTING concurrently
    const sameProj = await seedProjectWithPackages("par-same", [
      { key: "PS-1", title: "Same 1", plan_path: "plans/s1.md", priority_score: 100 },
      { key: "PS-2", title: "Same 2", plan_path: "plans/s2.md", priority_score: 90 },
      { key: "PS-3", title: "Same 3", plan_path: "plans/s3.md", priority_score: 80 }
    ]);

    const c1Res = await claimPost(
      makeRequest(
        "POST",
        "/api/runner/claim",
        {
          project_slugs: [sameProj.project.slug],
          lease_ttl_sec: 120,
          max_concurrent_runs: 2
        },
        runnerToken
      )
    );
    const c1 = (await c1Res.json()) as { claimed: boolean; run: { id: string }; package: { key: string } };
    expect(c1.claimed).toBe(true);

    // Transition PS-1 to EXECUTING with scope [src/a.ts, apps/web/lib/release-list.ts]
    const t1 = await transitionPost(
      makeRequest(
        "POST",
        "/api/runner/transition",
        {
          run_id: c1.run.id,
          to_status: "EXECUTING",
          base_trunk_sha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
          scope_files_json: ["src/a.ts", "apps/web/lib/release-list.ts"],
          shared_merge_files: ["apps/web/lib/release-list.ts"]
        },
        runnerToken
      )
    );
    expect(t1.status).toBe(200);

    // Second claim in the SAME project succeeds
    const c2Res = await claimPost(
      makeRequest(
        "POST",
        "/api/runner/claim",
        {
          project_slugs: [sameProj.project.slug],
          lease_ttl_sec: 120,
          max_concurrent_runs: 2
        },
        runnerToken
      )
    );
    const c2 = (await c2Res.json()) as { claimed: boolean; run: { id: string } };
    expect(c2.claimed).toBe(true);
    expect(c2.run.id).not.toBe(c1.run.id);

    // PS-2 overlaps ONLY on shared_merge_files -> allowed to enter EXECUTING concurrently!
    const t2 = await transitionPost(
      makeRequest(
        "POST",
        "/api/runner/transition",
        {
          run_id: c2.run.id,
          to_status: "EXECUTING",
          base_trunk_sha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
          scope_files_json: ["src/b.ts", "./apps/web/lib/release-list.ts"],
          shared_merge_files: ["apps/web/lib/release-list.ts"]
        },
        runnerToken
      )
    );
    expect(t2.status).toBe(200);

    // Third claim hits max_concurrent_runs=2 -> claimed: false
    const c3Res = await claimPost(
      makeRequest(
        "POST",
        "/api/runner/claim",
        {
          project_slugs: [sameProj.project.slug],
          lease_ttl_sec: 120,
          max_concurrent_runs: 2
        },
        runnerToken
      )
    );
    const c3 = (await c3Res.json()) as { claimed: boolean };
    expect(c3.claimed).toBe(false);

    await cancelRun(c1.run.id);
    await cancelRun(c2.run.id);
  });

  it("2. empty scope_files: [] is rejected by auditReportSchema (.min(1)) and WAITING_SCOPE state machine transitions exist", () => {
    const emptyParsed = auditReportSchema.safeParse({
      status: "ready",
      plan_path: "plans/p.md",
      scope_files: [],
      open_questions: []
    });
    expect(emptyParsed.success).toBe(false);

    expect(canTransition("AUDITING", "WAITING_SCOPE")).toBe(true);
    expect(canTransition("EXECUTING", "WAITING_SCOPE")).toBe(true);
    expect(canTransition("WAITING_SCOPE", "AUDITING")).toBe(true);
    expect(canTransition("WAITING_SCOPE", "EXECUTING")).toBe(true);
    expect(canTransition("WAITING_SCOPE", "PAUSED")).toBe(true);
    expect(canTransition("WAITING_SCOPE", "CANCELLED")).toBe(true);
    expect(canTransition("WAITING_SCOPE", "CONFLICT_BLOCKED")).toBe(true);
  });

  it("3. overlapping scope_files on AUDITING->EXECUTING returns 409 SCOPE_CONFLICT -> WAITING_SCOPE -> (d2) resets audit+phase:* on trunk move OR wakes into EXECUTING before QUEUED when trunk unchanged", async () => {
    const trunkSha1 = "1111111111111111111111111111111111111111";
    const trunkSha2 = "2222222222222222222222222222222222222222";

    // Part A: blocker SHIPPED + trunk moved -> (d2) wipes audit + phase:* and wakes in AUDITING
    const projA = await seedProjectWithPackages("ws-trunk-move", [
      { key: "WS-A1", title: "Blocker A1", plan_path: "plans/a1.md", priority_score: 100 },
      { key: "WS-A2", title: "Blocked A2", plan_path: "plans/a2.md", priority_score: 90 }
    ]);

    const cA1 = (await (
      await claimPost(
        makeRequest(
          "POST",
          "/api/runner/claim",
          { project_slugs: [projA.project.slug], max_concurrent_runs: 2 },
          runnerToken
        )
      )
    ).json()) as { claimed: boolean; run: { id: string } };
    expect(cA1.claimed).toBe(true);

    const execA1 = await transitionPost(
      makeRequest(
        "POST",
        "/api/runner/transition",
        {
          run_id: cA1.run.id,
          to_status: "EXECUTING",
          base_trunk_sha: trunkSha1,
          scope_files_json: ["src/shared.ts", "src/a1.ts"]
        },
        runnerToken
      )
    );
    expect(execA1.status).toBe(200);

    const cA2 = (await (
      await claimPost(
        makeRequest(
          "POST",
          "/api/runner/claim",
          { project_slugs: [projA.project.slug], max_concurrent_runs: 2 },
          runnerToken
        )
      )
    ).json()) as { claimed: boolean; run: { id: string } };
    expect(cA2.claimed).toBe(true);

    // AUDITING -> EXECUTING with overlapping normalized path "./src//shared.ts" -> 409 SCOPE_CONFLICT
    const conflictRes = await transitionPost(
      makeRequest(
        "POST",
        "/api/runner/transition",
        {
          run_id: cA2.run.id,
          to_status: "EXECUTING",
          base_trunk_sha: trunkSha1,
          scope_files_json: ["./src//shared.ts", "src/a2.ts"]
        },
        runnerToken
      )
    );
    expect(conflictRes.status).toBe(409);
    const conflictJson = (await conflictRes.json()) as {
      code: string;
      conflicting_files?: string[];
      conflicting_run_ids?: string[];
    };
    expect(conflictJson.code).toBe("SCOPE_CONFLICT");
    expect(conflictJson.conflicting_files).toContain("src/shared.ts");
    expect(conflictJson.conflicting_run_ids).toContain(cA1.run.id);

    // Move A2 to WAITING_SCOPE (clears runner_id/lease, stores scope_files + audit checkpoint)
    const wsRes = await transitionPost(
      makeRequest(
        "POST",
        "/api/runner/transition",
        {
          run_id: cA2.run.id,
          to_status: "WAITING_SCOPE",
          base_trunk_sha: trunkSha1,
          plan_sha256: "abc123plan",
          scope_files_json: ["./src//shared.ts", "src/a2.ts"],
          checkpoint: {
            step_key: "audit",
            commit_sha: trunkSha1,
            payload_json: { audit_trunk_sha: trunkSha1 }
          }
        },
        runnerToken
      )
    );
    expect(wsRes.status).toBe(200);
    const wsJson = (await wsRes.json()) as { run: { status: string; runner_id: string | null } };
    expect(wsJson.run.status).toBe("WAITING_SCOPE");
    expect(wsJson.run.runner_id).toBeNull();

    // Seed an extra phase:1 checkpoint to prove (d2) wipes BOTH audit and phase:* on trunk move
    await db.insert(stepCheckpoints).values({
      runId: cA2.run.id,
      stepKey: "phase:1",
      commitSha: trunkSha1,
      payloadJson: { title: "Phase 1" }
    });

    // WAITING_SCOPE must be excluded from pending-cards
    const cardsRes = await pendingCardsGet(
      makeRequest("GET", `/api/runner/pending-cards?project_slugs=${projA.project.slug}`, undefined, runnerToken)
    );
    expect(cardsRes.status).toBe(200);
    const cardsJson = (await cardsRes.json()) as { cards: Array<{ run: { id: string } }> };
    expect(cardsJson.cards.some((c) => c.run.id === cA2.run.id)).toBe(false);

    // While A1 is active, claim MUST NOT wake A2
    const blockedClaim = (await (
      await claimPost(
        makeRequest(
          "POST",
          "/api/runner/claim",
          {
            project_slugs: [projA.project.slug],
            max_concurrent_runs: 2,
            base_ref_sha_by_project: { [projA.project.slug]: trunkSha1 }
          },
          runnerToken
        )
      )
    ).json()) as { claimed: boolean };
    expect(blockedClaim.claimed).toBe(false);

    // Mark A1 SHIPPED in DB (simulating ship-complete) so A1 no longer holds scope
    await db
      .update(runs)
      .set({ status: "SHIPPED", runnerId: null, leaseExpiresAt: null })
      .where(eq(runs.id, cA1.run.id));
    await db
      .update(packages)
      .set({ status: "SHIPPED" })
      .where(and(eq(packages.projectId, projA.project.id), eq(packages.key, "WS-A1")));

    // Now claim with moved trunkSha2 -> (d2) wakes A2 in AUDITING with reset fields and deleted audit + phase:*
    const wokeReaudit = (await (
      await claimPost(
        makeRequest(
          "POST",
          "/api/runner/claim",
          {
            project_slugs: [projA.project.slug],
            max_concurrent_runs: 2,
            base_ref_sha_by_project: { [projA.project.slug]: trunkSha2 }
          },
          runnerToken
        )
      )
    ).json()) as {
      claimed: boolean;
      mode: string;
      run: {
        id: string;
        status: string;
        base_trunk_sha: string | null;
        head_commit_sha: string | null;
        plan_sha256: string | null;
        scope_files_json: string[] | null;
        executor_families_json: string[];
      };
      checkpoints: Array<{ step_key: string }>;
    };

    expect(wokeReaudit.claimed).toBe(true);
    expect(wokeReaudit.mode).toBe("plan");
    expect(wokeReaudit.run.id).toBe(cA2.run.id);
    expect(wokeReaudit.run.status).toBe("AUDITING");
    expect(wokeReaudit.run.base_trunk_sha).toBeNull();
    expect(wokeReaudit.run.head_commit_sha).toBeNull();
    expect(wokeReaudit.run.plan_sha256).toBeNull();
    expect(wokeReaudit.run.scope_files_json).toBeNull();
    expect(wokeReaudit.run.executor_families_json).toEqual([]);
    expect(wokeReaudit.checkpoints.some((c) => c.step_key === "audit")).toBe(false);
    expect(wokeReaudit.checkpoints.some((c) => c.step_key.startsWith("phase:"))).toBe(false);
    expect(wokeReaudit.checkpoints.some((c) => c.step_key === "re_audit_scope_hint")).toBe(true);

    // Seed a 3rd overlapping WAITING_SCOPE package WS-A3 on src/shared.ts:
    // While WS-A2 is leased in AUDITING with re_audit_scope_hint(["src/shared.ts"]),
    // Slot 2 MUST NOT wake WS-A3 into duplicate parallel AUDITING!
    const impA3 = await importPackagesPost(
      makeRequest(
        "POST",
        "/api/cli/packages/import",
        {
          project_slug: projA.project.slug,
          packages: [{ key: "WS-A3", title: "Blocked A3", plan_path: "plans/a3.md", priority_score: 40 }]
        },
        CLI_TOKEN
      )
    );
    expect(impA3.status).toBe(200);
    const [pkgA3] = await db
      .select()
      .from(packages)
      .where(and(eq(packages.projectId, projA.project.id), eq(packages.key, "WS-A3")));
    expect(pkgA3).toBeDefined();
    await db
      .update(packages)
      .set({ status: "WAITING_SCOPE" })
      .where(eq(packages.id, pkgA3!.id));
    const [runA3] = await db
      .insert(runs)
      .values({
        packageId: pkgA3!.id,
        projectId: projA.project.id,
        status: "WAITING_SCOPE",
        attemptNo: 1,
        revisionNo: 0,
        baseTrunkSha: trunkSha1,
        planSha256: "a3plan",
        scopeFilesJson: ["src/shared.ts"]
      })
      .returning();

    const dupReauditClaim = (await (
      await claimPost(
        makeRequest(
          "POST",
          "/api/runner/claim",
          {
            project_slugs: [projA.project.slug],
            max_concurrent_runs: 2,
            base_ref_sha_by_project: { [projA.project.slug]: trunkSha2 }
          },
          runnerToken
        )
      )
    ).json()) as { claimed: boolean };
    expect(dupReauditClaim.claimed).toBe(false);

    await cancelRun(runA3!.id);
    await cancelRun(cA2.run.id);

    // Part B: blocker CANCELLED without trunk move -> (d2) wakes WAITING_SCOPE into EXECUTING BEFORE a higher-priority QUEUED package!
    const projB = await seedProjectWithPackages("ws-no-move", [
      { key: "WS-B1", title: "Blocker B1", plan_path: "plans/b1.md", priority_score: 100 },
      { key: "WS-B2", title: "Blocked B2", plan_path: "plans/b2.md", priority_score: 50 }
    ]);

    const cB1 = (await (
      await claimPost(
        makeRequest(
          "POST",
          "/api/runner/claim",
          { project_slugs: [projB.project.slug], max_concurrent_runs: 2 },
          runnerToken
        )
      )
    ).json()) as { claimed: boolean; run: { id: string } };
    expect(cB1.claimed).toBe(true);

    expect(
      (
        await transitionPost(
          makeRequest(
            "POST",
            "/api/runner/transition",
            {
              run_id: cB1.run.id,
              to_status: "EXECUTING",
              base_trunk_sha: trunkSha1,
              scope_files_json: ["src/overlap.ts"]
            },
            runnerToken
          )
        )
      ).status
    ).toBe(200);

    const cB2 = (await (
      await claimPost(
        makeRequest(
          "POST",
          "/api/runner/claim",
          { project_slugs: [projB.project.slug], max_concurrent_runs: 2 },
          runnerToken
        )
      )
    ).json()) as { claimed: boolean; run: { id: string } };
    expect(cB2.claimed).toBe(true);

    expect(
      (
        await transitionPost(
          makeRequest(
            "POST",
            "/api/runner/transition",
            {
              run_id: cB2.run.id,
              to_status: "WAITING_SCOPE",
              base_trunk_sha: trunkSha1,
              plan_sha256: "b2plan",
              scope_files_json: ["src/overlap.ts"]
            },
            runnerToken
          )
        )
      ).status
    ).toBe(200);

    // Import a brand-new very-high-priority QUEUED package WS-B3
    const impB3 = await importPackagesPost(
      makeRequest(
        "POST",
        "/api/cli/packages/import",
        {
          project_slug: projB.project.slug,
          packages: [
            { key: "WS-B3", title: "High Prio New", plan_path: "plans/b3.md", priority_score: 999 }
          ]
        },
        CLI_TOKEN
      )
    );
    expect(impB3.status).toBe(200);

    // Cancel B1 -> B2 is unblocked and MUST be claimed BEFORE WS-B3 (priority (d2) > (e)), directly into EXECUTING!
    await cancelRun(cB1.run.id);

    const wokeExec = (await (
      await claimPost(
        makeRequest(
          "POST",
          "/api/runner/claim",
          {
            project_slugs: [projB.project.slug],
            max_concurrent_runs: 1,
            base_ref_sha_by_project: { [projB.project.slug]: trunkSha1 }
          },
          runnerToken
        )
      )
    ).json()) as { claimed: boolean; run: { id: string; status: string }; package: { key: string } };

    expect(wokeExec.claimed).toBe(true);
    expect(wokeExec.run.id).toBe(cB2.run.id);
    expect(wokeExec.package.key).toBe("WS-B2");
    expect(wokeExec.run.status).toBe("EXECUTING");

    await cancelRun(cB2.run.id);
  });

  it("4. EXECUTING -> WAITING_SCOPE appends breaching files to scope_files_json and clears runner_id, so claim does not wake B while neighbor is active; check-scope detects breach", async () => {
    const trunkSha = "4444444444444444444444444444444444444444";
    const proj = await seedProjectWithPackages("ws-breach", [
      { key: "BR-A", title: "Neighbor A", plan_path: "plans/a.md", priority_score: 100 },
      { key: "BR-B", title: "Breaching B", plan_path: "plans/b.md", priority_score: 90 }
    ]);

    const cA = (await (
      await claimPost(
        makeRequest(
          "POST",
          "/api/runner/claim",
          { project_slugs: [proj.project.slug], max_concurrent_runs: 2 },
          runnerToken
        )
      )
    ).json()) as { claimed: boolean; run: { id: string } };
    expect(cA.claimed).toBe(true);

    expect(
      (
        await transitionPost(
          makeRequest(
            "POST",
            "/api/runner/transition",
            {
              run_id: cA.run.id,
              to_status: "EXECUTING",
              base_trunk_sha: trunkSha,
              scope_files_json: ["src/neighbor.ts"]
            },
            runnerToken
          )
        )
      ).status
    ).toBe(200);

    const cB = (await (
      await claimPost(
        makeRequest(
          "POST",
          "/api/runner/claim",
          { project_slugs: [proj.project.slug], max_concurrent_runs: 2 },
          runnerToken
        )
      )
    ).json()) as { claimed: boolean; run: { id: string } };
    expect(cB.claimed).toBe(true);

    expect(
      (
        await transitionPost(
          makeRequest(
            "POST",
            "/api/runner/transition",
            {
              run_id: cB.run.id,
              to_status: "EXECUTING",
              base_trunk_sha: trunkSha,
              scope_files_json: ["src/b-only.ts"]
            },
            runnerToken
          )
        )
      ).status
    ).toBe(200);

    // B's phase unexpectedly modifies src/neighbor.ts (owned by active A) + shared file
    const checkRes = await checkScopePost(
      makeRequest(
        "POST",
        `/api/runner/runs/${cB.run.id}/check-scope`,
        {
          changed_files: ["src/b-only.ts", "./src//neighbor.ts", "apps/web/lib/release-list.ts"],
          shared_merge_files: ["apps/web/lib/release-list.ts"]
        },
        runnerToken
      ),
      { params: Promise.resolve({ id: cB.run.id }) }
    );
    expect(checkRes.status).toBe(200);
    const checkJson = (await checkRes.json()) as {
      conflict: boolean;
      conflicting_files: string[];
      conflicting_run_ids: string[];
      merged_scope_files: string[];
    };
    expect(checkJson.conflict).toBe(true);
    expect(checkJson.conflicting_files).toEqual(["src/neighbor.ts"]);
    expect(checkJson.conflicting_run_ids).toEqual([cA.run.id]);
    expect(checkJson.merged_scope_files).toEqual(["src/b-only.ts", "src/neighbor.ts"]);

    // EXECUTING -> WAITING_SCOPE passing only the breaching file still preserves original src/b-only.ts!
    const deferRes = await transitionPost(
      makeRequest(
        "POST",
        "/api/runner/transition",
        {
          run_id: cB.run.id,
          to_status: "WAITING_SCOPE",
          head_commit_sha: trunkSha,
          scope_files_json: ["src/neighbor.ts"],
          reason: "SCOPE_BREACH_DEFERRED"
        },
        runnerToken
      )
    );
    expect(deferRes.status).toBe(200);
    const deferJson = (await deferRes.json()) as {
      run: {
        status: string;
        runner_id: string | null;
        lease_expires_at: string | null;
        scope_files_json: string[];
      };
    };
    expect(deferJson.run.status).toBe("WAITING_SCOPE");
    expect(deferJson.run.runner_id).toBeNull();
    expect(deferJson.run.lease_expires_at).toBeNull();
    expect(deferJson.run.scope_files_json).toEqual(
      expect.arrayContaining(["src/b-only.ts", "src/neighbor.ts"])
    );

    // While A is active, claim with max_concurrent_runs=2 MUST NOT wake B (no loop!)
    const loopCheck = (await (
      await claimPost(
        makeRequest(
          "POST",
          "/api/runner/claim",
          {
            project_slugs: [proj.project.slug],
            max_concurrent_runs: 2,
            base_ref_sha_by_project: { [proj.project.slug]: trunkSha }
          },
          runnerToken
        )
      )
    ).json()) as { claimed: boolean };
    expect(loopCheck.claimed).toBe(false);

    await cancelRun(cA.run.id);

    // After A is cancelled, B wakes cleanly into EXECUTING
    const wokeB = (await (
      await claimPost(
        makeRequest(
          "POST",
          "/api/runner/claim",
          {
            project_slugs: [proj.project.slug],
            max_concurrent_runs: 2,
            base_ref_sha_by_project: { [proj.project.slug]: trunkSha }
          },
          runnerToken
        )
      )
    ).json()) as { claimed: boolean; run: { id: string; status: string } };
    expect(wokeB.claimed).toBe(true);
    expect(wokeB.run.id).toBe(cB.run.id);
    expect(wokeB.run.status).toBe("EXECUTING");

    await cancelRun(cB.run.id);
  });

  it("5. WAITING_QUOTA reserves scope_files_json against AUDITING->EXECUTING and WAITING_SCOPE wake, and resets audit+phase:* on trunk move", async () => {
    const trunkSha1 = "5555555555555555555555555555555555555555";
    const trunkSha2 = "6666666666666666666666666666666666666666";
    const proj = await seedProjectWithPackages("wq-scope-reserve", [
      { key: "WQ-1", title: "Quota Holder", plan_path: "plans/wq1.md", priority_score: 100 },
      { key: "WQ-2", title: "Conflicting Peer", plan_path: "plans/wq2.md", priority_score: 90 }
    ]);

    const c1 = (await (
      await claimPost(
        makeRequest(
          "POST",
          "/api/runner/claim",
          { project_slugs: [proj.project.slug], max_concurrent_runs: 2 },
          runnerToken
        )
      )
    ).json()) as { claimed: boolean; run: { id: string } };
    expect(c1.claimed).toBe(true);

    expect(
      (
        await transitionPost(
          makeRequest(
            "POST",
            "/api/runner/transition",
            {
              run_id: c1.run.id,
              to_status: "EXECUTING",
              base_trunk_sha: trunkSha1,
              scope_files_json: ["src/quota-held.ts"],
              checkpoint: { step_key: "audit", commit_sha: trunkSha1, payload_json: {} }
            },
            runnerToken
          )
        )
      ).status
    ).toBe(200);

    await db.insert(stepCheckpoints).values({
      runId: c1.run.id,
      stepKey: "phase:1",
      commitSha: trunkSha1,
      payloadJson: { title: "Phase 1" }
    });

    // Move WQ-1 into WAITING_QUOTA
    expect(
      (
        await transitionPost(
          makeRequest(
            "POST",
            "/api/runner/transition",
            {
              run_id: c1.run.id,
              to_status: "WAITING_QUOTA",
              base_trunk_sha: trunkSha1,
              scope_files_json: ["src/quota-held.ts"],
              resume_at: new Date(Date.now() - 1000).toISOString()
            },
            runnerToken
          )
        )
      ).status
    ).toBe(200);

    // Claim WQ-2 and try AUDITING -> EXECUTING on the same file -> MUST get 409 SCOPE_CONFLICT
    const c2 = (await (
      await claimPost(
        makeRequest(
          "POST",
          "/api/runner/claim",
          { project_slugs: [proj.project.slug], max_concurrent_runs: 2 },
          runnerToken
        )
      )
    ).json()) as { claimed: boolean; run: { id: string } };
    expect(c2.claimed).toBe(true);

    const conflictWithWq = await transitionPost(
      makeRequest(
        "POST",
        "/api/runner/transition",
        {
          run_id: c2.run.id,
          to_status: "EXECUTING",
          base_trunk_sha: trunkSha1,
          scope_files_json: ["src/quota-held.ts"]
        },
        runnerToken
      )
    );
    expect(conflictWithWq.status).toBe(409);
    const conflictBody = (await conflictWithWq.json()) as {
      code: string;
      conflicting_run_ids?: string[];
    };
    expect(conflictBody.code).toBe("SCOPE_CONFLICT");
    expect(conflictBody.conflicting_run_ids).toContain(c1.run.id);

    // Put WQ-2 into WAITING_SCOPE -> claim MUST NOT wake WQ-2 while WQ-1 is in WAITING_QUOTA
    expect(
      (
        await transitionPost(
          makeRequest(
            "POST",
            "/api/runner/transition",
            {
              run_id: c2.run.id,
              to_status: "WAITING_SCOPE",
              base_trunk_sha: trunkSha1,
              scope_files_json: ["src/quota-held.ts"]
            },
            runnerToken
          )
        )
      ).status
    ).toBe(200);

    const blockedByWq = (await (
      await claimPost(
        makeRequest(
          "POST",
          "/api/runner/claim",
          {
            project_slugs: [proj.project.slug],
            max_concurrent_runs: 2,
            base_ref_sha_by_project: { [proj.project.slug]: trunkSha1 }
          },
          runnerToken
        )
      )
    ).json()) as { claimed: boolean };
    expect(blockedByWq.claimed).toBe(false);

    // Wake WQ-1 with moved trunkSha2 -> resets base_trunk_sha, audit + phase:* checkpoints, enters AUDITING
    const wakeRes = await wakeWaitingQuotaPost(
      makeRequest(
        "POST",
        "/api/runner/providers/wake-waiting-quota",
        {
          project_slugs: [proj.project.slug],
          base_ref_sha_by_project: { [proj.project.slug]: trunkSha2 }
        },
        runnerToken
      )
    );
    expect(wakeRes.status).toBe(200);
    const wakeJson = (await wakeRes.json()) as {
      woken_run_ids: string[];
      re_audit_run_ids: string[];
    };
    expect(wakeJson.woken_run_ids).toContain(c1.run.id);
    expect(wakeJson.re_audit_run_ids).toContain(c1.run.id);

    const [wq1Row] = await db.select().from(runs).where(eq(runs.id, c1.run.id));
    expect(wq1Row?.status).toBe("AUDITING");
    expect(wq1Row?.baseTrunkSha).toBeNull();
    expect(wq1Row?.scopeFilesJson).toBeNull();

    const remainingCps = await db
      .select()
      .from(stepCheckpoints)
      .where(eq(stepCheckpoints.runId, c1.run.id));
    expect(remainingCps.some((c) => c.stepKey === "audit" || c.stepKey.startsWith("phase:"))).toBe(
      false
    );

    await cancelRun(c1.run.id);
    await cancelRun(c2.run.id);
  });

  it("6. Defect 3: two unassigned (runner_id IS NULL) resumed EXECUTING runs with overlapping scope do NOT mutually deadlock in branch (d)", async () => {
    const trunkSha = "7777777777777777777777777777777777777777";
    const proj = await seedProjectWithPackages("d-deadlock", [
      { key: "DL-1", title: "Deadlock 1", plan_path: "plans/d1.md", priority_score: 100 },
      { key: "DL-2", title: "Deadlock 2", plan_path: "plans/d2.md", priority_score: 90 }
    ]);

    // Claim DL-1, move to EXECUTING with scope [src/common.ts], then owner PAUSES it
    const c1 = (await (
      await claimPost(
        makeRequest(
          "POST",
          "/api/runner/claim",
          { project_slugs: [proj.project.slug], max_concurrent_runs: 2 },
          runnerToken
        )
      )
    ).json()) as { claimed: boolean; run: { id: string } };
    expect(c1.claimed).toBe(true);
    expect(
      (
        await transitionPost(
          makeRequest(
            "POST",
            "/api/runner/transition",
            {
              run_id: c1.run.id,
              to_status: "EXECUTING",
              base_trunk_sha: trunkSha,
              scope_files_json: ["src/common.ts"]
            },
            runnerToken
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
            {
              run_id: c1.run.id,
              action: "pause",
              idempotency_key: `pause-dl1-${Date.now()}`
            },
            CLI_TOKEN
          )
        )
      ).status
    ).toBe(200);

    // Claim DL-2, move to EXECUTING with SAME scope [src/common.ts], then owner PAUSES it
    const c2 = (await (
      await claimPost(
        makeRequest(
          "POST",
          "/api/runner/claim",
          { project_slugs: [proj.project.slug], max_concurrent_runs: 2 },
          runnerToken
        )
      )
    ).json()) as { claimed: boolean; run: { id: string } };
    expect(c2.claimed).toBe(true);
    expect(
      (
        await transitionPost(
          makeRequest(
            "POST",
            "/api/runner/transition",
            {
              run_id: c2.run.id,
              to_status: "EXECUTING",
              base_trunk_sha: trunkSha,
              scope_files_json: ["src/common.ts"]
            },
            runnerToken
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
            {
              run_id: c2.run.id,
              action: "pause",
              idempotency_key: `pause-dl2-${Date.now()}`
            },
            CLI_TOKEN
          )
        )
      ).status
    ).toBe(200);

    // Owner resumes BOTH runs -> both are now EXECUTING with runner_id IS NULL and overlapping scope
    expect(
      (
        await decideRunPost(
          makeRequest(
            "POST",
            "/api/cli/runs/decide",
            {
              run_id: c1.run.id,
              action: "resume",
              idempotency_key: `resume-dl1-${Date.now()}`
            },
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
            {
              run_id: c2.run.id,
              action: "resume",
              idempotency_key: `resume-dl2-${Date.now()}`
            },
            CLI_TOKEN
          )
        )
      ).status
    ).toBe(200);

    // First claim MUST pick one of them (no mutual deadlock!)
    const firstResumed = (await (
      await claimPost(
        makeRequest(
          "POST",
          "/api/runner/claim",
          { project_slugs: [proj.project.slug], max_concurrent_runs: 2 },
          runnerToken
        )
      )
    ).json()) as { claimed: boolean; run?: { id: string } };
    expect(firstResumed.claimed).toBe(true);
    expect([c1.run.id, c2.run.id]).toContain(firstResumed.run!.id);

    // Second claim while first holds the lease MUST NOT claim the overlapping sibling
    const secondBlocked = (await (
      await claimPost(
        makeRequest(
          "POST",
          "/api/runner/claim",
          { project_slugs: [proj.project.slug], max_concurrent_runs: 2 },
          runnerToken
        )
      )
    ).json()) as { claimed: boolean };
    expect(secondBlocked.claimed).toBe(false);

    // After cancelling the first, the second is claimed cleanly
    await cancelRun(firstResumed.run!.id);
    const secondResumed = (await (
      await claimPost(
        makeRequest(
          "POST",
          "/api/runner/claim",
          { project_slugs: [proj.project.slug], max_concurrent_runs: 2 },
          runnerToken
        )
      )
    ).json()) as { claimed: boolean; run?: { id: string } };
    expect(secondResumed.claimed).toBe(true);
    expect(secondResumed.run!.id).not.toBe(firstResumed.run!.id);

    await cancelRun(secondResumed.run!.id);
  });

  it("7. Defect 5: max_concurrent_runs=2 counts leased READY_FOR_STAGING runs and blocks claiming a 3rd QUEUED package", async () => {
    const p1 = await seedProjectWithPackages("cap-rfs-a", [
      { key: "CR-1", title: "Exec Run", plan_path: "plans/1.md", priority_score: 100 }
    ]);
    const p2 = await seedProjectWithPackages("cap-rfs-b", [
      { key: "CR-2", title: "Ready Stage Run", plan_path: "plans/2.md", priority_score: 100 }
    ]);
    const p3 = await seedProjectWithPackages("cap-rfs-c", [
      { key: "CR-3", title: "Queued Third", plan_path: "plans/3.md", priority_score: 100 }
    ]);

    const greenVerdict = {
      regression: { status: "pass", evidence: "ok" },
      side_effects: { status: "pass", evidence: "ok" },
      think_ahead: { status: "pass", evidence: "ok" },
      compatibility: { status: "pass", evidence: "ok" },
      floor_guard: { status: "pass", exit_code: 0, notes: [] }
    };

    // Claim p2 and advance it to READY_FOR_STAGING (which clears leaseExpiresAt)
    const c2 = (await (
      await claimPost(
        makeRequest(
          "POST",
          "/api/runner/claim",
          { project_slugs: [p2.project.slug], max_concurrent_runs: 2 },
          runnerToken
        )
      )
    ).json()) as { claimed: boolean; run: { id: string } };
    expect(c2.claimed).toBe(true);

    for (const toStatus of ["EXECUTING", "VERIFYING", "PREMERGE"] as const) {
      expect(
        (
          await transitionPost(
            makeRequest(
              "POST",
              "/api/runner/transition",
              { run_id: c2.run.id, to_status: toStatus },
              runnerToken
            )
          )
        ).status
      ).toBe(200);
    }
    expect(
      (
        await transitionPost(
          makeRequest(
            "POST",
            "/api/runner/transition",
            {
              run_id: c2.run.id,
              to_status: "READY_FOR_STAGING",
              premerge_verdict_json: greenVerdict
            },
            runnerToken
          )
        )
      ).status
    ).toBe(200);

    // PREMERGE -> READY_FOR_STAGING preserves active lease during stage handoff (blocks duplicate claim)
    const dupWhileLeased = (await (
      await claimPost(
        makeRequest(
          "POST",
          "/api/runner/claim",
          { project_slugs: [p2.project.slug], max_concurrent_runs: 2, lease_ttl_sec: 120 },
          runnerToken
        )
      )
    ).json()) as { claimed: boolean };
    expect(dupWhileLeased.claimed).toBe(false);

    // After StageAdapter lock_busy releases lease, re-claiming p2 in mode="stage" acquires a fresh lease
    expect(
      (
        await transitionPost(
          makeRequest(
            "POST",
            "/api/runner/transition",
            {
              run_id: c2.run.id,
              to_status: "READY_FOR_STAGING",
              premerge_verdict_json: greenVerdict,
              release_lease: true
            },
            runnerToken
          )
        )
      ).status
    ).toBe(200);

    // Re-claim p2 in mode="stage" -> READY_FOR_STAGING now holds an active lease!
    const stageClaim = (await (
      await claimPost(
        makeRequest(
          "POST",
          "/api/runner/claim",
          { project_slugs: [p2.project.slug], max_concurrent_runs: 2, lease_ttl_sec: 120 },
          runnerToken
        )
      )
    ).json()) as { claimed: boolean; mode?: string; run?: { id: string; status: string } };
    expect(stageClaim.claimed).toBe(true);
    expect(stageClaim.mode).toBe("stage");
    expect(stageClaim.run?.status).toBe("READY_FOR_STAGING");

    // Claim p1 -> 2nd concurrent slot (AUDITING -> EXECUTING)
    const c1 = (await (
      await claimPost(
        makeRequest(
          "POST",
          "/api/runner/claim",
          { project_slugs: [p1.project.slug], max_concurrent_runs: 2, lease_ttl_sec: 120 },
          runnerToken
        )
      )
    ).json()) as { claimed: boolean; run: { id: string } };
    expect(c1.claimed).toBe(true);
    expect(
      (
        await transitionPost(
          makeRequest(
            "POST",
            "/api/runner/transition",
            { run_id: c1.run.id, to_status: "EXECUTING" },
            runnerToken
          )
        )
      ).status
    ).toBe(200);

    // Now runner holds 1 EXECUTING + 1 leased READY_FOR_STAGING = 2 active slots.
    // Claiming 3rd project p3 with max_concurrent_runs=2 MUST return claimed: false!
    const c3 = (await (
      await claimPost(
        makeRequest(
          "POST",
          "/api/runner/claim",
          { project_slugs: [p3.project.slug], max_concurrent_runs: 2, lease_ttl_sec: 120 },
          runnerToken
        )
      )
    ).json()) as { claimed: boolean };
    expect(c3.claimed).toBe(false);

    await cancelRun(c1.run.id);
    await cancelRun(c2.run.id);
  });

  it("13. max_concurrent_runs_per_project=1 prevents second concurrent run in same repo while allowing parallel run in a second project", async () => {
    const pSame = await seedProjectWithPackages("par-cap-same", [
      { key: "S-1", title: "Same 1", plan_path: "plans/s1.md", priority_score: 100 },
      { key: "S-2", title: "Same 2", plan_path: "plans/s2.md", priority_score: 90 }
    ]);
    const pOther = await seedProjectWithPackages("par-cap-other", [
      { key: "O-1", title: "Other 1", plan_path: "plans/o1.md", priority_score: 80 }
    ]);

    const c1 = (await (
      await claimPost(
        makeRequest(
          "POST",
          "/api/runner/claim",
          {
            project_slugs: [pSame.project.slug, pOther.project.slug],
            max_concurrent_runs: 2,
            max_concurrent_runs_per_project: 1,
            lease_ttl_sec: 120
          },
          runnerToken
        )
      )
    ).json()) as { claimed: boolean; project?: { slug: string }; run: { id: string } };
    expect(c1.claimed).toBe(true);
    expect(c1.project?.slug).toBe(pSame.project.slug);

    // Asking only for pSame with max_concurrent_runs_per_project=1 MUST return claimed: false!
    const cSameBlocked = (await (
      await claimPost(
        makeRequest(
          "POST",
          "/api/runner/claim",
          {
            project_slugs: [pSame.project.slug],
            max_concurrent_runs: 2,
            max_concurrent_runs_per_project: 1,
            lease_ttl_sec: 120
          },
          runnerToken
        )
      )
    ).json()) as { claimed: boolean };
    expect(cSameBlocked.claimed).toBe(false);

    // Asking across [pSame, pOther] skips pSame and claims pOther in parallel!
    const c2 = (await (
      await claimPost(
        makeRequest(
          "POST",
          "/api/runner/claim",
          {
            project_slugs: [pSame.project.slug, pOther.project.slug],
            max_concurrent_runs: 2,
            max_concurrent_runs_per_project: 1,
            lease_ttl_sec: 120
          },
          runnerToken
        )
      )
    ).json()) as { claimed: boolean; project?: { slug: string }; run: { id: string } };
    expect(c2.claimed).toBe(true);
    expect(c2.project?.slug).toBe(pOther.project.slug);

    await cancelRun(c1.run.id);
    await cancelRun(c2.run.id);
  });
});
