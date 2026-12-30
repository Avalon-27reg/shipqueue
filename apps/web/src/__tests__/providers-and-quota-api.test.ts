import crypto from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq, sql } from "drizzle-orm";
import {
  createDbClient,
  getTestDatabaseUrl,
  packages,
  projects,
  providerHealth,
  runners,
  runs,
  stepCheckpoints
} from "@shipqueue/db";
import { POST as registerProjectPost } from "../app/api/cli/projects/register/route";
import { POST as importPackagesPost } from "../app/api/cli/packages/import/route";
import { POST as decideRunPost } from "../app/api/cli/runs/decide/route";
import { POST as claimPost } from "../app/api/runner/claim/route";
import { POST as transitionPost } from "../app/api/runner/transition/route";
import { GET as listProvidersGet } from "../app/api/runner/providers/route";
import { POST as upsertProviderHealthPost } from "../app/api/runner/providers/health/route";
import { POST as wakeWaitingQuotaPost } from "../app/api/runner/providers/wake-waiting-quota/route";

const TEST_DATABASE_URL = getTestDatabaseUrl();

const CLI_TOKEN = `quota-cli-token-${crypto.randomBytes(8).toString("hex")}`;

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

describe("Phase 1A: WAITING_QUOTA transitions, pause_origin, and /api/runner/providers/*", () => {
  const { db, pool } = createDbClient(TEST_DATABASE_URL);
  const createdProjectIds: string[] = [];
  const createdRunnerIds: string[] = [];
  const createdPoolIds: string[] = [];
  const runnerToken = `quota-runner-token-${crypto.randomBytes(12).toString("hex")}`;

  const prevDbUrl = process.env.DATABASE_URL;
  const prevCliToken = process.env.SHIPQUEUE_CLI_TOKEN;

  beforeAll(async () => {
    process.env.DATABASE_URL = TEST_DATABASE_URL;
    process.env.SHIPQUEUE_CLI_TOKEN = CLI_TOKEN;
    await db.execute(sql`SELECT 1`);

    const [r] = await db
      .insert(runners)
      .values({
        name: `quota-api-runner-${Date.now()}-${Math.random().toString(16).slice(2, 6)}`,
        tokenHash: sha256(runnerToken)
      })
      .returning();
    if (!r) throw new Error("Failed to seed runner");
    createdRunnerIds.push(r.id);
  });

  afterAll(async () => {
    for (const poolId of createdPoolIds) {
      await db.delete(providerHealth).where(eq(providerHealth.poolId, poolId));
    }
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

  async function seedClaimedRun(slugPrefix: string) {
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
          packages: [
            {
              key: "PKG-Q1",
              title: "Quota Test Package",
              plan_path: "plans/q1.md",
              priority_score: 100
            }
          ]
        },
        CLI_TOKEN
      )
    );
    expect(impRes.status).toBe(200);

    const claimRes = await claimPost(
      makeRequest("POST", "/api/runner/claim", { project_slugs: [slug], lease_ttl_sec: 120 }, runnerToken)
    );
    expect(claimRes.status).toBe(200);
    const claimJson = (await claimRes.json()) as {
      claimed: boolean;
      run: { id: string; status: string };
      package: { id: string };
      project: { id: string; slug: string };
    };
    expect(claimJson.claimed).toBe(true);
    return claimJson;
  }

  it("1. WAITING_QUOTA updates runs and packages without 23514, clears runner_id, saves quota_origin_status & executor_families_json", async () => {
    const claimed = await seedClaimedRun("wq-basic");

    // AUDITING -> EXECUTING with scope_files_json, tier, local_eligible
    const toExecRes = await transitionPost(
      makeRequest(
        "POST",
        "/api/runner/transition",
        {
          run_id: claimed.run.id,
          to_status: "EXECUTING",
          base_trunk_sha: "1111111111111111111111111111111111111111",
          scope_files_json: ["src/a.ts"],
          tier: "standard",
          local_eligible: true,
          active_pool_id: "agy-gemini",
          active_model: "gemini-4-carbon-high",
          executor_families_json: ["google"]
        },
        runnerToken
      )
    );
    expect(toExecRes.status).toBe(200);

    // EXECUTING -> WAITING_QUOTA
    const resumeAt = new Date(Date.now() + 60_000).toISOString();
    const wqRes = await transitionPost(
      makeRequest(
        "POST",
        "/api/runner/transition",
        {
          run_id: claimed.run.id,
          to_status: "WAITING_QUOTA",
          head_commit_sha: "2222222222222222222222222222222222222222",
          resume_at: resumeAt,
          executor_families_json: ["google", "anthropic"],
          reason: "All eligible pools in cooldown"
        },
        runnerToken
      )
    );
    expect(wqRes.status).toBe(200);
    const wqJson = (await wqRes.json()) as {
      run: {
        status: string;
        runner_id: string | null;
        lease_expires_at: string | null;
        quota_origin_status: string | null;
        resume_at: string | null;
        executor_families_json: string[];
        scope_files_json: string[] | null;
        tier: string;
        local_eligible: boolean;
      };
    };

    expect(wqJson.run.status).toBe("WAITING_QUOTA");
    expect(wqJson.run.runner_id).toBeNull();
    expect(wqJson.run.lease_expires_at).toBeNull();
    expect(wqJson.run.quota_origin_status).toBe("EXECUTING");
    expect(wqJson.run.executor_families_json).toEqual(["google", "anthropic"]);
    expect(wqJson.run.scope_files_json).toEqual(["src/a.ts"]);
    expect(wqJson.run.tier).toBe("standard");
    expect(wqJson.run.local_eligible).toBe(true);

    const [pkgRow] = await db
      .select({ status: packages.status })
      .from(packages)
      .where(eq(packages.id, claimed.package.id));
    expect(pkgRow?.status).toBe("WAITING_QUOTA");
  });

  it("2. WAITING_QUOTA -> PAUSED -> resume returns run strictly to quota_origin_status (PREMERGE)", async () => {
    const claimed = await seedClaimedRun("wq-pause");

    // Advance AUDITING -> EXECUTING -> VERIFYING -> PREMERGE -> WAITING_QUOTA
    for (const st of ["EXECUTING", "VERIFYING", "PREMERGE"] as const) {
      const r = await transitionPost(
        makeRequest("POST", "/api/runner/transition", { run_id: claimed.run.id, to_status: st }, runnerToken)
      );
      expect(r.status).toBe(200);
    }

    const wqRes = await transitionPost(
      makeRequest(
        "POST",
        "/api/runner/transition",
        { run_id: claimed.run.id, to_status: "WAITING_QUOTA" },
        runnerToken
      )
    );
    expect(wqRes.status).toBe(200);

    // Owner pauses from WAITING_QUOTA
    const pauseRes = await decideRunPost(
      makeRequest(
        "POST",
        "/api/cli/runs/decide",
        {
          run_id: claimed.run.id,
          action: "pause",
          idempotency_key: `pause-wq-${claimed.run.id}`,
          source: "cli"
        },
        CLI_TOKEN
      )
    );
    expect(pauseRes.status).toBe(200);
    const pauseJson = (await pauseRes.json()) as { run: { status: string } };
    expect(pauseJson.run.status).toBe("PAUSED");

    // Owner resumes -> MUST return to PREMERGE (quota_origin_status), NOT WAITING_QUOTA or EXECUTING!
    const resumeRes = await decideRunPost(
      makeRequest(
        "POST",
        "/api/cli/runs/decide",
        {
          run_id: claimed.run.id,
          action: "resume",
          idempotency_key: `resume-wq-${claimed.run.id}`,
          source: "cli"
        },
        CLI_TOKEN
      )
    );
    expect(resumeRes.status).toBe(200);
    const resumeJson = (await resumeRes.json()) as { run: { status: string } };
    expect(resumeJson.run.status).toBe("PREMERGE");
  });

  it("3. /api/runner/providers/health + GET /api/runner/providers + wake-waiting-quota wakes run and resets to AUDITING on base_trunk_sha drift", async () => {
    const poolId = `test-pool-${Date.now()}`;
    createdPoolIds.push(poolId);

    const upsertRes = await upsertProviderHealthPost(
      makeRequest(
        "POST",
        "/api/runner/providers/health",
        {
          pool_id: poolId,
          adapter: "agy",
          family: "google",
          status: "cooldown",
          cooldown_until: new Date(Date.now() + 300_000).toISOString(),
          remaining_5h_pct: 80,
          remaining_weekly_pct: 5,
          consecutive_failures: 1,
          last_error: "429 quota"
        },
        runnerToken
      )
    );
    expect(upsertRes.status).toBe(200);

    const listRes = await listProvidersGet(
      makeRequest("GET", "/api/runner/providers", undefined, runnerToken)
    );
    expect(listRes.status).toBe(200);
    const listJson = (await listRes.json()) as {
      providers: Array<{ pool_id: string; status: string; remaining_weekly_pct: number | null }>;
    };
    const found = listJson.providers.find((p) => p.pool_id === poolId);
    expect(found?.status).toBe("cooldown");
    expect(found?.remaining_weekly_pct).toBe(5);

    // 3a. Wake without trunk drift -> returns to quota_origin_status (EXECUTING)
    const claimed1 = await seedClaimedRun("wq-wake-same");
    await transitionPost(
      makeRequest(
        "POST",
        "/api/runner/transition",
        {
          run_id: claimed1.run.id,
          to_status: "EXECUTING",
          base_trunk_sha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
        },
        runnerToken
      )
    );
    await transitionPost(
      makeRequest(
        "POST",
        "/api/runner/transition",
        {
          run_id: claimed1.run.id,
          to_status: "WAITING_QUOTA",
          resume_at: new Date(Date.now() - 1000).toISOString()
        },
        runnerToken
      )
    );

    const wake1 = await wakeWaitingQuotaPost(
      makeRequest(
        "POST",
        "/api/runner/providers/wake-waiting-quota",
        {
          project_slugs: [claimed1.project.slug],
          base_ref_sha_by_project: {
            [claimed1.project.slug]: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
          }
        },
        runnerToken
      )
    );
    expect(wake1.status).toBe(200);
    const wake1Json = (await wake1.json()) as {
      woken_run_ids: string[];
      re_audit_run_ids: string[];
    };
    expect(wake1Json.woken_run_ids).toContain(claimed1.run.id);
    expect(wake1Json.re_audit_run_ids).not.toContain(claimed1.run.id);

    const [row1] = await db.select().from(runs).where(eq(runs.id, claimed1.run.id));
    expect(row1?.status).toBe("EXECUTING");
    expect(row1?.quotaOriginStatus).toBeNull();

    // 3b. Wake WITH trunk drift when run has no branch commit ahead of base_trunk_sha -> clears base_trunk_sha/head_commit_sha/plan_sha256 + audit & phase:* checkpoints and transitions to AUDITING
    const claimed2 = await seedClaimedRun("wq-wake-drift");
    await transitionPost(
      makeRequest(
        "POST",
        "/api/runner/transition",
        {
          run_id: claimed2.run.id,
          to_status: "EXECUTING",
          base_trunk_sha: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
          plan_sha256: "planhash123",
          scope_files_json: ["src/x.ts"],
          executor_families_json: ["google"],
          checkpoint: {
            step_key: "audit",
            commit_sha: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
            payload_json: { scope_files: ["src/x.ts"] }
          }
        },
        runnerToken
      )
    );
    await transitionPost(
      makeRequest(
        "POST",
        "/api/runner/transition",
        {
          run_id: claimed2.run.id,
          to_status: "EXECUTING",
          head_commit_sha: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
          checkpoint: {
            step_key: "phase:1",
            commit_sha: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
            payload_json: { title: "Phase 1" }
          }
        },
        runnerToken
      )
    );
    await transitionPost(
      makeRequest(
        "POST",
        "/api/runner/transition",
        {
          run_id: claimed2.run.id,
          to_status: "WAITING_QUOTA",
          resume_at: new Date(Date.now() + 600_000).toISOString()
        },
        runnerToken
      )
    );

    const wake2 = await wakeWaitingQuotaPost(
      makeRequest(
        "POST",
        "/api/runner/providers/wake-waiting-quota",
        {
          project_slugs: [claimed2.project.slug],
          recovered_pool_ids: [poolId],
          base_ref_sha_by_project: {
            [claimed2.project.slug]: "dddddddddddddddddddddddddddddddddddddddd"
          }
        },
        runnerToken
      )
    );
    expect(wake2.status).toBe(200);
    const wake2Json = (await wake2.json()) as {
      woken_run_ids: string[];
      re_audit_run_ids: string[];
    };
    expect(wake2Json.woken_run_ids).toContain(claimed2.run.id);
    expect(wake2Json.re_audit_run_ids).toContain(claimed2.run.id);

    const [row2] = await db.select().from(runs).where(eq(runs.id, claimed2.run.id));
    expect(row2?.status).toBe("AUDITING");
    expect(row2?.baseTrunkSha).toBeNull();
    expect(row2?.headCommitSha).toBeNull();
    expect(row2?.planSha256).toBeNull();

    const cps2 = await db
      .select()
      .from(stepCheckpoints)
      .where(eq(stepCheckpoints.runId, claimed2.run.id));
    expect(cps2.some((c) => c.stepKey === "audit" || c.stepKey.startsWith("phase:"))).toBe(false);
    // Defect 2: trunk drift wake must also reset scope_files_json and executor_families_json
    expect(row2?.scopeFilesJson).toBeNull();
    expect(row2?.executorFamiliesJson).toEqual([]);

    // 3c. Wake WITH trunk drift when run ALREADY committed phase work ahead of base_trunk_sha -> preserves headCommitSha & phase:* and wakes into EXECUTING for automatic trunk sync
    const claimed3 = await seedClaimedRun("wq-wake-drift-preserve");
    await transitionPost(
      makeRequest(
        "POST",
        "/api/runner/transition",
        {
          run_id: claimed3.run.id,
          to_status: "EXECUTING",
          base_trunk_sha: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
          head_commit_sha: "cccccccccccccccccccccccccccccccccccccccc",
          plan_sha256: "planhash456",
          scope_files_json: ["src/y.ts"],
          executor_families_json: ["google"],
          checkpoint: {
            step_key: "phase:1",
            commit_sha: "cccccccccccccccccccccccccccccccccccccccc",
            payload_json: { title: "Phase 1" }
          }
        },
        runnerToken
      )
    );
    await transitionPost(
      makeRequest(
        "POST",
        "/api/runner/transition",
        {
          run_id: claimed3.run.id,
          to_status: "WAITING_QUOTA",
          resume_at: new Date(Date.now() + 600_000).toISOString()
        },
        runnerToken
      )
    );

    const wake3 = await wakeWaitingQuotaPost(
      makeRequest(
        "POST",
        "/api/runner/providers/wake-waiting-quota",
        {
          project_slugs: [claimed3.project.slug],
          recovered_pool_ids: [poolId],
          base_ref_sha_by_project: {
            [claimed3.project.slug]: "dddddddddddddddddddddddddddddddddddddddd"
          }
        },
        runnerToken
      )
    );
    expect(wake3.status).toBe(200);
    const wake3Json = (await wake3.json()) as {
      woken_run_ids: string[];
      re_audit_run_ids: string[];
    };
    expect(wake3Json.woken_run_ids).toContain(claimed3.run.id);
    expect(wake3Json.re_audit_run_ids).not.toContain(claimed3.run.id);

    const [row3] = await db.select().from(runs).where(eq(runs.id, claimed3.run.id));
    expect(row3?.status).toBe("EXECUTING");
    expect(row3?.headCommitSha).toBe("cccccccccccccccccccccccccccccccccccccccc");
    expect(row3?.executorFamiliesJson).toEqual(["google"]);
  });

  it("4. Defect 1: WAITING_QUOTA with resume_at=NULL (exhausted) is NOT auto-woken without force or recovered_pool_ids", async () => {
    const claimed = await seedClaimedRun("wq-exhausted-null");

    await transitionPost(
      makeRequest(
        "POST",
        "/api/runner/transition",
        {
          run_id: claimed.run.id,
          to_status: "WAITING_QUOTA",
          resume_at: null,
          reason: "All cloud pools exhausted (402)"
        },
        runnerToken
      )
    );

    // Periodic wake with empty recovered_pool_ids and no force MUST NOT wake resume_at=NULL
    const wakeEmpty = await wakeWaitingQuotaPost(
      makeRequest(
        "POST",
        "/api/runner/providers/wake-waiting-quota",
        {
          project_slugs: [claimed.project.slug],
          recovered_pool_ids: []
        },
        runnerToken
      )
    );
    expect(wakeEmpty.status).toBe(200);
    const wakeEmptyJson = (await wakeEmpty.json()) as { woken_run_ids: string[] };
    expect(wakeEmptyJson.woken_run_ids).not.toContain(claimed.run.id);

    const [stillWaiting] = await db.select().from(runs).where(eq(runs.id, claimed.run.id));
    expect(stillWaiting?.status).toBe("WAITING_QUOTA");

    // Explicit force=true DOES wake it
    const wakeForce = await wakeWaitingQuotaPost(
      makeRequest(
        "POST",
        "/api/runner/providers/wake-waiting-quota",
        {
          project_slugs: [claimed.project.slug],
          force: true
        },
        runnerToken
      )
    );
    expect(wakeForce.status).toBe(200);
    const wakeForceJson = (await wakeForce.json()) as { woken_run_ids: string[] };
    expect(wakeForceJson.woken_run_ids).toContain(claimed.run.id);
  });

  it("5. Defect 6: WAITING_QUOTA reserves normalized scope_files_json against conflicting REVISION_QUEUED claims", async () => {
    const slug = `wq-scope-rev-${Date.now()}-${Math.random().toString(16).slice(2, 6)}`;
    const regRes = await registerProjectPost(
      makeRequest("POST", "/api/cli/projects/register", { slug, name: `Proj ${slug}` }, CLI_TOKEN)
    );
    expect(regRes.status).toBe(200);
    const regJson = (await regRes.json()) as { project: { id: string; slug: string } };
    createdProjectIds.push(regJson.project.id);

    await importPackagesPost(
      makeRequest(
        "POST",
        "/api/cli/packages/import",
        {
          project_slug: slug,
          packages: [
            { key: "PKG-WQ", title: "Waiting quota pkg", plan_path: "plans/wq.md", priority_score: 100 },
            { key: "PKG-REV", title: "Revision pkg", plan_path: "plans/rev.md", priority_score: 90 }
          ]
        },
        CLI_TOKEN
      )
    );

    const pkgRows = await db
      .select()
      .from(packages)
      .where(eq(packages.projectId, regJson.project.id));
    const pkgWq = pkgRows.find((p) => p.key === "PKG-WQ")!;
    const pkgRev = pkgRows.find((p) => p.key === "PKG-REV")!;

    // Seed PKG-WQ in WAITING_QUOTA with scope "./src//shared.ts"
    await db.insert(runs).values({
      packageId: pkgWq.id,
      projectId: regJson.project.id,
      status: "WAITING_QUOTA",
      quotaOriginStatus: "EXECUTING",
      scopeFilesJson: ["./src//shared.ts"]
    });
    await db.update(packages).set({ status: "WAITING_QUOTA" }).where(eq(packages.id, pkgWq.id));

    // Seed PKG-REV in REVISION_QUEUED with overlapping normalized scope "src/shared.ts"
    const [revRun] = await db
      .insert(runs)
      .values({
        packageId: pkgRev.id,
        projectId: regJson.project.id,
        status: "REVISION_QUEUED",
        scopeFilesJson: ["src/shared.ts"]
      })
      .returning();
    await db.update(packages).set({ status: "REVISION_QUEUED" }).where(eq(packages.id, pkgRev.id));

    // Claim MUST skip the conflicting REVISION_QUEUED run!
    const claimRes = await claimPost(
      makeRequest("POST", "/api/runner/claim", { project_slugs: [slug], lease_ttl_sec: 120 }, runnerToken)
    );
    expect(claimRes.status).toBe(200);
    const claimJson = (await claimRes.json()) as { claimed: boolean; run?: { id: string } };
    expect(claimJson.claimed).toBe(false);
    expect(revRun).toBeDefined();
  });

  it("6. Round 2 Defect 1: WAITING_QUOTA + trunkMoved with revision_no > 0 wakes into EXECUTING preserving head_commit_sha and work (NOT AUDITING)", async () => {
    const claimed = await seedClaimedRun("wq-rev-drift");

    // Seed revision_no = 1 and head_commit_sha + executor_families_json + WAITING_QUOTA
    await db
      .update(runs)
      .set({
        status: "WAITING_QUOTA",
        quotaOriginStatus: "EXECUTING",
        revisionNo: 1,
        runnerId: null,
        leaseExpiresAt: null,
        baseTrunkSha: "1111111111111111111111111111111111111111",
        headCommitSha: "2222222222222222222222222222222222222222",
        executorFamiliesJson: ["google"],
        scopeFilesJson: ["src/rev.ts"],
        resumeAt: new Date(Date.now() - 1000)
      })
      .where(eq(runs.id, claimed.run.id));
    await db
      .update(packages)
      .set({ status: "WAITING_QUOTA" })
      .where(eq(packages.id, claimed.package.id));

    const wakeRes = await wakeWaitingQuotaPost(
      makeRequest(
        "POST",
        "/api/runner/providers/wake-waiting-quota",
        {
          project_slugs: [claimed.project.slug],
          force: true,
          base_ref_sha_by_project: {
            [claimed.project.slug]: "3333333333333333333333333333333333333333"
          }
        },
        runnerToken
      )
    );
    expect(wakeRes.status).toBe(200);
    const wakeJson = (await wakeRes.json()) as {
      woken_run_ids: string[];
      re_audit_run_ids: string[];
    };
    expect(wakeJson.re_audit_run_ids).not.toContain(claimed.run.id);

    const [row] = await db.select().from(runs).where(eq(runs.id, claimed.run.id));
    expect(row?.status).toBe("EXECUTING");
    expect(row?.headCommitSha).toBe("2222222222222222222222222222222222222222");
    expect(row?.executorFamiliesJson).toEqual(["google"]);
    expect(row?.scopeFilesJson).toEqual(["src/rev.ts"]);
  });

  it("7. Round 2 Defect 4: FAILED -> retry -> QUEUED resets all Phase 1A columns (executor_families_json, scope_files_json, active_pool_id, active_model, tier, local_eligible, quota_origin_status, resume_at)", async () => {
    const claimed = await seedClaimedRun("failed-retry-clean");

    await db
      .update(runs)
      .set({
        status: "FAILED",
        runnerId: null,
        leaseExpiresAt: null,
        executorFamiliesJson: ["google", "anthropic"],
        scopeFilesJson: ["src/stale.ts"],
        activePoolId: "agy-gemini",
        activeModel: "gemini-4-neon-high",
        tier: "complex",
        localEligible: true,
        quotaOriginStatus: "EXECUTING",
        resumeAt: new Date(Date.now() + 60_000)
      })
      .where(eq(runs.id, claimed.run.id));
    await db
      .update(packages)
      .set({ status: "FAILED" })
      .where(eq(packages.id, claimed.package.id));

    const retryRes = await decideRunPost(
      makeRequest(
        "POST",
        "/api/cli/runs/decide",
        {
          run_id: claimed.run.id,
          action: "retry",
          idempotency_key: `retry-failed-1a-${claimed.run.id}`,
          source: "cli"
        },
        CLI_TOKEN
      )
    );
    expect(retryRes.status).toBe(200);

    const [row] = await db.select().from(runs).where(eq(runs.id, claimed.run.id));
    expect(row?.status).toBe("QUEUED");
    expect(row?.executorFamiliesJson).toEqual([]);
    expect(row?.scopeFilesJson).toBeNull();
    expect(row?.activePoolId).toBeNull();
    expect(row?.activeModel).toBeNull();
    expect(row?.tier).toBe("standard");
    expect(row?.localEligible).toBe(false);
    expect(row?.quotaOriginStatus).toBeNull();
    expect(row?.resumeAt).toBeNull();
  });

  it("8. routing_snapshot prevents false wake storms when only incompatible/Zarubin-reserved pools are healthy, and auto-wakes on weekly quota recovery", async () => {
    const claimed = await seedClaimedRun("wq-weekly-smart-wake");

    // Advance run into EXECUTING (complex, executor_families=["openai","anthropic"], Phase 1 committed)
    await transitionPost(
      makeRequest(
        "POST",
        "/api/runner/transition",
        {
          run_id: claimed.run.id,
          to_status: "EXECUTING",
          base_trunk_sha: "1111111111111111111111111111111111111111",
          head_commit_sha: "2222222222222222222222222222222222222222",
          scope_files_json: ["src/ai-timeout.ts"],
          executor_families_json: ["openai", "anthropic"],
          tier: "complex",
          local_eligible: false,
          checkpoint: {
            step_key: "phase:1",
            commit_sha: "2222222222222222222222222222222222222222",
            payload_json: { title: "Phase 1" }
          }
        },
        runnerToken
      )
    );

    // Put run into WAITING_QUOTA waiting on implement/complex with resume_at far in the future (or after runner restart)
    await transitionPost(
      makeRequest(
        "POST",
        "/api/runner/transition",
        {
          run_id: claimed.run.id,
          to_status: "WAITING_QUOTA",
          head_commit_sha: "2222222222222222222222222222222222222222",
          resume_at: new Date(Date.now() + 3 * 86_400_000).toISOString(),
          executor_families_json: ["openai", "anthropic"],
          tier: "complex",
          local_eligible: false,
          reason: "All 2 eligible pool(s) for implement/complex are in cooldown or exhausted"
        },
        runnerToken
      )
    );

    // Case A: local-qwen recovers, and agy-gemini (google) is healthy, while agy-claude & codex-reserve are still on weekly cooldown.
    // Because non_disabled_cloud_review_families = ["google", "anthropic"], google MUST stay reserved as independent reviewer,
    // and local-qwen is local_fallback (ineligible for complex). Even with trunk drift, run MUST NOT false-wake or lose head_commit_sha!
    const falseWakeRes = await wakeWaitingQuotaPost(
      makeRequest(
        "POST",
        "/api/runner/providers/wake-waiting-quota",
        {
          project_slugs: [claimed.project.slug],
          recovered_pool_ids: ["local-qwen"],
          base_ref_sha_by_project: {
            [claimed.project.slug]: "1111111111111111111111111111111111111111"
          },
          routing_snapshot: {
            min_independent_review_families: 1,
            non_disabled_cloud_review_families: ["google", "anthropic"],
            non_disabled_cloud_premerge_families: ["google", "anthropic"],
            healthy_pools: [
              {
                id: "local-qwen",
                family: "qwen",
                roles: ["implement"],
                local_fallback: true
              },
              {
                id: "agy-gemini",
                family: "google",
                roles: ["implement", "audit", "review", "premerge"],
                local_fallback: false
              }
            ]
          }
        },
        runnerToken
      )
    );
    expect(falseWakeRes.status).toBe(200);
    const falseWakeJson = (await falseWakeRes.json()) as { woken_run_ids: string[] };
    expect(falseWakeJson.woken_run_ids).not.toContain(claimed.run.id);

    const [stillSleeping] = await db.select().from(runs).where(eq(runs.id, claimed.run.id));
    expect(stillSleeping?.status).toBe("WAITING_QUOTA");
    expect(stillSleeping?.headCommitSha).toBe("2222222222222222222222222222222222222222");

    // Case B: Weekly limit on agy-claude (anthropic) resets (even across a runner restart where recovered_pool_ids is empty!)
    // -> anthropic is in healthy_pools -> run wakes immediately back to EXECUTING!
    const realWakeRes = await wakeWaitingQuotaPost(
      makeRequest(
        "POST",
        "/api/runner/providers/wake-waiting-quota",
        {
          project_slugs: [claimed.project.slug],
          recovered_pool_ids: [],
          base_ref_sha_by_project: {
            [claimed.project.slug]: "1111111111111111111111111111111111111111"
          },
          routing_snapshot: {
            min_independent_review_families: 1,
            non_disabled_cloud_review_families: ["google", "anthropic"],
            non_disabled_cloud_premerge_families: ["google", "anthropic"],
            healthy_pools: [
              {
                id: "local-qwen",
                family: "qwen",
                roles: ["implement"],
                local_fallback: true
              },
              {
                id: "agy-gemini",
                family: "google",
                roles: ["implement", "audit", "review", "premerge"],
                local_fallback: false
              },
              {
                id: "agy-claude",
                family: "anthropic",
                roles: ["implement", "audit", "review", "premerge"],
                local_fallback: false
              }
            ]
          }
        },
        runnerToken
      )
    );
    expect(realWakeRes.status).toBe(200);
    const realWakeJson = (await realWakeRes.json()) as { woken_run_ids: string[] };
    expect(realWakeJson.woken_run_ids).toContain(claimed.run.id);

    const [wokenRow] = await db.select().from(runs).where(eq(runs.id, claimed.run.id));
    expect(wokenRow?.status).toBe("EXECUTING");
    expect(wokenRow?.headCommitSha).toBe("2222222222222222222222222222222222222222");
  });

  it("9. opt-in local_fallback review/premerge family wakes complex [openai, anthropic] and review-waiting runs when google+qwen are healthy while still refusing self-family review", async () => {
    const claimed = await seedClaimedRun("wq-local-verifier-wake");

    await importPackagesPost(
      makeRequest(
        "POST",
        "/api/cli/packages/import",
        {
          project_slug: claimed.project.slug,
          packages: [
            {
              key: "PKG-Q2",
              title: "Review Waiting Package",
              plan_path: "plans/q2.md",
              priority_score: 90
            },
            {
              key: "PKG-Q3",
              title: "Qwen Self Review Guard Package",
              plan_path: "plans/q3.md",
              priority_score: 80
            }
          ]
        },
        CLI_TOKEN
      )
    );

    // PKG-Q1: complex run with executor_families=["openai","anthropic"] waiting on implement/complex
    await transitionPost(
      makeRequest(
        "POST",
        "/api/runner/transition",
        {
          run_id: claimed.run.id,
          to_status: "EXECUTING",
          base_trunk_sha: "1111111111111111111111111111111111111111",
          head_commit_sha: "2222222222222222222222222222222222222222",
          scope_files_json: ["src/q1.ts"],
          executor_families_json: ["openai", "anthropic"],
          tier: "complex",
          local_eligible: false
        },
        runnerToken
      )
    );
    await transitionPost(
      makeRequest(
        "POST",
        "/api/runner/transition",
        {
          run_id: claimed.run.id,
          to_status: "WAITING_QUOTA",
          head_commit_sha: "2222222222222222222222222222222222222222",
          resume_at: new Date(Date.now() + 4 * 3600_000).toISOString(),
          executor_families_json: ["openai", "anthropic"],
          tier: "complex",
          local_eligible: false,
          reason: "All 2 eligible pool(s) for implement/complex are in cooldown or exhausted"
        },
        runnerToken
      )
    );

    // PKG-Q2: waiting on review after [google, openai, anthropic] touched code
    const claim2Res = await claimPost(
      makeRequest(
        "POST",
        "/api/runner/claim",
        { project_slugs: [claimed.project.slug], lease_ttl_sec: 120 },
        runnerToken
      )
    );
    const claim2 = (await claim2Res.json()) as { claimed: boolean; run: { id: string } };
    expect(claim2.claimed).toBe(true);
    await transitionPost(
      makeRequest(
        "POST",
        "/api/runner/transition",
        {
          run_id: claim2.run.id,
          to_status: "EXECUTING",
          base_trunk_sha: "1111111111111111111111111111111111111111",
          head_commit_sha: "3333333333333333333333333333333333333333",
          scope_files_json: ["src/q2.ts"],
          executor_families_json: ["google", "openai", "anthropic"],
          tier: "complex",
          local_eligible: false
        },
        runnerToken
      )
    );
    await transitionPost(
      makeRequest(
        "POST",
        "/api/runner/transition",
        {
          run_id: claim2.run.id,
          to_status: "WAITING_QUOTA",
          head_commit_sha: "3333333333333333333333333333333333333333",
          executor_families_json: ["google", "openai", "anthropic"],
          tier: "complex",
          local_eligible: false,
          reason: "All structurally independent cloud review pools are currently in cooldown or exhausted"
        },
        runnerToken
      )
    );

    // PKG-Q3: touched by ["qwen", "google"], waiting on review -> MUST stay asleep when only qwen+google are healthy!
    const claim3Res = await claimPost(
      makeRequest(
        "POST",
        "/api/runner/claim",
        { project_slugs: [claimed.project.slug], lease_ttl_sec: 120 },
        runnerToken
      )
    );
    const claim3 = (await claim3Res.json()) as { claimed: boolean; run: { id: string } };
    expect(claim3.claimed).toBe(true);
    const t3ExecRes = await transitionPost(
      makeRequest(
        "POST",
        "/api/runner/transition",
        {
          run_id: claim3.run.id,
          to_status: "EXECUTING",
          base_trunk_sha: "1111111111111111111111111111111111111111",
          head_commit_sha: "4444444444444444444444444444444444444444",
          scope_files_json: ["src/q3.ts"],
          executor_families_json: ["qwen", "google"],
          tier: "standard",
          local_eligible: true
        },
        runnerToken
      )
    );
    expect(t3ExecRes.status).toBe(200);
    const t3WqRes = await transitionPost(
      makeRequest(
        "POST",
        "/api/runner/transition",
        {
          run_id: claim3.run.id,
          to_status: "WAITING_QUOTA",
          head_commit_sha: "4444444444444444444444444444444444444444",
          executor_families_json: ["qwen", "google"],
          tier: "standard",
          local_eligible: true,
          reason: "All structurally independent cloud review pools are currently in cooldown or exhausted"
        },
        runnerToken
      )
    );
    expect(t3WqRes.status).toBe(200);

    const wakeRes = await wakeWaitingQuotaPost(
      makeRequest(
        "POST",
        "/api/runner/providers/wake-waiting-quota",
        {
          project_slugs: [claimed.project.slug],
          recovered_pool_ids: [],
          base_ref_sha_by_project: {
            [claimed.project.slug]: "1111111111111111111111111111111111111111"
          },
          routing_snapshot: {
            min_independent_review_families: 1,
            non_disabled_cloud_review_families: ["google", "openai", "anthropic", "qwen"],
            non_disabled_cloud_premerge_families: ["google", "openai", "anthropic", "qwen"],
            healthy_pools: [
              {
                id: "local-qwen",
                family: "qwen",
                roles: ["implement", "audit", "review", "premerge"],
                local_fallback: true
              },
              {
                id: "agy-gemini",
                family: "google",
                roles: ["implement", "audit", "review", "premerge"],
                local_fallback: false
              }
            ]
          }
        },
        runnerToken
      )
    );
    expect(wakeRes.status).toBe(200);
    const wakeJson = (await wakeRes.json()) as { woken_run_ids: string[] };
    expect(wakeJson.woken_run_ids).toContain(claimed.run.id);
    expect(wakeJson.woken_run_ids).toContain(claim2.run.id);
    expect(wakeJson.woken_run_ids).not.toContain(claim3.run.id);
  });
});
