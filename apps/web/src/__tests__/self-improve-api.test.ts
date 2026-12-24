import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { eq, sql } from "drizzle-orm";
import {
  createDbClient,
  getTestDatabaseUrl,
  projects,
  runEvents,
  runners,
  runs
} from "@shipqueue/db";
import { POST as registerProjectPost } from "../app/api/cli/projects/register/route";
import { POST as importPackagesPost } from "../app/api/cli/packages/import/route";
import { POST as claimPost } from "../app/api/runner/claim/route";
import { POST as transitionPost } from "../app/api/runner/transition/route";
import { POST as shipCompletePost } from "../app/api/runner/ship-complete/route";
import { POST as reconcilePost } from "../app/api/runner/reconcile/route";
import { POST as enqueueFixPost } from "../app/api/runner/incidents/enqueue-fix/route";
import { POST as drainingPost } from "../app/api/runner/system-state/draining/route";
import { GET as runnerStatusGet } from "../app/api/runner/status/route";
import { POST as selfUpdateReportPost } from "../app/api/runner/self-update/report/route";
import { POST as adminLoginPost } from "../app/api/admin/auth/login/route";
import { GET as adminOverviewGet } from "../app/api/admin/overview/route";
import { GET as adminIncidentsGet } from "../app/api/admin/incidents/route";
import { POST as adminIncidentIgnorePost } from "../app/api/admin/incidents/[id]/ignore/route";
import { hashAdminPassword, resetAdminLoginRateLimiter } from "../lib/admin-auth";
import { buildHealthResponse } from "../lib/health";
import { getAvailableRunActions } from "../app/admin/admin-format";

const TEST_DATABASE_URL = getTestDatabaseUrl();
const CLI_TOKEN = `si-test-cli-${crypto.randomBytes(8).toString("hex")}`;
const ADMIN_PASSWORD = `si-owner-pass-${crypto.randomBytes(6).toString("hex")}`;
const CANARY_SECRET = `sq_si_secret_${crypto.randomBytes(8).toString("hex")}`;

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
    csrf?: string;
  }
): Request {
  const headers: Record<string, string> = {};
  if (options?.body !== undefined) {
    headers["content-type"] = "application/json";
  }
  if (options?.token) {
    headers.authorization = `Bearer ${options.token}`;
  }
  if (options?.cookie) {
    headers.cookie = options.cookie;
  }
  if (options?.csrf) {
    headers["x-csrf-token"] = options.csrf;
  }
  return new Request(`http://127.0.0.1:3200${urlPath}`, {
    method,
    headers,
    body: options?.body !== undefined ? JSON.stringify(options.body) : undefined
  });
}

function extractSessionCookie(res: Response): string {
  const setCookie = res.headers.get("set-cookie");
  if (!setCookie) throw new Error("Missing Set-Cookie header");
  const match = /shipqueue_admin_session=([^;]+)/.exec(setCookie);
  if (!match?.[1]) throw new Error(`Missing session cookie in: ${setCookie}`);
  return `shipqueue_admin_session=${match[1]}`;
}

describe("Phase 3: Self-Improve API (incidents, inline_plan_md, draining, status, pending_self_update, report)", () => {
  const { db, pool } = createDbClient(TEST_DATABASE_URL);
  const createdProjectIds: string[] = [];
  const createdRunnerIds: string[] = [];
  const createdSignatures: string[] = [];
  const runnerToken = `si-test-runner-${crypto.randomBytes(12).toString("hex")}`;
  let runnerId = "";
  let shipqueueProjectId = "";
  let createdShipqueueProject = false;

  const prevDbUrl = process.env.DATABASE_URL;
  const prevCliToken = process.env.SHIPQUEUE_CLI_TOKEN;
  const prevAdminHash = process.env.SHIPQUEUE_ADMIN_PASSWORD_HASH;
  const prevCookieSecure = process.env.SHIPQUEUE_COOKIE_SECURE;
  const prevGitSha = process.env.SHIPQUEUE_GIT_SHA;

  async function loginAdmin(): Promise<{ cookie: string; csrf: string }> {
    resetAdminLoginRateLimiter();
    const res = await adminLoginPost(
      makeRequest("POST", "/api/admin/auth/login", { body: { password: ADMIN_PASSWORD } })
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { csrf_token: string };
    return { cookie: extractSessionCookie(res), csrf: body.csrf_token };
  }

  beforeAll(async () => {
    process.env.DATABASE_URL = TEST_DATABASE_URL;
    process.env.SHIPQUEUE_CLI_TOKEN = CLI_TOKEN;
    process.env.SHIPQUEUE_ADMIN_PASSWORD_HASH = hashAdminPassword(ADMIN_PASSWORD);
    process.env.SHIPQUEUE_COOKIE_SECURE = "false";
    process.env.SHIPQUEUE_GIT_SHA = "1111111111111111111111111111111111111111";

    const [r] = await db
      .insert(runners)
      .values({
        name: `si-runner-${crypto.randomBytes(4).toString("hex")}`,
        tokenHash: sha256(runnerToken)
      })
      .returning();
    runnerId = r!.id;
    createdRunnerIds.push(runnerId);

    const [existingSq] = await db
      .select()
      .from(projects)
      .where(eq(projects.slug, "shipqueue"))
      .limit(1);

    if (existingSq) {
      shipqueueProjectId = existingSq.id;
    } else {
      const regRes = await registerProjectPost(
        makeRequest("POST", "/api/cli/projects/register", {
          token: CLI_TOKEN,
          body: { slug: "shipqueue", name: "ShipQueue Core" }
        })
      );
      expect(regRes.status).toBe(200);
      const regBody = (await regRes.json()) as { project: { id: string } };
      shipqueueProjectId = regBody.project.id;
      createdShipqueueProject = true;
    }
  });

  beforeEach(async () => {
    resetAdminLoginRateLimiter();
    await db.execute(sql`DELETE FROM system_state WHERE key IN ('draining', 'pending_self_update')`);
    await db.execute(sql`DELETE FROM self_improve_daily_quota`);
  });

  afterEach(async () => {
    await db.execute(sql`DELETE FROM system_state WHERE key IN ('draining', 'pending_self_update')`);
  });

  afterAll(async () => {
    for (const sig of createdSignatures) {
      await db.execute(sql`DELETE FROM system_incidents WHERE signature = ${sig}`);
    }
    await db.execute(sql`DELETE FROM system_state WHERE key IN ('draining', 'pending_self_update')`);
    await db.execute(sql`DELETE FROM self_improve_daily_quota`);
    await db.execute(
      sql`DELETE FROM packages WHERE project_id = ${shipqueueProjectId} AND key LIKE 'auto-incident-%'`
    );
    for (const pid of createdProjectIds) {
      await db.delete(projects).where(eq(projects.id, pid));
    }
    if (createdShipqueueProject && shipqueueProjectId) {
      await db.delete(projects).where(eq(projects.id, shipqueueProjectId));
    }
    for (const rid of createdRunnerIds) {
      await db.delete(runners).where(eq(runners.id, rid));
    }

    if (prevDbUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = prevDbUrl;
    if (prevCliToken === undefined) delete process.env.SHIPQUEUE_CLI_TOKEN;
    else process.env.SHIPQUEUE_CLI_TOKEN = prevCliToken;
    if (prevAdminHash === undefined) delete process.env.SHIPQUEUE_ADMIN_PASSWORD_HASH;
    else process.env.SHIPQUEUE_ADMIN_PASSWORD_HASH = prevAdminHash;
    if (prevCookieSecure === undefined) delete process.env.SHIPQUEUE_COOKIE_SECURE;
    else process.env.SHIPQUEUE_COOKIE_SECURE = prevCookieSecure;
    if (prevGitSha === undefined) delete process.env.SHIPQUEUE_GIT_SHA;
    else process.env.SHIPQUEUE_GIT_SHA = prevGitSha;

    await pool.end();
  });

  it("1. deduplicates concurrent enqueue-fix calls into 1 inline_plan_md package, enforces daily quota (429), and blocks auto-incident recursion (400)", async () => {
    // Recursion guard on auto-incident-*
    const recRes = await enqueueFixPost(
      makeRequest("POST", "/api/runner/incidents/enqueue-fix", {
        token: runnerToken,
        body: {
          signature: `sig-rec-${crypto.randomBytes(4).toString("hex")}`,
          category: "adapter_parse",
          sample_package_key: "auto-incident-deadbeef",
          threshold: 1
        }
      })
    );
    expect(recRes.status).toBe(400);
    const recBody = (await recRes.json()) as { code: string };
    expect(recBody.code).toBe("SELF_IMPROVE_RECURSION_FORBIDDEN");

    // Two concurrent enqueue-fix calls for the same signature (threshold=1) -> strictly 1 package created
    const sig1 = `sig-conc-${crypto.randomBytes(4).toString("hex")}`;
    createdSignatures.push(sig1);
    const [r1, r2] = await Promise.all([
      enqueueFixPost(
        makeRequest("POST", "/api/runner/incidents/enqueue-fix", {
          token: runnerToken,
          body: {
            signature: sig1,
            category: "adapter_parse",
            threshold: 1,
            daily_limit: 2,
            redacted_context_json: { raw_error: `token=${CANARY_SECRET}` }
          }
        })
      ),
      enqueueFixPost(
        makeRequest("POST", "/api/runner/incidents/enqueue-fix", {
          token: runnerToken,
          body: {
            signature: sig1,
            category: "adapter_parse",
            threshold: 1,
            daily_limit: 2,
            redacted_context_json: { raw_error: `token=${CANARY_SECRET}` }
          }
        })
      )
    ]);

    const b1 = (await r1.json()) as { enqueued: boolean; package?: { id: string; key: string; inline_plan_md: string | null } };
    const b2 = (await r2.json()) as { enqueued: boolean; package?: { id: string; key: string; inline_plan_md: string | null } };
    const enqueuedResponses = [b1, b2].filter((b) => b.enqueued);
    expect(enqueuedResponses).toHaveLength(1);
    expect(enqueuedResponses[0]!.package?.key.startsWith("auto-incident-")).toBe(true);
    expect(enqueuedResponses[0]!.package?.inline_plan_md).toContain(sig1);

    // 2nd distinct incident today succeeds (threshold=2: 1st call below_threshold, 2nd call enqueues)
    const sig2 = `sig-second-${crypto.randomBytes(4).toString("hex")}`;
    createdSignatures.push(sig2);
    const s2First = await enqueueFixPost(
      makeRequest("POST", "/api/runner/incidents/enqueue-fix", {
        token: runnerToken,
        body: { signature: sig2, category: "quota_pattern", threshold: 2, daily_limit: 2 }
      })
    );
    expect(s2First.status).toBe(200);
    expect(((await s2First.json()) as { reason: string }).reason).toBe("below_threshold");

    const s2Second = await enqueueFixPost(
      makeRequest("POST", "/api/runner/incidents/enqueue-fix", {
        token: runnerToken,
        body: { signature: sig2, category: "quota_pattern", threshold: 2, daily_limit: 2 }
      })
    );
    expect(s2Second.status).toBe(201);
    expect(((await s2Second.json()) as { enqueued: boolean }).enqueued).toBe(true);

    // 3rd distinct incident today exceeds daily_limit=2 -> HTTP 429 DAILY_QUOTA_EXCEEDED
    const sig3 = `sig-third-${crypto.randomBytes(4).toString("hex")}`;
    createdSignatures.push(sig3);
    const s3 = await enqueueFixPost(
      makeRequest("POST", "/api/runner/incidents/enqueue-fix", {
        token: runnerToken,
        body: { signature: sig3, category: "adapter_parse", threshold: 1, daily_limit: 2 }
      })
    );
    expect(s3.status).toBe(429);
    const s3Body = (await s3.json()) as { code: string; enqueued: boolean };
    expect(s3Body.code).toBe("DAILY_QUOTA_EXCEEDED");
    expect(s3Body.enqueued).toBe(false);
  });

  it("2. real HTTP POST /api/runner/claim returns package.inline_plan_md", async () => {
    const sig = `sig-claim-${crypto.randomBytes(4).toString("hex")}`;
    createdSignatures.push(sig);

    const enq = await enqueueFixPost(
      makeRequest("POST", "/api/runner/incidents/enqueue-fix", {
        token: runnerToken,
        body: {
          signature: sig,
          category: "adapter_parse",
          threshold: 1,
          daily_limit: 5,
          redacted_context_json: { sample: "unexpected ndjson frame" }
        }
      })
    );
    expect(enq.status).toBe(201);

    const claimRes = await claimPost(
      makeRequest("POST", "/api/runner/claim", {
        token: runnerToken,
        body: { project_slugs: ["shipqueue"], max_concurrent_runs: 4 }
      })
    );
    expect(claimRes.status).toBe(200);
    const claimBody = (await claimRes.json()) as {
      claimed: boolean;
      run?: { id: string };
      package?: { key: string; inline_plan_md: string | null };
    };
    expect(claimBody.claimed).toBe(true);
    expect(claimBody.package?.inline_plan_md).toBeTruthy();
    expect(claimBody.package?.inline_plan_md).toContain("Фаза 1");

    // Clean up active run by cancelling so subsequent tests have clean slots
    await transitionPost(
      makeRequest("POST", "/api/runner/transition", {
        token: runnerToken,
        body: {
          run_id: claimBody.run!.id,
          to_status: "CANCELLED",
          reason: "SELF_IMPROVE_OUT_OF_ALLOWLIST: test cleanup"
        }
      })
    );
  });

  it("3. draining = true prevents claimNextRun from issuing new runs", async () => {
    const slug = `drain-proj-${crypto.randomBytes(3).toString("hex")}`;
    const reg = await registerProjectPost(
      makeRequest("POST", "/api/cli/projects/register", {
        token: CLI_TOKEN,
        body: { slug, name: "Drain Test Project" }
      })
    );
    const regBody = (await reg.json()) as { project: { id: string } };
    createdProjectIds.push(regBody.project.id);

    await importPackagesPost(
      makeRequest("POST", "/api/cli/packages/import", {
        token: CLI_TOKEN,
        body: {
          project_slug: slug,
          packages: [{ key: "DRAIN-01", title: "Queued during drain", plan_path: "plans/d.md" }]
        }
      })
    );

    const drainOn = await drainingPost(
      makeRequest("POST", "/api/runner/system-state/draining", {
        token: runnerToken,
        body: { draining: true, timeout_minutes: 15, reason: "self-update test" }
      })
    );
    expect(drainOn.status).toBe(200);

    const claimDuringDrain = await claimPost(
      makeRequest("POST", "/api/runner/claim", {
        token: runnerToken,
        body: { project_slugs: [slug], max_concurrent_runs: 2 }
      })
    );
    expect(claimDuringDrain.status).toBe(200);
    expect(((await claimDuringDrain.json()) as { claimed: boolean }).claimed).toBe(false);

    // Disable draining -> claim succeeds
    const drainOff = await drainingPost(
      makeRequest("POST", "/api/runner/system-state/draining", {
        token: runnerToken,
        body: { draining: false }
      })
    );
    expect(drainOff.status).toBe(200);

    const claimAfterDrain = await claimPost(
      makeRequest("POST", "/api/runner/claim", {
        token: runnerToken,
        body: { project_slugs: [slug], max_concurrent_runs: 2 }
      })
    );
    expect(claimAfterDrain.status).toBe(200);
    expect(((await claimAfterDrain.json()) as { claimed: boolean }).claimed).toBe(true);
  });

  it("4. completeRunnerShip atomically persists pending_self_update; reconcile returns it and records git_sha/boot_id/last_reconcile_ok_at", async () => {
    const sig = `sig-ship-${crypto.randomBytes(4).toString("hex")}`;
    createdSignatures.push(sig);
    const enq = await enqueueFixPost(
      makeRequest("POST", "/api/runner/incidents/enqueue-fix", {
        token: runnerToken,
        body: { signature: sig, category: "adapter_parse", threshold: 1, daily_limit: 5 }
      })
    );
    const enqBody = (await enq.json()) as { package: { id: string } };
    const pkgId = enqBody.package.id;

    // Seed SHIPPING run owned by runnerId
    const [shipRun] = await db
      .insert(runs)
      .values({
        packageId: pkgId,
        projectId: shipqueueProjectId,
        status: "SHIPPING",
        runnerId,
        leaseExpiresAt: new Date(Date.now() + 90_000),
        headCommitSha: "2222222222222222222222222222222222222222"
      })
      .returning();

    const prevSha = "1111111111111111111111111111111111111111";
    const newSha = "2222222222222222222222222222222222222222";
    const shipRes = await shipCompletePost(
      makeRequest("POST", "/api/runner/ship-complete", {
        token: runnerToken,
        body: {
          run_id: shipRun!.id,
          project_id: shipqueueProjectId,
          package_id: pkgId,
          rollback_target_sha: prevSha,
          pending_self_update: {
            prev_sha: prevSha,
            new_sha: newSha,
            release_dir: `/tmp/releases/${newSha}`,
            prev_boot_id: "boot-old-1"
          }
        }
      })
    );
    expect(shipRes.status).toBe(200);

    // Reconcile records git_sha, boot_id, last_reconcile_ok_at and returns pending_self_update
    const recRes = await reconcilePost(
      makeRequest("POST", "/api/runner/reconcile", {
        token: runnerToken,
        body: { git_sha: newSha, boot_id: "boot-new-2" }
      })
    );
    expect(recRes.status).toBe(200);
    const recBody = (await recRes.json()) as {
      pending_self_update: { run_id: string; prev_sha: string; new_sha: string; release_dir: string } | null;
    };
    expect(recBody.pending_self_update).not.toBeNull();
    expect(recBody.pending_self_update?.run_id).toBe(shipRun!.id);
    expect(recBody.pending_self_update?.new_sha).toBe(newSha);

    // GET /api/runner/status reflects recorded runner metadata + web_git_sha + pending_self_update
    const stRes = await runnerStatusGet(
      makeRequest("GET", "/api/runner/status", { token: runnerToken })
    );
    expect(stRes.status).toBe(200);
    const stBody = (await stRes.json()) as {
      web_git_sha: string | null;
      runner_git_sha: string | null;
      boot_id: string | null;
      last_reconcile_ok_at: string | null;
      pending_self_update: { run_id: string } | null;
    };
    expect(stBody.web_git_sha).toBe("1111111111111111111111111111111111111111");
    expect(stBody.runner_git_sha).toBe(newSha);
    expect(stBody.boot_id).toBe("boot-new-2");
    expect(stBody.last_reconcile_ok_at).toBeTruthy();
    expect(stBody.pending_self_update?.run_id).toBe(shipRun!.id);
  });

  it("5. GET /api/runner/status requires Bearer (401), SecretRedactor scrubs redacted_context_json and /api/admin/incidents, and /api/admin/overview returns real incidents_count", async () => {
    const unauth = await runnerStatusGet(makeRequest("GET", "/api/runner/status"));
    expect(unauth.status).toBe(401);

    const prevCliEnv = process.env.SHIPQUEUE_CLI_TOKEN;
    process.env.SHIPQUEUE_CLI_TOKEN = CANARY_SECRET;
    try {
      const sig = `sig-redact-${crypto.randomBytes(4).toString("hex")}`;
      createdSignatures.push(sig);
      const enq = await enqueueFixPost(
        makeRequest("POST", "/api/runner/incidents/enqueue-fix", {
          token: runnerToken,
          body: {
            signature: sig,
            category: "quota_pattern",
            threshold: 5,
            redacted_context_json: {
              stderr: `Authorization: Bearer ${CANARY_SECRET} failed`,
              secret_val: CANARY_SECRET
            }
          }
        })
      );
      expect(enq.status).toBe(200);

      const { cookie, csrf } = await loginAdmin();
      const ovRes = await adminOverviewGet(
        makeRequest("GET", "/api/admin/overview", { cookie })
      );
      expect(ovRes.status).toBe(200);
      const ovBody = (await ovRes.json()) as { incidents_count: number };
      expect(ovBody.incidents_count).toBeGreaterThanOrEqual(1);

      const incRes = await adminIncidentsGet(
        makeRequest("GET", "/api/admin/incidents", { cookie })
      );
      expect(incRes.status).toBe(200);
      const incRaw = await incRes.text();
      expect(incRaw).not.toContain(CANARY_SECRET);
      const incBody = JSON.parse(incRaw) as {
        incidents: Array<{ id: string; signature: string; status: string }>;
      };
      const found = incBody.incidents.find((i) => i.signature === sig);
      expect(found).toBeTruthy();
      expect(found?.status).toBe("open");

      // Ignore via admin API (CSRF enforced)
      const noCsrf = await adminIncidentIgnorePost(
        makeRequest("POST", `/api/admin/incidents/${found!.id}/ignore`, { cookie }),
        { params: Promise.resolve({ id: found!.id }) }
      );
      expect(noCsrf.status).toBe(403);

      const ignored = await adminIncidentIgnorePost(
        makeRequest("POST", `/api/admin/incidents/${found!.id}/ignore`, { cookie, csrf }),
        { params: Promise.resolve({ id: found!.id }) }
      );
      expect(ignored.status).toBe(200);
      expect(((await ignored.json()) as { incident: { status: string } }).incident.status).toBe(
        "ignored"
      );
    } finally {
      process.env.SHIPQUEUE_CLI_TOKEN = prevCliEnv;
    }
  });

  it("6. POST /api/runner/self-update/report (rolled_back) sets 72h cooldown, clears draining & pending_self_update, and logs self_update.rolled_back", async () => {
    const sig = `sig-rb-${crypto.randomBytes(4).toString("hex")}`;
    createdSignatures.push(sig);
    const enq = await enqueueFixPost(
      makeRequest("POST", "/api/runner/incidents/enqueue-fix", {
        token: runnerToken,
        body: { signature: sig, category: "adapter_parse", threshold: 1, daily_limit: 5 }
      })
    );
    const enqBody = (await enq.json()) as { package: { id: string } };
    const pkgId = enqBody.package.id;

    const [shipRun] = await db
      .insert(runs)
      .values({
        packageId: pkgId,
        projectId: shipqueueProjectId,
        status: "SHIPPING",
        runnerId,
        leaseExpiresAt: new Date(Date.now() + 90_000),
        headCommitSha: "3333333333333333333333333333333333333333"
      })
      .returning();

    await drainingPost(
      makeRequest("POST", "/api/runner/system-state/draining", {
        token: runnerToken,
        body: { draining: true, timeout_minutes: 15 }
      })
    );

    await shipCompletePost(
      makeRequest("POST", "/api/runner/ship-complete", {
        token: runnerToken,
        body: {
          run_id: shipRun!.id,
          project_id: shipqueueProjectId,
          package_id: pkgId,
          pending_self_update: {
            prev_sha: "1111111111111111111111111111111111111111",
            new_sha: "3333333333333333333333333333333333333333",
            release_dir: "/tmp/releases/3333"
          }
        }
      })
    );

    const beforeMs = Date.now();
    const repRes = await selfUpdateReportPost(
      makeRequest("POST", "/api/runner/self-update/report", {
        token: runnerToken,
        body: {
          run_id: shipRun!.id,
          outcome: "rolled_back",
          prev_sha: "1111111111111111111111111111111111111111",
          new_sha: "3333333333333333333333333333333333333333",
          reason: "health git_sha mismatch"
        }
      })
    );
    expect(repRes.status).toBe(200);
    const repBody = (await repRes.json()) as {
      ok: boolean;
      incident: { status: string; cooldown_until: string | null } | null;
    };
    expect(repBody.ok).toBe(true);
    expect(repBody.incident?.status).toBe("rolled_back");
    expect(repBody.incident?.cooldown_until).toBeTruthy();
    const cooldownMs = Date.parse(repBody.incident!.cooldown_until!);
    expect(cooldownMs - beforeMs).toBeGreaterThanOrEqual(71 * 3600 * 1000);

    // Draining and pending_self_update are cleared
    const stRes = await runnerStatusGet(
      makeRequest("GET", "/api/runner/status", { token: runnerToken })
    );
    const stBody = (await stRes.json()) as {
      draining: boolean;
      pending_self_update: unknown;
    };
    expect(stBody.draining).toBe(false);
    expect(stBody.pending_self_update).toBeNull();

    // Event self_update.rolled_back persisted
    const evRows = await db
      .select()
      .from(runEvents)
      .where(eq(runEvents.runId, shipRun!.id));
    expect(evRows.some((e) => e.eventType === "self_update.rolled_back")).toBe(true);

    // Subsequent enqueue-fix for same signature is blocked by 72h cooldown
    const blockedRes = await enqueueFixPost(
      makeRequest("POST", "/api/runner/incidents/enqueue-fix", {
        token: runnerToken,
        body: { signature: sig, category: "adapter_parse", threshold: 1, daily_limit: 5 }
      })
    );
    expect(blockedRes.status).toBe(200);
    const blockedBody = (await blockedRes.json()) as { enqueued: boolean; reason: string };
    expect(blockedBody.enqueued).toBe(false);
    expect(blockedBody.reason).toBe("cooldown_active");
  });

  it("7. Defect #3 (web): /api/health and /api/runner/status read GIT_SHA from disk when SHIPQUEUE_GIT_SHA env is unset", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "sq-web-gitsha-"));
    const shaFile = path.join(tmpDir, "GIT_SHA");
    const diskSha = "fedcba9876543210fedcba9876543210fedcba98";
    await fs.writeFile(shaFile, `${diskSha}\n`, "utf8");

    const prevShaEnv = process.env.SHIPQUEUE_GIT_SHA;
    const prevShaFileEnv = process.env.SHIPQUEUE_GIT_SHA_FILE;
    delete process.env.SHIPQUEUE_GIT_SHA;
    process.env.SHIPQUEUE_GIT_SHA_FILE = shaFile;
    try {
      const healthRes = await buildHealthResponse(async () => undefined);
      expect(healthRes.status).toBe(200);
      expect(await healthRes.json()).toEqual({ status: "ok", db: "ok", git_sha: diskSha });

      const statusRes = await runnerStatusGet(
        makeRequest("GET", "/api/runner/status", { token: runnerToken })
      );
      expect(statusRes.status).toBe(200);
      const statusBody = (await statusRes.json()) as { web_git_sha: string | null };
      expect(statusBody.web_git_sha).toBe(diskSha);
    } finally {
      if (prevShaEnv === undefined) delete process.env.SHIPQUEUE_GIT_SHA;
      else process.env.SHIPQUEUE_GIT_SHA = prevShaEnv;
      if (prevShaFileEnv === undefined) delete process.env.SHIPQUEUE_GIT_SHA_FILE;
      else process.env.SHIPQUEUE_GIT_SHA_FILE = prevShaFileEnv;
      await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  it("8. Defect #5 (/admin UI): getAvailableRunActions hides canApproveProtected for shipqueue/auto-incident-* packages", () => {
    const blockedRun = {
      status: "BLOCKED" as const,
      head_commit_sha: "b".repeat(40),
      stage_verified_sha: null,
      has_contract_migration: false,
      premerge_verdict_json: null
    };

    const selfImproveActions = getAvailableRunActions(blockedRun, {
      projectSlug: "shipqueue",
      packageKey: "auto-incident-1234"
    });
    expect(selfImproveActions.canApproveProtected).toBe(false);

    const normalActions = getAvailableRunActions(blockedRun, {
      projectSlug: "shipqueue",
      packageKey: "PKG-01"
    });
    expect(normalActions.canApproveProtected).toBe(true);
  });
});
