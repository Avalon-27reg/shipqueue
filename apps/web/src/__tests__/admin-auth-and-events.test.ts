import crypto from "node:crypto";
import { execFile } from "node:child_process";
import path from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { eq, sql } from "drizzle-orm";
import {
  canTransition,
  PACKAGE_RUN_STATUSES
} from "@shipqueue/contracts";
import {
  adminSessions,
  appendRunEventTx,
  createDbClient,
  externalGates,
  getTestDatabaseUrl,
  ownerDecisions,
  packages,
  projects,
  providerHealth,
  runArtifacts,
  runners,
  runs
} from "@shipqueue/db";
import { POST as registerProjectPost } from "../app/api/cli/projects/register/route";

const execFileAsync = promisify(execFile);
import { POST as importPackagesPost } from "../app/api/cli/packages/import/route";
import { POST as claimPost } from "../app/api/runner/claim/route";
import { POST as transitionPost } from "../app/api/runner/transition/route";
import { POST as uploadArtifactPost } from "../app/api/runner/runs/[id]/artifacts/route";
import { POST as adminLoginPost } from "../app/api/admin/auth/login/route";
import { POST as adminLogoutPost } from "../app/api/admin/auth/logout/route";
import { GET as adminMeGet } from "../app/api/admin/auth/me/route";
import { GET as adminOverviewGet } from "../app/api/admin/overview/route";
import { GET as adminEventsGet } from "../app/api/admin/events/route";
import { POST as adminDecidePost } from "../app/api/admin/runs/decide/route";
import { POST as adminGateSatisfyPost } from "../app/api/admin/gates/satisfy/route";
import { GET as adminProvidersGet } from "../app/api/admin/providers/route";
import { POST as adminProviderTogglePost } from "../app/api/admin/providers/[pool_id]/toggle/route";
import { POST as adminProvidersProbePost } from "../app/api/admin/providers/probe/route";
import { GET as adminArtifactGet } from "../app/api/admin/artifacts/[id]/route";
import {
  authenticateAdminSessionToken,
  hashAdminPassword,
  resetAdminLoginRateLimiter,
  verifyAdminPassword
} from "../lib/admin-auth";
import { getAvailableRunActions } from "../app/admin/admin-format";

const TEST_DATABASE_URL = getTestDatabaseUrl();
const CLI_TOKEN = `admin-test-cli-${crypto.randomBytes(8).toString("hex")}`;
const ADMIN_PASSWORD = `owner-pass-${crypto.randomBytes(6).toString("hex")}`;
const CANARY_SECRET = `sq_canary_secret_${crypto.randomBytes(8).toString("hex")}`;

// Minimal valid 1x1 PNG buffer
const TINY_VALID_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aU6sAAAAASUVORK5CYII=",
  "base64"
);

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
    headers?: Record<string, string>;
  }
): Request {
  const headers: Record<string, string> = { ...(options?.headers ?? {}) };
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
  if (!match?.[1]) throw new Error(`Missing shipqueue_admin_session cookie in: ${setCookie}`);
  return `shipqueue_admin_session=${match[1]}`;
}

describe("Phase 2: /admin auth, CSRF, rate limit, events, decisions, artifacts, providers, CLI hash-password", () => {
  const { db, pool } = createDbClient(TEST_DATABASE_URL);
  const createdProjectIds: string[] = [];
  const createdRunnerIds: string[] = [];
  const createdPoolIds: string[] = [];
  const runnerToken = `admin-test-runner-${crypto.randomBytes(12).toString("hex")}`;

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
        name: `admin-api-runner-${Date.now()}-${Math.random().toString(16).slice(2, 6)}`,
        tokenHash: sha256(runnerToken)
      })
      .returning();
    if (!r) throw new Error("Failed to seed runner");
    createdRunnerIds.push(r.id);
  });

  beforeEach(() => {
    resetAdminLoginRateLimiter();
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

  async function loginAdmin(ip = "198.51.100.1"): Promise<{ cookie: string; csrf: string }> {
    const res = await adminLoginPost(
      makeRequest("POST", "/api/admin/auth/login", {
        body: { password: ADMIN_PASSWORD },
        headers: { "x-forwarded-for": ip }
      })
    );
    expect(res.status).toBe(200);
    const json = (await res.json()) as { authenticated: boolean; csrf_token: string };
    expect(json.authenticated).toBe(true);
    expect(json.csrf_token.length).toBeGreaterThanOrEqual(32);
    return {
      cookie: extractSessionCookie(res),
      csrf: json.csrf_token
    };
  }

  async function seedClaimedRun(slugPrefix: string, options?: { destructive?: boolean; externalGate?: string }) {
    const slug = `${slugPrefix}-${Date.now()}-${Math.random().toString(16).slice(2, 6)}`;
    const regRes = await registerProjectPost(
      makeRequest("POST", "/api/cli/projects/register", {
        body: { slug, name: `Project ${slug}`, stage_url_template: "https://stage.example.test" },
        token: CLI_TOKEN
      })
    );
    expect(regRes.status).toBe(200);
    const regJson = (await regRes.json()) as { project: { id: string; slug: string } };
    createdProjectIds.push(regJson.project.id);

    const impRes = await importPackagesPost(
      makeRequest("POST", "/api/cli/packages/import", {
        body: {
          project_slug: slug,
          packages: [
            {
              key: "PKG-A1",
              title: options?.destructive ? "DROP old staging table" : "Admin board package",
              plan_path: "plans/a1.md",
              priority_score: 100,
              destructive_gate: Boolean(options?.destructive),
              external_gates: options?.externalGate ? [options.externalGate] : []
            }
          ]
        },
        token: CLI_TOKEN
      })
    );
    expect(impRes.status).toBe(200);
    const impJson = (await impRes.json()) as {
      packages: Array<{ id: string }>;
      external_gates: Array<{ id: string; label: string; status: string }>;
    };

    if (options?.externalGate) {
      return {
        project: regJson.project,
        packageId: impJson.packages[0]!.id,
        gate: impJson.external_gates[0]!,
        run: null
      };
    }

    const claimRes = await claimPost(
      makeRequest("POST", "/api/runner/claim", {
        body: { project_slugs: [slug], lease_ttl_sec: 120, max_concurrent_runs: 8 },
        token: runnerToken
      })
    );
    expect(claimRes.status).toBe(200);
    const claimJson = (await claimRes.json()) as {
      claimed: boolean;
      run: { id: string; status: string };
      package: { id: string };
      project: { id: string; slug: string };
    };
    expect(claimJson.claimed).toBe(true);
    return {
      project: claimJson.project,
      packageId: claimJson.package.id,
      gate: null,
      run: claimJson.run
    };
  }

  it("1. unauthenticated /admin session check, /api/admin/**, and /api/admin/artifacts/[id] return null/401", async () => {
    const missingSession = await authenticateAdminSessionToken(db, undefined);
    expect(missingSession).toBeNull();

    const invalidSession = await authenticateAdminSessionToken(db, "non-existent-session-token");
    expect(invalidSession).toBeNull();

    const meRes = await adminMeGet(makeRequest("GET", "/api/admin/auth/me"));
    expect(meRes.status).toBe(401);

    const overviewRes = await adminOverviewGet(makeRequest("GET", "/api/admin/overview"));
    expect(overviewRes.status).toBe(401);

    const providersRes = await adminProvidersGet(makeRequest("GET", "/api/admin/providers"));
    expect(providersRes.status).toBe(401);

    const eventsRes = await adminEventsGet(
      makeRequest("GET", `/api/admin/events?project_id=${crypto.randomUUID()}&after_seq=0`)
    );
    expect(eventsRes.status).toBe(401);

    const artifactRes = await adminArtifactGet(
      makeRequest("GET", `/api/admin/artifacts/${crypto.randomUUID()}`),
      { params: Promise.resolve({ id: crypto.randomUUID() }) }
    );
    expect(artifactRes.status).toBe(401);

    // Login then logout revokes session
    const auth = await loginAdmin("198.51.100.10");
    const okMe = await adminMeGet(makeRequest("GET", "/api/admin/auth/me", { cookie: auth.cookie }));
    expect(okMe.status).toBe(200);

    const logoutRes = await adminLogoutPost(
      makeRequest("POST", "/api/admin/auth/logout", { cookie: auth.cookie, csrf: auth.csrf })
    );
    expect(logoutRes.status).toBe(200);

    const afterLogoutMe = await adminMeGet(
      makeRequest("GET", "/api/admin/auth/me", { cookie: auth.cookie })
    );
    expect(afterLogoutMe.status).toBe(401);
  });

  it("2. GET /api/admin/events?after_seq=1 returns strictly seq > 1 without gaps or duplicates under concurrent commits", async () => {
    const auth = await loginAdmin("198.51.100.20");
    const seeded = await seedClaimedRun("admin-events-seq");
    const projectId = seeded.project.id;
    const runId = seeded.run!.id;

    // Seed seq = 1
    const firstEvent = await db.transaction((tx) =>
      appendRunEventTx(tx, {
        runId,
        projectId,
        eventType: "phase.started",
        level: "info",
        message: "Event 1"
      })
    );
    expect(firstEvent.seq).toBe(1);

    // Two concurrent connections/transactions: tx1 acquires project FOR UPDATE first (gets seq=2)
    // and holds the lock briefly while tx2 waits on the lock (gets seq=3).
    const client1 = createDbClient(TEST_DATABASE_URL);
    const client2 = createDbClient(TEST_DATABASE_URL);
    try {
      let tx1AcquiredLock!: () => void;
      const tx1LockedPromise = new Promise<void>((resolve) => {
        tx1AcquiredLock = resolve;
      });
      let allowTx1Commit!: () => void;
      const allowTx1CommitPromise = new Promise<void>((resolve) => {
        allowTx1Commit = resolve;
      });

      const tx1Promise = client1.db.transaction(async (tx) => {
        const ev = await appendRunEventTx(tx, {
          runId,
          projectId,
          eventType: "phase.progress",
          level: "info",
          message: "Concurrent Event 2"
        });
        tx1AcquiredLock();
        await allowTx1CommitPromise;
        return ev;
      });

      await tx1LockedPromise;

      const tx2Promise = client2.db.transaction(async (tx) =>
        appendRunEventTx(tx, {
          runId,
          projectId,
          eventType: "phase.progress",
          level: "info",
          message: "Concurrent Event 3"
        })
      );

      // Give tx2 a moment to block on FOR UPDATE, then let tx1 commit first
      await new Promise((resolve) => setTimeout(resolve, 60));
      allowTx1Commit();

      const [ev2, ev3] = await Promise.all([tx1Promise, tx2Promise]);
      expect(ev2.seq).toBe(2);
      expect(ev3.seq).toBe(3);
    } finally {
      await client1.pool.end();
      await client2.pool.end();
    }

    const res = await adminEventsGet(
      makeRequest("GET", `/api/admin/events?project_id=${projectId}&after_seq=1&limit=100`, {
        cookie: auth.cookie
      })
    );
    expect(res.status).toBe(200);
    const json = (await res.json()) as {
      events: Array<{ seq: number; message: string }>;
      last_seq: number;
    };
    expect(json.events.map((e) => e.seq)).toEqual([2, 3]);
    expect(json.events.map((e) => e.message)).toEqual([
      "Concurrent Event 2",
      "Concurrent Event 3"
    ]);
    expect(json.last_seq).toBe(3);
  });

  it("3. SecretRedactor strips canary secrets from GET /api/admin/events", async () => {
    const auth = await loginAdmin("198.51.100.30");
    const seeded = await seedClaimedRun("admin-events-redact");
    const projectId = seeded.project.id;
    const runId = seeded.run!.id;

    // Insert raw unredacted DB row containing Bearer & kv secrets directly to prove GET endpoint redacts on read
    await db.transaction((tx) =>
      appendRunEventTx(tx, {
        runId,
        projectId,
        eventType: "debug.raw",
        level: "warn",
        message: `Leaked Authorization: Bearer ${CANARY_SECRET} and api_key=${CANARY_SECRET}`,
        payloadJson: {
          token_dump: `SHIPQUEUE_CLI_TOKEN=${CLI_TOKEN}`,
          nested: { url: `postgres://user:${CANARY_SECRET}@127.0.0.1:5432/db` }
        }
      })
    );

    const res = await adminEventsGet(
      makeRequest("GET", `/api/admin/events?project_id=${projectId}&after_seq=0`, {
        cookie: auth.cookie
      })
    );
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).not.toContain(CANARY_SECRET);
    expect(text).not.toContain(CLI_TOKEN);
    expect(text).toContain("[REDACTED]");
  });

  it("4. POST mutations without X-CSRF-Token return 403 and login rate limit (> 5 failures) returns 429", async () => {
    const auth = await loginAdmin("198.51.100.40");

    const probeNoCsrf = await adminProvidersProbePost(
      makeRequest("POST", "/api/admin/providers/probe", {
        body: {},
        cookie: auth.cookie
      })
    );
    expect(probeNoCsrf.status).toBe(403);

    const decideNoCsrf = await adminDecidePost(
      makeRequest("POST", "/api/admin/runs/decide", {
        body: {
          run_id: crypto.randomUUID(),
          action: "pause",
          idempotency_key: `no-csrf-${Date.now()}`
        },
        cookie: auth.cookie
      })
    );
    expect(decideNoCsrf.status).toBe(403);

    const gateNoCsrf = await adminGateSatisfyPost(
      makeRequest("POST", "/api/admin/gates/satisfy", {
        body: { gate_id: crypto.randomUUID() },
        cookie: auth.cookie
      })
    );
    expect(gateNoCsrf.status).toBe(403);

    // Rate limit check: 5 failed login attempts allowed (401), 6th -> 429
    const bruteIp = "198.51.100.99";
    for (let i = 0; i < 5; i += 1) {
      const failRes = await adminLoginPost(
        makeRequest("POST", "/api/admin/auth/login", {
          body: { password: "wrong-password" },
          headers: { "x-forwarded-for": bruteIp }
        })
      );
      expect(failRes.status).toBe(401);
    }

    const blockedRes = await adminLoginPost(
      makeRequest("POST", "/api/admin/auth/login", {
        body: { password: ADMIN_PASSWORD },
        headers: { "x-forwarded-for": bruteIp }
      })
    );
    expect(blockedRes.status).toBe(429);
    expect(blockedRes.headers.get("retry-after")).toBeTruthy();
  });

  it("5. POST /api/admin/runs/decide forces source='admin', actor='owner:admin' and completes 2-step confirm_nonce for destructive_gate", async () => {
    const auth = await loginAdmin("198.51.100.50");
    const seeded = await seedClaimedRun("admin-decide-destr", { destructive: true });
    const runId = seeded.run!.id;
    const commitSha = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

    // Prepare run in AWAITING_ACCEPTANCE with green premerge verdict & verified stage
    const greenVerdict = {
      regression: { status: "pass" as const, evidence: "all tests passed" },
      side_effects: { status: "pass" as const, evidence: "no breaking contracts" },
      think_ahead: { status: "pass" as const, evidence: "checked edge cases" },
      compatibility: { status: "pass" as const, evidence: "backward compatible" },
      floor_guard: { status: "pass" as const, exit_code: 0, notes: ["ok"] }
    };

    await db
      .update(runs)
      .set({
        status: "AWAITING_ACCEPTANCE",
        runnerId: null,
        leaseExpiresAt: null,
        headCommitSha: commitSha,
        stageVerifiedSha: commitSha,
        stageUrl: "https://stage.example.test",
        premergeVerdictJson: greenVerdict
      })
      .where(eq(runs.id, runId));
    await db
      .update(packages)
      .set({ status: "AWAITING_ACCEPTANCE" })
      .where(eq(packages.id, seeded.packageId));

    // Step 1: attempt ship while trying to spoof source/actor -> 409 DESTRUCTIVE_CONFIRMATION_REQUIRED
    const step1 = await adminDecidePost(
      makeRequest("POST", "/api/admin/runs/decide", {
        cookie: auth.cookie,
        csrf: auth.csrf,
        body: {
          run_id: runId,
          action: "ship",
          expected_commit_sha: commitSha,
          idempotency_key: `admin-ship-1-${runId}`,
          source: "spoofed-telegram",
          actor: "spoofed-attacker"
        }
      })
    );
    expect(step1.status).toBe(409);
    const step1Json = (await step1.json()) as {
      code: string;
      confirm_nonce: string;
      expires_at: string;
    };
    expect(step1Json.code).toBe("DESTRUCTIVE_CONFIRMATION_REQUIRED");
    expect(step1Json.confirm_nonce).toBeTruthy();

    // Step 2: submit server-issued confirm_nonce -> 200 SHIPPING with forced source="admin", actor="owner:admin"
    const step2 = await adminDecidePost(
      makeRequest("POST", "/api/admin/runs/decide", {
        cookie: auth.cookie,
        csrf: auth.csrf,
        body: {
          run_id: runId,
          action: "ship",
          expected_commit_sha: commitSha,
          confirm_nonce: step1Json.confirm_nonce,
          idempotency_key: `admin-ship-2-${runId}`,
          source: "spoofed-cli",
          actor: "spoofed-attacker"
        }
      })
    );
    expect(step2.status).toBe(200);
    const step2Json = (await step2.json()) as {
      decision: { source: string; actor: string };
      run: { status: string };
    };
    expect(step2Json.run.status).toBe("SHIPPING");
    expect(step2Json.decision.source).toBe("admin");
    expect(step2Json.decision.actor).toBe("owner:admin");

    const [savedDecision] = await db
      .select()
      .from(ownerDecisions)
      .where(eq(ownerDecisions.idempotencyKey, `admin-ship-2-${runId}`));
    expect(savedDecision?.source).toBe("admin");
    expect(savedDecision?.actor).toBe("owner:admin");

    // Also verify POST /api/admin/gates/satisfy forces actor="owner:admin"
    const gated = await seedClaimedRun("admin-gate-force", { externalGate: "Manual DNS record" });
    const gateRes = await adminGateSatisfyPost(
      makeRequest("POST", "/api/admin/gates/satisfy", {
        cookie: auth.cookie,
        csrf: auth.csrf,
        body: {
          gate_id: gated.gate!.id,
          satisfied_by: "spoofed-user"
        }
      })
    );
    expect(gateRes.status).toBe(200);
    const [savedGate] = await db
      .select()
      .from(externalGates)
      .where(eq(externalGates.id, gated.gate!.id));
    expect(savedGate?.status).toBe("satisfied");
    expect(savedGate?.satisfiedBy).toBe("owner:admin");
  });

  it("6. POST /api/runner/runs/[id]/artifacts rejects non-PNG (400) and > 5MB (413), accepts valid PNG and serves via GET /api/admin/artifacts/[id]", async () => {
    const auth = await loginAdmin("198.51.100.60");
    const seeded = await seedClaimedRun("admin-artifacts");
    const runId = seeded.run!.id;

    // Non-PNG -> 400
    const badMimeRes = await uploadArtifactPost(
      makeRequest("POST", `/api/runner/runs/${runId}/artifacts`, {
        token: runnerToken,
        body: {
          kind: "screenshot_desktop",
          content_base64: Buffer.from("<html>not a png</html>", "utf8").toString("base64")
        }
      }),
      { params: Promise.resolve({ id: runId }) }
    );
    expect(badMimeRes.status).toBe(400);

    // > 5MB -> 413
    const hugeBuf = Buffer.concat([TINY_VALID_PNG, Buffer.alloc(5 * 1024 * 1024 + 16, 0)]);
    const hugeRes = await uploadArtifactPost(
      makeRequest("POST", `/api/runner/runs/${runId}/artifacts`, {
        token: runnerToken,
        body: {
          kind: "screenshot_desktop",
          content_base64: hugeBuf.toString("base64")
        }
      }),
      { params: Promise.resolve({ id: runId }) }
    );
    expect(hugeRes.status).toBe(413);

    // Valid PNG -> 201
    const okUploadRes = await uploadArtifactPost(
      makeRequest("POST", `/api/runner/runs/${runId}/artifacts`, {
        token: runnerToken,
        body: {
          kind: "screenshot_desktop",
          content_base64: TINY_VALID_PNG.toString("base64")
        }
      }),
      { params: Promise.resolve({ id: runId }) }
    );
    expect(okUploadRes.status).toBe(201);
    const uploadJson = (await okUploadRes.json()) as {
      artifact: { id: string; run_id: string; kind: string; mime_type: string; size_bytes: number };
    };
    expect(uploadJson.artifact.run_id).toBe(runId);
    expect(uploadJson.artifact.kind).toBe("screenshot_desktop");
    expect(uploadJson.artifact.mime_type).toBe("image/png");
    expect(uploadJson.artifact.size_bytes).toBe(TINY_VALID_PNG.length);

    // Verify stored in run_artifacts
    const [dbArtifact] = await db
      .select({ id: runArtifacts.id, sizeBytes: runArtifacts.sizeBytes })
      .from(runArtifacts)
      .where(eq(runArtifacts.id, uploadJson.artifact.id));
    expect(dbArtifact?.sizeBytes).toBe(TINY_VALID_PNG.length);

    // Serve via GET /api/admin/artifacts/[id] with security headers
    const getRes = await adminArtifactGet(
      makeRequest("GET", `/api/admin/artifacts/${uploadJson.artifact.id}`, {
        cookie: auth.cookie
      }),
      { params: Promise.resolve({ id: uploadJson.artifact.id }) }
    );
    expect(getRes.status).toBe(200);
    expect(getRes.headers.get("content-type")).toBe("image/png");
    expect(getRes.headers.get("x-content-type-options")).toBe("nosniff");
    expect(getRes.headers.get("cache-control")).toBe("private, no-store");
    expect(getRes.headers.get("x-robots-tag")).toContain("noindex");
    const returnedBytes = Buffer.from(await getRes.arrayBuffer());
    expect(returnedBytes.equals(TINY_VALID_PNG)).toBe(true);

    // Verify overview includes artifact metadata (without content_bytes)
    const overviewRes = await adminOverviewGet(
      makeRequest("GET", "/api/admin/overview", { cookie: auth.cookie })
    );
    expect(overviewRes.status).toBe(200);
    const overviewJson = (await overviewRes.json()) as {
      incidents_count: number;
      projects: Array<{
        id: string;
        packages: Array<{
          latest_run: {
            id: string;
            artifacts: Array<{ id: string; content_bytes?: unknown }>;
          } | null;
        }>;
      }>;
    };
    expect(overviewJson.incidents_count).toBe(0);
    const proj = overviewJson.projects.find((p) => p.id === seeded.project.id);
    const art = proj?.packages[0]?.latest_run?.artifacts.find(
      (a) => a.id === uploadJson.artifact.id
    );
    expect(art?.id).toBe(uploadJson.artifact.id);
    expect(art?.content_bytes).toBeUndefined();
  });

  it("7. POST /api/admin/providers/[pool_id]/toggle and POST /api/admin/providers/probe update provider_health with CSRF", async () => {
    const auth = await loginAdmin("198.51.100.70");
    const poolId = `admin-pool-${Date.now()}`;
    createdPoolIds.push(poolId);

    await db.insert(providerHealth).values({
      poolId,
      adapter: "agy",
      family: "google",
      status: "cooldown",
      cooldownUntil: new Date(Date.now() + 600_000),
      remaining5hPct: 40,
      remainingWeeklyPct: 10,
      consecutiveFailures: 3,
      lastError: "429 quota"
    });

    // Toggle to disabled
    const disableRes = await adminProviderTogglePost(
      makeRequest("POST", `/api/admin/providers/${poolId}/toggle`, {
        cookie: auth.cookie,
        csrf: auth.csrf,
        body: { status: "disabled" }
      }),
      { params: Promise.resolve({ pool_id: poolId }) }
    );
    expect(disableRes.status).toBe(200);
    const disableJson = (await disableRes.json()) as { provider: { status: string } };
    expect(disableJson.provider.status).toBe("disabled");

    // Toggle back to healthy -> clears cooldown_until & consecutive_failures
    const enableRes = await adminProviderTogglePost(
      makeRequest("POST", `/api/admin/providers/${poolId}/toggle`, {
        cookie: auth.cookie,
        csrf: auth.csrf,
        body: {}
      }),
      { params: Promise.resolve({ pool_id: poolId }) }
    );
    expect(enableRes.status).toBe(200);
    const enableJson = (await enableRes.json()) as {
      provider: { status: string; cooldown_until: string | null; consecutive_failures: number };
    };
    expect(enableJson.provider.status).toBe("healthy");
    expect(enableJson.provider.cooldown_until).toBeNull();
    expect(enableJson.provider.consecutive_failures).toBe(0);

    // Probe request sets probe_requested_at
    const probeRes = await adminProvidersProbePost(
      makeRequest("POST", "/api/admin/providers/probe", {
        cookie: auth.cookie,
        csrf: auth.csrf,
        body: { pool_id: poolId }
      })
    );
    expect(probeRes.status).toBe(200);
    const [row] = await db
      .select()
      .from(providerHealth)
      .where(eq(providerHealth.poolId, poolId));
    expect(row?.probeRequestedAt).not.toBeNull();
  });

  it("8. CLI 'shipqueue admin hash-password' outputs a valid scrypt hash accepted by verifyAdminPassword", async () => {
    const password = "correct-horse-battery-staple";
    const repoRoot = path.resolve(process.cwd(), "../..");
    const cliEntry = path.join(repoRoot, "apps/runner/src/cli.ts");
    const tsxBin = path.join(repoRoot, "node_modules/.bin/tsx");

    const { stdout, stderr } = await execFileAsync(
      tsxBin,
      [cliEntry, "admin", "hash-password", "--password", password],
      { cwd: repoRoot }
    );

    expect(stderr.trim()).toBe("");
    const hash = stdout.trim();
    expect(hash).toMatch(/^scrypt\$[0-9a-f]+\$[0-9a-f]+$/);
    expect(verifyAdminPassword(password, hash)).toBe(true);
    expect(verifyAdminPassword("wrong-password", hash)).toBe(false);
  });

  it("9. Defect #1: rate limiter uses rightmost X-Forwarded-For hop (ignoring spoofed X-Real-IP when XFF is present, with X-Real-IP fallback)", async () => {
    // 5 failed attempts rotating spoofed left IP while keeping rightmost proxy-appended client IP constant
    for (let i = 1; i <= 5; i += 1) {
      const failRes = await adminLoginPost(
        makeRequest("POST", "/api/admin/auth/login", {
          body: { password: "wrong-password" },
          headers: { "x-forwarded-for": `198.51.100.${i}, 203.0.113.5` }
        })
      );
      expect(failRes.status).toBe(401);
    }

    // 6th attempt with yet another spoofed left IP but same rightmost IP MUST be 429
    const blockedRes = await adminLoginPost(
      makeRequest("POST", "/api/admin/auth/login", {
        body: { password: ADMIN_PASSWORD },
        headers: { "x-forwarded-for": "198.51.100.6, 203.0.113.5" }
      })
    );
    expect(blockedRes.status).toBe(429);

    // Spoofed rotating X-Real-IP MUST NOT bypass rate limit when rightmost X-Forwarded-For hop is constant
    for (let i = 1; i <= 5; i += 1) {
      const res = await adminLoginPost(
        makeRequest("POST", "/api/admin/auth/login", {
          body: { password: "wrong-password" },
          headers: {
            "x-real-ip": `198.51.100.${20 + i}`,
            "x-forwarded-for": `198.51.100.${40 + i}, 203.0.113.77`
          }
        })
      );
      expect(res.status).toBe(401);
    }
    const blockedSpoofedRealIp = await adminLoginPost(
      makeRequest("POST", "/api/admin/auth/login", {
        body: { password: ADMIN_PASSWORD },
        headers: {
          "x-real-ip": "198.51.100.99",
          "x-forwarded-for": "198.51.100.98, 203.0.113.77"
        }
      })
    );
    expect(blockedSpoofedRealIp.status).toBe(429);

    // Fallback to X-Real-IP works when X-Forwarded-For is absent
    for (let i = 1; i <= 5; i += 1) {
      const res = await adminLoginPost(
        makeRequest("POST", "/api/admin/auth/login", {
          body: { password: "wrong-password" },
          headers: { "x-real-ip": "203.0.113.88" }
        })
      );
      expect(res.status).toBe(401);
    }
    const blockedFallbackRealIp = await adminLoginPost(
      makeRequest("POST", "/api/admin/auth/login", {
        body: { password: ADMIN_PASSWORD },
        headers: { "x-real-ip": "203.0.113.88" }
      })
    );
    expect(blockedFallbackRealIp.status).toBe(429);
  });

  it("10. Defect #2: rejects non-http(s) stage_url_template and stage_url (javascript:/data:) fail-closed with 400", async () => {
    const badProjRes = await registerProjectPost(
      makeRequest("POST", "/api/cli/projects/register", {
        body: {
          slug: `bad-url-proj-${Date.now()}`,
          name: "Bad URL Project",
          stage_url_template: "javascript:alert(1)"
        },
        token: CLI_TOKEN
      })
    );
    expect(badProjRes.status).toBe(400);

    const seeded = await seedClaimedRun("bad-stage-url");
    const runId = seeded.run!.id;

    for (const badUrl of ["javascript:alert(1)", "data:text/html,<script>alert(1)</script>", "ftp://example.test/x"]) {
      const badTr = await transitionPost(
        makeRequest("POST", "/api/runner/transition", {
          token: runnerToken,
          body: {
            run_id: runId,
            to_status: "EXECUTING",
            stage_url: badUrl
          }
        })
      );
      expect(badTr.status).toBe(400);
    }
  });

  it("11. Defect #3: artifact upload rejects oversized Content-Length before body read (413) and rejects expired lease in READY_FOR_STAGING (409 LEASE_LOST)", async () => {
    const seeded = await seedClaimedRun("artifact-limits-lease");
    const runId = seeded.run!.id;

    // 11a. Oversized Content-Length header -> immediate 413 even before reading body
    const fakeHugeHeaderReq = new Request(
      `http://127.0.0.1:3200/api/runner/runs/${runId}/artifacts`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${runnerToken}`,
          "content-type": "application/json",
          "content-length": String(20 * 1024 * 1024)
        },
        body: JSON.stringify({
          kind: "screenshot_desktop",
          content_base64: TINY_VALID_PNG.toString("base64")
        })
      }
    );
    const hugeHeaderRes = await uploadArtifactPost(fakeHugeHeaderReq, {
      params: Promise.resolve({ id: runId })
    });
    expect(hugeHeaderRes.status).toBe(413);

    // 11b. Expired lease in READY_FOR_STAGING -> 409 LEASE_LOST
    await db
      .update(runs)
      .set({
        status: "READY_FOR_STAGING",
        leaseExpiresAt: new Date(Date.now() - 60_000)
      })
      .where(eq(runs.id, runId));

    const expiredReadyRes = await uploadArtifactPost(
      makeRequest("POST", `/api/runner/runs/${runId}/artifacts`, {
        token: runnerToken,
        body: {
          kind: "screenshot_desktop",
          content_base64: TINY_VALID_PNG.toString("base64")
        }
      }),
      { params: Promise.resolve({ id: runId }) }
    );
    expect(expiredReadyRes.status).toBe(409);
    const expiredJson = (await expiredReadyRes.json()) as { code: string };
    expect(expiredJson.code).toBe("LEASE_LOST");

    // 11c. Terminal state SHIPPED -> 409 INVALID_STATE_FOR_OPERATION (even with valid runnerId)
    await db
      .update(runs)
      .set({
        status: "SHIPPED",
        leaseExpiresAt: new Date(Date.now() + 60_000)
      })
      .where(eq(runs.id, runId));

    const shippedRes = await uploadArtifactPost(
      makeRequest("POST", `/api/runner/runs/${runId}/artifacts`, {
        token: runnerToken,
        body: {
          kind: "screenshot_desktop",
          content_base64: TINY_VALID_PNG.toString("base64")
        }
      }),
      { params: Promise.resolve({ id: runId }) }
    );
    expect(shippedRes.status).toBe(409);
    const shippedJson = (await shippedRes.json()) as { code: string };
    expect(shippedJson.code).toBe("INVALID_STATE_FOR_OPERATION");
  });

  it("12. Defect #4: GET /api/admin/overview and GET /api/admin/providers redact secrets in premerge_verdict_json, stage_url, and provider last_error", async () => {
    const auth = await loginAdmin("203.0.113.120");
    const seeded = await seedClaimedRun("redact-overview-providers");
    const runId = seeded.run!.id;
    const poolId = `redact-pool-${Date.now()}`;
    createdPoolIds.push(poolId);

    const leakSecret = `sq_leak_canary_${crypto.randomBytes(6).toString("hex")}`;
    await db.insert(providerHealth).values({
      poolId,
      adapter: "opencode",
      family: "deepseek",
      status: "cooldown",
      lastError: `HTTP 429 Authorization: Bearer ${leakSecret} api_key=${leakSecret}`
    });

    await db
      .update(runs)
      .set({
        stageUrl: `https://user:${leakSecret}@stage.example.test/?token=${leakSecret}`,
        premergeVerdictJson: {
          regression: { status: "pass", evidence: `Bearer ${leakSecret} ok` },
          side_effects: { status: "pass", evidence: `SHIPQUEUE_CLI_TOKEN=${CLI_TOKEN}` },
          think_ahead: { status: "pass", evidence: "clean" },
          compatibility: { status: "pass", evidence: "clean" },
          floor_guard: { status: "pass", exit_code: 0, notes: [`api_key=${leakSecret}`] }
        }
      })
      .where(eq(runs.id, runId));

    const overviewRes = await adminOverviewGet(
      makeRequest("GET", "/api/admin/overview", { cookie: auth.cookie })
    );
    expect(overviewRes.status).toBe(200);
    const overviewText = await overviewRes.text();
    expect(overviewText).not.toContain(leakSecret);
    expect(overviewText).not.toContain(CLI_TOKEN);
    expect(overviewText).toContain("[REDACTED]");

    const providersRes = await adminProvidersGet(
      makeRequest("GET", "/api/admin/providers", { cookie: auth.cookie })
    );
    expect(providersRes.status).toBe(200);
    const providersText = await providersRes.text();
    expect(providersText).not.toContain(leakSecret);
    expect(providersText).toContain("[REDACTED]");

    // Also verify write-time redaction in transitionRun for stage_url and premerge_verdict_json
    const writeSeeded = await seedClaimedRun("redact-write-transition");
    const writeRunId = writeSeeded.run!.id;
    const writeSecret = `sq_write_canary_${crypto.randomBytes(6).toString("hex")}`;
    for (const st of ["EXECUTING", "VERIFYING", "PREMERGE"] as const) {
      const tr = await transitionPost(
        makeRequest("POST", "/api/runner/transition", {
          token: runnerToken,
          body: { run_id: writeRunId, to_status: st }
        })
      );
      expect(tr.status).toBe(200);
    }
    const trWithSecrets = await transitionPost(
      makeRequest("POST", "/api/runner/transition", {
        token: runnerToken,
        body: {
          run_id: writeRunId,
          to_status: "READY_FOR_STAGING",
          stage_url: `https://user:${writeSecret}@stage.example.test/app`,
          premerge_verdict_json: {
            regression: { status: "pass", evidence: `Bearer ${writeSecret} passed` },
            side_effects: { status: "pass", evidence: "ok" },
            think_ahead: { status: "pass", evidence: "ok" },
            compatibility: { status: "pass", evidence: "ok" },
            floor_guard: { status: "pass", exit_code: 0, notes: [`api_key=${writeSecret}`] }
          }
        }
      })
    );
    expect(trWithSecrets.status).toBe(200);
    const [dbWrittenRun] = await db.select().from(runs).where(eq(runs.id, writeRunId));
    expect(dbWrittenRun?.stageUrl).not.toContain(writeSecret);
    expect(JSON.stringify(dbWrittenRun?.premergeVerdictJson)).not.toContain(writeSecret);
  });

  it("13. Defect #5: POST /api/admin/runs/decide supports mark_shipped for DEPLOY_UNKNOWN", async () => {
    const auth = await loginAdmin("203.0.113.130");
    const seeded = await seedClaimedRun("deploy-unknown-mark-shipped");
    const runId = seeded.run!.id;

    await db
      .update(runs)
      .set({
        status: "DEPLOY_UNKNOWN",
        runnerId: null,
        leaseExpiresAt: null
      })
      .where(eq(runs.id, runId));
    await db
      .update(packages)
      .set({ status: "DEPLOY_UNKNOWN" })
      .where(eq(packages.id, seeded.packageId));

    const res = await adminDecidePost(
      makeRequest("POST", "/api/admin/runs/decide", {
        cookie: auth.cookie,
        csrf: auth.csrf,
        body: {
          run_id: runId,
          action: "mark_shipped",
          idempotency_key: `admin-mark-shipped-${runId}`
        }
      })
    );
    expect(res.status).toBe(200);
    const json = (await res.json()) as {
      run: { status: string };
      decision: { source: string; actor: string };
    };
    expect(json.run.status).toBe("SHIPPED");
    expect(json.decision.source).toBe("admin");
    expect(json.decision.actor).toBe("owner:admin");
  });

  it("14. UI getAvailableRunActions strictly matches state-machine canTransition across all PACKAGE_RUN_STATUSES", () => {
    const greenVerdict = {
      regression: { status: "pass" as const, evidence: "ok" },
      side_effects: { status: "pass" as const, evidence: "ok" },
      think_ahead: { status: "pass" as const, evidence: "ok" },
      compatibility: { status: "pass" as const, evidence: "ok" },
      floor_guard: { status: "pass" as const, exit_code: 0, notes: ["ok"] }
    };

    for (const status of PACKAGE_RUN_STATUSES) {
      const actions = getAvailableRunActions({
        status,
        head_commit_sha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        stage_verified_sha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        has_contract_migration: false,
        premerge_verdict_json: greenVerdict
      });

      if (actions.canShip) {
        expect(status).toBe("AWAITING_ACCEPTANCE");
        expect(canTransition(status, "SHIPPING")).toBe(true);
      }
      if (actions.canRequestRevision) {
        expect(canTransition(status, "REVISION_QUEUED")).toBe(true);
      }
      if (actions.canSubmitOwnerInput) {
        expect(status).toBe("AWAITING_OWNER_INPUT");
        expect(canTransition(status, "AUDITING")).toBe(true);
      }
      if (actions.canApproveExpand) {
        expect(status).toBe("AWAITING_OWNER_MIGRATION");
        expect(canTransition(status, "SHIPPING")).toBe(true);
      }
      if (actions.canApproveProtected) {
        expect(status).toBe("BLOCKED");
        expect(canTransition(status, "VERIFYING")).toBe(true);
      }
      if (actions.canPause) {
        expect(canTransition(status, "PAUSED")).toBe(true);
      }
      if (actions.canResume) {
        const resumeTargetOk =
          status === "SHIP_LOCK_BUSY"
            ? canTransition(status, "SHIPPING")
            : canTransition(status, "EXECUTING") || canTransition(status, "AUDITING");
        expect(resumeTargetOk).toBe(true);
      }
      if (actions.canRetry) {
        const retryTargetOk =
          status === "SHIP_LOCK_BUSY"
            ? canTransition(status, "SHIPPING")
            : canTransition(status, "QUEUED") || canTransition(status, "EXECUTING");
        expect(retryTargetOk).toBe(true);
      }
      if (actions.canRescope) {
        expect(status).toBe("NEEDS_RESCOPE");
        expect(canTransition(status, "QUEUED")).toBe(true);
      }
      if (actions.canMarkShipped) {
        expect(status).toBe("DEPLOY_UNKNOWN");
        expect(canTransition(status, "SHIPPED")).toBe(true);
      }
      if (actions.canRollback) {
        expect(status).toBe("DEPLOY_UNKNOWN");
        expect(canTransition(status, "FAILED")).toBe(true);
      }
      if (actions.canCancel) {
        expect(canTransition(status, "CANCELLED")).toBe(true);
      }
    }

    // Explicit regression assertions for Round 2 skeptic findings
    const readyStageActions = getAvailableRunActions({
      status: "READY_FOR_STAGING",
      head_commit_sha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      stage_verified_sha: null,
      has_contract_migration: false,
      premerge_verdict_json: greenVerdict
    });
    expect(readyStageActions.canRequestRevision).toBe(false);

    const blockedActions = getAvailableRunActions({
      status: "BLOCKED",
      head_commit_sha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      stage_verified_sha: null,
      has_contract_migration: false,
      premerge_verdict_json: null
    });
    expect(blockedActions.canRequestRevision).toBe(false);

    const shippingActions = getAvailableRunActions({
      status: "SHIPPING",
      head_commit_sha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      stage_verified_sha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      has_contract_migration: false,
      premerge_verdict_json: greenVerdict
    });
    expect(shippingActions.canCancel).toBe(false);
    expect(shippingActions.canPause).toBe(false);

    const deployUnknownContractActions = getAvailableRunActions({
      status: "DEPLOY_UNKNOWN",
      head_commit_sha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      stage_verified_sha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      has_contract_migration: true,
      premerge_verdict_json: greenVerdict
    });
    expect(deployUnknownContractActions.canMarkShipped).toBe(true);
    expect(deployUnknownContractActions.canRollback).toBe(false);
    expect(deployUnknownContractActions.canCancel).toBe(true);
  });
});
