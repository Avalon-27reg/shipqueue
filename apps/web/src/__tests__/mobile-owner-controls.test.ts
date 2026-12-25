import crypto from "node:crypto";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { eq, sql } from "drizzle-orm";
import {
  appendRunEventTx,
  createDbClient,
  getTestDatabaseUrl,
  projects,
  runners,
  runs,
  stepCheckpoints
} from "@shipqueue/db";
import { POST as registerProjectPost } from "../app/api/cli/projects/register/route";
import { POST as importPackagesPost } from "../app/api/cli/packages/import/route";
import { POST as cliGateSatisfyPost } from "../app/api/cli/gates/satisfy/route";
import { POST as claimPost } from "../app/api/runner/claim/route";
import { POST as heartbeatPost } from "../app/api/runner/heartbeat/route";
import { POST as shipCompletePost } from "../app/api/runner/ship-complete/route";
import { GET as runnerStatusGet } from "../app/api/runner/status/route";
import { POST as adminLoginPost } from "../app/api/admin/auth/login/route";
import { GET as adminOverviewGet } from "../app/api/admin/overview/route";
import { POST as adminGateSatisfyPost } from "../app/api/admin/gates/satisfy/route";
import { POST as adminQueuePausePost } from "../app/api/admin/queue/pause/route";
import { POST as cliQueuePausePost } from "../app/api/cli/queue/pause/route";
import { hashAdminPassword, resetAdminLoginRateLimiter } from "../lib/admin-auth";
import type { AdminOverviewResponseDto } from "../lib/admin-service";
import { AdminDashboardClient } from "../app/admin/admin-dashboard-client";
import { AdminRunDetail } from "../app/admin/admin-run-detail";

vi.mock("next/navigation", () => ({
  useRouter: () => ({
    replace: vi.fn(),
    refresh: vi.fn(),
    push: vi.fn()
  })
}));

(globalThis as unknown as { React: typeof React }).React = React;

const TEST_DATABASE_URL = getTestDatabaseUrl();
const CLI_TOKEN = `mob-test-cli-${crypto.randomBytes(8).toString("hex")}`;
const BRIDGE_TOKEN = `mob-test-bridge-${crypto.randomBytes(8).toString("hex")}`;
const ADMIN_PASSWORD = `mob-owner-pass-${crypto.randomBytes(6).toString("hex")}`;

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

describe("Mobile owner controls: external_gates.resolution_note, queue_paused, and /admin mobile UI", () => {
  const { db, pool } = createDbClient(TEST_DATABASE_URL);
  const createdProjectIds: string[] = [];
  const createdRunnerIds: string[] = [];
  const runnerToken = `mob-test-runner-${crypto.randomBytes(12).toString("hex")}`;
  let runnerId = "";

  const prevDbUrl = process.env.DATABASE_URL;
  const prevCliToken = process.env.SHIPQUEUE_CLI_TOKEN;
  const prevBridgeToken = process.env.SHIPQUEUE_BRIDGE_TOKEN;
  const prevAdminHash = process.env.SHIPQUEUE_ADMIN_PASSWORD_HASH;
  const prevCookieSecure = process.env.SHIPQUEUE_COOKIE_SECURE;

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
    process.env.SHIPQUEUE_BRIDGE_TOKEN = BRIDGE_TOKEN;
    process.env.SHIPQUEUE_ADMIN_PASSWORD_HASH = hashAdminPassword(ADMIN_PASSWORD);
    process.env.SHIPQUEUE_COOKIE_SECURE = "false";

    const [r] = await db
      .insert(runners)
      .values({
        name: `mob-runner-${crypto.randomBytes(4).toString("hex")}`,
        tokenHash: sha256(runnerToken)
      })
      .returning();
    runnerId = r!.id;
    createdRunnerIds.push(runnerId);
  });

  beforeEach(async () => {
    resetAdminLoginRateLimiter();
    await db.execute(sql`DELETE FROM system_state WHERE key IN ('queue_paused', 'draining')`);
    await db
      .update(runs)
      .set({ runnerId: null, leaseExpiresAt: null })
      .where(eq(runs.runnerId, runnerId));
  });

  afterEach(async () => {
    await db.execute(sql`DELETE FROM system_state WHERE key IN ('queue_paused', 'draining')`);
  });

  afterAll(async () => {
    await db.execute(sql`DELETE FROM system_state WHERE key IN ('queue_paused', 'draining')`);
    for (const pid of createdProjectIds) {
      await db.delete(projects).where(eq(projects.id, pid));
    }
    for (const rid of createdRunnerIds) {
      await db.delete(runners).where(eq(runners.id, rid));
    }

    if (prevDbUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = prevDbUrl;
    if (prevCliToken === undefined) delete process.env.SHIPQUEUE_CLI_TOKEN;
    else process.env.SHIPQUEUE_CLI_TOKEN = prevCliToken;
    if (prevBridgeToken === undefined) delete process.env.SHIPQUEUE_BRIDGE_TOKEN;
    else process.env.SHIPQUEUE_BRIDGE_TOKEN = prevBridgeToken;
    if (prevAdminHash === undefined) delete process.env.SHIPQUEUE_ADMIN_PASSWORD_HASH;
    else process.env.SHIPQUEUE_ADMIN_PASSWORD_HASH = prevAdminHash;
    if (prevCookieSecure === undefined) delete process.env.SHIPQUEUE_COOKIE_SECURE;
    else process.env.SHIPQUEUE_COOKIE_SECURE = prevCookieSecure;

    await pool.end();
  });

  it("1. stores redacted resolution_note on external_gates via CLI/Admin and delivers external_gates in claim + admin overview + open_questions", async () => {
    const slug = `acme-crm-gate-${crypto.randomBytes(4).toString("hex")}`;
    const regRes = await registerProjectPost(
      makeRequest("POST", "/api/cli/projects/register", {
        token: CLI_TOKEN,
        body: { slug, name: "Acme CRM Mobile" }
      })
    );
    expect(regRes.status).toBe(200);
    const projectId = ((await regRes.json()) as { project: { id: string } }).project.id;
    createdProjectIds.push(projectId);

    const impRes = await importPackagesPost(
      makeRequest("POST", "/api/cli/packages/import", {
        token: CLI_TOKEN,
        body: {
          project_slug: slug,
          packages: [
            {
              key: "pkg-01",
              title: "Billing webhook setup",
              plan_path: "plans/pkg-01.md",
              priority_score: 100,
              depends_on: [],
              external_gates: ["Confirm webhook port", "Confirm feature flag"]
            }
          ]
        }
      })
    );
    expect(impRes.status).toBe(200);
    const impBody = (await impRes.json()) as {
      external_gates: Array<{ id: string; label: string }>;
    };
    expect(impBody.external_gates).toHaveLength(2);
    const [gate1, gate2] = impBody.external_gates;

    // Satisfy gate 1 via CLI/Bridge with resolution_note containing a secret
    const sat1 = await cliGateSatisfyPost(
      makeRequest("POST", "/api/cli/gates/satisfy", {
        token: BRIDGE_TOKEN,
        body: {
          gate_id: gate1!.id,
          satisfied_by: "telegram:101",
          resolution_note: `Use port 8443 and token=${BRIDGE_TOKEN}`
        }
      })
    );
    expect(sat1.status).toBe(200);
    const sat1Body = (await sat1.json()) as {
      gate: { resolution_note: string | null; status: string };
    };
    expect(sat1Body.gate.status).toBe("satisfied");
    expect(sat1Body.gate.resolution_note).toContain("Use port 8443");
    expect(sat1Body.gate.resolution_note).not.toContain(BRIDGE_TOKEN);
    expect(sat1Body.gate.resolution_note).toContain("[REDACTED]");

    // Satisfy gate 2 via /api/admin/gates/satisfy with resolution_note
    const { cookie, csrf } = await loginAdmin();
    const sat2 = await adminGateSatisfyPost(
      makeRequest("POST", "/api/admin/gates/satisfy", {
        cookie,
        csrf,
        body: {
          gate_id: gate2!.id,
          resolution_note: "Enable flag ACME_BILLING_V2=true"
        }
      })
    );
    expect(sat2.status).toBe(200);
    const sat2Body = (await sat2.json()) as {
      gate: { resolution_note: string | null; satisfied_by: string };
    };
    expect(sat2Body.gate.satisfied_by).toBe("owner:admin");
    expect(sat2Body.gate.resolution_note).toBe("Enable flag ACME_BILLING_V2=true");

    // Claim work -> receives external_gates with resolution_note ordered by created_at ASC
    const claimRes = await claimPost(
      makeRequest("POST", "/api/runner/claim", {
        token: runnerToken,
        body: { project_slugs: [slug] }
      })
    );
    expect(claimRes.status).toBe(200);
    const claimBody = (await claimRes.json()) as {
      claimed: boolean;
      run: { id: string };
      external_gates?: Array<{ id: string; label: string; resolution_note: string | null }>;
    };
    expect(claimBody.claimed).toBe(true);
    expect(claimBody.external_gates).toHaveLength(2);
    expect(claimBody.external_gates?.[0]?.resolution_note).toContain("Use port 8443");
    expect(claimBody.external_gates?.[1]?.resolution_note).toBe(
      "Enable flag ACME_BILLING_V2=true"
    );

    // Emit audit.needs_owner_input event and owner_input checkpoint, then inspect /api/admin/overview
    await db.transaction(async (tx) => {
      await appendRunEventTx(tx, {
        runId: claimBody.run.id,
        projectId,
        eventType: "audit.needs_owner_input",
        level: "warn",
        message: "Auditor requested owner clarification",
        payloadJson: {
          open_questions: [
            "Какой таймаут ставить на вебхук?",
            "Проверьте ключ api_key=supersecret987654"
          ]
        }
      });
    });
    await db.insert(stepCheckpoints).values({
      runId: claimBody.run.id,
      stepKey: "owner_input",
      payloadJson: { response: "Таймаут 15 секунд", at: new Date().toISOString() }
    });

    const ovRes = await adminOverviewGet(
      makeRequest("GET", "/api/admin/overview", { cookie })
    );
    expect(ovRes.status).toBe(200);
    const ovBody = (await ovRes.json()) as AdminOverviewResponseDto & {
      projects: Array<{
        packages: Array<{
          external_gates: Array<{ resolution_note: string | null }>;
          latest_run: { open_questions?: string[] } | null;
        }>;
      }>;
    };
    const proj = ovBody.projects.find((p) => p.id === projectId)!;
    expect(proj.packages[0]?.external_gates[1]?.resolution_note).toBe(
      "Enable flag ACME_BILLING_V2=true"
    );
    expect(proj.packages[0]?.latest_run?.open_questions).toEqual([
      "Какой таймаут ставить на вебхук?",
      "Проверьте ключ api_key=[REDACTED]"
    ]);
  });

  it("2. enforces durable global queue_paused across /api/admin/queue/pause, /api/cli/queue/pause, /api/runner/claim, and /api/runner/status without interrupting active SHIPPING", async () => {
    const slug = `acme-crm-pause-${crypto.randomBytes(4).toString("hex")}`;
    const regRes = await registerProjectPost(
      makeRequest("POST", "/api/cli/projects/register", {
        token: CLI_TOKEN,
        body: { slug, name: "Acme Queue Pause" }
      })
    );
    const projectId = ((await regRes.json()) as { project: { id: string } }).project.id;
    createdProjectIds.push(projectId);

    await importPackagesPost(
      makeRequest("POST", "/api/cli/packages/import", {
        token: CLI_TOKEN,
        body: {
          project_slug: slug,
          packages: [
            {
              key: "pkg-ship",
              title: "Active shipping package",
              plan_path: "plans/pkg-ship.md",
              priority_score: 200,
              depends_on: [],
              external_gates: []
            },
            {
              key: "pkg-next",
              title: "Queued package blocked by pause",
              plan_path: "plans/pkg-next.md",
              priority_score: 100,
              depends_on: [],
              external_gates: []
            }
          ]
        }
      })
    );

    // Claim pkg-ship and move it into active SHIPPING
    const claim1 = await claimPost(
      makeRequest("POST", "/api/runner/claim", {
        token: runnerToken,
        body: { project_slugs: [slug] }
      })
    );
    const claim1Body = (await claim1.json()) as {
      claimed: true;
      run: { id: string; package_id: string };
    };
    expect(claim1Body.claimed).toBe(true);
    await db
      .update(runs)
      .set({
        status: "SHIPPING",
        runnerId,
        leaseExpiresAt: new Date(Date.now() + 90_000)
      })
      .where(eq(runs.id, claim1Body.run.id));

    // Runner token MUST be rejected on /api/cli/queue/pause
    const badAuth = await cliQueuePausePost(
      makeRequest("POST", "/api/cli/queue/pause", {
        token: runnerToken,
        body: { paused: true }
      })
    );
    expect(badAuth.status).toBe(401);

    // Pause via /api/cli/queue/pause using BRIDGE_TOKEN
    const pauseCli = await cliQueuePausePost(
      makeRequest("POST", "/api/cli/queue/pause", {
        token: BRIDGE_TOKEN,
        body: {
          paused: true,
          actor: "telegram:777",
          reason: `Уехал в дорогу token=${CLI_TOKEN}`
        }
      })
    );
    expect(pauseCli.status).toBe(200);
    const pauseCliBody = (await pauseCli.json()) as {
      queue_paused: {
        paused: boolean;
        paused_by: string | null;
        paused_at: string | null;
        reason: string | null;
      };
    };
    expect(pauseCliBody.queue_paused.paused).toBe(true);
    expect(pauseCliBody.queue_paused.paused_by).toBe("telegram:777");
    expect(pauseCliBody.queue_paused.reason).toContain("Уехал в дорогу");
    expect(pauseCliBody.queue_paused.reason).not.toContain(CLI_TOKEN);

    // Runner status reports queue_paused
    const stRes = await runnerStatusGet(
      makeRequest("GET", "/api/runner/status", { token: runnerToken })
    );
    const stBody = (await stRes.json()) as {
      queue_paused?: { paused: boolean; reason: string | null };
    };
    expect(stBody.queue_paused?.paused).toBe(true);

    // Active SHIPPING run still heartbeats and completes ship cleanly while queue_paused=true
    const hbRes = await heartbeatPost(
      makeRequest("POST", "/api/runner/heartbeat", {
        token: runnerToken,
        body: { run_id: claim1Body.run.id }
      })
    );
    expect(hbRes.status).toBe(200);

    const shipRes = await shipCompletePost(
      makeRequest("POST", "/api/runner/ship-complete", {
        token: runnerToken,
        body: {
          run_id: claim1Body.run.id,
          project_id: projectId,
          package_id: claim1Body.run.package_id
        }
      })
    );
    expect(shipRes.status).toBe(200);

    // Next queued package pkg-next is NOT claimed while queue_paused.paused === true
    const blockedClaim = await claimPost(
      makeRequest("POST", "/api/runner/claim", {
        token: runnerToken,
        body: { project_slugs: [slug] }
      })
    );
    expect(((await blockedClaim.json()) as { claimed: boolean }).claimed).toBe(false);

    // Unpause via /api/admin/queue/pause (requires CSRF)
    const { cookie, csrf } = await loginAdmin();
    const noCsrf = await adminQueuePausePost(
      makeRequest("POST", "/api/admin/queue/pause", {
        cookie,
        body: { paused: false }
      })
    );
    expect(noCsrf.status).toBe(403);

    const resumeAdmin = await adminQueuePausePost(
      makeRequest("POST", "/api/admin/queue/pause", {
        cookie,
        csrf,
        body: { paused: false }
      })
    );
    expect(resumeAdmin.status).toBe(200);

    // Now pkg-next claims cleanly!
    const unblockedClaim = await claimPost(
      makeRequest("POST", "/api/runner/claim", {
        token: runnerToken,
        body: { project_slugs: [slug] }
      })
    );
    expect(((await unblockedClaim.json()) as { claimed: boolean }).claimed).toBe(true);
  });

  it("3. renders mobile-friendly /admin controls: global queue pause banner/button, open_questions list, and gate resolution_note input/display", () => {
    const nowIso = "2026-12-24T12:00:00.000Z";
    const pkgItem = {
      id: "pkg-mob-1",
      project_id: "proj-mob-1",
      key: "pkg-01",
      title: "Mobile checkout",
      plan_path: "plans/pkg-01.md",
      audit_path: null,
      status: "AWAITING_OWNER_INPUT" as const,
      priority_score: 50,
      destructive_gate: false,
      created_at: nowIso,
      updated_at: nowIso,
      external_gates: [
        {
          id: "gate-open-1",
          package_id: "pkg-mob-1",
          label: "Указать домен коллбэка",
          status: "pending" as const,
          satisfied_by: null,
          satisfied_at: null,
          resolution_note: null,
          created_at: nowIso
        },
        {
          id: "gate-done-1",
          package_id: "pkg-mob-1",
          label: "Выбрать валюту по умолчанию",
          status: "satisfied" as const,
          satisfied_by: "owner:admin",
          satisfied_at: nowIso,
          resolution_note: "Используем RUB для всех тарифов",
          created_at: nowIso
        }
      ],
      latest_run: {
        id: "run-mob-1",
        package_id: "pkg-mob-1",
        project_id: "proj-mob-1",
        status: "AWAITING_OWNER_INPUT" as const,
        attempt_no: 1,
        revision_no: 0,
        runner_id: null,
        lease_expires_at: null,
        base_trunk_sha: "1111111",
        head_commit_sha: null,
        stage_verified_sha: null,
        plan_sha256: null,
        stage_url: null,
        rollback_target_sha: null,
        min_compatible_rollback_sha: null,
        has_contract_migration: false,
        premerge_verdict_json: null,
        created_at: nowIso,
        updated_at: nowIso,
        phases: [],
        artifacts: [],
        open_questions: [
          "Нужна ли поддержка гостевой оплаты?",
          "Какой лимит попыток списания?"
        ],
        checkpoints: [
          {
            step_key: "owner_input",
            commit_sha: null,
            payload_json: { response: "Гостевая оплата выключена", at: nowIso }
          }
        ]
      }
    };

    const pausedOverview = {
      projects: [
        {
          id: "proj-mob-1",
          slug: "acme-crm",
          name: "Acme CRM",
          stage_url_template: null,
          active_staging_run_id: null,
          last_event_seq: 1,
          created_at: nowIso,
          packages: [pkgItem],
          open_gates: [
            {
              ...pkgItem.external_gates[0]!,
              package_key: "pkg-01",
              package_title: "Mobile checkout"
            }
          ]
        }
      ],
      active_runs: [],
      providers: [],
      runners: [{ id: "r1", name: "main", last_seen_at: nowIso, online: true }],
      incidents_count: 0,
      queue_paused: {
        paused: true,
        paused_by: "owner:admin",
        paused_at: nowIso,
        reason: "Ночное окно"
      },
      server_time: nowIso
    } as unknown as AdminOverviewResponseDto;

    const pausedHtml = renderToStaticMarkup(
      React.createElement(AdminDashboardClient, {
        initialOverview: pausedOverview,
        initialCsrfToken: "csrf-test"
      })
    );

    expect(pausedHtml).toContain(
      "Конвейер стоит на глобальной паузе - новые пакеты не берутся в работу, пока вы не снимете паузу"
    );
    expect(pausedHtml).toContain("Снять очередь с паузы");
    expect(pausedHtml).toContain("Решение / параметры для агента (необязательно)");
    expect(pausedHtml).toContain("Сохранить и закрыть гейт");
    expect(pausedHtml).toContain("Нужна ли поддержка гостевой оплаты?");
    expect(pausedHtml).toContain("Какой лимит попыток списания?");
    expect(pausedHtml).toContain("Гостевая оплата выключена");
    expect(pausedHtml).toContain("Используем RUB для всех тарифов");
    expect(pausedHtml).toContain("text-base sm:text-xs");
    expect(pausedHtml).toContain("px-4 sm:px-6");

    const activeOverview = {
      ...pausedOverview,
      queue_paused: {
        paused: false,
        paused_by: null,
        paused_at: null,
        reason: null
      }
    } as unknown as AdminOverviewResponseDto;

    const activeHtml = renderToStaticMarkup(
      React.createElement(AdminDashboardClient, {
        initialOverview: activeOverview,
        initialCsrfToken: "csrf-test"
      })
    );
    expect(activeHtml).toContain("Пауза очереди");
    expect(activeHtml).not.toContain("Снять очередь с паузы");

    const detailNoRunHtml = renderToStaticMarkup(
      React.createElement(AdminRunDetail, {
        pkg: { ...pkgItem, latest_run: null },
        projectName: "Acme CRM",
        projectSlug: "acme-crm",
        csrfToken: "csrf-test",
        onActionCompleted: async () => undefined,
        onAuthExpired: () => undefined
      })
    );
    expect(detailNoRunHtml).toContain("Указать домен коллбэка");
    expect(detailNoRunHtml).toContain("Используем RUB для всех тарифов");
  });

  it("4. renders actionError/actionSuccess banners on QUEUED packages without run (!run) and resets ownerInputReply only on (pkg.id, run?.id) change", async () => {
    const fsMod = await import("node:fs/promises");
    const pathMod = await import("node:path");
    const nowIso = "2026-12-24T12:00:00.000Z";

    const queuedPkg = {
      id: "pkg-queued-1",
      project_id: "proj-mob-1",
      key: "pkg-queued",
      title: "Queued package with open gate",
      plan_path: "plans/pkg-queued.md",
      audit_path: null,
      status: "QUEUED" as const,
      priority_score: 10,
      destructive_gate: false,
      created_at: nowIso,
      updated_at: nowIso,
      external_gates: [
        {
          id: "gate-q-1",
          package_id: "pkg-queued-1",
          label: "Настроить DNS",
          status: "pending" as const,
          satisfied_by: null,
          satisfied_at: null,
          resolution_note: null,
          created_at: nowIso
        }
      ],
      latest_run: null
    };

    const htmlWithError = renderToStaticMarkup(
      React.createElement(
        AdminRunDetail as unknown as React.ComponentType<Record<string, unknown>>,
        {
          pkg: queuedPkg,
          projectName: "Acme CRM",
          projectSlug: "acme-crm",
          csrfToken: "csrf-test",
          initialActionError: "Не удалось закрыть гейт (500)",
          initialActionSuccess: "Решение по внешнему гейту сохранено",
          onActionCompleted: async () => undefined,
          onAuthExpired: () => undefined
        }
      )
    );

    expect(htmlWithError).toContain("Запуск по этому пакету ещё не стартовал");
    expect(htmlWithError).toContain("Не удалось закрыть гейт (500)");
    expect(htmlWithError).toContain("Решение по внешнему гейту сохранено");

    const detailSrc = await fsMod.readFile(
      pathMod.resolve(process.cwd(), "src/app/admin/admin-run-detail.tsx"),
      "utf8"
    );
    expect(detailSrc).toMatch(
      /useEffect\(\(\)\s*=>\s*\{\s*setOwnerInputReply\(""\);\s*\},\s*\[pkg\.id,\s*run\?\.id\]\)/
    );
  });
});
