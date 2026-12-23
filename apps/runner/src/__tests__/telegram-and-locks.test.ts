import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { acquireStagingLock, createDbClient } from "../../../../packages/db/dist/index.js";
import { decideRun } from "../../../../apps/web/src/lib/cli-service.ts";
import {
  deleteRevisionDraft,
  getRevisionDraft,
  saveRevisionDraft,
  transitionRun
} from "../../../../apps/web/src/lib/runner-service.ts";
import {
  toPublicPackageDto,
  toPublicProjectDto,
  toPublicRunDto,
  type PremergeVerdict
} from "@shipqueue/contracts";
import { executeShipFlow, StageAdapter } from "../deploy/index.js";
import { commitAll, getHeadSha, runGit } from "../engine/git.js";
import { HarnessRunner } from "../engine/harness.js";
import {
  NonceStore,
  TelegramAcceptanceBridge,
  TelegramBotClient,
  authorizeTelegramUpdate,
  buildAttentionCard,
  encodeCallbackData,
  type RevisionDraftItem,
  type TelegramBridgeApi,
  type TelegramRunContext,
  type TelegramUpdate
} from "../telegram/index.js";
import { createInMemoryRunnerApi, createTempGitRepoWithPlan } from "./test-helpers.js";

const DATABASE_URL =
  process.env.DATABASE_URL ??
  "postgres://shipqueue:shipqueue_dev_password@127.0.0.1:5434/shipqueue";

const GREEN_VERDICT: PremergeVerdict = {
  regression: { status: "pass", evidence: "all tests passed" },
  side_effects: { status: "pass", evidence: "no breaking contract changes" },
  think_ahead: { status: "pass", evidence: "edge cases covered" },
  compatibility: { status: "pass", evidence: "backward compatible" },
  floor_guard: { status: "pass", exit_code: 0 }
};

function makeMockTelegramClient() {
  const sentMessages: Array<{ chatId: string; text: string; replyMarkup?: unknown }> = [];
  const answeredCallbacks: Array<{ callbackQueryId: string; text?: string; showAlert?: boolean }> = [];

  const mockFetch: typeof fetch = async (input, init) => {
    const url = String(input);
    const body = init?.body ? JSON.parse(String(init.body)) : {};
    if (url.endsWith("/sendMessage")) {
      sentMessages.push({
        chatId: String(body.chat_id),
        text: String(body.text ?? ""),
        replyMarkup: body.reply_markup
      });
      return new Response(
        JSON.stringify({ ok: true, result: { message_id: sentMessages.length } }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    }
    if (url.endsWith("/answerCallbackQuery")) {
      answeredCallbacks.push({
        callbackQueryId: String(body.callback_query_id),
        text: body.text ? String(body.text) : undefined,
        showAlert: Boolean(body.show_alert)
      });
      return new Response(JSON.stringify({ ok: true, result: true }), {
        status: 200,
        headers: { "content-type": "application/json" }
      });
    }
    return new Response(JSON.stringify({ ok: true, result: {} }), {
      status: 200,
      headers: { "content-type": "application/json" }
    });
  };

  const client = new TelegramBotClient({
    token: "000000000:TEST_LOCAL_MOCK_TOKEN_NOT_REAL_00000",
    apiBaseUrl: "http://127.0.0.1:19999",
    fetchImpl: mockFetch
  });

  return { client, sentMessages, answeredCallbacks };
}

describe("Telegram acceptance bridge, staging locks, rebase conflict, protected_paths, and NEEDS_RESCOPE", () => {
  const tempDirs: string[] = [];
  const createdProjectIds: string[] = [];
  const createdRunnerIds: string[] = [];
  const { db, pool } = createDbClient(DATABASE_URL);
  let runnerId = "";

  beforeAll(async () => {
    await pool.query("SELECT 1");
    const r = (
      await pool.query<{ id: string }>(
        "INSERT INTO runners (name, token_hash) VALUES ($1, $2) RETURNING id",
        [
          `tg-lock-runner-${Date.now()}`,
          crypto.createHash("sha256").update(`tok-${Date.now()}`).digest("hex")
        ]
      )
    ).rows[0];
    if (!r) throw new Error("Failed to insert test runner");
    runnerId = r.id;
    createdRunnerIds.push(r.id);
  });

  afterEach(async () => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  afterAll(async () => {
    for (const id of createdProjectIds) {
      await pool.query("DELETE FROM projects WHERE id = $1", [id]);
    }
    for (const id of createdRunnerIds) {
      await pool.query("DELETE FROM runners WHERE id = $1", [id]);
    }
    await pool.end();
  });

  function createPgBridgeApi(overrides?: Partial<TelegramBridgeApi>): TelegramBridgeApi {
    return {
      async getRunContext(runId: string): Promise<TelegramRunContext | null> {
        const run = (await pool.query("SELECT * FROM runs WHERE id = $1", [runId])).rows[0];
        if (!run) return null;
        const pkg = (await pool.query("SELECT * FROM packages WHERE id = $1", [run.package_id])).rows[0];
        const proj = (await pool.query("SELECT * FROM projects WHERE id = $1", [run.project_id])).rows[0];
        if (!pkg || !proj) return null;
        return {
          run: toPublicRunDto(run as Record<string, unknown>),
          package: toPublicPackageDto(pkg as Record<string, unknown>),
          project: toPublicProjectDto(proj as Record<string, unknown>)
        };
      },
      async decideRun(input) {
        const res = await decideRun(db, input as Parameters<typeof decideRun>[1], "telegram-owner");
        if (!res.ok) {
          return {
            ok: false,
            status: res.status,
            code: String(res.body.code ?? "ERROR"),
            error: String(res.body.error ?? res.body.code ?? "Error"),
            confirm_nonce:
              typeof res.body.confirm_nonce === "string" ? res.body.confirm_nonce : undefined,
            expires_at: typeof res.body.expires_at === "string" ? res.body.expires_at : undefined
          };
        }
        return { ok: true, data: res.data };
      },
      async satisfyGate() {
        return { ok: true };
      },
      async getRevisionDraft(runId) {
        const res = await getRevisionDraft(db, { runId, runnerId });
        if (!res.ok || !res.draft.chat_id) return null;
        return {
          run_id: res.draft.run_id,
          chat_id: res.draft.chat_id,
          items: res.draft.items as RevisionDraftItem[],
          updated_at: res.draft.updated_at ?? new Date().toISOString()
        };
      },
      async findActiveRevisionDraftByChat(chatId) {
        const res = await getRevisionDraft(db, { chatId, runnerId });
        if (!res.ok || !res.draft.chat_id) return null;
        return {
          run_id: res.draft.run_id,
          chat_id: res.draft.chat_id,
          items: res.draft.items as RevisionDraftItem[],
          updated_at: res.draft.updated_at ?? new Date().toISOString()
        };
      },
      async saveRevisionDraft(input) {
        const res = await saveRevisionDraft(db, runnerId, {
          run_id: input.run_id,
          chat_id: input.chat_id,
          items: input.items,
          append: input.append ?? false
        });
        if (!res.ok) throw new Error(res.error);
        return {
          run_id: res.draft.run_id,
          chat_id: res.draft.chat_id ?? input.chat_id,
          items: res.draft.items as RevisionDraftItem[],
          updated_at: res.draft.updated_at ?? new Date().toISOString()
        };
      },
      async deleteRevisionDraft(runId) {
        await deleteRevisionDraft(db, runnerId, runId);
      },
      ...overrides
    };
  }

  it("1. A on staging -> revision A -> B ready -> re-staging A: B stays READY_FOR_STAGING while A re-acquires its own staging lock", async () => {
    const slug = `lock-reentrant-${Date.now()}`;
    const proj = (
      await pool.query("INSERT INTO projects (slug, name) VALUES ($1, $2) RETURNING *", [
        slug,
        "Reentrant Lock"
      ])
    ).rows[0] as Record<string, unknown>;
    createdProjectIds.push(String(proj.id));

    const pkgA = (
      await pool.query(
        "INSERT INTO packages (project_id, key, title, plan_path, status) VALUES ($1, 'A', 'Pkg A', 'a.md', 'STAGING') RETURNING *",
        [proj.id]
      )
    ).rows[0] as Record<string, unknown>;
    const pkgB = (
      await pool.query(
        "INSERT INTO packages (project_id, key, title, plan_path, status) VALUES ($1, 'B', 'Pkg B', 'b.md', 'READY_FOR_STAGING') RETURNING *",
        [proj.id]
      )
    ).rows[0] as Record<string, unknown>;

    const lease = new Date(Date.now() + 60_000);
    const shaA = "1".repeat(40);
    const shaB = "2".repeat(40);
    const runA = (
      await pool.query(
        "INSERT INTO runs (package_id, project_id, status, runner_id, lease_expires_at, head_commit_sha, premerge_verdict_json) VALUES ($1, $2, 'READY_FOR_STAGING', $3, $4, $5, $6::jsonb) RETURNING *",
        [pkgA.id, proj.id, runnerId, lease, shaA, JSON.stringify(GREEN_VERDICT)]
      )
    ).rows[0] as Record<string, unknown>;
    const runB = (
      await pool.query(
        "INSERT INTO runs (package_id, project_id, status, runner_id, lease_expires_at, head_commit_sha, premerge_verdict_json) VALUES ($1, $2, 'READY_FOR_STAGING', $3, $4, $5, $6::jsonb) RETURNING *",
        [pkgB.id, proj.id, runnerId, lease, shaB, JSON.stringify(GREEN_VERDICT)]
      )
    ).rows[0] as Record<string, unknown>;

    expect((await acquireStagingLock(db, String(proj.id), String(runA.id))).acquired).toBe(true);

    await pool.query("UPDATE runs SET status = 'AWAITING_ACCEPTANCE' WHERE id = $1", [runA.id]);
    const rev = await decideRun(
      db,
      {
        run_id: String(runA.id),
        action: "request_revision",
        idempotency_key: `rev-a-${Date.now()}`,
        source: "telegram",
        comment: "Fix padding"
      },
      "owner"
    );
    expect(rev.ok).toBe(true);
    const projDuringRev = (
      await pool.query("SELECT * FROM projects WHERE id = $1", [proj.id])
    ).rows[0] as Record<string, unknown>;
    expect(projDuringRev.active_staging_run_id).toBe(runA.id);

    const stageAdapter = new StageAdapter();
    const memB = createInMemoryRunnerApi({
      projectSlug: slug,
      planPath: "b.md",
      initialStatusOverride: "READY_FOR_STAGING"
    });
    const bResult = await stageAdapter.deploy({
      apiClient: {
        ...memB.client,
        acquireStagingLock: (pId, rId) => acquireStagingLock(db, pId, rId)
      },
      project: toPublicProjectDto(projDuringRev),
      pkg: toPublicPackageDto(pkgB),
      run: toPublicRunDto(runB),
      projectConfig: {
        repo_path: "/tmp",
        base_ref: "main",
        has_remote: false,
        protected_paths: [],
        budget_cap: { max_phase_minutes: 10, max_run_minutes: 30, max_tokens: 10_000 },
        phase_verify_cmds: [],
        verify_cmds: [],
        trusted_scripts: { stage_cmd: "/bin/true" }
      },
      worktreePath: "/tmp/wt-b",
      headCommitSha: shaB,
      premergeVerdict: GREEN_VERDICT
    });
    expect(bResult.outcome).toBe("lock_busy");
    expect(bResult.status).toBe("READY_FOR_STAGING");

    expect((await acquireStagingLock(db, String(proj.id), String(runA.id))).acquired).toBe(true);
  });

  it("2. transitioning A to NEEDS_RESCOPE, BLOCKED, or FAILED automatically releases staging lock for B", async () => {
    const slug = `lock-release-${Date.now()}`;
    const proj = (
      await pool.query("INSERT INTO projects (slug, name) VALUES ($1, $2) RETURNING id", [
        slug,
        "Auto Release"
      ])
    ).rows[0] as { id: string };
    createdProjectIds.push(proj.id);

    const pkgB = (
      await pool.query(
        "INSERT INTO packages (project_id, key, title, plan_path, status) VALUES ($1, 'B', 'Pkg B', 'b.md', 'READY_FOR_STAGING') RETURNING id",
        [proj.id]
      )
    ).rows[0] as { id: string };
    const runB = (
      await pool.query(
        "INSERT INTO runs (package_id, project_id, status) VALUES ($1, $2, 'READY_FOR_STAGING') RETURNING id",
        [pkgB.id, proj.id]
      )
    ).rows[0] as { id: string };

    for (const status of ["NEEDS_RESCOPE", "BLOCKED", "FAILED"] as const) {
      const pkgA = (
        await pool.query(
          "INSERT INTO packages (project_id, key, title, plan_path, status) VALUES ($1, $2, $3, 'a.md', 'EXECUTING') RETURNING id",
          [proj.id, `A-${status}`, `A ${status}`]
        )
      ).rows[0] as { id: string };
      const runA = (
        await pool.query(
          "INSERT INTO runs (package_id, project_id, status, runner_id, lease_expires_at) VALUES ($1, $2, 'EXECUTING', $3, $4) RETURNING id",
          [pkgA.id, proj.id, runnerId, new Date(Date.now() + 60_000)]
        )
      ).rows[0] as { id: string };

      expect((await acquireStagingLock(db, proj.id, runA.id)).acquired).toBe(true);
      expect((await acquireStagingLock(db, proj.id, runB.id)).acquired).toBe(false);

      const tr = await transitionRun(db, runnerId, { run_id: runA.id, to_status: status });
      expect(tr.ok).toBe(true);
      if (tr.ok) {
        expect(tr.staging_lock_released).toBe(true);
      }

      expect((await acquireStagingLock(db, proj.id, runB.id)).acquired).toBe(true);
      await pool.query("UPDATE projects SET active_staging_run_id = NULL WHERE id = $1", [proj.id]);
    }
  });

  it("3. rebase conflict when base_ref moves ahead during ship transitions to CONFLICT_BLOCKED", async () => {
    const fixture = await createTempGitRepoWithPlan({
      planMarkdown: "# Plan\n- [x] Done\n",
      extraFiles: { "shared.txt": "line1\n" }
    });
    tempDirs.push(fixture.rootDir);

    const baseSha = await getHeadSha(fixture.repoDir);
    const worktreeDir = path.join(fixture.rootDir, "wt-conflict");
    await runGit(fixture.repoDir, ["worktree", "add", "-b", "feat/conflict", worktreeDir, baseSha]);

    await fs.writeFile(path.join(worktreeDir, "shared.txt"), "branch-version\n", "utf8");
    const branchSha = await commitAll(worktreeDir, "feat: branch edit");

    await fs.writeFile(path.join(fixture.repoDir, "shared.txt"), "main-conflicting-version\n", "utf8");
    await commitAll(fixture.repoDir, "chore: main edit");

    const api = createInMemoryRunnerApi({
      projectSlug: "conflict-demo",
      planPath: fixture.planRelPath,
      initialStatusOverride: "SHIPPING",
      enforceStateMachine: true
    });
    const config = fixture.makeRunnerConfig("conflict-demo");
    const nowIso = new Date().toISOString();

    const res = await executeShipFlow({
      apiClient: api.client,
      project: {
        id: api.projectId,
        slug: "conflict-demo",
        name: "Conflict Demo",
        stage_url_template: null,
        active_staging_run_id: api.runId,
        last_event_seq: 0,
        created_at: nowIso
      },
      pkg: {
        id: api.packageId,
        project_id: api.projectId,
        key: "PKG-CONF",
        title: "Conflict test",
        plan_path: fixture.planRelPath,
        audit_path: null,
        status: "SHIPPING",
        priority_score: 0,
        destructive_gate: false,
        created_at: nowIso,
        updated_at: nowIso
      },
      run: {
        id: api.runId,
        package_id: api.packageId,
        project_id: api.projectId,
        status: "SHIPPING",
        attempt_no: 1,
        revision_no: 0,
        runner_id: "runner-1",
        lease_expires_at: new Date(Date.now() + 60_000).toISOString(),
        base_trunk_sha: baseSha,
        head_commit_sha: branchSha,
        stage_verified_sha: branchSha,
        plan_sha256: null,
        stage_url: null,
        rollback_target_sha: null,
        min_compatible_rollback_sha: null,
        has_contract_migration: false,
        premerge_verdict_json: GREEN_VERDICT,
        created_at: nowIso,
        updated_at: nowIso
      },
      projectConfig: config.projects["conflict-demo"]!,
      worktreePath: worktreeDir
    });

    expect(res.outcome).toBe("conflict_blocked");
    expect(res.status).toBe("CONFLICT_BLOCKED");
    expect(api.state.currentStatus).toBe("CONFLICT_BLOCKED");
  });

  it("4. PAUSED_RECOVERY -> Telegram 'Возобновить' button transitions run back to active work", async () => {
    const slug = `tg-resume-${Date.now()}`;
    const proj = (
      await pool.query("INSERT INTO projects (slug, name) VALUES ($1, $2) RETURNING *", [
        slug,
        "Resume Test"
      ])
    ).rows[0] as Record<string, unknown>;
    createdProjectIds.push(String(proj.id));

    const pkg = (
      await pool.query(
        "INSERT INTO packages (project_id, key, title, plan_path, status) VALUES ($1, 'RES-1', 'Resume', 'p.md', 'PAUSED_RECOVERY') RETURNING *",
        [proj.id]
      )
    ).rows[0] as Record<string, unknown>;
    const run = (
      await pool.query(
        "INSERT INTO runs (package_id, project_id, status) VALUES ($1, $2, 'PAUSED_RECOVERY') RETURNING *",
        [pkg.id, proj.id]
      )
    ).rows[0] as Record<string, unknown>;

    const { client } = makeMockTelegramClient();
    const bridge = new TelegramAcceptanceBridge({
      telegramClient: client,
      authConfig: { allowedChatIds: [1001], allowedUserIds: [2001] },
      api: createPgBridgeApi()
    });

    const card = buildAttentionCard({
      run: toPublicRunDto(run),
      package: toPublicPackageDto(pkg),
      project: toPublicProjectDto(proj),
      reason: "Runner restarted"
    });
    const resumeBtn = card.replyMarkup.inline_keyboard.flat().find((b) => b.text.includes("Возобновить"));
    expect(resumeBtn).toBeDefined();

    const update: TelegramUpdate = {
      update_id: 1,
      callback_query: {
        id: "cb-resume-1",
        from: { id: 2001 },
        message: { message_id: 10, chat: { id: 1001 } },
        data: resumeBtn!.callback_data
      }
    };

    const handled = await bridge.handleUpdate(update);
    expect(handled.handled).toBe(true);
    const afterRun = (await pool.query("SELECT status FROM runs WHERE id = $1", [run.id])).rows[0] as {
      status: string;
    };
    expect(afterRun.status).toBe("EXECUTING");
  });

  it("5. double click 'В прод' is idempotent, stale commit_sha is rejected, and destructive_gate requires 2nd click with valid nonce/TTL", async () => {
    const slug = `tg-ship-${Date.now()}`;
    const proj = (
      await pool.query("INSERT INTO projects (slug, name) VALUES ($1, $2) RETURNING id", [
        slug,
        "Ship Gate Test"
      ])
    ).rows[0] as { id: string };
    createdProjectIds.push(proj.id);

    const sha1 = "a".repeat(40);
    const staleSha = "b".repeat(40);
    const pkgNorm = (
      await pool.query(
        "INSERT INTO packages (project_id, key, title, plan_path, status, destructive_gate) VALUES ($1, 'SHIP-NORM', 'Normal Ship', 'p.md', 'AWAITING_ACCEPTANCE', false) RETURNING id",
        [proj.id]
      )
    ).rows[0] as { id: string };
    const runNorm = (
      await pool.query(
        "INSERT INTO runs (package_id, project_id, status, head_commit_sha, stage_verified_sha, premerge_verdict_json) VALUES ($1, $2, 'AWAITING_ACCEPTANCE', $3, $3, $4::jsonb) RETURNING id",
        [pkgNorm.id, proj.id, sha1, JSON.stringify(GREEN_VERDICT)]
      )
    ).rows[0] as { id: string };

    const { client, sentMessages, answeredCallbacks } = makeMockTelegramClient();
    const nonceStore = new NonceStore();
    const bridge = new TelegramAcceptanceBridge({
      telegramClient: client,
      authConfig: { allowedChatIds: [1001], allowedUserIds: [2001] },
      api: createPgBridgeApi(),
      nonceStore,
      destructiveNonceTtlMs: 60_000
    });

    const staleRes = await bridge.handleUpdate({
      update_id: 10,
      callback_query: {
        id: "cb-stale",
        from: { id: 2001 },
        message: { message_id: 20, chat: { id: 1001 } },
        data: encodeCallbackData({ op: "sh", id: runNorm.id, sha: staleSha })
      }
    });
    expect(staleRes.handled).toBe(true);
    expect(
      ((await pool.query("SELECT status FROM runs WHERE id = $1", [runNorm.id])).rows[0] as { status: string }).status
    ).toBe("AWAITING_ACCEPTANCE");

    const shipData = encodeCallbackData({ op: "sh", id: runNorm.id, sha: sha1 });
    await bridge.handleUpdate({
      update_id: 11,
      callback_query: {
        id: "cb-ship-1",
        from: { id: 2001 },
        message: { message_id: 21, chat: { id: 1001 } },
        data: shipData
      }
    });
    expect(
      ((await pool.query("SELECT status FROM runs WHERE id = $1", [runNorm.id])).rows[0] as { status: string }).status
    ).toBe("SHIPPING");

    await bridge.handleUpdate({
      update_id: 12,
      callback_query: {
        id: "cb-ship-2",
        from: { id: 2001 },
        message: { message_id: 21, chat: { id: 1001 } },
        data: shipData
      }
    });
    const decisions = (await pool.query("SELECT id FROM owner_decisions WHERE run_id = $1", [runNorm.id])).rows;
    expect(decisions).toHaveLength(1);

    await pool.query("UPDATE runs SET status = 'SHIPPED' WHERE id = $1", [runNorm.id]);

    const shaDest = "c".repeat(40);
    const pkgDest = (
      await pool.query(
        "INSERT INTO packages (project_id, key, title, plan_path, status, destructive_gate) VALUES ($1, 'SHIP-DEST', 'DROP legacy table', 'p.md', 'AWAITING_ACCEPTANCE', true) RETURNING id",
        [proj.id]
      )
    ).rows[0] as { id: string };
    const runDest = (
      await pool.query(
        "INSERT INTO runs (package_id, project_id, status, head_commit_sha, stage_verified_sha, premerge_verdict_json) VALUES ($1, $2, 'AWAITING_ACCEPTANCE', $3, $3, $4::jsonb) RETURNING id",
        [pkgDest.id, proj.id, shaDest, JSON.stringify(GREEN_VERDICT)]
      )
    ).rows[0] as { id: string };

    await bridge.handleUpdate({
      update_id: 13,
      callback_query: {
        id: "cb-dest-1",
        from: { id: 2001 },
        message: { message_id: 22, chat: { id: 1001 } },
        data: encodeCallbackData({ op: "sh", id: runDest.id, sha: shaDest })
      }
    });
    expect(
      ((await pool.query("SELECT status FROM runs WHERE id = $1", [runDest.id])).rows[0] as { status: string }).status
    ).toBe("AWAITING_ACCEPTANCE");

    const confirmMsg = sentMessages[sentMessages.length - 1];
    expect(confirmMsg).toBeDefined();
    const confirmMarkup = confirmMsg?.replyMarkup as {
      inline_keyboard: Array<Array<{ text: string; callback_data: string }>>;
    };
    const confirmBtn = confirmMarkup.inline_keyboard.flat().find((b) => b.callback_data.startsWith("sq:cs:"));
    expect(confirmBtn).toBeDefined();

    await bridge.handleUpdate({
      update_id: 14,
      callback_query: {
        id: "cb-dest-bad-nonce",
        from: { id: 2001 },
        message: { message_id: 23, chat: { id: 1001 } },
        data: encodeCallbackData({ op: "cs", id: runDest.id, nonce: "0000000000000000" })
      }
    });
    expect(
      ((await pool.query("SELECT status FROM runs WHERE id = $1", [runDest.id])).rows[0] as { status: string }).status
    ).toBe("AWAITING_ACCEPTANCE");

    // Expired nonce rejected
    const expired = nonceStore.createNonce({
      runId: runDest.id,
      commitSha: shaDest,
      chatId: "1001",
      userId: "2001",
      ttlMs: 1,
      nowMs: Date.now() - 5000
    });
    await bridge.handleUpdate({
      update_id: 15,
      callback_query: {
        id: "cb-dest-expired",
        from: { id: 2001 },
        message: { message_id: 24, chat: { id: 1001 } },
        data: encodeCallbackData({ op: "cs", id: runDest.id, nonce: expired.nonce })
      }
    });
    expect(
      ((await pool.query("SELECT status FROM runs WHERE id = $1", [runDest.id])).rows[0] as { status: string }).status
    ).toBe("AWAITING_ACCEPTANCE");
    expect(answeredCallbacks.some((c) => c.callbackQueryId === "cb-dest-expired" && c.showAlert)).toBe(true);

    // Defect 6: Nonce generated for user 2001/chat 1001 MUST NOT be usable by another user 2002 or chat 1002
    const bridgeMultiUser = new TelegramAcceptanceBridge({
      telegramClient: client,
      authConfig: { allowedChatIds: [1001, 1002], allowedUserIds: [2001, 2002] },
      api: createPgBridgeApi(),
      nonceStore,
      destructiveNonceTtlMs: 60_000
    });
    const crossUserRes = await bridgeMultiUser.handleUpdate({
      update_id: 151,
      callback_query: {
        id: "cb-dest-cross-user",
        from: { id: 2002 },
        message: { message_id: 241, chat: { id: 1001 } },
        data: confirmBtn!.callback_data
      }
    });
    expect(crossUserRes.reason).toBe("nonce_mismatch");
    expect(
      ((await pool.query("SELECT status FROM runs WHERE id = $1", [runDest.id])).rows[0] as { status: string }).status
    ).toBe("AWAITING_ACCEPTANCE");

    const crossChatRes = await bridgeMultiUser.handleUpdate({
      update_id: 152,
      callback_query: {
        id: "cb-dest-cross-chat",
        from: { id: 2001 },
        message: { message_id: 242, chat: { id: 1002 } },
        data: confirmBtn!.callback_data
      }
    });
    expect(crossChatRes.reason).toBe("nonce_mismatch");
    expect(
      ((await pool.query("SELECT status FROM runs WHERE id = $1", [runDest.id])).rows[0] as { status: string }).status
    ).toBe("AWAITING_ACCEPTANCE");

    // Valid 2nd click by original user 2001 in original chat 1001 -> transitions to SHIPPING
    await bridge.handleUpdate({
      update_id: 16,
      callback_query: {
        id: "cb-dest-ok",
        from: { id: 2001 },
        message: { message_id: 25, chat: { id: 1001 } },
        data: confirmBtn!.callback_data
      }
    });
    expect(
      ((await pool.query("SELECT status FROM runs WHERE id = $1", [runDest.id])).rows[0] as { status: string }).status
    ).toBe("SHIPPING");
  });

  it("6. revision_drafts (2 texts + photo) survives runner restart and submits all items on 'Отправить правки в работу'", async () => {
    const slug = `tg-draft-${Date.now()}`;
    const proj = (
      await pool.query("INSERT INTO projects (slug, name) VALUES ($1, $2) RETURNING id", [
        slug,
        "Draft Restart"
      ])
    ).rows[0] as { id: string };
    createdProjectIds.push(proj.id);

    const pkg = (
      await pool.query(
        "INSERT INTO packages (project_id, key, title, plan_path, status) VALUES ($1, 'REV-1', 'Revision Draft', 'p.md', 'AWAITING_ACCEPTANCE') RETURNING id",
        [proj.id]
      )
    ).rows[0] as { id: string };
    const run = (
      await pool.query(
        "INSERT INTO runs (package_id, project_id, status, head_commit_sha) VALUES ($1, $2, 'AWAITING_ACCEPTANCE', $3) RETURNING id",
        [pkg.id, proj.id, "d".repeat(40)]
      )
    ).rows[0] as { id: string };

    const mock1 = makeMockTelegramClient();
    const bridge1 = new TelegramAcceptanceBridge({
      telegramClient: mock1.client,
      authConfig: { allowedChatIds: [5555], allowedUserIds: [6666] },
      api: createPgBridgeApi()
    });

    await bridge1.handleUpdate({
      update_id: 100,
      callback_query: {
        id: "cb-rev-open",
        from: { id: 6666 },
        message: { message_id: 30, chat: { id: 5555 } },
        data: encodeCallbackData({ op: "rv", id: run.id })
      }
    });
    await bridge1.handleUpdate({
      update_id: 101,
      message: { message_id: 31, from: { id: 6666 }, chat: { id: 5555 }, text: "First revision note" }
    });
    await bridge1.handleUpdate({
      update_id: 102,
      message: {
        message_id: 32,
        from: { id: 6666 },
        chat: { id: 5555 },
        caption: "Screenshot of misaligned button",
        photo: [
          { file_id: "photo_small_1", width: 100, height: 100 },
          { file_id: "photo_large_1", width: 1200, height: 800 }
        ]
      }
    });

    const mock2 = makeMockTelegramClient();
    const bridge2 = new TelegramAcceptanceBridge({
      telegramClient: mock2.client,
      authConfig: { allowedChatIds: [5555], allowedUserIds: [6666] },
      api: createPgBridgeApi()
    });

    await bridge2.handleUpdate({
      update_id: 103,
      message: { message_id: 33, from: { id: 6666 }, chat: { id: 5555 }, text: "Second revision note after restart" }
    });
    await bridge2.handleUpdate({
      update_id: 104,
      callback_query: {
        id: "cb-rev-send",
        from: { id: 6666 },
        message: { message_id: 34, chat: { id: 5555 } },
        data: encodeCallbackData({ op: "rs", id: run.id })
      }
    });

    expect(
      ((await pool.query("SELECT status FROM runs WHERE id = $1", [run.id])).rows[0] as { status: string }).status
    ).toBe("REVISION_QUEUED");

    const draftRow = (
      await pool.query<{ items_json: Array<{ type: string; text?: string; file_id?: string }> }>(
        "SELECT items_json FROM revision_drafts WHERE run_id = $1",
        [run.id]
      )
    ).rows[0];
    const items = draftRow?.items_json ?? [];
    expect(items.filter((i) => i.type === "text")).toHaveLength(2);
    expect(items.some((i) => i.type === "photo" && i.file_id === "photo_large_1")).toBe(true);
  });

  it("7. completely ignores unauthorized user_id (no replies, no DB mutation, audit log called)", async () => {
    const slug = `tg-unauth-${Date.now()}`;
    const proj = (
      await pool.query("INSERT INTO projects (slug, name) VALUES ($1, $2) RETURNING id", [
        slug,
        "Unauth Test"
      ])
    ).rows[0] as { id: string };
    createdProjectIds.push(proj.id);

    const pkg = (
      await pool.query(
        "INSERT INTO packages (project_id, key, title, plan_path, status) VALUES ($1, 'UA-1', 'Unauth', 'p.md', 'AWAITING_ACCEPTANCE') RETURNING id",
        [proj.id]
      )
    ).rows[0] as { id: string };
    const sha = "e".repeat(40);
    const run = (
      await pool.query(
        "INSERT INTO runs (package_id, project_id, status, head_commit_sha, premerge_verdict_json) VALUES ($1, $2, 'AWAITING_ACCEPTANCE', $3, $4::jsonb) RETURNING id",
        [pkg.id, proj.id, sha, JSON.stringify(GREEN_VERDICT)]
      )
    ).rows[0] as { id: string };

    const auditEvents: Array<{ chatId: string | null; userId: string | null }> = [];
    const { client, sentMessages, answeredCallbacks } = makeMockTelegramClient();
    const bridge = new TelegramAcceptanceBridge({
      telegramClient: client,
      authConfig: {
        allowedChatIds: [1001],
        allowedUserIds: [2001],
        onUnauthorized: (ev) => auditEvents.push({ chatId: ev.chatId, userId: ev.userId })
      },
      api: createPgBridgeApi()
    });

    const res = await bridge.handleUpdate({
      update_id: 200,
      callback_query: {
        id: "cb-evil",
        from: { id: 999999 },
        message: { message_id: 50, chat: { id: 1001 } },
        data: encodeCallbackData({ op: "sh", id: run.id, sha })
      }
    });

    expect(res.handled).toBe(false);
    expect(res.reason).toBe("unauthorized");
    expect(sentMessages).toHaveLength(0);
    expect(answeredCallbacks).toHaveLength(0);
    expect(auditEvents).toEqual([{ chatId: "1001", userId: "999999" }]);
    expect(
      ((await pool.query("SELECT status FROM runs WHERE id = $1", [run.id])).rows[0] as { status: string }).status
    ).toBe("AWAITING_ACCEPTANCE");
  });

  it("8. 'Retry' after protected_paths still results in BLOCKED, and approve_protected_paths with stale SHA is rejected", async () => {
    const fixture = await createTempGitRepoWithPlan({
      planMarkdown: "# Plan\n## Фаза 1. Touch protected path - [ ]\n"
    });
    tempDirs.push(fixture.rootDir);

    const adapters = fixture.makeMockAdapters({
      planPath: fixture.planRelPath,
      editFileName: "infra/deploy/script.sh",
      editFileContent: "echo touched\n"
    });
    const config = fixture.makeRunnerConfig("prot-retry");

    const api1 = createInMemoryRunnerApi({
      projectSlug: "prot-retry",
      planPath: fixture.planRelPath,
      approvedProtectedCommitSha: null
    });
    const runner1 = new HarnessRunner({ apiClient: api1.client, config, adapters });
    const out1 = await runner1.runOnce();
    expect(out1.status).toBe("BLOCKED");
    expect(out1.reason).toContain("PROTECTED_PATHS_MODIFIED");

    const api2 = createInMemoryRunnerApi({
      projectSlug: "prot-retry",
      planPath: fixture.planRelPath,
      initialStatusOverride: "VERIFYING",
      approvedProtectedCommitSha: null
    });
    const runner2 = new HarnessRunner({ apiClient: api2.client, config, adapters });
    const out2 = await runner2.runOnce();
    expect(out2.status).toBe("BLOCKED");
    expect(out2.reason).toContain("PROTECTED_PATHS_MODIFIED");

    const slug = `prot-stale-${Date.now()}`;
    const proj = (
      await pool.query("INSERT INTO projects (slug, name) VALUES ($1, $2) RETURNING id", [
        slug,
        "Protected Stale"
      ])
    ).rows[0] as { id: string };
    createdProjectIds.push(proj.id);
    const pkg = (
      await pool.query(
        "INSERT INTO packages (project_id, key, title, plan_path, status) VALUES ($1, 'PR-1', 'Protected', 'p.md', 'BLOCKED') RETURNING id",
        [proj.id]
      )
    ).rows[0] as { id: string };
    const run = (
      await pool.query(
        "INSERT INTO runs (package_id, project_id, status, head_commit_sha) VALUES ($1, $2, 'BLOCKED', $3) RETURNING id",
        [pkg.id, proj.id, "1".repeat(40)]
      )
    ).rows[0] as { id: string };

    const staleApprove = await decideRun(
      db,
      {
        run_id: run.id,
        action: "approve_protected_paths",
        expected_commit_sha: "2".repeat(40),
        idempotency_key: `stale-approve-${Date.now()}`,
        source: "telegram"
      },
      "owner"
    );
    expect(staleApprove.ok).toBe(false);
    if (!staleApprove.ok) {
      expect(staleApprove.status).toBe(409);
      expect(staleApprove.body.code).toBe("COMMIT_SHA_MISMATCH");
    }
  });

  it("9. after NEEDS_RESCOPE, package restarts cleanly with a new run via Telegram rescope_restart button", async () => {
    const slug = `tg-rescope-${Date.now()}`;
    const proj = (
      await pool.query("INSERT INTO projects (slug, name) VALUES ($1, $2) RETURNING id", [
        slug,
        "Rescope Restart"
      ])
    ).rows[0] as { id: string };
    createdProjectIds.push(proj.id);

    const pkg = (
      await pool.query(
        "INSERT INTO packages (project_id, key, title, plan_path, status) VALUES ($1, 'RS-1', 'Rescope Pkg', 'p.md', 'NEEDS_RESCOPE') RETURNING id",
        [proj.id]
      )
    ).rows[0] as { id: string };
    const oldRun = (
      await pool.query(
        "INSERT INTO runs (package_id, project_id, status, attempt_no) VALUES ($1, $2, 'NEEDS_RESCOPE', 1) RETURNING id",
        [pkg.id, proj.id]
      )
    ).rows[0] as { id: string };

    const { client } = makeMockTelegramClient();
    const bridge = new TelegramAcceptanceBridge({
      telegramClient: client,
      authConfig: { allowedChatIds: [1001], allowedUserIds: [2001] },
      api: createPgBridgeApi()
    });

    const res = await bridge.handleUpdate({
      update_id: 300,
      callback_query: {
        id: "cb-rescope-1",
        from: { id: 2001 },
        message: { message_id: 60, chat: { id: 1001 } },
        data: encodeCallbackData({ op: "rr", id: oldRun.id })
      }
    });
    expect(res.handled).toBe(true);

    const allRuns = (
      await pool.query<{ id: string; status: string; attempt_no: number }>(
        "SELECT id, status, attempt_no FROM runs WHERE package_id = $1",
        [pkg.id]
      )
    ).rows;
    expect(allRuns).toHaveLength(2);
    const restarted = allRuns.find((r) => r.id !== oldRun.id);
    expect(restarted?.status).toBe("QUEUED");
    expect(restarted?.attempt_no).toBe(2);
  });

  it("10. covers remaining owner states: AWAITING_OWNER_INPUT, AWAITING_OWNER_MIGRATION (expand vs contract), DEPLOY_UNKNOWN rollback guard, and external_gates", async () => {
    const slug = `tg-all-states-${Date.now()}`;
    const proj = (
      await pool.query("INSERT INTO projects (slug, name) VALUES ($1, $2) RETURNING *", [
        slug,
        "All States"
      ])
    ).rows[0] as Record<string, unknown>;
    createdProjectIds.push(String(proj.id));

    // AWAITING_OWNER_INPUT -> owner text message -> AUDITING
    const pkgInput = (
      await pool.query(
        "INSERT INTO packages (project_id, key, title, plan_path, status) VALUES ($1, 'INP-1', 'Owner Input', 'p.md', 'AWAITING_OWNER_INPUT') RETURNING *",
        [proj.id]
      )
    ).rows[0] as Record<string, unknown>;
    const runInput = (
      await pool.query(
        "INSERT INTO runs (package_id, project_id, status) VALUES ($1, $2, 'AWAITING_OWNER_INPUT') RETURNING *",
        [pkgInput.id, proj.id]
      )
    ).rows[0] as Record<string, unknown>;

    const gateSatisfied: string[] = [];
    const { client, sentMessages } = makeMockTelegramClient();
    const bridge = new TelegramAcceptanceBridge({
      telegramClient: client,
      authConfig: { allowedChatIds: [1001], allowedUserIds: [2001] },
      api: createPgBridgeApi({
        async findAwaitingOwnerInputRun() {
          return {
            run: toPublicRunDto(runInput),
            package: toPublicPackageDto(pkgInput),
            project: toPublicProjectDto(proj)
          };
        },
        async satisfyGate(input) {
          gateSatisfied.push(input.gate_id);
          return { ok: true };
        },
        async verifyRollbackCompatible() {
          return false;
        }
      })
    });

    await bridge.handleUpdate({
      update_id: 400,
      message: {
        message_id: 70,
        from: { id: 2001 },
        chat: { id: 1001 },
        text: "Proceed with variant A"
      }
    });
    expect(
      ((await pool.query("SELECT status FROM runs WHERE id = $1", [runInput.id])).rows[0] as { status: string }).status
    ).toBe("AUDITING");

    // AWAITING_OWNER_MIGRATION with has_contract_migration=true has NO auto-migrate button
    const pkgMig = (
      await pool.query(
        "INSERT INTO packages (project_id, key, title, plan_path, status) VALUES ($1, 'MIG-1', 'Contract Mig', 'p.md', 'AWAITING_OWNER_MIGRATION') RETURNING *",
        [proj.id]
      )
    ).rows[0] as Record<string, unknown>;
    const runMig = (
      await pool.query(
        "INSERT INTO runs (package_id, project_id, status, has_contract_migration) VALUES ($1, $2, 'AWAITING_OWNER_MIGRATION', true) RETURNING *",
        [pkgMig.id, proj.id]
      )
    ).rows[0] as Record<string, unknown>;

    await bridge.sendOwnerMigrationCard(1001, {
      run: toPublicRunDto(runMig),
      package: toPublicPackageDto(pkgMig),
      project: toPublicProjectDto(proj),
      migrationFiles: ["migrations/0009_drop.sql"]
    });
    const migMsg = sentMessages[sentMessages.length - 1]!;
    const migButtons = (
      migMsg.replyMarkup as { inline_keyboard: Array<Array<{ callback_data: string }>> }
    ).inline_keyboard.flat();
    expect(migButtons.some((b) => b.callback_data.startsWith("sq:mg:"))).toBe(false);

    // DEPLOY_UNKNOWN with incompatible rollback hides rollback button AND rejects forged rollback callback
    await pool.query("UPDATE runs SET status = 'DEPLOY_UNKNOWN', has_contract_migration = false WHERE id = $1", [
      runMig.id
    ]);
    const refreshed = (await pool.query("SELECT * FROM runs WHERE id = $1", [runMig.id])).rows[0] as Record<
      string,
      unknown
    >;
    await bridge.sendDeployUnknownCard(1001, {
      run: toPublicRunDto(refreshed),
      package: toPublicPackageDto(pkgMig),
      project: toPublicProjectDto(proj),
      rollbackCompatible: false
    });
    const unknownMsg = sentMessages[sentMessages.length - 1]!;
    const unknownButtons = (
      unknownMsg.replyMarkup as { inline_keyboard: Array<Array<{ callback_data: string }>> }
    ).inline_keyboard.flat();
    expect(unknownButtons.some((b) => b.callback_data.startsWith("sq:rb:"))).toBe(false);

    const forgedRb = await bridge.handleUpdate({
      update_id: 401,
      callback_query: {
        id: "cb-forged-rb",
        from: { id: 2001 },
        message: { message_id: 71, chat: { id: 1001 } },
        data: encodeCallbackData({ op: "rb", id: String(runMig.id) })
      }
    });
    expect(forgedRb.reason).toBe("rollback_blocked");

    // external_gates closure via callback button
    const gateId = crypto.randomUUID();
    await bridge.handleUpdate({
      update_id: 402,
      callback_query: {
        id: "cb-gate-1",
        from: { id: 2001 },
        message: { message_id: 72, chat: { id: 1001 } },
        data: encodeCallbackData({ op: "gt", id: gateId })
      }
    });
    expect(gateSatisfied).toEqual([gateId]);
  });

  it("11. Defect 4: authorizeTelegramUpdate fails closed for group chats without allowedUserIds, private chats with mismatched user_id, and empty allowedUserIds=[]", () => {
    // Group chat -100123 without allowedUserIds -> fail-closed user_allowlist_required_for_group
    const groupNoAllowlist = authorizeTelegramUpdate(
      {
        update_id: 500,
        message: {
          message_id: 1,
          from: { id: 7777 },
          chat: { id: -100123, type: "supergroup" },
          text: "hello"
        }
      },
      { allowedChatIds: [-100123] }
    );
    expect(groupNoAllowlist.allowed).toBe(false);
    if (!groupNoAllowlist.allowed) {
      expect(groupNoAllowlist.reason).toBe("user_allowlist_required_for_group");
    }

    // Private chat where chatId !== userId without allowedUserIds -> fail-closed rejected
    const privateMismatch = authorizeTelegramUpdate(
      {
        update_id: 501,
        message: {
          message_id: 2,
          from: { id: 9999 },
          chat: { id: 1001, type: "private" },
          text: "hello"
        }
      },
      { allowedChatIds: [1001] }
    );
    expect(privateMismatch.allowed).toBe(false);

    // Private chat where chatId === userId without allowedUserIds -> allowed
    const privateMatch = authorizeTelegramUpdate(
      {
        update_id: 502,
        message: {
          message_id: 3,
          from: { id: 1001 },
          chat: { id: 1001, type: "private" },
          text: "hello"
        }
      },
      { allowedChatIds: [1001] }
    );
    expect(privateMatch.allowed).toBe(true);

    // Explicit empty allowedUserIds: [] -> fail-closed rejects even matching private chat
    const emptyUsers = authorizeTelegramUpdate(
      {
        update_id: 503,
        message: {
          message_id: 4,
          from: { id: 1001 },
          chat: { id: 1001, type: "private" },
          text: "hello"
        }
      },
      { allowedChatIds: [1001], allowedUserIds: [] }
    );
    expect(emptyUsers.allowed).toBe(false);
  });

  it("12. Round-2 security: rollback button on SHIPPED never calls executeRollback, and double-click on DEPLOY_UNKNOWN executes rollback strictly once", async () => {
    const slug = `tg-rb-order-${Date.now()}`;
    const proj = (
      await pool.query("INSERT INTO projects (slug, name) VALUES ($1, $2) RETURNING id", [
        slug,
        "Rollback Order Test"
      ])
    ).rows[0] as { id: string };
    createdProjectIds.push(proj.id);

    // 12a. Run already SHIPPED -> stale rollback button click MUST call executeRollback 0 times!
    const pkgShipped = (
      await pool.query(
        "INSERT INTO packages (project_id, key, title, plan_path, status) VALUES ($1, 'RB-SHIPPED', 'Already Shipped', 'p.md', 'SHIPPED') RETURNING id",
        [proj.id]
      )
    ).rows[0] as { id: string };
    const runShipped = (
      await pool.query(
        "INSERT INTO runs (package_id, project_id, status, has_contract_migration) VALUES ($1, $2, 'SHIPPED', false) RETURNING id",
        [pkgShipped.id, proj.id]
      )
    ).rows[0] as { id: string };

    let shippedRollbackCalls = 0;
    const mock1 = makeMockTelegramClient();
    const bridge1 = new TelegramAcceptanceBridge({
      telegramClient: mock1.client,
      authConfig: { allowedChatIds: [1001], allowedUserIds: [2001] },
      api: createPgBridgeApi({
        async verifyRollbackCompatible() {
          return true;
        },
        async executeRollback() {
          shippedRollbackCalls += 1;
          return { ok: true, summary: "rolled back" };
        }
      })
    });

    const staleRbRes = await bridge1.handleUpdate({
      update_id: 600,
      callback_query: {
        id: "cb-rb-shipped",
        from: { id: 2001 },
        message: { message_id: 80, chat: { id: 1001 } },
        data: encodeCallbackData({ op: "rb", id: runShipped.id })
      }
    });
    expect(staleRbRes.handled).toBe(true);
    expect(shippedRollbackCalls).toBe(0);
    expect(mock1.answeredCallbacks.some((c) => c.callbackQueryId === "cb-rb-shipped" && c.showAlert)).toBe(true);

    // 12b. Run in DEPLOY_UNKNOWN -> double-click on same rollback button calls executeRollback strictly ONCE!
    const pkgUnknown = (
      await pool.query(
        "INSERT INTO packages (project_id, key, title, plan_path, status) VALUES ($1, 'RB-UNK', 'Deploy Unknown', 'p.md', 'DEPLOY_UNKNOWN') RETURNING id",
        [proj.id]
      )
    ).rows[0] as { id: string };
    const runUnknown = (
      await pool.query(
        "INSERT INTO runs (package_id, project_id, status, has_contract_migration) VALUES ($1, $2, 'DEPLOY_UNKNOWN', false) RETURNING id",
        [pkgUnknown.id, proj.id]
      )
    ).rows[0] as { id: string };

    let unknownRollbackCalls = 0;
    const callOrder: string[] = [];
    const baseApi = createPgBridgeApi({
      async verifyRollbackCompatible() {
        return true;
      },
      async executeRollback() {
        unknownRollbackCalls += 1;
        callOrder.push("executeRollback");
        return { ok: true, summary: "rolled back" };
      }
    });
    const trackedApi: TelegramBridgeApi = {
      ...baseApi,
      async decideRun(input) {
        callOrder.push(`decideRun:${input.action}`);
        return baseApi.decideRun(input);
      }
    };

    const mock2 = makeMockTelegramClient();
    const bridge2 = new TelegramAcceptanceBridge({
      telegramClient: mock2.client,
      authConfig: { allowedChatIds: [1001], allowedUserIds: [2001] },
      api: trackedApi
    });

    const rbData = encodeCallbackData({ op: "rb", id: runUnknown.id });
    await bridge2.handleUpdate({
      update_id: 601,
      callback_query: {
        id: "cb-rb-unk-1",
        from: { id: 2001 },
        message: { message_id: 81, chat: { id: 1001 } },
        data: rbData
      }
    });
    await bridge2.handleUpdate({
      update_id: 602,
      callback_query: {
        id: "cb-rb-unk-2",
        from: { id: 2001 },
        message: { message_id: 81, chat: { id: 1001 } },
        data: rbData
      }
    });

    expect(unknownRollbackCalls).toBe(1);
    expect(callOrder.slice(0, 2)).toEqual(["decideRun:rollback", "executeRollback"]);
    expect(
      ((await pool.query("SELECT status FROM runs WHERE id = $1", [runUnknown.id])).rows[0] as { status: string }).status
    ).toBe("FAILED");
  });
});
