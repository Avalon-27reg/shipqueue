import crypto from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { eq, sql } from "drizzle-orm";
import {
  adminSessions,
  createDbClient,
  getTestDatabaseUrl,
  packages,
  projects,
  runners,
  runs,
  stepCheckpoints,
  systemIncidents,
  systemState
} from "@shipqueue/db";
import { POST as adminLoginPost } from "../app/api/admin/auth/login/route";
import { GET as adminOverviewGet } from "../app/api/admin/overview/route";
import { POST as decideRunPost } from "../app/api/cli/runs/decide/route";
import { POST as importPackagesPost } from "../app/api/cli/packages/import/route";
import { POST as registerProjectPost } from "../app/api/cli/projects/register/route";
import { POST as claimPost } from "../app/api/runner/claim/route";
import { POST as eventsPost } from "../app/api/runner/events/route";
import { POST as enqueueFixPost } from "../app/api/runner/incidents/enqueue-fix/route";
import { GET as pendingCardsGet } from "../app/api/runner/pending-cards/route";
import { GET as runnerStatusGet } from "../app/api/runner/status/route";
import { POST as transitionPost } from "../app/api/runner/transition/route";
import { collectOwnerActionItems } from "../app/admin/admin-format";
import {
  extractClientIp,
  hashAdminPassword,
  resetAdminLoginRateLimiter
} from "../lib/admin-auth";
import type { AdminProjectOverviewDto } from "../lib/admin-service";
import {
  getEffectiveDrainingState,
  getPendingSelfUpdateState,
  SYSTEM_STATE_DRAINING_KEY,
  SYSTEM_STATE_PENDING_SELF_UPDATE_KEY
} from "../lib/self-improve-service";

const TEST_DATABASE_URL = getTestDatabaseUrl();
const CLI_TOKEN = `fh-cli-${crypto.randomBytes(8).toString("hex")}`;
const ADMIN_PASSWORD = `fh-pass-${crypto.randomBytes(6).toString("hex")}`;

const GREEN_VERDICT = {
  regression: { status: "pass" as const, evidence: "all tests passed" },
  side_effects: { status: "pass" as const, evidence: "contracts intact" },
  think_ahead: { status: "pass" as const, evidence: "edge cases checked" },
  compatibility: { status: "pass" as const, evidence: "backward compatible" },
  floor_guard: { status: "pass" as const, exit_code: 0, notes: [] }
};

function sha256(val: string): string {
  return crypto.createHash("sha256").update(val).digest("hex");
}

function makeRequest(
  method: string,
  urlPath: string,
  options?: {
    body?: unknown;
    token?: string;
    cookie?: string;
    headers?: Record<string, string>;
  }
): Request {
  const headers: Record<string, string> = { ...(options?.headers ?? {}) };
  if (options?.body !== undefined) headers["content-type"] = "application/json";
  if (options?.token) headers.authorization = `Bearer ${options.token}`;
  if (options?.cookie) headers.cookie = options.cookie;
  return new Request(`http://127.0.0.1:3200${urlPath}`, {
    method,
    headers,
    body: options?.body !== undefined ? JSON.stringify(options.body) : undefined
  });
}

describe("Final Hardening Web Control Plane (S4, S5, B1-B3, B6, B7)", () => {
  const { db, pool } = createDbClient(TEST_DATABASE_URL);
  const createdProjectIds: string[] = [];
  const createdRunnerIds: string[] = [];
  const createdIncidentIds: string[] = [];
  const runnerToken = `fh-runner-${crypto.randomBytes(12).toString("hex")}`;
  let runnerId = "";

  const prevDbUrl = process.env.DATABASE_URL;
  const prevCliToken = process.env.SHIPQUEUE_CLI_TOKEN;
  const prevAdminHash = process.env.SHIPQUEUE_ADMIN_PASSWORD_HASH;
  const prevCookieSecure = process.env.SHIPQUEUE_COOKIE_SECURE;

  beforeAll(async () => {
    process.env.DATABASE_URL = TEST_DATABASE_URL;
    process.env.SHIPQUEUE_CLI_TOKEN = CLI_TOKEN;
    process.env.SHIPQUEUE_ADMIN_PASSWORD_HASH = hashAdminPassword(ADMIN_PASSWORD);
    process.env.SHIPQUEUE_COOKIE_SECURE = "false";
    await db.execute(sql`SELECT 1`);

    const [r] = await db
      .insert(runners)
      .values({
        name: `fh-web-runner-${Date.now()}`,
        tokenHash: sha256(runnerToken)
      })
      .returning();
    if (!r) throw new Error("Failed to seed runner");
    runnerId = r.id;
    createdRunnerIds.push(r.id);
  });

  beforeEach(async () => {
    resetAdminLoginRateLimiter();
    for (const pid of createdProjectIds) {
      await db
        .update(runs)
        .set({ status: "CANCELLED", runnerId: null, leaseExpiresAt: null })
        .where(eq(runs.projectId, pid));
    }
  });

  afterAll(async () => {
    for (const incId of createdIncidentIds) {
      await db.delete(systemIncidents).where(eq(systemIncidents.id, incId));
    }
    await db.delete(systemState).where(eq(systemState.key, SYSTEM_STATE_PENDING_SELF_UPDATE_KEY));
    await db.delete(systemState).where(eq(systemState.key, SYSTEM_STATE_DRAINING_KEY));
    for (const id of createdProjectIds) {
      await db.delete(projects).where(eq(projects.id, id));
    }
    for (const id of createdRunnerIds) {
      await db.delete(runners).where(eq(runners.id, id));
    }
    await db.delete(adminSessions);

    if (prevDbUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = prevDbUrl;
    if (prevCliToken === undefined) delete process.env.SHIPQUEUE_CLI_TOKEN;
    else process.env.SHIPQUEUE_CLI_TOKEN = prevCliToken;
    if (prevAdminHash === undefined) delete process.env.SHIPQUEUE_ADMIN_PASSWORD_HASH;
    else process.env.SHIPQUEUE_ADMIN_PASSWORD_HASH = prevAdminHash;
    if (prevCookieSecure === undefined) delete process.env.SHIPQUEUE_COOKIE_SECURE;
    else process.env.SHIPQUEUE_COOKIE_SECURE = prevCookieSecure;
    await pool.end();
  });

  async function seedProjectAndClaimedRun(slugPrefix: string) {
    const slug = `${slugPrefix}-${Date.now()}-${Math.random().toString(16).slice(2, 6)}`;
    const reg = await registerProjectPost(
      makeRequest("POST", "/api/cli/projects/register", {
        body: { slug, name: `Proj ${slug}` },
        token: CLI_TOKEN
      })
    );
    const regJson = (await reg.json()) as { project: { id: string; slug: string } };
    createdProjectIds.push(regJson.project.id);

    const imp = await importPackagesPost(
      makeRequest("POST", "/api/cli/packages/import", {
        body: {
          project_slug: slug,
          packages: [{ key: "PKG-1", title: "Test pkg", plan_path: "plans/p1.md" }]
        },
        token: CLI_TOKEN
      })
    );
    const impJson = (await imp.json()) as { packages: Array<{ id: string }> };

    const cl = await claimPost(
      makeRequest("POST", "/api/runner/claim", {
        body: { project_slugs: [slug], max_concurrent_runs: 8 },
        token: runnerToken
      })
    );
    const clJson = (await cl.json()) as { run: { id: string } };
    return {
      project: regJson.project,
      packageId: impJson.packages[0]!.id,
      runId: clJson.run.id
    };
  }

  it("S4 (web): GET /api/admin/overview strips screenshots_desktop and screenshots_mobile from step_checkpoints payload_json", async () => {
    const seeded = await seedProjectAndClaimedRun("fh-s4-overview");
    await db.insert(stepCheckpoints).values({
      runId: seeded.runId,
      stepKey: "staging",
      commitSha: "a".repeat(40),
      payloadJson: {
        stage_url: "https://stage.example.test",
        stage_verified_sha: "a".repeat(40),
        screenshots_desktop: "/tmp/local-host-desktop.png",
        screenshots_mobile: "/tmp/local-host-mobile.png"
      }
    });

    const loginRes = await adminLoginPost(
      makeRequest("POST", "/api/admin/auth/login", {
        body: { password: ADMIN_PASSWORD },
        headers: { "x-forwarded-for": "198.51.100.12" }
      })
    );
    const setCookie = loginRes.headers.get("set-cookie") ?? "";
    const cookie = /shipqueue_admin_session=[^;]+/.exec(setCookie)?.[0] ?? "";

    const ovRes = await adminOverviewGet(
      makeRequest("GET", "/api/admin/overview", { cookie })
    );
    expect(ovRes.status).toBe(200);
    const ovText = await ovRes.text();
    expect(ovText).not.toContain("local-host-desktop.png");
    expect(ovText).not.toContain("local-host-mobile.png");
    expect(ovText).not.toContain("screenshots_desktop");
    expect(ovText).not.toContain("screenshots_mobile");
  });

  it("S5: POST /api/admin/auth/login rejects password > 1024 chars with 400 and extractClientIp prioritizes X-Forwarded-For over spoofable X-Real-IP", async () => {
    const overlongPassword = "x".repeat(1025);
    const res = await adminLoginPost(
      makeRequest("POST", "/api/admin/auth/login", {
        body: { password: overlongPassword },
        headers: { "x-forwarded-for": "198.51.100.55" }
      })
    );
    expect(res.status).toBe(400);

    // Without SHIPQUEUE_CLIENT_IP_HEADER: rightmost X-Forwarded-For wins over spoofed X-Real-IP
    const prevCustomHeader = process.env.SHIPQUEUE_CLIENT_IP_HEADER;
    try {
      delete process.env.SHIPQUEUE_CLIENT_IP_HEADER;
      const reqWithBoth = new Request("http://127.0.0.1:3200/api/admin/auth/login", {
        method: "POST",
        headers: {
          "x-real-ip": "198.51.100.250",
          "x-forwarded-for": "198.51.100.251, 203.0.113.42"
        }
      });
      expect(extractClientIp(reqWithBoth)).toBe("203.0.113.42");

      // Fallback to X-Real-IP when X-Forwarded-For is absent
      const reqOnlyRealIp = new Request("http://127.0.0.1:3200/api/admin/auth/login", {
        method: "POST",
        headers: { "x-real-ip": "203.0.113.88" }
      });
      expect(extractClientIp(reqOnlyRealIp)).toBe("203.0.113.88");

      // Explicit SHIPQUEUE_CLIENT_IP_HEADER=x-real-ip uses X-Real-IP
      process.env.SHIPQUEUE_CLIENT_IP_HEADER = "x-real-ip";
      expect(extractClientIp(reqWithBoth)).toBe("198.51.100.250");
    } finally {
      if (prevCustomHeader === undefined) delete process.env.SHIPQUEUE_CLIENT_IP_HEADER;
      else process.env.SHIPQUEUE_CLIENT_IP_HEADER = prevCustomHeader;
    }
  });

  it("B1 (web): POST /api/runner/events permits stage.auto_ship.triggered on unassigned SHIPPING run", async () => {
    const seeded = await seedProjectAndClaimedRun("fh-b1-events");
    await db
      .update(runs)
      .set({
        status: "SHIPPING",
        runnerId: null,
        leaseExpiresAt: null
      })
      .where(eq(runs.id, seeded.runId));

    const allowedRes = await eventsPost(
      makeRequest("POST", "/api/runner/events", {
        token: runnerToken,
        body: {
          run_id: seeded.runId,
          project_id: seeded.project.id,
          event_type: "stage.auto_ship.triggered",
          level: "info",
          message: "Auto-ship triggered"
        }
      })
    );
    expect(allowedRes.status).toBe(201);

    // Other event types on unassigned SHIPPING run MUST still fail with 409 LEASE_LOST
    const deniedRes = await eventsPost(
      makeRequest("POST", "/api/runner/events", {
        token: runnerToken,
        body: {
          run_id: seeded.runId,
          project_id: seeded.project.id,
          event_type: "arbitrary.other.event",
          level: "info",
          message: "Should be denied"
        }
      })
    );
    expect(deniedRes.status).toBe(409);
  });

  it("B2 (web): decideRun retry/resume from CONFLICT_BLOCKED with headCommitSha=null and revisionNo=0 clears audit state and transitions to AUDITING", async () => {
    const seeded = await seedProjectAndClaimedRun("fh-b2-decide");
    await db.insert(stepCheckpoints).values({
      runId: seeded.runId,
      stepKey: "audit",
      commitSha: "1".repeat(40),
      payloadJson: { audit_trunk_sha: "1".repeat(40), scope_files: ["src/a.ts"] }
    });
    await db
      .update(runs)
      .set({
        status: "CONFLICT_BLOCKED",
        runnerId: null,
        leaseExpiresAt: null,
        headCommitSha: null,
        revisionNo: 0,
        baseTrunkSha: "1".repeat(40),
        planSha256: "2".repeat(64),
        scopeFilesJson: ["src/a.ts"]
      })
      .where(eq(runs.id, seeded.runId));

    const retryRes = await decideRunPost(
      makeRequest("POST", "/api/cli/runs/decide", {
        token: CLI_TOKEN,
        body: {
          run_id: seeded.runId,
          action: "retry",
          idempotency_key: `b2-retry-${seeded.runId}`
        }
      })
    );
    expect(retryRes.status).toBe(200);
    const retryJson = (await retryRes.json()) as {
      run: {
        status: string;
        base_trunk_sha: string | null;
        plan_sha256: string | null;
        scope_files_json: string[] | null;
      };
    };
    expect(retryJson.run.status).toBe("AUDITING");
    expect(retryJson.run.base_trunk_sha).toBeNull();
    expect(retryJson.run.plan_sha256).toBeNull();
    expect(retryJson.run.scope_files_json).toBeNull();

    const remainingAuditCp = await db
      .select()
      .from(stepCheckpoints)
      .where(eq(stepCheckpoints.runId, seeded.runId));
    expect(remainingAuditCp.filter((c) => c.stepKey === "audit")).toHaveLength(0);

    // Explicit target_status: "AUDITING" from CONFLICT_BLOCKED MUST be rejected (400) when headCommitSha !== null OR revisionNo > 0
    await db
      .update(runs)
      .set({
        status: "CONFLICT_BLOCKED",
        runnerId: null,
        leaseExpiresAt: null,
        headCommitSha: "3".repeat(40),
        revisionNo: 0
      })
      .where(eq(runs.id, seeded.runId));

    const badWithCommits = await decideRunPost(
      makeRequest("POST", "/api/cli/runs/decide", {
        token: CLI_TOKEN,
        body: {
          run_id: seeded.runId,
          action: "retry",
          target_status: "AUDITING",
          idempotency_key: `b2-bad-commits-${seeded.runId}`
        }
      })
    );
    expect(badWithCommits.status).toBe(400);
    expect(((await badWithCommits.json()) as { code: string }).code).toBe("INVALID_TRANSITION");

    await db
      .update(runs)
      .set({
        status: "CONFLICT_BLOCKED",
        headCommitSha: null,
        revisionNo: 1
      })
      .where(eq(runs.id, seeded.runId));

    const badWithRevision = await decideRunPost(
      makeRequest("POST", "/api/cli/runs/decide", {
        token: CLI_TOKEN,
        body: {
          run_id: seeded.runId,
          action: "resume",
          target_status: "AUDITING",
          idempotency_key: `b2-bad-rev-${seeded.runId}`
        }
      })
    );
    expect(badWithRevision.status).toBe(400);
    expect(((await badWithRevision.json()) as { code: string }).code).toBe("INVALID_TRANSITION");
  });

  it("B3: GET /api/runner/status ignores unassigned runner_id=null runs in active_other_runs_count while counting leased READY_FOR_STAGING runs", async () => {
    const seededUnassigned = await seedProjectAndClaimedRun("fh-b3-unassigned");
    const seededLeasedRfs = await seedProjectAndClaimedRun("fh-b3-leased-rfs");

    // Unassigned SHIPPING run (e.g. owner clicked ship while draining=true -> runner_id IS NULL)
    await db
      .update(runs)
      .set({
        status: "SHIPPING",
        runnerId: null,
        leaseExpiresAt: null
      })
      .where(eq(runs.id, seededUnassigned.runId));

    // Assigned READY_FOR_STAGING run with active lease
    await db
      .update(runs)
      .set({
        status: "READY_FOR_STAGING",
        runnerId,
        leaseExpiresAt: new Date(Date.now() + 90_000),
        premergeVerdictJson: GREEN_VERDICT
      })
      .where(eq(runs.id, seededLeasedRfs.runId));

    const st1 = await runnerStatusGet(
      makeRequest("GET", "/api/runner/status", { token: runnerToken })
    );
    expect(st1.status).toBe(200);
    const st1Json = (await st1.json()) as { active_other_runs_count: number };
    expect(st1Json.active_other_runs_count).toBe(1);

    // Release lease on READY_FOR_STAGING -> active_other_runs_count drops to 0 despite unassigned SHIPPING run!
    await db
      .update(runs)
      .set({ runnerId: null, leaseExpiresAt: null })
      .where(eq(runs.id, seededLeasedRfs.runId));

    const st2 = await runnerStatusGet(
      makeRequest("GET", "/api/runner/status", { token: runnerToken })
    );
    const st2Json = (await st2.json()) as { active_other_runs_count: number };
    expect(st2Json.active_other_runs_count).toBe(0);

    // Cleanup statuses so other tests see 0 active runs
    await db
      .update(runs)
      .set({ status: "CANCELLED", runnerId: null, leaseExpiresAt: null })
      .where(eq(runs.id, seededUnassigned.runId));
    await db
      .update(runs)
      .set({ status: "CANCELLED", runnerId: null, leaseExpiresAt: null })
      .where(eq(runs.id, seededLeasedRfs.runId));
  });

  it("B6 (web): pending-cards includes WAITING_QUOTA and collectOwnerActionItems surfaces only WAITING_QUOTA with resume_at === null", async () => {
    const seeded = await seedProjectAndClaimedRun("fh-b6-wq");
    await db
      .update(runs)
      .set({
        status: "WAITING_QUOTA",
        runnerId: null,
        leaseExpiresAt: null,
        resumeAt: null
      })
      .where(eq(runs.id, seeded.runId));
    await db
      .update(packages)
      .set({ status: "WAITING_QUOTA" })
      .where(eq(packages.id, seeded.packageId));

    const pcRes = await pendingCardsGet(
      makeRequest("GET", `/api/runner/pending-cards?project_slugs=${seeded.project.slug}`, {
        token: runnerToken
      })
    );
    expect(pcRes.status).toBe(200);
    const pcJson = (await pcRes.json()) as { cards: Array<{ run: { id: string; status: string } }> };
    expect(pcJson.cards.some((c) => c.run.id === seeded.runId && c.run.status === "WAITING_QUOTA")).toBe(
      true
    );

    const nowIso = new Date().toISOString();
    const makeOverviewProj = (resumeAt: string | null): AdminProjectOverviewDto => ({
      id: seeded.project.id,
      slug: seeded.project.slug,
      name: "WQ Proj",
      stage_url_template: null,
      active_staging_run_id: null,
      last_event_seq: 0,
      created_at: nowIso,
      open_gates: [],
      packages: [
        {
          id: seeded.packageId,
          project_id: seeded.project.id,
          key: "PKG-WQ",
          title: "Quota pkg",
          plan_path: "plans/p.md",
          audit_path: null,
          status: "WAITING_QUOTA",
          priority_score: 10,
          destructive_gate: false,
          created_at: nowIso,
          updated_at: nowIso,
          external_gates: [],
          latest_run: {
            id: seeded.runId,
            package_id: seeded.packageId,
            project_id: seeded.project.id,
            status: "WAITING_QUOTA",
            attempt_no: 1,
            revision_no: 0,
            runner_id: null,
            lease_expires_at: null,
            base_trunk_sha: null,
            head_commit_sha: null,
            stage_verified_sha: null,
            plan_sha256: null,
            stage_url: null,
            rollback_target_sha: null,
            min_compatible_rollback_sha: null,
            has_contract_migration: false,
            premerge_verdict_json: null,
            resume_at: resumeAt,
            created_at: nowIso,
            updated_at: nowIso,
            phases: [],
            artifacts: [],
            checkpoints: []
          }
        }
      ]
    });

    expect(collectOwnerActionItems([makeOverviewProj(null)])).toHaveLength(1);
    expect(
      collectOwnerActionItems([makeOverviewProj(new Date(Date.now() + 60_000).toISOString())])
    ).toHaveLength(0);
  });

  it("B7 (web): PREMERGE -> READY_FOR_STAGING preserves active leaseExpiresAt, release_lease releases it, and mark_shipped marks incident applied + clears pending_self_update/draining", async () => {
    const seeded = await seedProjectAndClaimedRun("fh-b7-lease");
    for (const st of ["EXECUTING", "VERIFYING", "PREMERGE"] as const) {
      const tr = await transitionPost(
        makeRequest("POST", "/api/runner/transition", {
          token: runnerToken,
          body: { run_id: seeded.runId, to_status: st }
        })
      );
      expect(tr.status).toBe(200);
    }

    const rfsRes = await transitionPost(
      makeRequest("POST", "/api/runner/transition", {
        token: runnerToken,
        body: {
          run_id: seeded.runId,
          to_status: "READY_FOR_STAGING",
          premerge_verdict_json: GREEN_VERDICT
        }
      })
    );
    expect(rfsRes.status).toBe(200);
    const rfsJson = (await rfsRes.json()) as {
      run: { runner_id: string | null; lease_expires_at: string | null };
    };
    expect(rfsJson.run.runner_id).toBe(runnerId);
    expect(rfsJson.run.lease_expires_at).not.toBeNull();

    // lock_busy lease release via release_lease: true
    const relRes = await transitionPost(
      makeRequest("POST", "/api/runner/transition", {
        token: runnerToken,
        body: {
          run_id: seeded.runId,
          to_status: "READY_FOR_STAGING",
          premerge_verdict_json: GREEN_VERDICT,
          release_lease: true
        }
      })
    );
    expect(relRes.status).toBe(200);
    const relJson = (await relRes.json()) as {
      run: { runner_id: string | null; lease_expires_at: string | null };
    };
    expect(relJson.run.runner_id).toBeNull();
    expect(relJson.run.lease_expires_at).toBeNull();

    // mark_shipped updates linked system_incident -> "applied" and clears pending_self_update + draining
    await db
      .update(runs)
      .set({ status: "DEPLOY_UNKNOWN", runnerId: null, leaseExpiresAt: null })
      .where(eq(runs.id, seeded.runId));

    const [inc] = await db
      .insert(systemIncidents)
      .values({
        signature: `fh:b7:mark_shipped:${Date.now()}`,
        category: "adapter_parse",
        status: "ready_for_approval",
        occurrences: 3,
        fixPackageId: seeded.packageId,
        fixRunId: seeded.runId
      })
      .returning();
    createdIncidentIds.push(inc!.id);

    await db
      .insert(systemState)
      .values({
        key: SYSTEM_STATE_PENDING_SELF_UPDATE_KEY,
        valueJson: {
          run_id: seeded.runId,
          project_id: seeded.project.id,
          prev_sha: "1".repeat(40),
          new_sha: "2".repeat(40),
          release_dir: "/var/lib/shipqueue/releases/2222222"
        }
      })
      .onConflictDoUpdate({
        target: systemState.key,
        set: {
          valueJson: {
            run_id: seeded.runId,
            project_id: seeded.project.id,
            prev_sha: "1".repeat(40),
            new_sha: "2".repeat(40),
            release_dir: "/var/lib/shipqueue/releases/2222222"
          }
        }
      });

    await db
      .insert(systemState)
      .values({
        key: SYSTEM_STATE_DRAINING_KEY,
        valueJson: {
          draining: true,
          expires_at: new Date(Date.now() + 15 * 60_000).toISOString(),
          reason: "self_update",
          updated_by_runner_id: runnerId
        }
      })
      .onConflictDoUpdate({
        target: systemState.key,
        set: {
          valueJson: {
            draining: true,
            expires_at: new Date(Date.now() + 15 * 60_000).toISOString(),
            reason: "self_update",
            updated_by_runner_id: runnerId
          }
        }
      });

    const markRes = await decideRunPost(
      makeRequest("POST", "/api/cli/runs/decide", {
        token: CLI_TOKEN,
        body: {
          run_id: seeded.runId,
          action: "mark_shipped",
          idempotency_key: `b7-mark-shipped-${seeded.runId}`,
          comment: "Verified live after manual switchover check"
        }
      })
    );
    expect(markRes.status).toBe(200);

    const [updatedInc] = await db
      .select()
      .from(systemIncidents)
      .where(eq(systemIncidents.id, inc!.id));
    expect(updatedInc?.status).toBe("applied");
    expect(await getPendingSelfUpdateState(db)).toBeNull();
    expect((await getEffectiveDrainingState(db)).draining).toBe(false);
  });

  it("Round2-DS1-DS6: enqueueIncidentFix blocks recursion via active runner lease or existingIncident.sampleRunId when sample_run_id is omitted, and enforces server env quota caps", async () => {
    // Ensure 'shipqueue' project exists in test DB
    let sqProjectId: string;
    const [existingSq] = await db
      .select()
      .from(projects)
      .where(eq(projects.slug, "shipqueue"))
      .limit(1);
    if (existingSq) {
      sqProjectId = existingSq.id;
    } else {
      const regRes = await registerProjectPost(
        makeRequest("POST", "/api/cli/projects/register", {
          token: CLI_TOKEN,
          body: { slug: "shipqueue", name: "ShipQueue Core" }
        })
      );
      const regJson = (await regRes.json()) as { project: { id: string } };
      sqProjectId = regJson.project.id;
      createdProjectIds.push(sqProjectId);
    }

    const createdPkgIds: string[] = [];
    const createdSigs: string[] = [];
    const prevMaxDaily = process.env.SHIPQUEUE_SELF_IMPROVE_MAX_DAILY_LIMIT;
    const prevMinThreshold = process.env.SHIPQUEUE_SELF_IMPROVE_MIN_THRESHOLD;

    try {
      await db.execute(sql`DELETE FROM self_improve_daily_quota`);

      // 1. Runner holds an active lease on an auto-incident-* run and calls enqueue-fix WITHOUT sample_run_id / sample_package_key
      const [autoPkg] = await db
        .insert(packages)
        .values({
          projectId: sqProjectId,
          key: `auto-incident-r2-active-${Date.now().toString(36)}`,
          title: "Active self-improve fix",
          planPath: "inline://auto-incident-r2.md",
          status: "EXECUTING",
          priorityScore: 50
        })
        .returning();
      createdPkgIds.push(autoPkg!.id);

      const [autoRun] = await db
        .insert(runs)
        .values({
          packageId: autoPkg!.id,
          projectId: sqProjectId,
          status: "EXECUTING",
          attemptNo: 1,
          runnerId,
          leaseExpiresAt: new Date(Date.now() + 60_000)
        })
        .returning();

      const omittedActiveSig = `r2:omitted-active:${Date.now()}`;
      createdSigs.push(omittedActiveSig);
      const omittedWhileActiveRes = await enqueueFixPost(
        makeRequest("POST", "/api/runner/incidents/enqueue-fix", {
          token: runnerToken,
          body: {
            signature: omittedActiveSig,
            category: "adapter_parse",
            threshold: 1,
            daily_limit: 5
          }
        })
      );
      expect(omittedWhileActiveRes.status).toBe(400);
      expect(((await omittedWhileActiveRes.json()) as { code: string }).code).toBe(
        "SELF_IMPROVE_RECURSION_FORBIDDEN"
      );

      // Release active auto-incident-* run from runnerId -> normal omitted sample_run_id calls succeed again
      await db
        .update(runs)
        .set({ status: "BLOCKED", runnerId: null, leaseExpiresAt: null })
        .where(eq(runs.id, autoRun!.id));

      // 2. Existing incident row already linked to sampleRunId of auto-incident-* -> omitted sample_run_id still blocked!
      const poisonedSig = `r2:existing-sample-auto:${Date.now()}`;
      const [poisonedInc] = await db
        .insert(systemIncidents)
        .values({
          signature: poisonedSig,
          category: "adapter_parse",
          status: "open",
          occurrences: 1,
          sampleRunId: autoRun!.id
        })
        .returning();
      createdIncidentIds.push(poisonedInc!.id);

      const existingPoisonedRes = await enqueueFixPost(
        makeRequest("POST", "/api/runner/incidents/enqueue-fix", {
          token: runnerToken,
          body: {
            signature: poisonedSig,
            category: "adapter_parse",
            threshold: 1,
            daily_limit: 5
          }
        })
      );
      expect(existingPoisonedRes.status).toBe(400);
      expect(((await existingPoisonedRes.json()) as { code: string }).code).toBe(
        "SELF_IMPROVE_RECURSION_FORBIDDEN"
      );

      // 3. Server-side env ceilings SHIPQUEUE_SELF_IMPROVE_MIN_THRESHOLD=3 and SHIPQUEUE_SELF_IMPROVE_MAX_DAILY_LIMIT=1 override permissive client payload
      process.env.SHIPQUEUE_SELF_IMPROVE_MIN_THRESHOLD = "3";
      process.env.SHIPQUEUE_SELF_IMPROVE_MAX_DAILY_LIMIT = "1";

      const sigA = `r2:cap-sig-a:${Date.now()}`;
      for (let attempt = 1; attempt <= 2; attempt += 1) {
        const resBelow = await enqueueFixPost(
          makeRequest("POST", "/api/runner/incidents/enqueue-fix", {
            token: runnerToken,
            body: {
              signature: sigA,
              category: "quota_pattern",
              threshold: 1,
              daily_limit: 20
            }
          })
        );
        expect(resBelow.status).toBe(200);
        const bodyBelow = (await resBelow.json()) as {
          enqueued: boolean;
          reason: string;
          incident: { id: string };
        };
        if (attempt === 1) createdIncidentIds.push(bodyBelow.incident.id);
        expect(bodyBelow.enqueued).toBe(false);
        expect(bodyBelow.reason).toBe("below_threshold");
      }

      const resHitA = await enqueueFixPost(
        makeRequest("POST", "/api/runner/incidents/enqueue-fix", {
          token: runnerToken,
          body: {
            signature: sigA,
            category: "quota_pattern",
            threshold: 1,
            daily_limit: 20
          }
        })
      );
      expect(resHitA.status).toBe(201);
      const bodyHitA = (await resHitA.json()) as {
        enqueued: boolean;
        package?: { id: string };
      };
      expect(bodyHitA.enqueued).toBe(true);
      if (bodyHitA.package?.id) createdPkgIds.push(bodyHitA.package.id);

      // Second distinct signature hits occurrence 3 -> blocked by server max daily limit 1 (429) despite client daily_limit: 20
      const sigB = `r2:cap-sig-b:${Date.now()}`;
      for (let attempt = 1; attempt <= 2; attempt += 1) {
        const r = await enqueueFixPost(
          makeRequest("POST", "/api/runner/incidents/enqueue-fix", {
            token: runnerToken,
            body: {
              signature: sigB,
              category: "quota_pattern",
              threshold: 1,
              daily_limit: 20
            }
          })
        );
        if (attempt === 1) {
          const b = (await r.json()) as { incident: { id: string } };
          createdIncidentIds.push(b.incident.id);
        }
      }
      const resQuotaBlocked = await enqueueFixPost(
        makeRequest("POST", "/api/runner/incidents/enqueue-fix", {
          token: runnerToken,
          body: {
            signature: sigB,
            category: "quota_pattern",
            threshold: 1,
            daily_limit: 20
          }
        })
      );
      expect(resQuotaBlocked.status).toBe(429);
      expect(((await resQuotaBlocked.json()) as { code: string }).code).toBe(
        "DAILY_QUOTA_EXCEEDED"
      );
    } finally {
      if (prevMaxDaily === undefined) delete process.env.SHIPQUEUE_SELF_IMPROVE_MAX_DAILY_LIMIT;
      else process.env.SHIPQUEUE_SELF_IMPROVE_MAX_DAILY_LIMIT = prevMaxDaily;
      if (prevMinThreshold === undefined) delete process.env.SHIPQUEUE_SELF_IMPROVE_MIN_THRESHOLD;
      else process.env.SHIPQUEUE_SELF_IMPROVE_MIN_THRESHOLD = prevMinThreshold;

      await db.execute(sql`DELETE FROM self_improve_daily_quota`);
      await db.execute(sql`DELETE FROM system_incidents WHERE signature LIKE 'r2:%'`);
      for (const sig of createdSigs) {
        await db.delete(systemIncidents).where(eq(systemIncidents.signature, sig));
      }
      for (const incId of createdIncidentIds.splice(0)) {
        await db.delete(systemIncidents).where(eq(systemIncidents.id, incId));
      }
      await db.execute(sql`DELETE FROM packages WHERE key LIKE 'auto-incident-r2-%'`);
      for (const pkgId of createdPkgIds) {
        await db.delete(packages).where(eq(packages.id, pkgId));
      }
    }
  });
});
