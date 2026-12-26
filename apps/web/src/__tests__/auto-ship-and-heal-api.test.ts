import crypto from "node:crypto";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

(globalThis as unknown as { React: typeof React }).React = React;
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { and, eq, inArray, sql } from "drizzle-orm";
import {
  createDbClient,
  getTestDatabaseUrl,
  packages,
  projects,
  runners,
  runs,
  stepCheckpoints,
  systemState
} from "@shipqueue/db";
import { POST as registerProjectPost } from "../app/api/cli/projects/register/route";
import { POST as importPackagesPost } from "../app/api/cli/packages/import/route";
import { GET as adminOverviewGet } from "../app/api/admin/overview/route";
import { POST as adminLoginPost } from "../app/api/admin/auth/login/route";
import { POST as adminProjectAutoShipPost } from "../app/api/admin/projects/auto-ship/route";
import { POST as claimPost } from "../app/api/runner/claim/route";
import { POST as transitionPost } from "../app/api/runner/transition/route";
import { PUT as revisionDraftsPut } from "../app/api/runner/revision-drafts/route";
import { AdminDashboardClient } from "../app/admin/admin-dashboard-client";
import type { AdminOverviewResponseDto } from "../lib/admin-service";
import { hashAdminPassword } from "../lib/admin-auth";

vi.mock("next/navigation", () => ({
  useRouter: () => ({
    replace: vi.fn(),
    refresh: vi.fn()
  })
}));

const TEST_DATABASE_URL = getTestDatabaseUrl();
const CLI_TOKEN = `auto-ship-cli-${crypto.randomBytes(8).toString("hex")}`;

function sha256(val: string): string {
  return crypto.createHash("sha256").update(val).digest("hex");
}

const GREEN_PREMERGE = {
  regression: { status: "pass" as const, evidence: "all tests green" },
  side_effects: { status: "pass" as const, evidence: "contracts verified" },
  think_ahead: { status: "pass" as const, evidence: "edge cases covered" },
  compatibility: { status: "pass" as const, evidence: "expand-only compatible" },
  floor_guard: { status: "pass" as const, exit_code: 0, notes: [] },
  human_summary: "All checks green",
  user_visible_changes: true
};

function makeRunnerReq(
  urlPath: string,
  body: unknown,
  token: string,
  method: "POST" | "PUT" = "POST"
): Request {
  return new Request(`http://127.0.0.1:3200${urlPath}`, {
    method,
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${token}`
    },
    body: JSON.stringify(body)
  });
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
    headers["origin"] = "http://127.0.0.1:3200";
  }
  return new Request(`http://127.0.0.1:3200${urlPath}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined
  });
}

describe("Auto-ship track policy (/admin UI + system_state) and autonomous ship healing claims", () => {
  const { db, pool } = createDbClient(TEST_DATABASE_URL);
  const createdProjectIds: string[] = [];
  const createdRunnerIds: string[] = [];
  const runnerToken = `auto-ship-runner-${crypto.randomBytes(12).toString("hex")}`;

  const prevDbUrl = process.env.DATABASE_URL;
  const prevCliToken = process.env.SHIPQUEUE_CLI_TOKEN;
  const prevAdminHash = process.env.SHIPQUEUE_ADMIN_PASSWORD_HASH;
  let sessionCookieHeader = "";
  let csrfTokenHeader = "";

  beforeAll(async () => {
    const adminPw = `pw-${crypto.randomBytes(8).toString("hex")}`;
    process.env.DATABASE_URL = TEST_DATABASE_URL;
    process.env.SHIPQUEUE_CLI_TOKEN = CLI_TOKEN;
    process.env.SHIPQUEUE_ADMIN_PASSWORD_HASH = hashAdminPassword(adminPw);
    await db.execute(sql`SELECT 1`);

    const [r] = await db
      .insert(runners)
      .values({
        name: `runner-autoship-${crypto.randomBytes(4).toString("hex")}`,
        tokenHash: sha256(runnerToken)
      })
      .returning();
    if (r) createdRunnerIds.push(r.id);

    const loginRes = await adminLoginPost(
      new Request("http://127.0.0.1:3200/api/admin/auth/login", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: "http://127.0.0.1:3200"
        },
        body: JSON.stringify({ password: adminPw })
      })
    );
    expect(loginRes.status).toBe(200);
    const setCookie = loginRes.headers.get("set-cookie") ?? "";
    sessionCookieHeader = setCookie.split(";")[0] ?? "";
    const loginJson = (await loginRes.json()) as { csrf_token: string };
    csrfTokenHeader = loginJson.csrf_token;
  });

  afterAll(async () => {
    if (createdProjectIds.length > 0) {
      await db.delete(projects).where(inArray(projects.id, createdProjectIds));
    }
    if (createdRunnerIds.length > 0) {
      await db.delete(runners).where(inArray(runners.id, createdRunnerIds));
    }
    await db.delete(systemState).where(eq(systemState.key, "auto_ship_policies"));

    if (prevDbUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = prevDbUrl;
    if (prevCliToken === undefined) delete process.env.SHIPQUEUE_CLI_TOKEN;
    else process.env.SHIPQUEUE_CLI_TOKEN = prevCliToken;
    if (prevAdminHash === undefined) delete process.env.SHIPQUEUE_ADMIN_PASSWORD_HASH;
    else process.env.SHIPQUEUE_ADMIN_PASSWORD_HASH = prevAdminHash;

    await pool.end();
  });

  it("saves project auto-ship policy via /admin API, surfaces it in overview, auto-promotes waiting green non-destructive runs, and sets owner_approved_expand_migrations on claim", async () => {
    const slug = `autoship-proj-${crypto.randomBytes(4).toString("hex")}`;
    const regRes = await registerProjectPost(
      makeCliReq("/api/cli/projects/register", { slug, name: "AutoShip Demo" })
    );
    expect(regRes.status).toBe(200);
    const { project } = (await regRes.json()) as { project: { id: string; slug: string } };
    createdProjectIds.push(project.id);

    const impRes = await importPackagesPost(
      makeCliReq("/api/cli/packages/import", {
        project_slug: slug,
        packages: [
          {
            key: "track1-m01",
            title: "Track 1 Package",
            plan_path: "plans/t1/m01.md",
            priority_score: 100
          },
          {
            key: "track2-v15",
            title: "Track 2 Final Cutover",
            plan_path: "plans/t2/v15.md",
            priority_score: 90,
            destructive_gate: true
          }
        ]
      })
    );
    expect(impRes.status).toBe(200);

    const pkgRows = await db.select().from(packages).where(eq(packages.projectId, project.id));
    const pkgM01 = pkgRows.find((p) => p.key === "track1-m01")!;
    const pkgV15 = pkgRows.find((p) => p.key === "track2-v15")!;

    const shaM01 = "a".repeat(40);
    const shaV15 = "b".repeat(40);

    // Put both runs in AWAITING_ACCEPTANCE with green premerge and verified staging
    const [runM01] = await db
      .insert(runs)
      .values({
        packageId: pkgM01.id,
        projectId: project.id,
        status: "AWAITING_ACCEPTANCE",
        attemptNo: 1,
        headCommitSha: shaM01,
        stageVerifiedSha: shaM01,
        premergeVerdictJson: GREEN_PREMERGE,
        hasContractMigration: false
      })
      .returning();
    await db
      .update(packages)
      .set({ status: "AWAITING_ACCEPTANCE" })
      .where(eq(packages.id, pkgM01.id));

    const [runV15] = await db
      .insert(runs)
      .values({
        packageId: pkgV15.id,
        projectId: project.id,
        status: "AWAITING_ACCEPTANCE",
        attemptNo: 1,
        headCommitSha: shaV15,
        stageVerifiedSha: shaV15,
        premergeVerdictJson: GREEN_PREMERGE,
        hasContractMigration: false
      })
      .returning();
    await db
      .update(packages)
      .set({ status: "AWAITING_ACCEPTANCE" })
      .where(eq(packages.id, pkgV15.id));

    // Save auto-ship policy via /api/admin/projects/auto-ship
    const saveRes = await adminProjectAutoShipPost(
      makeAdminReq("POST", "/api/admin/projects/auto-ship", sessionCookieHeader, csrfTokenHeader, {
        project_slug: slug,
        mode: "auto_ship_patterns",
        package_patterns: ["track1-*", "track2-*"],
        auto_approve_expand_migrations: true
      })
    );
    expect(saveRes.status).toBe(200);
    const saveJson = (await saveRes.json()) as {
      ok: boolean;
      policy: { mode: string; package_patterns: string[]; auto_approve_expand_migrations: boolean };
      promoted_run_ids: string[];
    };
    expect(saveJson.ok).toBe(true);
    expect(saveJson.policy.mode).toBe("auto_ship_patterns");
    expect(saveJson.promoted_run_ids).toEqual([runM01!.id]);

    // Verify destructive runV15 stayed in AWAITING_ACCEPTANCE!
    const [freshV15] = await db.select().from(runs).where(eq(runs.id, runV15!.id));
    expect(freshV15?.status).toBe("AWAITING_ACCEPTANCE");

    // Verify /api/admin/overview includes auto_ship_policy on project
    const ovRes = await adminOverviewGet(
      makeAdminReq("GET", "/api/admin/overview", sessionCookieHeader, csrfTokenHeader)
    );
    expect(ovRes.status).toBe(200);
    const ovJson = (await ovRes.json()) as AdminOverviewResponseDto;
    const ovProj = ovJson.projects.find((p) => p.slug === slug);
    expect(ovProj?.auto_ship_policy?.mode).toBe("auto_ship_patterns");
    expect(ovProj?.auto_ship_policy?.package_patterns).toEqual(["track1-*", "track2-*"]);

    // Verify /admin SSR renders active auto-ship policy bar, configure button, and Автовыкат / Ручной гейт badges
    const singleProjOverview: AdminOverviewResponseDto = {
      ...ovJson,
      projects: ovProj ? [ovProj] : []
    };
    const adminSettingsHtml = renderToStaticMarkup(
      React.createElement(AdminDashboardClient, {
        initialOverview: singleProjOverview,
        initialCsrfToken: csrfTokenHeader,
        initialTab: "settings"
      })
    );
    const adminBoardHtml = renderToStaticMarkup(
      React.createElement(AdminDashboardClient, {
        initialOverview: singleProjOverview,
        initialCsrfToken: csrfTokenHeader
      })
    );
    expect(adminSettingsHtml).toContain("Режим выката в прод:");
    expect(adminSettingsHtml).toContain("track1-*, track2-*");
    expect(adminSettingsHtml).toContain("Настроить автовыкат");
    expect(adminBoardHtml).toContain("Автовыкат");
    expect(adminBoardHtml).toContain("Ручной гейт");

    // Runner claims promoted SHIPPING run and receives owner_approved_expand_migrations = true
    const claimRes = await claimPost(
      makeRunnerReq(
        "/api/runner/claim",
        { project_slugs: [slug], max_concurrent_runs: 2 },
        runnerToken
      )
    );
    expect(claimRes.status).toBe(200);
    const claimJson = (await claimRes.json()) as {
      claimed: boolean;
      mode?: string;
      run?: { id: string; status: string };
      owner_approved_expand_migrations?: boolean;
      project_auto_ship_policy?: { mode: string };
    };
    expect(claimJson.claimed).toBe(true);
    expect(claimJson.mode).toBe("ship");
    expect(claimJson.run?.id).toBe(runM01!.id);
    expect(claimJson.owner_approved_expand_migrations).toBe(true);
    expect(claimJson.project_auto_ship_policy?.mode).toBe("auto_ship_patterns");
  });

  it("auto-heals pre-existing BLOCKED stage-verified run once per (head_commit_sha, runner_git_sha), auto-retries SHIP_LOCK_BUSY after backoff, and supports SHIPPING -> REVISION_QUEUED with draft preservation", async () => {
    const slug = `shipheal-proj-${crypto.randomBytes(4).toString("hex")}`;
    const regRes = await registerProjectPost(
      makeCliReq("/api/cli/projects/register", { slug, name: "ShipHeal Demo" })
    );
    const { project } = (await regRes.json()) as { project: { id: string; slug: string } };
    createdProjectIds.push(project.id);

    await importPackagesPost(
      makeCliReq("/api/cli/packages/import", {
        project_slug: slug,
        packages: [
          {
            key: "track1-blocked",
            title: "Previously blocked on old DDL allowlist",
            plan_path: "plans/t1/blocked.md",
            priority_score: 100
          }
        ]
      })
    );

    await adminProjectAutoShipPost(
      makeAdminReq("POST", "/api/admin/projects/auto-ship", sessionCookieHeader, csrfTokenHeader, {
        project_slug: slug,
        mode: "auto_ship_patterns",
        package_patterns: ["track1-*"],
        auto_approve_expand_migrations: true
      })
    );

    const [pkg] = await db.select().from(packages).where(eq(packages.projectId, project.id));
    const headSha = "c".repeat(40);

    // Simulate modular-m01 currently sitting in BLOCKED with hasContractMigration = true from old runner
    const [blockedRun] = await db
      .insert(runs)
      .values({
        packageId: pkg!.id,
        projectId: project.id,
        status: "BLOCKED",
        attemptNo: 1,
        headCommitSha: headSha,
        stageVerifiedSha: headSha,
        premergeVerdictJson: GREEN_PREMERGE,
        hasContractMigration: true
      })
      .returning();
    await db.update(packages).set({ status: "BLOCKED" }).where(eq(packages.id, pkg!.id));

    // 1. First claim with runner_git_sha = "new-runner-sha-1" auto-heals BLOCKED -> SHIPPING!
    const claimHeal1 = await claimPost(
      makeRunnerReq(
        "/api/runner/claim",
        {
          project_slugs: [slug],
          max_concurrent_runs: 2,
          runner_git_sha: "new-runner-sha-1"
        },
        runnerToken
      )
    );
    const claimHeal1Json = (await claimHeal1.json()) as {
      claimed: boolean;
      mode?: string;
      run?: { id: string; status: string; has_contract_migration: boolean };
      owner_approved_expand_migrations?: boolean;
    };
    expect(claimHeal1Json.claimed).toBe(true);
    expect(claimHeal1Json.mode).toBe("ship");
    expect(claimHeal1Json.run?.id).toBe(blockedRun!.id);
    expect(claimHeal1Json.run?.status).toBe("SHIPPING");
    expect(claimHeal1Json.run?.has_contract_migration).toBe(false);
    expect(claimHeal1Json.owner_approved_expand_migrations).toBe(true);

    // 2. Simulate transient SHIP_LOCK_BUSY with retry_after_at in the past -> auto-reclaimed into SHIPPING!
    const pastIso = new Date(Date.now() - 5_000).toISOString();
    const lockTr = await transitionPost(
      makeRunnerReq(
        "/api/runner/transition",
        {
          run_id: blockedRun!.id,
          to_status: "SHIP_LOCK_BUSY",
          reason: "ship_lock_busy",
          checkpoint: {
            step_key: "ship_auto_retry",
            commit_sha: headSha,
            payload_json: {
              attempt: 1,
              max_attempts: 5,
              retry_after_at: pastIso,
              reason: "ship_lock_busy"
            }
          }
        },
        runnerToken
      )
    );
    expect(lockTr.status).toBe(200);

    const claimLockRetry = await claimPost(
      makeRunnerReq(
        "/api/runner/claim",
        {
          project_slugs: [slug],
          max_concurrent_runs: 2,
          runner_git_sha: "new-runner-sha-1"
        },
        runnerToken
      )
    );
    const claimLockRetryJson = (await claimLockRetry.json()) as {
      claimed: boolean;
      mode?: string;
      run?: { id: string; status: string };
    };
    expect(claimLockRetryJson.claimed).toBe(true);
    expect(claimLockRetryJson.mode).toBe("ship");
    expect(claimLockRetryJson.run?.status).toBe("SHIPPING");

    // 3. Simulate code/preflight error during SHIPPING -> runner saves revision draft while in SHIPPING and transitions to REVISION_QUEUED
    const saveDraftRes = await revisionDraftsPut(
      makeRunnerReq(
        "/api/runner/revision-drafts",
        {
          run_id: blockedRun!.id,
          chat_id: "auto-ship-healer",
          append: false,
          items: [{ type: "text", text: "Fix preflight type error in module gate" }]
        },
        runnerToken,
        "PUT"
      )
    );
    expect(saveDraftRes.status).toBe(200);

    const revTr = await transitionPost(
      makeRunnerReq(
        "/api/runner/transition",
        {
          run_id: blockedRun!.id,
          to_status: "REVISION_QUEUED",
          reason: "SHIP_AUTO_HEAL_REVISION",
          checkpoint: {
            step_key: "ship_auto_heal",
            commit_sha: headSha,
            payload_json: { round: 1 }
          }
        },
        runnerToken
      )
    );
    expect(revTr.status).toBe(200);

    // Next claim claims REVISION_QUEUED in mode="revision" with the preserved revision_draft!
    const claimRev = await claimPost(
      makeRunnerReq(
        "/api/runner/claim",
        {
          project_slugs: [slug],
          max_concurrent_runs: 2,
          runner_git_sha: "new-runner-sha-1"
        },
        runnerToken
      )
    );
    const claimRevJson = (await claimRev.json()) as {
      claimed: boolean;
      mode?: string;
      run?: { id: string; status: string; revision_no: number };
      revision_draft?: Array<{ type?: string; text?: string }>;
    };
    expect(claimRevJson.claimed).toBe(true);
    expect(claimRevJson.mode).toBe("revision");
    expect(claimRevJson.run?.status).toBe("EXECUTING");
    expect(claimRevJson.run?.revision_no).toBe(1);
    expect(claimRevJson.revision_draft?.[0]?.text).toContain("Fix preflight type error");

    // 4. Verify loop prevention: if the SAME (headSha, runner_git_sha) transitions back to BLOCKED, it is NOT re-claimed infinitely
    await db
      .update(runs)
      .set({
        status: "BLOCKED",
        runnerId: null,
        leaseExpiresAt: null,
        headCommitSha: headSha,
        stageVerifiedSha: headSha,
        premergeVerdictJson: GREEN_PREMERGE
      })
      .where(eq(runs.id, blockedRun!.id));
    await db.update(packages).set({ status: "BLOCKED" }).where(eq(packages.id, pkg!.id));

    const claimNoLoop = await claimPost(
      makeRunnerReq(
        "/api/runner/claim",
        {
          project_slugs: [slug],
          max_concurrent_runs: 2,
          runner_git_sha: "new-runner-sha-1"
        },
        runnerToken
      )
    );
    const claimNoLoopJson = (await claimNoLoop.json()) as { claimed: boolean };
    expect(claimNoLoopJson.claimed).toBe(false);

    const [healCp] = await db
      .select()
      .from(stepCheckpoints)
      .where(
        and(
          eq(stepCheckpoints.runId, blockedRun!.id),
          eq(stepCheckpoints.stepKey, "ship_block_auto_heal")
        )
      );
    expect(healCp).toBeDefined();
  });

  it("getAvailableRunActions shows canApproveProtected ONLY when blocked on unapproved PROTECTED_PATHS_MODIFIED (never on PREMERGE_NOT_GREEN or already-approved SHA)", async () => {
    const { getAvailableRunActions } = await import("../app/admin/admin-format");
    const sha = "8c3314a81a6275513cbe3f2d5d93f699897d7289";

    const blockedOnPremerge = getAvailableRunActions({
      status: "BLOCKED",
      head_commit_sha: sha,
      stage_verified_sha: null,
      has_contract_migration: false,
      premerge_verdict_json: null,
      approved_protected_commit_sha: sha,
      latest_error_reason: "PREMERGE_NOT_GREEN: verdict failed evidence or floor_guard check"
    });
    expect(blockedOnPremerge.canApproveProtected).toBe(false);

    const blockedOnProtectedUnapproved = getAvailableRunActions({
      status: "BLOCKED",
      head_commit_sha: sha,
      stage_verified_sha: null,
      has_contract_migration: false,
      premerge_verdict_json: null,
      approved_protected_commit_sha: null,
      latest_error_reason:
        "PROTECTED_PATHS_MODIFIED: infra/selfhost/build-and-ship.sh (requires approve_protected_paths)"
    });
    expect(blockedOnProtectedUnapproved.canApproveProtected).toBe(true);

    const blockedOnProtectedAlreadyApproved = getAvailableRunActions({
      status: "BLOCKED",
      head_commit_sha: sha,
      stage_verified_sha: null,
      has_contract_migration: false,
      premerge_verdict_json: null,
      approved_protected_commit_sha: sha,
      latest_error_reason:
        "PROTECTED_PATHS_MODIFIED: infra/selfhost/build-and-ship.sh (requires approve_protected_paths)"
    });
    expect(blockedOnProtectedAlreadyApproved.canApproveProtected).toBe(false);
  });
});
