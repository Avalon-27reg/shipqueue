import crypto from "node:crypto";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { eq, sql } from "drizzle-orm";
import {
  createDbClient,
  externalGates,
  getTestDatabaseUrl,
  packages,
  projects,
  runners,
  runs
} from "@shipqueue/db";
import { POST as registerProjectPost } from "../app/api/cli/projects/register/route";
import { POST as importPackagesPost } from "../app/api/cli/packages/import/route";
import { POST as cliGateSatisfyPost } from "../app/api/cli/gates/satisfy/route";
import { GET as pendingCardsGet } from "../app/api/runner/pending-cards/route";
import { POST as adminLoginPost } from "../app/api/admin/auth/login/route";
import { GET as adminOverviewGet } from "../app/api/admin/overview/route";
import { POST as adminGateSatisfyPost } from "../app/api/admin/gates/satisfy/route";
import { hashAdminPassword, resetAdminLoginRateLimiter } from "../lib/admin-auth";
import type { AdminOverviewResponseDto } from "../lib/admin-service";
import { AdminDashboardClient } from "../app/admin/admin-dashboard-client";
import { AdminGateCard } from "../app/admin/admin-gate-card";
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
const CLI_TOKEN = `guide-cli-${crypto.randomBytes(8).toString("hex")}`;
const ADMIN_PASSWORD = `guide-admin-${crypto.randomBytes(6).toString("hex")}`;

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

describe("Human gate guidance, dependency-aware urgency, and calm /admin gate UX", () => {
  const { db, pool } = createDbClient(TEST_DATABASE_URL);
  const createdProjectIds: string[] = [];
  const createdRunnerIds: string[] = [];
  const runnerToken = `guide-runner-${crypto.randomBytes(10).toString("hex")}`;

  const prevDbUrl = process.env.DATABASE_URL;
  const prevCliToken = process.env.SHIPQUEUE_CLI_TOKEN;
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
    process.env.SHIPQUEUE_ADMIN_PASSWORD_HASH = hashAdminPassword(ADMIN_PASSWORD);
    process.env.SHIPQUEUE_COOKIE_SECURE = "false";

    const [r] = await db
      .insert(runners)
      .values({
        name: `guide-runner-${crypto.randomBytes(4).toString("hex")}`,
        tokenHash: sha256(runnerToken)
      })
      .returning();
    createdRunnerIds.push(r!.id);
  });

  beforeEach(async () => {
    resetAdminLoginRateLimiter();
    await db.execute(sql`DELETE FROM system_state WHERE key IN ('queue_paused', 'draining')`);
  });

  afterAll(async () => {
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
    if (prevAdminHash === undefined) delete process.env.SHIPQUEUE_ADMIN_PASSWORD_HASH;
    else process.env.SHIPQUEUE_ADMIN_PASSWORD_HASH = prevAdminHash;
    if (prevCookieSecure === undefined) delete process.env.SHIPQUEUE_COOKIE_SECURE;
    else process.env.SHIPQUEUE_COOKIE_SECURE = prevCookieSecure;

    await pool.end();
  });

  it("1. imports structured & legacy gates, updates guidance on re-import without losing status/note, auto-applies default_decision, and allows editing satisfied gates", async () => {
    const slug = `acme-guidance-${crypto.randomBytes(4).toString("hex")}`;
    const regRes = await registerProjectPost(
      makeRequest("POST", "/api/cli/projects/register", {
        token: CLI_TOKEN,
        body: { slug, name: "Acme Guidance App" }
      })
    );
    expect(regRes.status).toBe(200);
    const projectId = ((await regRes.json()) as { project: { id: string } }).project.id;
    createdProjectIds.push(projectId);

    const imp1 = await importPackagesPost(
      makeRequest("POST", "/api/cli/packages/import", {
        token: CLI_TOKEN,
        body: {
          project_slug: slug,
          packages: [
            {
              key: "pkg-01",
              title: "Core schema",
              plan_path: "plans/01.md",
              depends_on: [],
              external_gates: [
                {
                  label: "Режим хранения черновиков",
                  description: "Нужно выбрать срок автоочистки неоплаченных черновиков.",
                  default_decision: "Хранить 30 дней и архивировать",
                  options: [
                    "Хранить 30 дней и архивировать",
                    "Хранить 90 дней без удаления"
                  ]
                },
                "Подтвердить резервный копировщик"
              ]
            }
          ]
        }
      })
    );
    expect(imp1.status).toBe(200);
    const imp1Body = (await imp1.json()) as {
      external_gates: Array<{ id: string; label: string }>;
    };
    const structuredGateId = imp1Body.external_gates.find(
      (g) => g.label === "Режим хранения черновиков"
    )!.id;
    const stringGateId = imp1Body.external_gates.find(
      (g) => g.label === "Подтвердить резервный копировщик"
    )!.id;

    // Close structured gate WITHOUT resolution_note -> automatically persists redacted default_decision!
    const satDefault = await cliGateSatisfyPost(
      makeRequest("POST", "/api/cli/gates/satisfy", {
        token: CLI_TOKEN,
        body: {
          gate_id: structuredGateId,
          satisfied_by: "owner:telegram"
        }
      })
    );
    expect(satDefault.status).toBe(200);
    const satDefaultBody = (await satDefault.json()) as {
      gate: {
        status: string;
        resolution_note: string | null;
        description: string | null;
        default_decision: string | null;
        options: string[];
      };
    };
    expect(satDefaultBody.gate.status).toBe("satisfied");
    expect(satDefaultBody.gate.resolution_note).toBe("Хранить 30 дней и архивировать");
    expect(satDefaultBody.gate.description).toBe(
      "Нужно выбрать срок автоочистки неоплаченных черновиков."
    );
    expect(satDefaultBody.gate.options).toEqual([
      "Хранить 30 дней и архивировать",
      "Хранить 90 дней без удаления"
    ]);

    // Owner changes decision on already-satisfied gate via /api/admin/gates/satisfy
    const { cookie, csrf } = await loginAdmin();
    const editSat = await adminGateSatisfyPost(
      makeRequest("POST", "/api/admin/gates/satisfy", {
        cookie,
        csrf,
        body: {
          gate_id: structuredGateId,
          resolution_note: "Хранить 90 дней без удаления"
        }
      })
    );
    expect(editSat.status).toBe(200);
    const editSatBody = (await editSat.json()) as {
      gate: { status: string; resolution_note: string | null };
    };
    expect(editSatBody.gate.status).toBe("satisfied");
    expect(editSatBody.gate.resolution_note).toBe("Хранить 90 дней без удаления");

    // Re-importing with updated description/options preserves satisfied status & owner resolution_note
    const imp2 = await importPackagesPost(
      makeRequest("POST", "/api/cli/packages/import", {
        token: CLI_TOKEN,
        body: {
          project_slug: slug,
          packages: [
            {
              key: "pkg-01",
              title: "Core schema",
              plan_path: "plans/01.md",
              depends_on: [],
              external_gates: [
                {
                  label: "Режим хранения черновиков",
                  description: "Обновлённое пояснение для владельца.",
                  default_decision: "Хранить 30 дней и архивировать",
                  options: [
                    "Хранить 30 дней и архивировать",
                    "Хранить 90 дней без удаления",
                    "Удалять через 14 дней"
                  ]
                },
                {
                  label: "Подтвердить резервный копировщик",
                  description: "Пояснение для второго вопроса",
                  default_decision: "Ежедневный снимок в 03:00",
                  options: ["Ежедневный снимок в 03:00"]
                }
              ]
            }
          ]
        }
      })
    );
    expect(imp2.status).toBe(200);

    // Satisfying stringGateId with explicit use_default: false keeps resolution_note null
    const satNoDefault = await cliGateSatisfyPost(
      makeRequest("POST", "/api/cli/gates/satisfy", {
        token: CLI_TOKEN,
        body: {
          gate_id: stringGateId,
          satisfied_by: "owner:cli",
          use_default: false
        }
      })
    );
    expect(satNoDefault.status).toBe(200);
    const satNoDefaultBody = (await satNoDefault.json()) as {
      gate: { resolution_note: string | null; default_decision: string | null };
    };
    expect(satNoDefaultBody.gate.default_decision).toBe("Ежедневный снимок в 03:00");
    expect(satNoDefaultBody.gate.resolution_note).toBeNull();

    const ovRes = await adminOverviewGet(
      makeRequest("GET", "/api/admin/overview", { cookie })
    );
    const ovBody = (await ovRes.json()) as AdminOverviewResponseDto;
    const proj = ovBody.projects.find((p) => p.id === projectId)!;
    const g1 = proj.packages[0]!.external_gates.find((g) => g.id === structuredGateId)!;
    expect(g1.status).toBe("satisfied");
    expect(g1.resolution_note).toBe("Хранить 90 дней без удаления");
    expect(g1.description).toBe("Обновлённое пояснение для владельца.");
    expect(g1.options).toHaveLength(3);
  });

  it("2. computes waiting_on_keys & is_blocking_now from package_dependencies and filters future gates out of default pending-cards until upstream packages are SHIPPED", async () => {
    const slug = `acme-dag-gates-${crypto.randomBytes(4).toString("hex")}`;
    const regRes = await registerProjectPost(
      makeRequest("POST", "/api/cli/projects/register", {
        token: CLI_TOKEN,
        body: { slug, name: "Acme DAG Gates" }
      })
    );
    const projectId = ((await regRes.json()) as { project: { id: string } }).project.id;
    createdProjectIds.push(projectId);

    const impRes = await importPackagesPost(
      makeRequest("POST", "/api/cli/packages/import", {
        token: CLI_TOKEN,
        body: {
          project_slug: slug,
          packages: [
            {
              key: "mod-01",
              title: "Base foundation",
              plan_path: "plans/mod-01.md",
              priority_score: 100,
              depends_on: [],
              external_gates: []
            },
            {
              key: "mod-02",
              title: "Billing service",
              plan_path: "plans/mod-02.md",
              priority_score: 80,
              depends_on: ["mod-01"],
              external_gates: [
                {
                  label: "Выбрать валюту расчётов",
                  description: "Определяет основную валюту счетов.",
                  default_decision: "RUB",
                  options: ["RUB", "USD"]
                }
              ]
            },
            {
              key: "mod-03",
              title: "Analytics export",
              plan_path: "plans/mod-03.md",
              priority_score: 60,
              depends_on: ["mod-01", "mod-02"],
              external_gates: ["Подтвердить формат выгрузки"]
            }
          ]
        }
      })
    );
    expect(impRes.status).toBe(200);

    // Default /api/runner/pending-cards MUST NOT return future gates while mod-01 is not SHIPPED
    const defaultPendingRes = await pendingCardsGet(
      makeRequest("GET", `/api/runner/pending-cards?project_slugs=${slug}`, {
        token: runnerToken
      })
    );
    expect(defaultPendingRes.status).toBe(200);
    const defaultPending = (await defaultPendingRes.json()) as {
      pending_gates: Array<{ package: { key: string } }>;
      future_gates_count?: number;
    };
    expect(defaultPending.pending_gates).toHaveLength(0);
    expect(defaultPending.future_gates_count).toBe(2);

    // ?include_future_gates=1 returns both future gates with waiting_on_keys and is_blocking_now=false
    const allPendingRes = await pendingCardsGet(
      makeRequest(
        "GET",
        `/api/runner/pending-cards?project_slugs=${slug}&include_future_gates=1`,
        { token: runnerToken }
      )
    );
    expect(allPendingRes.status).toBe(200);
    const allPending = (await allPendingRes.json()) as {
      pending_gates: Array<{
        package: { key: string };
        waiting_on_keys: string[];
        is_blocking_now: boolean;
        gate: { waiting_on_keys: string[]; is_blocking_now: boolean };
      }>;
    };
    expect(allPending.pending_gates).toHaveLength(2);
    const gMod02 = allPending.pending_gates.find((g) => g.package.key === "mod-02")!;
    const gMod03 = allPending.pending_gates.find((g) => g.package.key === "mod-03")!;
    expect(gMod02.is_blocking_now).toBe(false);
    expect(gMod02.waiting_on_keys).toEqual(["mod-01"]);
    expect(gMod03.is_blocking_now).toBe(false);
    expect(gMod03.waiting_on_keys).toEqual(["mod-01", "mod-02"]);

    // Admin overview marks both open_gates as !is_blocking_now
    const { cookie } = await loginAdmin();
    const ov1Res = await adminOverviewGet(
      makeRequest("GET", "/api/admin/overview", { cookie })
    );
    const ov1 = (await ov1Res.json()) as AdminOverviewResponseDto;
    const proj1 = ov1.projects.find((p) => p.id === projectId)!;
    expect(proj1.open_gates).toHaveLength(2);
    expect(proj1.open_gates.every((g) => g.is_blocking_now === false)).toBe(true);

    // Now mark mod-01 as SHIPPED -> mod-02's gate immediately becomes is_blocking_now=true, while mod-03 still waits on mod-02!
    await db
      .update(packages)
      .set({ status: "SHIPPED" })
      .where(sql`${packages.projectId} = ${projectId} AND ${packages.key} = 'mod-01'`);

    const afterMod01ShippedRes = await pendingCardsGet(
      makeRequest("GET", `/api/runner/pending-cards?project_slugs=${slug}`, {
        token: runnerToken
      })
    );
    const afterMod01Shipped = (await afterMod01ShippedRes.json()) as {
      pending_gates: Array<{
        package: { key: string };
        is_blocking_now: boolean;
        waiting_on_keys: string[];
      }>;
      future_gates_count?: number;
    };
    expect(afterMod01Shipped.pending_gates).toHaveLength(1);
    expect(afterMod01Shipped.pending_gates[0]!.package.key).toBe("mod-02");
    expect(afterMod01Shipped.pending_gates[0]!.is_blocking_now).toBe(true);
    expect(afterMod01Shipped.pending_gates[0]!.waiting_on_keys).toEqual([]);
    expect(afterMod01Shipped.future_gates_count).toBe(1);
  });

  it("3. renders calm collapsed future gates when blockingNowGates=0, prominent urgent block when blockingNowGates>0, option chips, default recommendation button, and edit button on satisfied gates", () => {
    const nowIso = "2026-12-25T02:00:00.000Z";

    const futureGate = {
      id: "gate-fut-1",
      package_id: "pkg-fut",
      label: "Выбрать стратегию ретраев",
      description: "Определяет интервал повторной отправки писем.",
      default_decision: "Экспоненциальная пауза до 3 попыток",
      options: [
        "Экспоненциальная пауза до 3 попыток",
        "Фиксированная пауза 5 минут"
      ],
      waiting_on_keys: ["mod-01", "mod-02"],
      is_blocking_now: false,
      status: "pending" as const,
      satisfied_by: null,
      satisfied_at: null,
      resolution_note: null,
      created_at: nowIso
    };

    const satisfiedGate = {
      id: "gate-sat-1",
      package_id: "pkg-cur",
      label: "Режим уведомлений",
      description: "Канал отправки алертов.",
      default_decision: "Только важные сбои",
      options: ["Только важные сбои", "Все события"],
      waiting_on_keys: [],
      is_blocking_now: false,
      status: "satisfied" as const,
      satisfied_by: "owner:admin",
      satisfied_at: nowIso,
      resolution_note: "Только важные сбои",
      created_at: nowIso
    };

    // Case A: 0 blocking gates, 1 future gate -> NO top alarm block; calm <details> below AdminRunDetail
    const calmOverview: AdminOverviewResponseDto = {
      projects: [
        {
          id: "proj-1",
          slug: "acme-app",
          name: "Acme App",
          stage_url_template: null,
          active_staging_run_id: null,
          last_event_seq: 1,
          created_at: nowIso,
          packages: [
            {
              id: "pkg-cur",
              project_id: "proj-1",
              key: "mod-01",
              title: "Current executing module",
              plan_path: "plans/mod-01.md",
              audit_path: null,
              status: "EXECUTING",
              priority_score: 100,
              destructive_gate: false,
              created_at: nowIso,
              updated_at: nowIso,
              external_gates: [satisfiedGate],
              latest_run: null
            },
            {
              id: "pkg-fut",
              project_id: "proj-1",
              key: "mod-03",
              title: "Future mailer module",
              plan_path: "plans/mod-03.md",
              audit_path: null,
              status: "QUEUED",
              priority_score: 50,
              destructive_gate: false,
              created_at: nowIso,
              updated_at: nowIso,
              external_gates: [futureGate],
              latest_run: null
            }
          ],
          open_gates: [
            {
              ...futureGate,
              package_key: "mod-03",
              package_title: "Future mailer module"
            }
          ]
        }
      ],
      active_runs: [],
      providers: [],
      runners: [{ id: "r1", name: "main", last_seen_at: nowIso, online: true }],
      incidents_count: 0,
      queue_paused: { paused: false, paused_by: null, paused_at: null, reason: null },
      server_time: nowIso
    };

    const calmHtml = renderToStaticMarkup(
      React.createElement(AdminDashboardClient, {
        initialOverview: calmOverview,
        initialCsrfToken: "csrf-1"
      })
    );

    expect(calmHtml).not.toContain("Нужно твоё решение сейчас");
    expect(calmHtml).toContain(
      "Будущие развилки дальше по очереди (1) - сейчас отвечать не нужно"
    );
    expect(calmHtml).toContain(
      "Очередь ещё не дошла до этих пакетов. Когда придёт их черёд, вопрос сам поднимется наверх и придёт в Telegram. При желании можно выбрать готовый вариант заранее."
    );
    // Verify future section appears AFTER owner-package-desk
    expect(calmHtml.indexOf("owner-package-desk")).toBeLessThan(
      calmHtml.indexOf("Будущие развилки дальше по очереди")
    );
    expect(calmHtml).toContain("Понадобится позже (после: mod-01, mod-02)");
    expect(calmHtml).toContain("Зачем это нужно:");
    expect(calmHtml).toContain("По умолчанию:");
    expect(calmHtml).toContain("Принять рекомендацию");
    // Satisfied gate in AdminRunDetail shows "Решение принято" and "Изменить решение"
    expect(calmHtml).toContain("Решение принято");
    expect(calmHtml).toContain("Изменить решение");

    // Case B: 1 blocking-now gate -> shows "Нужно твоё решение сейчас (1)" above AdminRunDetail with "Держит старт пакета сейчас"
    const blockingGate = {
      ...futureGate,
      id: "gate-now-1",
      waiting_on_keys: [],
      is_blocking_now: true
    };
    const urgentOverview: AdminOverviewResponseDto = {
      ...calmOverview,
      projects: [
        {
          ...calmOverview.projects[0]!,
          open_gates: [
            {
              ...blockingGate,
              package_key: "mod-02",
              package_title: "Ready module"
            }
          ]
        }
      ]
    };

    const urgentHtml = renderToStaticMarkup(
      React.createElement(AdminDashboardClient, {
        initialOverview: urgentOverview,
        initialCsrfToken: "csrf-1"
      })
    );

    expect(urgentHtml).toContain("Нужно твоё решение сейчас (1)");
    expect(urgentHtml).toContain("Держит старт пакета сейчас");
    expect(urgentHtml.indexOf("Нужно твоё решение сейчас (1)")).toBeLessThan(
      urgentHtml.indexOf("owner-package-desk")
    );

    // Detail view renders clickable options and edit button
    const detailHtml = renderToStaticMarkup(
      React.createElement(AdminRunDetail, {
        pkg: {
          ...calmOverview.projects[0]!.packages[0]!,
          external_gates: [blockingGate, satisfiedGate]
        },
        projectName: "Acme App",
        projectSlug: "acme-app",
        csrfToken: "csrf-1",
        onActionCompleted: async () => undefined,
        onAuthExpired: () => undefined
      })
    );
    expect(detailHtml).toContain("Экспоненциальная пауза до 3 попыток");
    expect(detailHtml).toContain("Фиксированная пауза 5 минут");
    expect(detailHtml).toContain("Принять рекомендацию");
    expect(detailHtml).toContain("Изменить решение");

    // Selected option highlights border-[#1A1918] bg-[#FAF9F7] and switches primary CTA to "Сохранить выбранное решение"
    const selectedOptionCardHtml = renderToStaticMarkup(
      React.createElement(AdminGateCard, {
        gate: blockingGate,
        noteValue: "Фиксированная пауза 5 минут",
        onNoteChange: () => undefined,
        onSubmit: () => undefined,
        isBusy: false
      })
    );
    expect(selectedOptionCardHtml).toContain("border-[#1A1918] bg-[#FAF9F7]");
    expect(selectedOptionCardHtml).toContain("Сохранить выбранное решение");

    // Editing an already-satisfied gate reveals options, input, and Cancel button
    const editingSatisfiedHtml = renderToStaticMarkup(
      React.createElement(AdminGateCard, {
        gate: satisfiedGate,
        noteValue: "Все события",
        onNoteChange: () => undefined,
        onSubmit: () => undefined,
        isBusy: false,
        allowEditSatisfied: true,
        isEditing: true,
        onCancelEdit: () => undefined
      })
    );
    expect(editingSatisfiedHtml).toContain("Все события");
    expect(editingSatisfiedHtml).toContain("Сохранить выбранное решение");
    expect(editingSatisfiedHtml).toContain("Отмена");
  });

  it("4. enforces SecretRedactor at rest on importPackages, protects custom resolution_note on idempotent gt, honors explicit null & use_default=true, and rejects/hides gates in terminal/shipping statuses", async () => {
    const slug = `acme-hardening-${crypto.randomBytes(4).toString("hex")}`;
    const regRes = await registerProjectPost(
      makeRequest("POST", "/api/cli/projects/register", {
        token: CLI_TOKEN,
        body: { slug, name: "Acme Hardening" }
      })
    );
    expect(regRes.status).toBe(200);
    const projectId = ((await regRes.json()) as { project: { id: string } }).project.id;
    createdProjectIds.push(projectId);

    // 4a. Defense-in-depth redaction at rest during importPackages
    const impRes = await importPackagesPost(
      makeRequest("POST", "/api/cli/packages/import", {
        token: CLI_TOKEN,
        body: {
          project_slug: slug,
          packages: [
            {
              key: "pkg-sec",
              title: "Hardened gate lifecycle",
              plan_path: "plans/sec.md",
              depends_on: [],
              external_gates: [
                {
                  label: `Настроить шлюз token=${CLI_TOKEN}`,
                  description: `Описание с секретом api_key=supersecret999888`,
                  default_decision: `Рекомендация Default X (${CLI_TOKEN})`,
                  options: [`Вариант 1 (${CLI_TOKEN})`, "Вариант 2"]
                },
                {
                  label: "Второй открытый гейт",
                  default_decision: "Дефолт 2",
                  options: ["Дефолт 2"]
                }
              ]
            }
          ]
        }
      })
    );
    expect(impRes.status).toBe(200);
    const impBody = (await impRes.json()) as {
      packages: Array<{ id: string }>;
      external_gates: Array<{ id: string; label: string }>;
    };
    const pkgId = impBody.packages[0]!.id;
    const gate1Id = impBody.external_gates[0]!.id;
    const gate2Id = impBody.external_gates[1]!.id;

    const [rawGate1] = await db
      .select()
      .from(externalGates)
      .where(eq(externalGates.id, gate1Id));
    expect(rawGate1!.label).not.toContain(CLI_TOKEN);
    expect(rawGate1!.label).toContain("[REDACTED]");
    expect(rawGate1!.description).toContain("[REDACTED]");
    expect(rawGate1!.description).not.toContain("supersecret999888");
    expect(rawGate1!.defaultDecision).toBe("Рекомендация Default X ([REDACTED])");
    expect(rawGate1!.optionsJson).toEqual(["Вариант 1 ([REDACTED])", "Вариант 2"]);

    // 4b. Custom note preservation on repeated undefined resolution_note (Telegram gt), explicit use_default=true, and explicit null
    const satCustom = await cliGateSatisfyPost(
      makeRequest("POST", "/api/cli/gates/satisfy", {
        token: CLI_TOKEN,
        body: {
          gate_id: gate1Id,
          satisfied_by: "owner:admin",
          resolution_note: "Кастомное решение владельца"
        }
      })
    );
    expect(satCustom.status).toBe(200);
    expect(((await satCustom.json()) as { gate: { resolution_note: string } }).gate.resolution_note).toBe(
      "Кастомное решение владельца"
    );

    // Idempotent gt click without resolution_note MUST NOT clobber "Кастомное решение владельца" with defaultDecision!
    const repeatGt = await cliGateSatisfyPost(
      makeRequest("POST", "/api/cli/gates/satisfy", {
        token: CLI_TOKEN,
        body: {
          gate_id: gate1Id,
          satisfied_by: "telegram:200"
        }
      })
    );
    expect(repeatGt.status).toBe(200);
    expect(((await repeatGt.json()) as { gate: { resolution_note: string } }).gate.resolution_note).toBe(
      "Кастомное решение владельца"
    );

    // Explicit use_default: true DOES apply stored defaultDecision even on an already-satisfied gate
    const applyDef = await cliGateSatisfyPost(
      makeRequest("POST", "/api/cli/gates/satisfy", {
        token: CLI_TOKEN,
        body: {
          gate_id: gate1Id,
          satisfied_by: "owner:admin",
          use_default: true
        }
      })
    );
    expect(applyDef.status).toBe(200);
    expect(((await applyDef.json()) as { gate: { resolution_note: string } }).gate.resolution_note).toBe(
      "Рекомендация Default X ([REDACTED])"
    );

    // Explicit resolution_note: null WITHOUT use_default: true clears resolution_note to null
    const clearNote = await cliGateSatisfyPost(
      makeRequest("POST", "/api/cli/gates/satisfy", {
        token: CLI_TOKEN,
        body: {
          gate_id: gate1Id,
          satisfied_by: "owner:admin",
          resolution_note: null
        }
      })
    );
    expect(clearNote.status).toBe(200);
    expect(((await clearNote.json()) as { gate: { resolution_note: string | null } }).gate.resolution_note).toBeNull();

    // Subsequent parameterless satisfy (e.g. duplicate Telegram gt callback) on already-satisfied gate MUST preserve intentional null!
    const repeatGtAfterNull = await cliGateSatisfyPost(
      makeRequest("POST", "/api/cli/gates/satisfy", {
        token: CLI_TOKEN,
        body: {
          gate_id: gate1Id,
          satisfied_by: "telegram:200"
        }
      })
    );
    expect(repeatGtAfterNull.status).toBe(200);
    expect(
      ((await repeatGtAfterNull.json()) as { gate: { resolution_note: string | null } }).gate
        .resolution_note
    ).toBeNull();

    // Verify canonical parent-first lock order (packages FOR UPDATE before externalGates FOR UPDATE) in satisfyExternalGate
    const fsMod = await import("node:fs/promises");
    const pathMod = await import("node:path");
    const cliServiceSrc = await fsMod.readFile(
      pathMod.resolve(process.cwd(), "src/lib/cli-service.ts"),
      "utf8"
    );
    const fnStart = cliServiceSrc.indexOf("export async function satisfyExternalGate");
    const fnEnd = cliServiceSrc.indexOf("class DecideTransactionAbort", fnStart);
    const fnBody = cliServiceSrc.slice(fnStart, fnEnd);
    const pkgSelectIdx = fnBody.indexOf(".from(packages)");
    const firstForUpdateIdx = fnBody.indexOf('.for("update")');
    const secondForUpdateIdx = fnBody.indexOf('.for("update")', firstForUpdateIdx + 1);
    const secondGateSelectIdx = fnBody.indexOf(".from(externalGates)", pkgSelectIdx + 1);
    expect(pkgSelectIdx).toBeGreaterThan(0);
    expect(firstForUpdateIdx).toBeGreaterThan(pkgSelectIdx);
    expect(secondGateSelectIdx).toBeGreaterThan(firstForUpdateIdx);
    expect(secondForUpdateIdx).toBeGreaterThan(secondGateSelectIdx);

    // Concurrent importPackages + satisfyExternalGate race completes without PostgreSQL 40P01 deadlock
    const [concurrentImp, concurrentSat] = await Promise.all([
      importPackagesPost(
        makeRequest("POST", "/api/cli/packages/import", {
          token: CLI_TOKEN,
          body: {
            project_slug: slug,
            packages: [
              {
                key: "pkg-sec",
                title: "Hardened gate lifecycle",
                plan_path: "plans/sec.md",
                depends_on: [],
                external_gates: [
                  {
                    label: `Настроить шлюз token=${CLI_TOKEN}`,
                    description: "Обновлённое описание при гонке",
                    default_decision: `Рекомендация Default X (${CLI_TOKEN})`,
                    options: [`Вариант 1 (${CLI_TOKEN})`, "Вариант 2"]
                  },
                  {
                    label: "Второй открытый гейт",
                    default_decision: "Дефолт 2",
                    options: ["Дефолт 2"]
                  }
                ]
              }
            ]
          }
        })
      ),
      cliGateSatisfyPost(
        makeRequest("POST", "/api/cli/gates/satisfy", {
          token: CLI_TOKEN,
          body: {
            gate_id: gate1Id,
            satisfied_by: "telegram:200"
          }
        })
      )
    ]);
    expect(concurrentImp.status).toBe(200);
    expect(concurrentSat.status).toBe(200);

    // 4c. EXECUTING allows gate mutation, while SHIPPING / DEPLOY_UNKNOWN / SHIP_LOCK_BUSY / FAILED / CANCELLED / SHIPPED reject with 409 PACKAGE_GATE_IMMUTABLE and are non-blocking
    await db.update(packages).set({ status: "EXECUTING" }).where(eq(packages.id, pkgId));
    const [activeRun] = await db
      .insert(runs)
      .values({
        packageId: pkgId,
        projectId,
        status: "EXECUTING",
        attemptNo: 1
      })
      .returning();

    const execEdit = await cliGateSatisfyPost(
      makeRequest("POST", "/api/cli/gates/satisfy", {
        token: CLI_TOKEN,
        body: {
          gate_id: gate1Id,
          satisfied_by: "owner:admin",
          resolution_note: "Разрешено во время EXECUTING"
        }
      })
    );
    expect(execEdit.status).toBe(200);

    const { cookie } = await loginAdmin();

    for (const immutableStatus of [
      "SHIPPING",
      "DEPLOY_UNKNOWN",
      "SHIP_LOCK_BUSY",
      "FAILED",
      "CANCELLED",
      "SHIPPED"
    ] as const) {
      await db.update(packages).set({ status: immutableStatus }).where(eq(packages.id, pkgId));
      await db.update(runs).set({ status: immutableStatus }).where(eq(runs.id, activeRun!.id));

      const blockedMut = await cliGateSatisfyPost(
        makeRequest("POST", "/api/cli/gates/satisfy", {
          token: CLI_TOKEN,
          body: {
            gate_id: gate2Id,
            satisfied_by: "owner:admin",
            resolution_note: "Попытка менять на терминальном/выкатном статусе"
          }
        })
      );
      expect(blockedMut.status).toBe(409);
      const errBody = (await blockedMut.json()) as { code: string };
      expect(errBody.code).toBe("PACKAGE_GATE_IMMUTABLE");

      const ovRes = await adminOverviewGet(
        makeRequest("GET", "/api/admin/overview", { cookie })
      );
      const ov = (await ovRes.json()) as AdminOverviewResponseDto;
      const proj = ov.projects.find((p) => p.id === projectId)!;
      expect(proj.open_gates).toHaveLength(0);
      const g2InPkg = proj.packages[0]!.external_gates.find((g) => g.id === gate2Id)!;
      expect(g2InPkg.is_blocking_now).toBe(false);

      if (immutableStatus === "DEPLOY_UNKNOWN" || immutableStatus === "SHIP_LOCK_BUSY") {
        const pcRes = await pendingCardsGet(
          makeRequest("GET", `/api/runner/pending-cards?project_slugs=${slug}`, {
            token: runnerToken
          })
        );
        const pc = (await pcRes.json()) as {
          cards: Array<{ external_gates: Array<{ id: string; is_blocking_now: boolean }> }>;
        };
        const cardGate2 = pc.cards[0]?.external_gates.find((g) => g.id === gate2Id);
        expect(cardGate2?.is_blocking_now).toBe(false);
      }
    }
  });

  it("5. hides gate editor and 'Изменить решение' button in AdminRunDetail when package/run is in IMMUTABLE_GATE_STATUSES", () => {
    const nowIso = "2026-12-25T02:30:00.000Z";
    const pendingGate = {
      id: "g-pend-ship",
      package_id: "p-ship",
      label: "Pending gate on shipped pkg",
      status: "pending" as const,
      satisfied_by: null,
      satisfied_at: null,
      resolution_note: null,
      created_at: nowIso
    };
    const satisfiedGate = {
      id: "g-sat-ship",
      package_id: "p-ship",
      label: "Satisfied gate on shipped pkg",
      status: "satisfied" as const,
      satisfied_by: "owner:admin",
      satisfied_at: nowIso,
      resolution_note: "Принято до выката",
      created_at: nowIso
    };

    for (const status of [
      "SHIPPED",
      "SHIPPING",
      "DEPLOY_UNKNOWN",
      "SHIP_LOCK_BUSY",
      "CANCELLED",
      "FAILED"
    ] as const) {
      const html = renderToStaticMarkup(
        React.createElement(AdminRunDetail, {
          pkg: {
            id: "p-ship",
            project_id: "proj-1",
            key: "mod-done",
            title: "Immutable module",
            plan_path: "plans/done.md",
            audit_path: null,
            status,
            priority_score: 10,
            destructive_gate: false,
            created_at: nowIso,
            updated_at: nowIso,
            external_gates: [pendingGate, satisfiedGate],
            latest_run: null
          },
          projectName: "Acme App",
          projectSlug: "acme-app",
          csrfToken: "csrf-1",
          onActionCompleted: async () => undefined,
          onAuthExpired: () => undefined
        })
      );

      expect(html).toContain("Принято до выката");
      expect(html).not.toContain("Изменить решение");
      expect(html).not.toContain("Решение / параметры для агента (необязательно)");
    }
  });
});
