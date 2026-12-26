import crypto from "node:crypto";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

(globalThis as unknown as { React: typeof React }).React = React;
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import {
  createDbClient,
  getTestDatabaseUrl,
  packages,
  projects,
  runners
} from "@shipqueue/db";
import { POST as registerProjectPost } from "../app/api/cli/projects/register/route";
import { POST as importPackagesPost } from "../app/api/cli/packages/import/route";
import { GET as adminOverviewGet } from "../app/api/admin/overview/route";
import { POST as adminLoginPost } from "../app/api/admin/auth/login/route";
import { POST as adminPackageMovePost } from "../app/api/admin/packages/move/route";
import { POST as claimPost } from "../app/api/runner/claim/route";
import { AdminDashboardClient } from "../app/admin/admin-dashboard-client";
import type { AdminOverviewResponseDto } from "../lib/admin-service";
import { hashAdminPassword, resetAdminLoginRateLimiter } from "../lib/admin-auth";

vi.mock("next/navigation", () => ({
  useRouter: () => ({
    replace: vi.fn(),
    refresh: vi.fn(),
    push: vi.fn()
  })
}));

const TEST_DATABASE_URL = getTestDatabaseUrl();
const CLI_TOKEN = `kanban-cli-${crypto.randomBytes(8).toString("hex")}`;
const ADMIN_PW = `kanban-pw-${crypto.randomBytes(8).toString("hex")}`;

function sha256(val: string): string {
  return crypto.createHash("sha256").update(val).digest("hex");
}

function makeCliReq(urlPath: string, body: unknown): Request {
  return new Request(`http://127.0.0.1:3200${urlPath}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${CLI_TOKEN}`
    },
    body: JSON.stringify(body)
  });
}

function makeRunnerReq(urlPath: string, body: unknown, token: string): Request {
  return new Request(`http://127.0.0.1:3200${urlPath}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${token}`
    },
    body: JSON.stringify(body)
  });
}

function makeAdminReq(
  method: "GET" | "POST",
  urlPath: string,
  cookieHeader: string,
  csrfToken: string,
  body?: unknown
): Request {
  const headers: Record<string, string> = {
    cookie: cookieHeader
  };
  if (method === "POST") {
    headers["content-type"] = "application/json";
    headers["x-csrf-token"] = csrfToken;
  }
  return new Request(`http://127.0.0.1:3200${urlPath}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined
  });
}

describe("Top-10 Kanban, plan outcome summaries, preserve_existing_priority & moving plans", () => {
  const { db, pool } = createDbClient(TEST_DATABASE_URL);
  const slug = `kanban-proj-${crypto.randomBytes(4).toString("hex")}`;
  const runnerName = `kanban-runner-${crypto.randomBytes(4).toString("hex")}`;
  const runnerToken = `runner-tok-${crypto.randomBytes(12).toString("hex")}`;

  let cookieHeader = "";
  let csrfToken = "";
  let prevCliToken: string | undefined;
  let prevAdminHash: string | undefined;
  let prevDatabaseUrl: string | undefined;

  beforeAll(async () => {
    prevCliToken = process.env.SHIPQUEUE_CLI_TOKEN;
    prevAdminHash = process.env.SHIPQUEUE_ADMIN_PASSWORD_HASH;
    prevDatabaseUrl = process.env.DATABASE_URL;

    process.env.SHIPQUEUE_CLI_TOKEN = CLI_TOKEN;
    process.env.SHIPQUEUE_ADMIN_PASSWORD_HASH = hashAdminPassword(ADMIN_PW);
    process.env.DATABASE_URL = TEST_DATABASE_URL;
    resetAdminLoginRateLimiter();

    await db.insert(runners).values({
      name: runnerName,
      tokenHash: sha256(runnerToken)
    });

    const regRes = await registerProjectPost(
      makeCliReq("/api/cli/projects/register", {
        slug,
        name: "Kanban Suite Project",
        stage_url_template: "https://stage.example.com"
      })
    );
    expect(regRes.status).toBe(200);

    const loginRes = await adminLoginPost(
      new Request("http://127.0.0.1:3200/api/admin/auth/login", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ password: ADMIN_PW })
      })
    );
    expect(loginRes.status).toBe(200);
    const setCookie = loginRes.headers.get("set-cookie") ?? "";
    cookieHeader = setCookie.split(";")[0] ?? "";
    const loginBody = (await loginRes.json()) as { csrf_token: string };
    csrfToken = loginBody.csrf_token;
  });

  afterAll(async () => {
    await db.delete(projects).where(eq(projects.slug, slug));
    await db.delete(runners).where(eq(runners.name, runnerName));

    if (prevCliToken === undefined) delete process.env.SHIPQUEUE_CLI_TOKEN;
    else process.env.SHIPQUEUE_CLI_TOKEN = prevCliToken;
    if (prevAdminHash === undefined) delete process.env.SHIPQUEUE_ADMIN_PASSWORD_HASH;
    else process.env.SHIPQUEUE_ADMIN_PASSWORD_HASH = prevAdminHash;
    if (prevDatabaseUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = prevDatabaseUrl;

    await pool.end();
  });

  it("stores outcome_summary, preserves manual priority on auto-sync re-import, reorders/moves plans, and renders Top-10 Kanban + Backlog tab with live animation", async () => {
    // 1. Import 12 plans with outcome_summary
    const items = Array.from({ length: 12 }, (_, idx) => {
      const n = idx + 1;
      const padded = String(n).padStart(2, "0");
      return {
        key: `plan-${padded}`,
        title: `План модернизации №${padded}`,
        outcome_summary: `По итогу плана №${padded} клиенты получат готовый модуль самообслуживания №${padded}`,
        plan_path: `plans/plan-${padded}.md`,
        priority_score: 200 - idx * 10
      };
    });

    const impRes = await importPackagesPost(
      makeCliReq("/api/cli/packages/import", {
        project_slug: slug,
        packages: items
      })
    );
    expect(impRes.status).toBe(200);
    const impBody = (await impRes.json()) as {
      packages: Array<{ id: string; key: string; priority_score: number; outcome_summary: string | null }>;
    };
    expect(impBody.packages).toHaveLength(12);
    expect(impBody.packages[0]?.outcome_summary).toContain("готовый модуль самообслуживания №01");

    const plan12 = impBody.packages.find((p) => p.key === "plan-12")!;
    const plan01 = impBody.packages.find((p) => p.key === "plan-01")!;
    const plan02 = impBody.packages.find((p) => p.key === "plan-02")!;

    // 2. Boost plan-12 to maximum priority via /api/admin/packages/move
    const boostRes = await adminPackageMovePost(
      makeAdminReq("POST", "/api/admin/packages/move", cookieHeader, csrfToken, {
        package_id: plan12.id,
        action: "reorder",
        position: "max"
      })
    );
    expect(boostRes.status).toBe(200);
    const boostJson = (await boostRes.json()) as {
      ok: boolean;
      package: { id: string; priority_score: number };
    };
    expect(boostJson.ok).toBe(true);
    expect(boostJson.package.priority_score).toBeGreaterThan(200);

    // 3. Re-import via auto-sync with preserve_existing_priority: true -> does NOT overwrite boosted priority!
    const autosyncRes = await importPackagesPost(
      makeCliReq("/api/cli/packages/import", {
        project_slug: slug,
        preserve_existing_priority: true,
        packages: [
          {
            key: "plan-12",
            title: "План модернизации №12",
            outcome_summary: "Обновлённый итог плана №12: мгновенная оплата счёта в один клик",
            plan_path: "plans/plan-12.md",
            priority_score: 10
          }
        ]
      })
    );
    expect(autosyncRes.status).toBe(200);
    const [plan12AfterSync] = await db.select().from(packages).where(eq(packages.id, plan12.id));
    expect(plan12AfterSync?.priorityScore).toBe(boostJson.package.priority_score);
    expect(plan12AfterSync?.outcomeSummary).toBe(
      "Обновлённый итог плана №12: мгновенная оплата счёта в один клик"
    );

    // 4. Drag-and-drop reorder: put plan-02 ahead of plan-12 and plan-01
    const reorderRes = await adminPackageMovePost(
      makeAdminReq("POST", "/api/admin/packages/move", cookieHeader, csrfToken, {
        package_id: plan02.id,
        action: "reorder",
        ordered_package_ids: [plan02.id, plan12.id, plan01.id]
      })
    );
    expect(reorderRes.status).toBe(200);

    // 5. Move plan-02 to Pause column ("attention") so runner skips plan-02 and claims plan-12 instead!
    const pauseMoveRes = await adminPackageMovePost(
      makeAdminReq("POST", "/api/admin/packages/move", cookieHeader, csrfToken, {
        package_id: plan02.id,
        action: "move_column",
        target_column: "attention"
      })
    );
    expect(pauseMoveRes.status).toBe(200);

    // Illegal jump straight from QUEUED to "shipped" is rejected cleanly with 409
    const illegalMoveRes = await adminPackageMovePost(
      makeAdminReq("POST", "/api/admin/packages/move", cookieHeader, csrfToken, {
        package_id: plan01.id,
        action: "move_column",
        target_column: "shipped"
      })
    );
    expect(illegalMoveRes.status).toBe(409);

    // Claim next run -> must claim plan-12 (since plan-02 was moved to Pause!)
    const claimRes = await claimPost(
      makeRunnerReq("/api/runner/claim", { project_slugs: [slug], max_concurrent_runs: 2 }, runnerToken)
    );
    expect(claimRes.status).toBe(200);
    const claimJson = (await claimRes.json()) as {
      claimed: boolean;
      package?: { key: string };
    };
    expect(claimJson.claimed).toBe(true);
    expect(claimJson.package?.key).toBe("plan-12");

    // 6. Fetch AdminOverview and verify SSR of Main Top-10 Kanban & Backlog tab
    const ovRes = await adminOverviewGet(
      makeAdminReq("GET", "/api/admin/overview", cookieHeader, csrfToken)
    );
    expect(ovRes.status).toBe(200);
    const fullOv = (await ovRes.json()) as AdminOverviewResponseDto;
    const ourProj = fullOv.projects.find((p) => p.slug === slug)!;
    const scopedOverview: AdminOverviewResponseDto = {
      ...fullOv,
      projects: [ourProj],
      active_runs: fullOv.active_runs.filter((r) => r.project_slug === slug)
    };

    const mainHtml = renderToStaticMarkup(
      React.createElement(AdminDashboardClient, {
        initialOverview: scopedOverview,
        initialCsrfToken: csrfToken
      })
    );

    // Main page is Kanban by default and shows strictly the first 10 plans!
    expect(mainHtml).toContain('data-kanban-board="top10"');
    expect(mainHtml).toContain("Остальные планы (2)");
    expect(mainHtml).toContain("Настройки и инфраструктура");
    expect(mainHtml).toContain("мгновенная оплата счёта в один клик");
    expect(mainHtml).toContain("data-live-work-banner");
    expect(mainHtml).toContain('data-live-card="true"');
    // Infrastructure and auto-ship settings are NOT on the main Kanban tab!
    expect(mainHtml).not.toContain("Пулы моделей и квоты");
    expect(mainHtml).not.toContain("Настроить автовыкат");
    expect(mainHtml).not.toContain("Лента событий проекта");
    // Plans #11 and #12 by priority (plan-10 and plan-11) are NOT on the main Top-10 board
    const renderedCardMatches = mainHtml.match(/data-kanban-card-key="/g) ?? [];
    expect(renderedCardMatches).toHaveLength(10);
    expect(mainHtml).not.toContain('data-kanban-card-key="plan-11"');

    // Separate Settings & Infrastructure tab renders auto-ship settings, provider pools, and events log
    const settingsHtml = renderToStaticMarkup(
      React.createElement(AdminDashboardClient, {
        initialOverview: scopedOverview,
        initialCsrfToken: csrfToken,
        initialTab: "settings"
      })
    );
    expect(settingsHtml).toContain('data-settings-infra-view="true"');
    expect(settingsHtml).toContain("Пулы моделей и квоты");
    expect(settingsHtml).toContain("Режим выката в прод:");
    expect(settingsHtml).toContain("Настроить автовыкат");
    expect(settingsHtml).toContain("Лента событий проекта");

    // Separate Backlog tab renders the remaining 2 plans with their outcome summaries and promote button
    const backlogHtml = renderToStaticMarkup(
      React.createElement(AdminDashboardClient, {
        initialOverview: scopedOverview,
        initialCsrfToken: csrfToken,
        initialTab: "backlog"
      })
    );
    expect(backlogHtml).toContain('data-backlog-view="true"');
    expect(backlogHtml).toContain("plan-11");
    expect(backlogHtml).toContain("готовый модуль самообслуживания №11");
    expect(backlogHtml).toContain("В Топ-10");

    // 7. Even when 12+ active plans remain in the queue, SHIPPED plans still appear in the "В проде" column on the main Kanban board!
    const shippedProj = {
      ...ourProj,
      packages: [
        ...ourProj.packages,
        ...Array.from({ length: 6 }, (_, idx) => ({
          ...ourProj.packages[0]!,
          id: crypto.randomUUID(),
          key: `shipped-rel-${idx + 1}`,
          title: `Выкаченный релиз №${idx + 1}`,
          status: "SHIPPED" as const,
          shipped_at: new Date(Date.now() - idx * 60_000).toISOString(),
          latest_run: null
        }))
      ]
    };
    const withShippedHtml = renderToStaticMarkup(
      React.createElement(AdminDashboardClient, {
        initialOverview: {
          ...scopedOverview,
          projects: [shippedProj]
        },
        initialCsrfToken: csrfToken
      })
    );
    // Active Top-10 stays capped at 10 cards, while "В проде" column shows the 5 most recent SHIPPED releases + total count 6
    const activeTop10Matches = withShippedHtml.match(/data-kanban-card-key="/g) ?? [];
    expect(activeTop10Matches).toHaveLength(10);
    const shippedColMatches = withShippedHtml.match(/data-shipped-card-key="/g) ?? [];
    expect(shippedColMatches).toHaveLength(5);
    expect(withShippedHtml).toContain('data-shipped-card-key="shipped-rel-1"');
    expect(withShippedHtml).toContain("Все в проде (6)");
  });

  it("preserves package_dependencies on preserve_existing_priority re-import, hides paused package gates from urgent block, and renders free-text answer inputs on every urgent question", async () => {
    const depSlug = `kanban-deps-${crypto.randomBytes(4).toString("hex")}`;
    try {
      await registerProjectPost(
        makeCliReq("/api/cli/projects/register", { slug: depSlug, name: "Deps Guard Project" })
      );

      const imp1 = await importPackagesPost(
        makeCliReq("/api/cli/packages/import", {
          project_slug: depSlug,
          packages: [
            {
              key: "step-1",
              title: "Шаг 1",
              plan_path: "plans/step-1.md",
              priority_score: 100,
              external_gates: [
                {
                  label: "Срочный вопрос по шагу 1",
                  description: "Нужен выбор до старта шага 1",
                  default_decision: "Использовать стандартный шлюз",
                  options: ["Стандартный шлюз", "Резервный шлюз"]
                }
              ]
            },
            {
              key: "step-2",
              title: "Шаг 2 после шага 1",
              plan_path: "plans/step-2.md",
              priority_score: 50,
              depends_on: ["step-1"],
              external_gates: [
                {
                  label: "Дальний вопрос по шагу 2",
                  default_decision: "Подтвердить в самом конце"
                }
              ]
            }
          ]
        })
      );
      expect(imp1.status).toBe(200);

      // Re-import step-2 with preserve_existing_priority: true WITHOUT passing depends_on -> dependencies MUST survive!
      const syncRes = await importPackagesPost(
        makeCliReq("/api/cli/packages/import", {
          project_slug: depSlug,
          preserve_existing_priority: true,
          packages: [
            {
              key: "step-2",
              title: "Шаг 2 после шага 1",
              outcome_summary: "Финальный перенос архива только после шага 1",
              plan_path: "plans/step-2.md",
              priority_score: 10
            }
          ]
        })
      );
      expect(syncRes.status).toBe(200);

      const ovRes = await adminOverviewGet(
        makeAdminReq("GET", "/api/admin/overview", cookieHeader, csrfToken)
      );
      const ov = (await ovRes.json()) as AdminOverviewResponseDto;
      const proj = ov.projects.find((p) => p.slug === depSlug)!;
      const step2Gate = proj.open_gates.find((g) => g.package_key === "step-2")!;
      expect(step2Gate.waiting_on_keys).toEqual(["step-1"]);
      expect(step2Gate.is_blocking_now).toBe(false);

      const step1Pkg = proj.packages.find((p) => p.key === "step-1")!;
      const boardHtml = renderToStaticMarkup(
        React.createElement(AdminDashboardClient, {
          initialOverview: { ...ov, projects: [proj], active_runs: [] },
          initialCsrfToken: csrfToken
        })
      );
      // Urgent block renders recommendation AND explicit free-text answer input!
      expect(boardHtml).toContain("Нужно твоё решение сейчас (1)");
      expect(boardHtml).toContain("Принять рекомендацию");
      expect(boardHtml).toContain('data-free-text-answer="true"');
      expect(boardHtml).toContain("Свой ответ свободным текстом");

      // Putting step-1 on PAUSED removes its gate from urgent "Нужно твоё решение сейчас"!
      const pauseRes = await adminPackageMovePost(
        makeAdminReq("POST", "/api/admin/packages/move", cookieHeader, csrfToken, {
          package_id: step1Pkg.id,
          action: "move_column",
          target_column: "attention"
        })
      );
      expect(pauseRes.status).toBe(200);

      const ovAfterPauseRes = await adminOverviewGet(
        makeAdminReq("GET", "/api/admin/overview", cookieHeader, csrfToken)
      );
      const ovAfterPause = (await ovAfterPauseRes.json()) as AdminOverviewResponseDto;
      const projAfterPause = ovAfterPause.projects.find((p) => p.slug === depSlug)!;
      const step1GateAfterPause = projAfterPause.open_gates.find((g) => g.package_key === "step-1")!;
      expect(step1GateAfterPause.is_blocking_now).toBe(false);
    } finally {
      await db.delete(projects).where(eq(projects.slug, depSlug));
    }
  });

  it("claims highest priority_score QUEUED package globally across multiple projects regardless of project UUID order", async () => {
    const slugLow = `kanban-low-${crypto.randomBytes(4).toString("hex")}`;
    const slugHigh = `kanban-high-${crypto.randomBytes(4).toString("hex")}`;

    try {
      await registerProjectPost(
        makeCliReq("/api/cli/projects/register", { slug: slugLow, name: "Low Prio Project" })
      );
      await registerProjectPost(
        makeCliReq("/api/cli/projects/register", { slug: slugHigh, name: "High Prio Project" })
      );

      await importPackagesPost(
        makeCliReq("/api/cli/packages/import", {
          project_slug: slugLow,
          packages: [{ key: "low-pkg", title: "Low task", plan_path: "plans/low.md", priority_score: 5 }]
        })
      );
      await importPackagesPost(
        makeCliReq("/api/cli/packages/import", {
          project_slug: slugHigh,
          packages: [{ key: "high-pkg", title: "High task", plan_path: "plans/high.md", priority_score: 9500 }]
        })
      );

      const res = await claimPost(
        makeRunnerReq(
          "/api/runner/claim",
          { project_slugs: [slugLow, slugHigh], max_concurrent_runs: 5 },
          runnerToken
        )
      );
      expect(res.status).toBe(200);
      const body = (await res.json()) as { claimed: boolean; package?: { key: string } };
      expect(body.claimed).toBe(true);
      expect(body.package?.key).toBe("high-pkg");
    } finally {
      await db.delete(projects).where(eq(projects.slug, slugLow));
      await db.delete(projects).where(eq(projects.slug, slugHigh));
    }
  });
});
