import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  classifySqlMigration,
  toPublicPackageDto,
  toPublicProjectDto,
  toPublicRunDto,
  type PackageRunStatus,
  type PremergeVerdict
} from "@shipqueue/contracts";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  createDbClient,
  getTestDatabaseUrl
} from "../../../../packages/db/dist/index.js";
import { decideRun } from "../../../../apps/web/src/lib/cli-service.ts";
import {
  acquireRunnerStagingLock,
  appendRedactedRunEvent,
  claimNextRun,
  completeRunnerShip,
  recordRunnerHeartbeat,
  releaseRunnerStagingLock,
  saveRevisionDraft,
  transitionRun
} from "../../../../apps/web/src/lib/runner-service.ts";
import { runCli } from "../cli.js";
import type { RunnerConfig } from "../config.js";
import { ShipQueueDaemon } from "../daemon.js";
import {
  analyzePendingMigrations,
  executeShipFlow,
  ShellProdAdapter
} from "../deploy/prod-adapter.js";
import { StageAdapter } from "../deploy/stage-adapter.js";
import {
  HttpApiError,
  type PendingCardItem,
  type PendingGateCardItem,
  type RunnerApiClient
} from "../engine/api-client.js";
import {
  cleanupWorktree,
  commitAll,
  createCleanWorktree,
  getHeadSha,
  keepFailedWorktree,
  makeRunBranchAndWorktree,
  runGit
} from "../engine/git.js";
import { HarnessRunner } from "../engine/harness.js";
import { HeartbeatController } from "../engine/heartbeat.js";
import {
  countClosedPhases,
  markPhaseCompleted,
  parseOpenPhases
} from "../engine/phase-parser.js";
import {
  TelegramAcceptanceBridge,
  TelegramBotClient,
  encodeCallbackData,
  type TelegramBridgeApi,
  type TelegramRunContext
} from "../telegram/index.js";
import { createInMemoryRunnerApi, createTempGitRepoWithPlan } from "./test-helpers.js";

const DATABASE_URL = getTestDatabaseUrl();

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
    return new Response(JSON.stringify({ ok: true, result: [] }), {
      status: 200,
      headers: { "content-type": "application/json" }
    });
  };

  const client = new TelegramBotClient({
    token: "mock-tg-token-f0b",
    fetchImpl: mockFetch
  });

  return { client, sentMessages, answeredCallbacks };
}

describe("Phase 0B core audit runner fixes (P0-3..P0-6, P1-1, P1-2, P1-8, P1-13, P2)", () => {
  const tempDirs: string[] = [];
  const { db, pool } = createDbClient(DATABASE_URL);
  const createdProjectIds: string[] = [];
  const createdRunnerIds: string[] = [];

  beforeAll(async () => {
    await pool.query("SELECT 1");
  });

  afterEach(async () => {
    for (const dir of tempDirs.splice(0)) {
      await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
    for (const pid of createdProjectIds.splice(0)) {
      await pool.query("DELETE FROM projects WHERE id = $1", [pid]);
    }
    for (const rid of createdRunnerIds.splice(0)) {
      await pool.query("DELETE FROM runners WHERE id = $1", [rid]);
    }
  });

  afterAll(async () => {
    await pool.end();
  });

  async function seedProjectAndRunner(slugPrefix: string) {
    const suffix = crypto.randomUUID().slice(0, 8);
    const slug = `${slugPrefix}-${suffix}`;
    const pRes = await pool.query<{ id: string }>(
      "INSERT INTO projects (slug, name, stage_url_template) VALUES ($1, $2, $3) RETURNING id",
      [slug, `Proj ${suffix}`, "https://stage.example.com"]
    );
    const projectId = pRes.rows[0]!.id;
    createdProjectIds.push(projectId);

    const tokenHash = crypto.createHash("sha256").update(`tok-${suffix}`).digest("hex");
    const rRes = await pool.query<{ id: string }>(
      "INSERT INTO runners (name, token_hash) VALUES ($1, $2) RETURNING id",
      [`runner-${suffix}`, tokenHash]
    );
    const runnerId = rRes.rows[0]!.id;
    createdRunnerIds.push(runnerId);

    return { projectId, runnerId, slug };
  }

  it("1. (P0-3) executeShipForClaim runs worktree_setup_cmds in sandbox BEFORE ship_cmd", async () => {
    const repo = await createTempGitRepoWithPlan({
      planMarkdown: "# Plan\n\n## Фаза 1. Setup test - [ ]\n"
    });
    tempDirs.push(repo.rootDir);

    const scriptsDir = path.join(repo.rootDir, "trusted");
    await fs.mkdir(scriptsDir, { recursive: true, mode: 0o700 });
    const shipScriptPath = path.join(scriptsDir, "ship.sh");
    const shipScript = [
      "#!/bin/sh",
      "set -eu",
      'test -f "$SHIPQUEUE_WORKTREE_PATH/.setup-marker"',
      'echo "DEPLOY_START=1" >> "$SHIPQUEUE_OUTPUT"',
      'echo "ROLLBACK_TARGET=$SHIPQUEUE_BASE_TRUNK_SHA" >> "$SHIPQUEUE_OUTPUT"',
      'echo "STATUS=ok" >> "$SHIPQUEUE_OUTPUT"'
    ].join("\n") + "\n";
    await fs.writeFile(shipScriptPath, shipScript, { mode: 0o700 });
    const shipSha = crypto.createHash("sha256").update(shipScript).digest("hex");

    const baseSha = await getHeadSha(repo.repoDir);
    const runId = crypto.randomUUID();
    const projectId = crypto.randomUUID();
    const packageId = crypto.randomUUID();
    const nowIso = new Date().toISOString();

    const { branchName } = makeRunBranchAndWorktree(
      path.join(repo.rootDir, "worktrees"),
      "demo-ship",
      "PKG-SHIP",
      1,
      runId,
      "ship"
    );
    await runGit(repo.repoDir, ["checkout", "-b", branchName]);
    await fs.writeFile(path.join(repo.repoDir, "feature.txt"), "ready\n", "utf8");
    const headSha = await commitAll(repo.repoDir, "feat: ship ready");
    await runGit(repo.repoDir, ["checkout", "main"]);

    let claimedOnce = false;
    let completedShip = false;

    const apiClient: RunnerApiClient = {
      async reconcile() {
        return { recovered_run_ids: [], deploy_unknown_run_ids: [] };
      },
      async claim() {
        if (claimedOnce) return { claimed: false };
        claimedOnce = true;
        return {
          claimed: true,
          mode: "ship",
          run: {
            id: runId,
            package_id: packageId,
            project_id: projectId,
            status: "SHIPPING",
            attempt_no: 1,
            revision_no: 0,
            runner_id: "r1",
            lease_expires_at: new Date(Date.now() + 90_000).toISOString(),
            base_trunk_sha: baseSha,
            head_commit_sha: headSha,
            stage_verified_sha: headSha,
            plan_sha256: null,
            stage_url: "https://stage.example.com",
            rollback_target_sha: null,
            min_compatible_rollback_sha: null,
            has_contract_migration: false,
            premerge_verdict_json: GREEN_VERDICT,
            created_at: nowIso,
            updated_at: nowIso
          },
          package: {
            id: packageId,
            project_id: projectId,
            key: "PKG-SHIP",
            title: "Ship setup test",
            plan_path: repo.planRelPath,
            audit_path: null,
            status: "SHIPPING",
            priority_score: 100,
            destructive_gate: false,
            created_at: nowIso,
            updated_at: nowIso
          },
          project: {
            id: projectId,
            slug: "demo-ship",
            name: "Demo Ship",
            stage_url_template: "https://stage.example.com",
            active_staging_run_id: runId,
            last_event_seq: 0,
            created_at: nowIso
          },
          revision_draft: [],
          checkpoints: [],
          approved_protected_commit_sha: null
        };
      },
      async heartbeat() {
        return { ok: true, lease_expires_at: new Date(Date.now() + 90_000).toISOString() };
      },
      async appendEvent() {},
      async transition(req) {
        return {
          run: {
            id: runId,
            package_id: packageId,
            project_id: projectId,
            status: req.to_status,
            attempt_no: 1,
            revision_no: 0,
            runner_id: null,
            lease_expires_at: null,
            base_trunk_sha: baseSha,
            head_commit_sha: headSha,
            stage_verified_sha: headSha,
            plan_sha256: null,
            stage_url: null,
            rollback_target_sha: null,
            min_compatible_rollback_sha: null,
            has_contract_migration: false,
            premerge_verdict_json: GREEN_VERDICT,
            created_at: nowIso,
            updated_at: nowIso
          },
          staging_lock_released: false
        };
      },
      async acquireStagingLock() {
        return { acquired: true };
      },
      async releaseStagingLock() {
        return { released: true };
      },
      async completeShip(input) {
        completedShip = true;
        return { run_id: input.run_id, package_id: input.package_id, staging_lock_released: true };
      }
    };

    const config: RunnerConfig = repo.makeRunnerConfig("demo-ship", {
      worktree_setup_cmds: ["echo ready > .setup-marker"],
      trusted_scripts: {
        ship_cmd: shipScriptPath,
        ship_cmd_sha256: shipSha
      }
    });

    const daemon = new ShipQueueDaemon({
      config,
      apiClient,
      adapters: repo.makeMockAdapters({ planPath: repo.planRelPath })
    });

    const tick = await daemon.tickOnce();
    expect(tick.claimed).toBe(true);
    expect(tick.mode).toBe("ship");
    expect(tick.finalStatus).toBe("SHIPPED");
    expect(completedShip).toBe(true);
  });

  it("2. (P0-5) AUDITING receives owner_input from claimed.checkpoints in auditor prompt", async () => {
    const repo = await createTempGitRepoWithPlan({
      planMarkdown: "# Plan\n\n## Фаза 1. Owner input test - [ ]\n"
    });
    tempDirs.push(repo.rootDir);

    let capturedAuditPrompt = "";
    const adapters = repo.makeMockAdapters({ planPath: repo.planRelPath });
    const origAuditor = adapters.get("mock-deepseek")!;
    adapters.set("mock-deepseek", {
      ...origAuditor,
      async run(input) {
        capturedAuditPrompt = input.prompt;
        return origAuditor.run(input);
      }
    });

    const api = createInMemoryRunnerApi({
      projectSlug: "owner-input-proj",
      planPath: repo.planRelPath,
      initialStatusOverride: "AUDITING",
      initialCheckpoints: [
        {
          step_key: "owner_input",
          commit_sha: null,
          payload_json: {
            response: "Use PostgreSQL jsonb column with nullable default",
            at: new Date().toISOString()
          }
        }
      ]
    });

    const harness = new HarnessRunner({
      apiClient: api.client,
      config: repo.makeRunnerConfig("owner-input-proj"),
      adapters
    });

    const outcome = await harness.runOnce();
    expect(outcome.claimed).toBe(true);
    expect(capturedAuditPrompt).toContain("Use PostgreSQL jsonb column with nullable default");
  });

  it("3. (P0-6) SHIPPING -> VERIFYING after clean rebase clears runner_id/lease so runner immediately reclaims", async () => {
    const { projectId, runnerId, slug } = await seedProjectAndRunner("reclaim");

    const pkgRes = await pool.query<{ id: string }>(
      "INSERT INTO packages (project_id, key, title, plan_path, status) VALUES ($1, 'PKG-REB', 'Rebase pkg', 'plans/p.md', 'SHIPPING') RETURNING id",
      [projectId]
    );
    const packageId = pkgRes.rows[0]!.id;
    const futureLease = new Date(Date.now() + 90_000);
    const runRes = await pool.query<{ id: string }>(
      "INSERT INTO runs (package_id, project_id, status, runner_id, lease_expires_at, active_pgid, base_trunk_sha, head_commit_sha, stage_verified_sha) VALUES ($1, $2, 'SHIPPING', $3, $4, 4321, '1111111', '2222222', '2222222') RETURNING id",
      [packageId, projectId, runnerId, futureLease]
    );
    const runId = runRes.rows[0]!.id;

    const tr = await transitionRun(db, runnerId, {
      run_id: runId,
      to_status: "VERIFYING",
      base_trunk_sha: "3333333",
      head_commit_sha: "4444444",
      reason: "REBASED_NEEDS_REVERIFY"
    });
    expect(tr.ok).toBe(true);
    if (tr.ok) {
      expect(tr.run.status).toBe("VERIFYING");
      expect(tr.run.runner_id).toBeNull();
      expect(tr.run.lease_expires_at).toBeNull();
    }

    // Immediate reclaim without waiting for 90s lease expiry
    const claimed = await claimNextRun(db, runnerId, { project_slugs: [slug], lease_ttl_sec: 90 });
    expect(claimed.claimed).toBe(true);
    if (claimed.claimed) {
      expect(claimed.run.id).toBe(runId);
      expect(claimed.run.status).toBe("VERIFYING");
    }
  });

  it("4. (P1-1 + branch uniqueness) Task vs task get distinct branches, stale branch worktree is detached, keepFailedWorktree avoids ENOTEMPTY", async () => {
    const repo = await createTempGitRepoWithPlan({
      planMarkdown: "# Plan\n\n## Фаза 1. Branch test - [ ]\n"
    });
    tempDirs.push(repo.rootDir);
    const wtRoot = path.join(repo.rootDir, "worktrees");

    const runIdA = "aaaaaaaa-1111-4111-8111-111111111111";
    const runIdB = "bbbbbbbb-2222-4222-8222-222222222222";
    const upper = makeRunBranchAndWorktree(wtRoot, "proj", "Task", 1, runIdA);
    const lower = makeRunBranchAndWorktree(wtRoot, "proj", "task", 1, runIdB);

    expect(upper.branchName).not.toBe(lower.branchName);
    expect(upper.branchName).toContain(runIdA.slice(0, 8));
    expect(lower.branchName).toContain(runIdB.slice(0, 8));

    // Create a worktree for run A (simulating SIGKILL leaving main worktree attached)
    await createCleanWorktree({
      repoPath: repo.repoDir,
      worktreePath: upper.worktreePath,
      baseRef: "main",
      branchName: upper.branchName,
      hasRemote: false
    });

    // Also create a completely different branch worktree that must NOT be touched
    await createCleanWorktree({
      repoPath: repo.repoDir,
      worktreePath: lower.worktreePath,
      baseRef: "main",
      branchName: lower.branchName,
      hasRemote: false
    });

    // Now create -stage worktree for the SAME branch (must detach stale upper.worktreePath without error)
    const stageWt = makeRunBranchAndWorktree(wtRoot, "proj", "Task", 1, runIdA, "stage");
    expect(stageWt.branchName).toBe(upper.branchName);
    await createCleanWorktree({
      repoPath: repo.repoDir,
      worktreePath: stageWt.worktreePath,
      baseRef: "main",
      branchName: stageWt.branchName,
      hasRemote: false
    });

    // Other branch worktree must remain intact
    const lowerStat = await fs.stat(lower.worktreePath);
    expect(lowerStat.isDirectory()).toBe(true);

    // keepFailedWorktree twice for the same worktreePath must succeed without ENOTEMPTY
    const failed1 = await keepFailedWorktree(repo.repoDir, stageWt.worktreePath);
    expect(path.basename(failed1)).toMatch(/^failed-/);

    await createCleanWorktree({
      repoPath: repo.repoDir,
      worktreePath: stageWt.worktreePath,
      baseRef: "main",
      branchName: stageWt.branchName,
      hasRemote: false
    });
    const failed2 = await keepFailedWorktree(repo.repoDir, stageWt.worktreePath);
    expect(failed2).not.toBe(failed1);
    expect((await fs.stat(failed1)).isDirectory()).toBe(true);
    expect((await fs.stat(failed2)).isDirectory()).toBe(true);

    await cleanupWorktree(repo.repoDir, lower.worktreePath);
  });

  it("5. (P1-2) revision_drafts is cleared on revision EXECUTING -> VERIFYING and on SHIPPING/CANCELLED", async () => {
    const { projectId, runnerId } = await seedProjectAndRunner("revdraft");

    const pkgRes = await pool.query<{ id: string }>(
      "INSERT INTO packages (project_id, key, title, plan_path, status) VALUES ($1, 'PKG-RD', 'Draft cleanup', 'plans/p.md', 'AWAITING_ACCEPTANCE') RETURNING id",
      [projectId]
    );
    const packageId = pkgRes.rows[0]!.id;
    const futureLease = new Date(Date.now() + 90_000);
    const runRes = await pool.query<{ id: string }>(
      "INSERT INTO runs (package_id, project_id, status, revision_no, runner_id, lease_expires_at, head_commit_sha, stage_verified_sha, premerge_verdict_json) VALUES ($1, $2, 'AWAITING_ACCEPTANCE', 0, NULL, NULL, 'aaaaaaa', 'aaaaaaa', $3::jsonb) RETURNING id",
      [packageId, projectId, JSON.stringify(GREEN_VERDICT)]
    );
    const runId = runRes.rows[0]!.id;

    // Save draft while AWAITING_ACCEPTANCE
    const saved = await saveRevisionDraft(db, runnerId, {
      run_id: runId,
      chat_id: "12345",
      items: [{ type: "text", text: "Round 1 fix" }],
      append: false
    });
    expect(saved.ok).toBe(true);

    // Move to EXECUTING (revision_no = 1) with active lease, then transition EXECUTING -> VERIFYING
    await pool.query(
      "UPDATE runs SET status = 'EXECUTING', revision_no = 1, runner_id = $1, lease_expires_at = $2 WHERE id = $3",
      [runnerId, futureLease, runId]
    );

    const tr = await transitionRun(db, runnerId, {
      run_id: runId,
      to_status: "VERIFYING",
      head_commit_sha: "bbbbbbb",
      checkpoint: { step_key: "revision:1", commit_sha: "bbbbbbb", payload_json: { revision_no: 1 } }
    });
    expect(tr.ok).toBe(true);

    const remainingAfterRev = await pool.query(
      "SELECT run_id FROM revision_drafts WHERE run_id = $1",
      [runId]
    );
    expect(remainingAfterRev.rows).toHaveLength(0);

    // Also verify SHIPPING via decideRun clears any lingering draft
    await pool.query(
      "UPDATE runs SET status = 'AWAITING_ACCEPTANCE', runner_id = NULL, lease_expires_at = NULL, head_commit_sha = 'bbbbbbb', stage_verified_sha = 'bbbbbbb', premerge_verdict_json = $1::jsonb WHERE id = $2",
      [JSON.stringify(GREEN_VERDICT), runId]
    );
    await saveRevisionDraft(db, runnerId, {
      run_id: runId,
      chat_id: "12345",
      items: [{ type: "text", text: "Abandoned draft before ship" }],
      append: false
    });

    const shipDec = await decideRun(db, {
      run_id: runId,
      action: "ship",
      expected_commit_sha: "bbbbbbb",
      idempotency_key: `ship-clear-draft-${runId}`,
      actor: "owner:cli",
      source: "cli"
    });
    expect(shipDec.ok).toBe(true);

    const remainingAfterShip = await pool.query(
      "SELECT run_id FROM revision_drafts WHERE run_id = $1",
      [runId]
    );
    expect(remainingAfterShip.rows).toHaveLength(0);

    // Also verify CANCELLED via decideRun clears any lingering draft
    const pkgCancelRes = await pool.query<{ id: string }>(
      "INSERT INTO packages (project_id, key, title, plan_path, status) VALUES ($1, 'PKG-RDC', 'Cancel draft', 'plans/pc.md', 'AWAITING_ACCEPTANCE') RETURNING id",
      [projectId]
    );
    const runCancelRes = await pool.query<{ id: string }>(
      "INSERT INTO runs (package_id, project_id, status, head_commit_sha, stage_verified_sha) VALUES ($1, $2, 'AWAITING_ACCEPTANCE', 'ccccccc', 'ccccccc') RETURNING id",
      [pkgCancelRes.rows[0]!.id, projectId]
    );
    const cancelRunId = runCancelRes.rows[0]!.id;
    await saveRevisionDraft(db, runnerId, {
      run_id: cancelRunId,
      chat_id: "12345",
      items: [{ type: "text", text: "Abandoned draft before cancel" }],
      append: false
    });
    const cancelDec = await decideRun(db, {
      run_id: cancelRunId,
      action: "cancel",
      idempotency_key: `cancel-clear-draft-${cancelRunId}`,
      actor: "owner:cli",
      source: "cli"
    });
    expect(cancelDec.ok).toBe(true);
    const remainingAfterCancel = await pool.query(
      "SELECT run_id FROM revision_drafts WHERE run_id = $1",
      [cancelRunId]
    );
    expect(remainingAfterCancel.rows).toHaveLength(0);
  });

  it("6. (P1-8 + P1-13) repeated BLOCKED on same SHA with new event id sends new card, sentCardKeys is bounded, and pending_gates dispatch to Telegram", async () => {
    const repo = await createTempGitRepoWithPlan({
      planMarkdown: "# Plan\n\n## Фаза 1. Card test - [ ]\n"
    });
    tempDirs.push(repo.rootDir);

    const tg = makeMockTelegramClient();
    const runId = crypto.randomUUID();
    const projectId = crypto.randomUUID();
    const packageId = crypto.randomUUID();
    const gateId = crypto.randomUUID();
    const nowIso = new Date().toISOString();

    let currentEventId = 10;
    let currentUpdatedAt = nowIso;
    let includeGate = true;

    const makeCard = (): PendingCardItem => ({
      run: {
        id: runId,
        package_id: packageId,
        project_id: projectId,
        status: "BLOCKED",
        attempt_no: 1,
        revision_no: 0,
        runner_id: null,
        lease_expires_at: null,
        base_trunk_sha: "1111111",
        head_commit_sha: "2222222",
        stage_verified_sha: null,
        plan_sha256: null,
        stage_url: null,
        rollback_target_sha: null,
        min_compatible_rollback_sha: null,
        has_contract_migration: false,
        premerge_verdict_json: null,
        created_at: nowIso,
        updated_at: currentUpdatedAt
      },
      package: {
        id: packageId,
        project_id: projectId,
        key: "PKG-CARD",
        title: "Card dedup pkg",
        plan_path: repo.planRelPath,
        audit_path: null,
        status: "BLOCKED",
        priority_score: 10,
        destructive_gate: false,
        created_at: nowIso,
        updated_at: currentUpdatedAt
      },
      project: {
        id: projectId,
        slug: "card-proj",
        name: "Card Proj",
        stage_url_template: null,
        active_staging_run_id: null,
        last_event_seq: currentEventId,
        created_at: nowIso
      },
      checkpoints: [],
      external_gates: [],
      latest_event: {
        id: currentEventId,
        seq: currentEventId,
        event_type: "run.blocked",
        level: "error",
        message: `Failure #${currentEventId}`,
        payload_json: null,
        created_at: currentUpdatedAt
      }
    });

    const gateItem: PendingGateCardItem = {
      gate: {
        id: gateId,
        package_id: packageId,
        label: "Confirm DNS record updated",
        status: "pending",
        satisfied_by: null,
        satisfied_at: null,
        created_at: nowIso
      },
      package: {
        id: packageId,
        project_id: projectId,
        key: "PKG-GATE",
        title: "Gated pkg",
        plan_path: repo.planRelPath,
        audit_path: null,
        status: "QUEUED",
        priority_score: 10,
        destructive_gate: false,
        created_at: nowIso,
        updated_at: nowIso
      },
      project: {
        id: projectId,
        slug: "card-proj",
        name: "Card Proj",
        stage_url_template: null,
        active_staging_run_id: null,
        last_event_seq: 1,
        created_at: nowIso
      }
    };

    const apiClient: RunnerApiClient = {
      async reconcile() {
        return { recovered_run_ids: [], deploy_unknown_run_ids: [] };
      },
      async claim() {
        return { claimed: false };
      },
      async heartbeat() {
        return { ok: true, lease_expires_at: nowIso };
      },
      async appendEvent() {},
      async transition() {
        throw new Error("unused");
      },
      async acquireStagingLock() {
        return { acquired: true };
      },
      async releaseStagingLock() {
        return { released: true };
      },
      async completeShip() {
        throw new Error("unused");
      },
      async getPendingCards() {
        return {
          cards: [makeCard()],
          pending_gates: includeGate ? [gateItem] : []
        };
      }
    };

    const config: RunnerConfig = {
      ...repo.makeRunnerConfig("card-proj"),
      telegram: {
        allowed_chat_ids: [999001],
        allowed_user_ids: [999001]
      }
    };

    const daemon = new ShipQueueDaemon({
      config,
      apiClient,
      telegramClient: tg.client,
      maxSentCardKeys: 2
    });

    // Dispatch #1: sends BLOCKED card (ev 10) + pending external gate card
    const count1 = await daemon.dispatchPendingCards();
    expect(count1).toBe(2);
    expect(tg.sentMessages.some((m) => m.text.includes("Confirm DNS record updated"))).toBe(true);
    expect(tg.sentMessages.some((m) => m.text.includes("Failure #10"))).toBe(true);

    // Dispatch #2 (same event id 10, same gate): deduped -> 0 new messages
    const count2 = await daemon.dispatchPendingCards();
    expect(count2).toBe(0);

    // Dispatch #3 (SAME SHA 2222222, SAME status BLOCKED, NEW latest_event.id = 11): sends NEW card!
    currentEventId = 11;
    currentUpdatedAt = new Date(Date.now() + 5_000).toISOString();
    includeGate = false;
    const count3 = await daemon.dispatchPendingCards();
    expect(count3).toBe(1);
    expect(tg.sentMessages.some((m) => m.text.includes("Failure #11"))).toBe(true);

    // Bound check: maxSentCardKeys = 2 -> adding another event evicts the oldest key
    currentEventId = 12;
    await daemon.dispatchPendingCards();
    currentEventId = 10; // evicted earlier because capacity is 2 (holds 11 and 12)
    const countEvicted = await daemon.dispatchPendingCards();
    expect(countEvicted).toBe(1);

    // Restart check: a fresh ShipQueueDaemon sharing the same agent_home reloads persisted sentCardKeys and does NOT re-spam!
    const restartedDaemon = new ShipQueueDaemon({
      config,
      apiClient,
      telegramClient: tg.client,
      maxSentCardKeys: 2
    });
    const countAfterRestart = await restartedDaemon.dispatchPendingCards();
    expect(countAfterRestart).toBe(0);

    // Deliberately PAUSED packages/runs never auto-spam Telegram notifications
    const pausedDaemon = new ShipQueueDaemon({
      config,
      apiClient: {
        ...apiClient,
        async getPendingCards() {
          const base = makeCard();
          return {
            cards: [
              {
                ...base,
                run: { ...base.run, id: "99999999-9999-4999-8999-999999999999", status: "PAUSED" },
                package: { ...base.package, status: "PAUSED" }
              }
            ],
            pending_gates: []
          };
        }
      },
      telegramClient: tg.client,
      sentCardsPersistencePath: null
    });
    const pausedCount = await pausedDaemon.dispatchPendingCards();
    expect(pausedCount).toBe(0);
  });

  it("7. (P0-4) prod-adapter routes pure CREATE INDEX CONCURRENTLY to SHIPQUEUE_MIGRATION_NO_TX_FILES and rejects mixed CONCURRENTLY + ADD COLUMN", async () => {
    // 7a. Mixed SQL file -> fail-closed MIXED_CONCURRENTLY_MIGRATION
    const mixedSql = [
      "ALTER TABLE orders ADD COLUMN note TEXT NULL;",
      "CREATE INDEX CONCURRENTLY IF NOT EXISTS orders_note_idx ON orders (note);"
    ].join("\n");
    const mixedClass = classifySqlMigration(mixedSql);
    expect(mixedClass.safe).toBe(false);
    expect(mixedClass.has_contract_migration).toBe(true);
    expect(mixedClass.reasons.join(" ")).toContain("MIXED_CONCURRENTLY_MIGRATION");

    // 7b. Real git repo with separate pure CONCURRENTLY file + pure ADD COLUMN file
    const repo = await createTempGitRepoWithPlan({
      planMarkdown: "# Plan\n\n## Фаза 1. Mig split - [ ]\n"
    });
    tempDirs.push(repo.rootDir);

    const baseSha = await getHeadSha(repo.repoDir);
    await runGit(repo.repoDir, ["checkout", "-b", "mig-branch"]);
    const migDir = path.join(repo.repoDir, "packages/db/migrations");
    await fs.mkdir(migDir, { recursive: true });
    await fs.writeFile(
      path.join(migDir, "0001_add_col.sql"),
      "ALTER TABLE orders ADD COLUMN IF NOT EXISTS note TEXT NULL;\n",
      "utf8"
    );
    await fs.writeFile(
      path.join(migDir, "0002_idx_conc.sql"),
      "CREATE INDEX CONCURRENTLY IF NOT EXISTS orders_note_idx ON orders (note);\n",
      "utf8"
    );
    const headSha = await commitAll(repo.repoDir, "feat: add split migrations");

    const analysis = await analyzePendingMigrations({
      worktreePath: repo.repoDir,
      baseRef: "main"
    });
    expect(analysis.hasMigrations).toBe(true);
    expect(analysis.hasContractMigration).toBe(false);
    expect(analysis.requiresExpandApproval).toBe(true);
    expect(analysis.txFiles).toEqual(["packages/db/migrations/0001_add_col.sql"]);
    expect(analysis.noTxFiles).toEqual(["packages/db/migrations/0002_idx_conc.sql"]);

    // Verify ShellProdAdapter.runMigrate receives BOTH env vars cleanly via executeShipFlow
    const scriptsDir = path.join(repo.rootDir, "trusted");
    await fs.mkdir(scriptsDir, { recursive: true, mode: 0o700 });
    const envDumpPath = path.join(repo.rootDir, "mig-env.txt");
    const migrateScriptPath = path.join(scriptsDir, "migrate.sh");
    const migrateScript = [
      "#!/bin/sh",
      "set -eu",
      `printf 'TX=%s\\nNO_TX=%s\\n' "$SHIPQUEUE_MIGRATION_FILES" "$SHIPQUEUE_MIGRATION_NO_TX_FILES" > "${envDumpPath}"`,
      'echo "STATUS=ok" >> "$SHIPQUEUE_OUTPUT"'
    ].join("\n") + "\n";
    await fs.writeFile(migrateScriptPath, migrateScript, { mode: 0o700 });

    const shipScriptPath = path.join(scriptsDir, "ship.sh");
    const shipScript = [
      "#!/bin/sh",
      "set -eu",
      'echo "DEPLOY_START=1" >> "$SHIPQUEUE_OUTPUT"',
      'echo "ROLLBACK_TARGET=$SHIPQUEUE_BASE_TRUNK_SHA" >> "$SHIPQUEUE_OUTPUT"',
      'echo "MIN_COMPATIBLE_ROLLBACK_SHA=$SHIPQUEUE_BASE_TRUNK_SHA" >> "$SHIPQUEUE_OUTPUT"',
      'echo "STATUS=ok" >> "$SHIPQUEUE_OUTPUT"'
    ].join("\n") + "\n";
    await fs.writeFile(shipScriptPath, shipScript, { mode: 0o700 });

    const api = createInMemoryRunnerApi({
      projectSlug: "mig-proj",
      planPath: repo.planRelPath,
      initialStatusOverride: "SHIPPING"
    });
    let capturedCompleteMinRollback: string | null | undefined;
    const origComplete = api.client.completeShip.bind(api.client);
    api.client.completeShip = async (input) => {
      capturedCompleteMinRollback = input.min_compatible_rollback_sha;
      return origComplete(input);
    };

    const res = await executeShipFlow({
      apiClient: api.client,
      prodAdapter: new ShellProdAdapter(),
      project: {
        id: api.projectId,
        slug: "mig-proj",
        name: "Mig Proj",
        stage_url_template: null,
        active_staging_run_id: api.runId,
        last_event_seq: 0,
        created_at: new Date().toISOString()
      },
      pkg: {
        id: api.packageId,
        project_id: api.projectId,
        key: "PKG-MIG",
        title: "Mig",
        plan_path: repo.planRelPath,
        audit_path: null,
        status: "SHIPPING",
        priority_score: 10,
        destructive_gate: false,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString()
      },
      run: {
        id: api.runId,
        package_id: api.packageId,
        project_id: api.projectId,
        status: "SHIPPING",
        attempt_no: 1,
        revision_no: 0,
        runner_id: "r1",
        lease_expires_at: new Date(Date.now() + 90_000).toISOString(),
        base_trunk_sha: baseSha,
        head_commit_sha: headSha,
        stage_verified_sha: headSha,
        plan_sha256: null,
        stage_url: null,
        rollback_target_sha: null,
        min_compatible_rollback_sha: null,
        has_contract_migration: false,
        premerge_verdict_json: GREEN_VERDICT,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString()
      },
      projectConfig: repo.makeRunnerConfig("mig-proj", {
        trusted_scripts: {
          migrate_cmd: migrateScriptPath,
          ship_cmd: shipScriptPath
        }
      }).projects["mig-proj"]!,
      worktreePath: repo.repoDir,
      ownerApprovedExpandMigrations: true
    });

    expect(res.outcome).toBe("shipped");
    const dump = await fs.readFile(envDumpPath, "utf8");
    expect(dump).toContain("TX=packages/db/migrations/0001_add_col.sql");
    expect(dump).toContain("NO_TX=packages/db/migrations/0002_idx_conc.sql");
    expect(capturedCompleteMinRollback).toBe(baseSha);

    // 7c. Mixed file in repo blocks shipping fail-closed
    await fs.writeFile(
      path.join(migDir, "0003_mixed.sql"),
      "ALTER TABLE orders ADD COLUMN extra TEXT NULL;\nCREATE INDEX CONCURRENTLY idx_e ON orders (extra);\n",
      "utf8"
    );
    await commitAll(repo.repoDir, "feat: add mixed migration");
    const mixedAnalysis = await analyzePendingMigrations({
      worktreePath: repo.repoDir,
      baseRef: "main"
    });
    expect(mixedAnalysis.hasContractMigration).toBe(true);
    expect(mixedAnalysis.reasons.join(" ")).toContain("MIXED_CONCURRENTLY_MIGRATION");
  });

  it("8. (P2-3) HeartbeatController immediately aborts on first 409 LEASE_LOST without waiting 3 ticks", async () => {
    let calls = 0;
    const hb = new HeartbeatController({
      intervalMs: 15,
      maxConsecutiveFailures: 3,
      sendHeartbeat: async () => {
        calls += 1;
        throw new HttpApiError(409, { code: "LEASE_LOST", error: "lease lost" });
      }
    });

    hb.start();
    await new Promise<void>((resolve) => {
      if (hb.signal.aborted) resolve();
      else hb.signal.addEventListener("abort", () => resolve(), { once: true });
    });

    expect(hb.signal.aborted).toBe(true);
    expect(calls).toBe(1);
    hb.stop();
  });

  it("9. (P1-13) clicking rb without executeRollback does NOT lie about rollback executed and does not call decideRun(rollback)", async () => {
    const tg = makeMockTelegramClient();
    const runId = crypto.randomUUID();
    const projectId = crypto.randomUUID();
    const packageId = crypto.randomUUID();
    const nowIso = new Date().toISOString();
    let decideCalls = 0;

    const ctx: TelegramRunContext = {
      run: {
        id: runId,
        package_id: packageId,
        project_id: projectId,
        status: "DEPLOY_UNKNOWN",
        attempt_no: 1,
        revision_no: 0,
        runner_id: null,
        lease_expires_at: null,
        base_trunk_sha: "1111111",
        head_commit_sha: "2222222",
        stage_verified_sha: "2222222",
        plan_sha256: null,
        stage_url: null,
        rollback_target_sha: "1111111",
        min_compatible_rollback_sha: "1111111",
        has_contract_migration: false,
        premerge_verdict_json: GREEN_VERDICT,
        created_at: nowIso,
        updated_at: nowIso
      },
      package: {
        id: packageId,
        project_id: projectId,
        key: "PKG-RB",
        title: "Rollback guard",
        plan_path: "plans/p.md",
        audit_path: null,
        status: "DEPLOY_UNKNOWN",
        priority_score: 10,
        destructive_gate: false,
        created_at: nowIso,
        updated_at: nowIso
      },
      project: {
        id: projectId,
        slug: "rb-proj",
        name: "RB Proj",
        stage_url_template: null,
        active_staging_run_id: runId,
        last_event_seq: 1,
        created_at: nowIso
      },
      rollbackCompatible: true
    };

    const api: TelegramBridgeApi = {
      async getRunContext() {
        return ctx;
      },
      async decideRun() {
        decideCalls += 1;
        return { ok: true, data: { idempotent: false, run: ctx.run } };
      },
      async satisfyGate() {
        return { ok: true };
      },
      async getRevisionDraft() {
        return null;
      },
      async findActiveRevisionDraftByChat() {
        return null;
      },
      async saveRevisionDraft() {
        throw new Error("unused");
      },
      async deleteRevisionDraft() {}
      // executeRollback intentionally omitted!
    };

    const bridge = new TelegramAcceptanceBridge({
      telegramClient: tg.client,
      authConfig: { allowedChatIds: [123], allowedUserIds: [123] },
      api
    });

    const res = await bridge.handleUpdate({
      update_id: 1,
      callback_query: {
        id: "cb-rb-1",
        from: { id: 123 },
        message: { message_id: 50, chat: { id: 123 } },
        data: encodeCallbackData({ op: "rb", id: runId })
      }
    });

    expect(res.handled).toBe(true);
    expect(res.reason).toBe("rollback_not_configured");
    expect(decideCalls).toBe(0);
    expect(tg.sentMessages.some((m) => m.text.includes("Выполнен откат"))).toBe(false);
    expect(tg.sentMessages.some((m) => /не настроен|ручной откат/i.test(m.text))).toBe(true);
  });

  it("10. (P2-1 + P2-6) phase-parser supports Phase & Фаза, FAILED -> QUEUED clears stale SHAs/checkpoints & bumps attempt_no, CLI decide passes --confirm-nonce, completeRunnerShip persists min_compatible_rollback_sha", async () => {
    // 10a. phase-parser English + Russian
    const md = [
      "# Plan",
      "## Phase 1. Setup API - `[ ]`",
      "## Фаза 2. Добавить UI - [ ]",
      "### Phase 0. Done earlier - [x]"
    ].join("\n");
    expect(countClosedPhases(md)).toBe(1);
    const open = parseOpenPhases(md);
    expect(open).toHaveLength(2);
    expect(open[0]?.title).toBe("Phase 1. Setup API");
    expect(open[1]?.title).toBe("Фаза 2. Добавить UI");
    const updatedMd = markPhaseCompleted(md, open[0]!);
    expect(updatedMd).toContain("## Phase 1. Setup API - `[x]`");
    expect(countClosedPhases(updatedMd)).toBe(2);

    // 10b. FAILED -> QUEUED resets stale SHAs/checkpoints and increments attempt_no
    const { projectId, runnerId } = await seedProjectAndRunner("failretry");
    const pkgRes = await pool.query<{ id: string }>(
      "INSERT INTO packages (project_id, key, title, plan_path, status) VALUES ($1, 'PKG-FAIL', 'Fail retry', 'plans/p.md', 'FAILED') RETURNING id",
      [projectId]
    );
    const packageId = pkgRes.rows[0]!.id;
    const runRes = await pool.query<{ id: string }>(
      "INSERT INTO runs (package_id, project_id, status, attempt_no, base_trunk_sha, head_commit_sha, stage_verified_sha, plan_sha256, stage_url, rollback_target_sha, min_compatible_rollback_sha, has_contract_migration, premerge_verdict_json) VALUES ($1, $2, 'FAILED', 1, 'aaaaaaa', 'bbbbbbb', 'bbbbbbb', 'ccccccc', 'https://stage.example.com', 'aaaaaaa', 'aaaaaaa', true, $3::jsonb) RETURNING id",
      [packageId, projectId, JSON.stringify(GREEN_VERDICT)]
    );
    const runId = runRes.rows[0]!.id;
    await pool.query(
      "INSERT INTO step_checkpoints (run_id, step_key, commit_sha, payload_json) VALUES ($1, 'audit', 'aaaaaaa', $2::jsonb)",
      [runId, JSON.stringify({ scope_files: ["a.ts"] })]
    );

    const retryRes = await decideRun(db, {
      run_id: runId,
      action: "retry",
      idempotency_key: `retry-failed-${runId}`,
      actor: "owner:cli",
      source: "cli"
    });
    expect(retryRes.ok).toBe(true);
    if (retryRes.ok) {
      expect(retryRes.data.run.status).toBe("QUEUED");
      expect(retryRes.data.run.attempt_no).toBe(2);
      expect(retryRes.data.run.base_trunk_sha).toBeNull();
      expect(retryRes.data.run.head_commit_sha).toBeNull();
      expect(retryRes.data.run.stage_verified_sha).toBeNull();
      expect(retryRes.data.run.plan_sha256).toBeNull();
      expect(retryRes.data.run.premerge_verdict_json).toBeNull();
      expect(retryRes.data.run.has_contract_migration).toBe(false);
    }
    const staleCps = await pool.query(
      "SELECT step_key FROM step_checkpoints WHERE run_id = $1",
      [runId]
    );
    expect(staleCps.rows).toHaveLength(0);

    // 10c. completeRunnerShip persists min_compatible_rollback_sha
    const pkg2Res = await pool.query<{ id: string }>(
      "INSERT INTO packages (project_id, key, title, plan_path, status) VALUES ($1, 'PKG-MINRB', 'Min RB', 'plans/p2.md', 'SHIPPING') RETURNING id",
      [projectId]
    );
    const pkg2Id = pkg2Res.rows[0]!.id;
    const run2Res = await pool.query<{ id: string }>(
      "INSERT INTO runs (package_id, project_id, status, runner_id, lease_expires_at) VALUES ($1, $2, 'SHIPPING', $3, $4) RETURNING id",
      [pkg2Id, projectId, runnerId, new Date(Date.now() + 90_000)]
    );
    const run2Id = run2Res.rows[0]!.id;
    const shipDone = await completeRunnerShip(db, runnerId, {
      run_id: run2Id,
      project_id: projectId,
      package_id: pkg2Id,
      rollback_target_sha: "1111111",
      min_compatible_rollback_sha: "0000000"
    });
    expect(shipDone.ok).toBe(true);
    const shippedRow = await pool.query<{ min_compatible_rollback_sha: string | null }>(
      "SELECT min_compatible_rollback_sha FROM runs WHERE id = $1",
      [run2Id]
    );
    expect(shippedRow.rows[0]?.min_compatible_rollback_sha).toBe("0000000");

    // 10d. CLI decide passes --confirm-nonce
    let sentBody: Record<string, unknown> | null = null;
    const code = await runCli(
      [
        "decide",
        runId,
        "ship",
        "--commit-sha",
        "abcdef1234567",
        "--confirm-nonce",
        "deadbeef12345678",
        "--token",
        "cli-tok"
      ],
      {
        fetchImpl: async (_url, init) => {
          sentBody = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
          return new Response(JSON.stringify({ ok: true }), {
            status: 200,
            headers: { "content-type": "application/json" }
          });
        },
        writeStdout: () => {},
        writeStderr: () => {}
      }
    );
    expect(code).toBe(0);
    expect(sentBody?.confirm_nonce).toBe("deadbeef12345678");
  });

  it("11. (P2-6) harness re-reads planContent from disk after rebase modifies plan file", async () => {
    const repo = await createTempGitRepoWithPlan({
      planMarkdown: [
        "# Plan",
        "## Phase 1. First step - [ ]",
        "## Phase 2. Second step - [ ]"
      ].join("\n") + "\n"
    });
    tempDirs.push(repo.rootDir);

    let phaseCall = 0;
    let phase2Prompt = "";
    const adapters = repo.makeMockAdapters({ planPath: repo.planRelPath });
    const origExec = adapters.get("mock-codex")!;
    adapters.set("mock-codex", {
      ...origExec,
      async run(input) {
        phaseCall += 1;
        if (phaseCall === 1) {
          // Simulate main advancing with an updated comment line in the plan file (above Phase 2)
          const mainPlanPath = path.join(repo.repoDir, repo.planRelPath);
          const origPlan = await fs.readFile(mainPlanPath, "utf8");
          await fs.writeFile(
            mainPlanPath,
            `<!-- REBASED_PLAN_NOTE_FROM_MAIN -->\n${origPlan}`,
            "utf8"
          );
          await commitAll(repo.repoDir, "docs: update plan on main");
        }
        if (phaseCall === 2) {
          phase2Prompt = input.prompt;
        }
        return origExec.run(input);
      }
    });

    const api = createInMemoryRunnerApi({
      projectSlug: "rebase-plan-proj",
      planPath: repo.planRelPath
    });
    const harness = new HarnessRunner({
      apiClient: api.client,
      config: repo.makeRunnerConfig("rebase-plan-proj"),
      adapters
    });

    const outcome = await harness.runOnce();
    expect(outcome.status).toBe("READY_FOR_STAGING");
    expect(phase2Prompt).toContain("REBASED_PLAN_NOTE_FROM_MAIN");
  });

  it("12. (Round-1 fix: Bugs #1 & #2) executeStageForRun runs heartbeat + worktree_setup_cmds in STAGING (no 409 LEASE_LOST), fails cleanly to BLOCKED with staging lock released, and allows READY_FOR_STAGING -> BLOCKED", async () => {
    const repo = await createTempGitRepoWithPlan({
      planMarkdown: "# Plan\n\n## Phase 1. Stage setup integration - [ ]\n"
    });
    tempDirs.push(repo.rootDir);

    const { projectId, runnerId, slug } = await seedProjectAndRunner("stage-int");

    const scriptsDir = path.join(repo.rootDir, "trusted-stage");
    await fs.mkdir(scriptsDir, { recursive: true, mode: 0o700 });
    const stageScriptPath = path.join(scriptsDir, "stage.sh");
    const stageScript = [
      "#!/bin/sh",
      "set -eu",
      'test -f "$SHIPQUEUE_WORKTREE_PATH/.stage-setup-ok"',
      'echo "STAGE_VERIFIED_SHA=$SHIPQUEUE_HEAD_COMMIT_SHA" >> "$SHIPQUEUE_OUTPUT"',
      'echo "STAGE_URL=https://stage.example.com/ok" >> "$SHIPQUEUE_OUTPUT"',
      'echo "STATUS=ok" >> "$SHIPQUEUE_OUTPUT"'
    ].join("\n") + "\n";
    await fs.writeFile(stageScriptPath, stageScript, { mode: 0o700 });
    const stageSha = crypto.createHash("sha256").update(stageScript).digest("hex");

    const baseSha = await getHeadSha(repo.repoDir);
    const heartbeatErrors: Array<{ status: number; code: string }> = [];
    let heartbeatOkCount = 0;

    const makeRealDbRunnerApi = (): RunnerApiClient => ({
      async reconcile() {
        return { recovered_run_ids: [], deploy_unknown_run_ids: [] };
      },
      async claim(input) {
        const res = await claimNextRun(db, runnerId, {
          project_slugs: input.project_slugs,
          lease_ttl_sec: input.lease_ttl_sec ?? 90
        });
        if (!res.claimed) return { claimed: false };
        return res;
      },
      async heartbeat(input) {
        const res = await recordRunnerHeartbeat(db, runnerId, {
          run_id: input.run_id,
          active_pgid: input.active_pgid,
          lease_ttl_sec: input.lease_ttl_sec ?? 90
        });
        if (!res.ok) {
          heartbeatErrors.push({ status: res.status, code: res.code });
          throw new HttpApiError(res.status, { code: res.code, error: res.error });
        }
        heartbeatOkCount += 1;
        return { ok: true, lease_expires_at: res.lease_expires_at };
      },
      async appendEvent(input) {
        const res = await appendRedactedRunEvent(db, runnerId, {
          ...input,
          level: input.level ?? "info"
        });
        if (!res.ok) {
          throw new HttpApiError(res.status, { code: res.code, error: res.error });
        }
      },
      async transition(input) {
        const res = await transitionRun(db, runnerId, input);
        if (!res.ok) {
          throw new HttpApiError(res.status, { code: res.code, error: res.error });
        }
        return { run: res.run, staging_lock_released: res.staging_lock_released };
      },
      async acquireStagingLock(pid, rid) {
        const res = await acquireRunnerStagingLock(db, runnerId, {
          project_id: pid,
          run_id: rid
        });
        if (!res.ok) {
          throw new HttpApiError(res.status, { code: res.code, error: res.error });
        }
        return { acquired: res.acquired };
      },
      async releaseStagingLock(pid, rid) {
        const res = await releaseRunnerStagingLock(db, runnerId, {
          project_id: pid,
          run_id: rid
        });
        if (!res.ok) {
          throw new HttpApiError(res.status, { code: res.code, error: res.error });
        }
        return { released: res.released };
      },
      async completeShip(input) {
        const res = await completeRunnerShip(db, runnerId, input);
        if (!res.ok) {
          throw new HttpApiError(res.status, { code: res.code, error: res.error });
        }
        return {
          run_id: res.run_id,
          package_id: res.package_id,
          staging_lock_released: res.staging_lock_released
        };
      }
    });

    // 12a. Long worktree_setup_cmds in READY_FOR_STAGING -> transitions to STAGING BEFORE heartbeat + setup -> 0 409 LEASE_LOST
    const pkg1Res = await pool.query<{ id: string }>(
      "INSERT INTO packages (project_id, key, title, plan_path, status) VALUES ($1, 'PKG-STG-OK', 'Stage setup ok', $2, 'READY_FOR_STAGING') RETURNING id",
      [projectId, repo.planRelPath]
    );
    const pkg1Id = pkg1Res.rows[0]!.id;
    const run1Res = await pool.query<{ id: string }>(
      "INSERT INTO runs (package_id, project_id, status, base_trunk_sha, head_commit_sha, premerge_verdict_json) VALUES ($1, $2, 'READY_FOR_STAGING', $3, $3, $4::jsonb) RETURNING id",
      [pkg1Id, projectId, baseSha, JSON.stringify(GREEN_VERDICT)]
    );
    const run1Id = run1Res.rows[0]!.id;

    const { branchName: branch1 } = makeRunBranchAndWorktree(
      path.join(repo.rootDir, "worktrees"),
      slug,
      "PKG-STG-OK",
      1,
      run1Id,
      "stage"
    );
    await runGit(repo.repoDir, ["branch", branch1, baseSha]);

    const configOk: RunnerConfig = {
      ...repo.makeRunnerConfig(slug, {
        worktree_setup_cmds: ["sleep 0.16 && echo ok > .stage-setup-ok"],
        trusted_scripts: {
          stage_cmd: stageScriptPath,
          stage_cmd_sha256: stageSha
        }
      }),
      runner: {
        ...repo.makeRunnerConfig(slug).runner,
        heartbeat_interval_sec: 0.03
      }
    };

    const daemonOk = new ShipQueueDaemon({
      config: configOk,
      apiClient: makeRealDbRunnerApi(),
      adapters: repo.makeMockAdapters({ planPath: repo.planRelPath }),
      screenshotCapturer: {
        async capture() {
          return { warnings: [] };
        }
      }
    });

    const tickOk = await daemonOk.tickOnce();
    expect(tickOk.claimed).toBe(true);
    expect(tickOk.mode).toBe("stage");
    expect(heartbeatErrors).toEqual([]);
    expect(heartbeatOkCount).toBeGreaterThanOrEqual(2);
    expect(tickOk.finalStatus).toBe("AWAITING_ACCEPTANCE");

    // Release staging lock before 12b
    await pool.query("UPDATE projects SET active_staging_run_id = NULL WHERE id = $1", [projectId]);
    await pool.query("UPDATE runs SET status = 'SHIPPED' WHERE id = $1", [run1Id]);
    await pool.query("UPDATE packages SET status = 'SHIPPED' WHERE id = $1", [pkg1Id]);

    // 12b. Failing worktree_setup_cmds transitions cleanly STAGING -> BLOCKED and releases staging lock (no 400 INVALID_TRANSITION)
    const pkg2Res = await pool.query<{ id: string }>(
      "INSERT INTO packages (project_id, key, title, plan_path, status) VALUES ($1, 'PKG-STG-FAIL', 'Stage setup fail', $2, 'READY_FOR_STAGING') RETURNING id",
      [projectId, repo.planRelPath]
    );
    const pkg2Id = pkg2Res.rows[0]!.id;
    const run2Res = await pool.query<{ id: string }>(
      "INSERT INTO runs (package_id, project_id, status, base_trunk_sha, head_commit_sha, premerge_verdict_json) VALUES ($1, $2, 'READY_FOR_STAGING', $3, $3, $4::jsonb) RETURNING id",
      [pkg2Id, projectId, baseSha, JSON.stringify(GREEN_VERDICT)]
    );
    const run2Id = run2Res.rows[0]!.id;

    const { branchName: branch2 } = makeRunBranchAndWorktree(
      path.join(repo.rootDir, "worktrees"),
      slug,
      "PKG-STG-FAIL",
      1,
      run2Id,
      "stage"
    );
    await runGit(repo.repoDir, ["branch", branch2, baseSha]);

    const configFail: RunnerConfig = repo.makeRunnerConfig(slug, {
      worktree_setup_cmds: ["echo setup boom >&2 && exit 1"],
      trusted_scripts: {
        stage_cmd: stageScriptPath,
        stage_cmd_sha256: stageSha
      }
    });

    const daemonFail = new ShipQueueDaemon({
      config: configFail,
      apiClient: makeRealDbRunnerApi(),
      adapters: repo.makeMockAdapters({ planPath: repo.planRelPath })
    });

    const tickFail = await daemonFail.tickOnce();
    expect(tickFail.claimed).toBe(true);
    expect(tickFail.finalStatus).toBe("BLOCKED");

    const run2Row = await pool.query<{ status: string; runner_id: string | null }>(
      "SELECT status, runner_id FROM runs WHERE id = $1",
      [run2Id]
    );
    expect(run2Row.rows[0]?.status).toBe("BLOCKED");
    expect(run2Row.rows[0]?.runner_id).toBeNull();

    const projRow = await pool.query<{ active_staging_run_id: string | null }>(
      "SELECT active_staging_run_id FROM projects WHERE id = $1",
      [projectId]
    );
    expect(projRow.rows[0]?.active_staging_run_id).toBeNull();

    // 12c. Direct READY_FOR_STAGING -> BLOCKED transition is allowed for early pre-deploy errors
    const pkg3Res = await pool.query<{ id: string }>(
      "INSERT INTO packages (project_id, key, title, plan_path, status) VALUES ($1, 'PKG-STG-EARLY', 'Early err', $2, 'READY_FOR_STAGING') RETURNING id",
      [projectId, repo.planRelPath]
    );
    const pkg3Id = pkg3Res.rows[0]!.id;
    const run3Res = await pool.query<{ id: string }>(
      "INSERT INTO runs (package_id, project_id, status, runner_id, lease_expires_at, base_trunk_sha, head_commit_sha) VALUES ($1, $2, 'READY_FOR_STAGING', $3, $4, $5, $5) RETURNING id",
      [pkg3Id, projectId, runnerId, new Date(Date.now() + 90_000), baseSha]
    );
    const run3Id = run3Res.rows[0]!.id;

    const earlyTr = await transitionRun(db, runnerId, {
      run_id: run3Id,
      to_status: "BLOCKED",
      reason: "PREMERGE_VERDICT_MISSING"
    });
    expect(earlyTr.ok).toBe(true);
    if (earlyTr.ok) {
      expect(earlyTr.run.status).toBe("BLOCKED");
    }
  });

  it("13. (Round-1 fix: Bug #3) HarnessRunner extracts fenced audit/review/premerge verdicts even when trailing prose contains {} and {\"status\":\"ok\"}", async () => {
    const repo = await createTempGitRepoWithPlan({
      planMarkdown: "# Plan\n\n## Phase 1. Trailing prose test - [ ]\n"
    });
    tempDirs.push(repo.rootDir);

    const adapters = repo.makeMockAdapters({ planPath: repo.planRelPath });
    const origAudit = adapters.get("mock-deepseek")!;
    adapters.set("mock-deepseek", {
      ...origAudit,
      async run(input) {
        const res = await origAudit.run(input);
        return {
          ...res,
          stdout: `\`\`\`json\n${res.stdout}\n\`\`\`\nHealth note: {"status":"ok"} and {}.`
        };
      }
    });
    const origReview = adapters.get("mock-claude")!;
    adapters.set("mock-claude", {
      ...origReview,
      async run(input) {
        const res = await origReview.run(input);
        return {
          ...res,
          stdout: `\`\`\`json\n${res.stdout}\n\`\`\`\nTrailing debug info: {"status":"ok"} and {}.`
        };
      }
    });

    const api = createInMemoryRunnerApi({
      projectSlug: "trailing-json-proj",
      planPath: repo.planRelPath
    });
    const harness = new HarnessRunner({
      apiClient: api.client,
      config: repo.makeRunnerConfig("trailing-json-proj"),
      adapters
    });

    const outcome = await harness.runOnce();
    expect(outcome.status).toBe("READY_FOR_STAGING");
  });

  it("14. (Round-2 fix: Bug #2) executeShipForClaim stops heartbeat before completeShip so long post_ship_cmd finishes with 0 409 LEASE_LOST", async () => {
    const repo = await createTempGitRepoWithPlan({
      planMarkdown: "# Plan\n\n## Phase 1. Post-ship heartbeat test - [ ]\n"
    });
    tempDirs.push(repo.rootDir);

    const { projectId, runnerId, slug } = await seedProjectAndRunner("postship-hb");
    const baseSha = await getHeadSha(repo.repoDir);

    const scriptsDir = path.join(repo.rootDir, "trusted-ship");
    await fs.mkdir(scriptsDir, { recursive: true, mode: 0o700 });

    const shipScriptPath = path.join(scriptsDir, "ship.sh");
    const shipScript = [
      "#!/bin/sh",
      "set -eu",
      "sleep 0.08",
      'echo "DEPLOY_START=1" >> "$SHIPQUEUE_OUTPUT"',
      'echo "ROLLBACK_TARGET=$SHIPQUEUE_BASE_TRUNK_SHA" >> "$SHIPQUEUE_OUTPUT"',
      'echo "STATUS=ok" >> "$SHIPQUEUE_OUTPUT"'
    ].join("\n") + "\n";
    await fs.writeFile(shipScriptPath, shipScript, { mode: 0o700 });
    const shipSha = crypto.createHash("sha256").update(shipScript).digest("hex");

    const postShipMarker = path.join(repo.rootDir, "post-ship-done.txt");
    const postShipScriptPath = path.join(scriptsDir, "post-ship.sh");
    const postShipScript = [
      "#!/bin/sh",
      "set -eu",
      "sleep 0.2",
      `echo "done" > "${postShipMarker}"`,
      'echo "STATUS=ok" >> "$SHIPQUEUE_OUTPUT"'
    ].join("\n") + "\n";
    await fs.writeFile(postShipScriptPath, postShipScript, { mode: 0o700 });
    const postShipSha = crypto.createHash("sha256").update(postShipScript).digest("hex");

    const pkgRes = await pool.query<{ id: string }>(
      "INSERT INTO packages (project_id, key, title, plan_path, status) VALUES ($1, 'PKG-PSHB', 'Post ship hb', $2, 'SHIPPING') RETURNING id",
      [projectId, repo.planRelPath]
    );
    const pkgId = pkgRes.rows[0]!.id;
    const runRes = await pool.query<{ id: string }>(
      "INSERT INTO runs (package_id, project_id, status, base_trunk_sha, head_commit_sha, stage_verified_sha, premerge_verdict_json) VALUES ($1, $2, 'SHIPPING', $3, $3, $3, $4::jsonb) RETURNING id",
      [pkgId, projectId, baseSha, JSON.stringify(GREEN_VERDICT)]
    );
    const runId = runRes.rows[0]!.id;

    const { branchName } = makeRunBranchAndWorktree(
      path.join(repo.rootDir, "worktrees"),
      slug,
      "PKG-PSHB",
      1,
      runId,
      "ship"
    );
    await runGit(repo.repoDir, ["branch", branchName, baseSha]);

    const heartbeatErrors: Array<{ status: number; code: string }> = [];
    let heartbeatOkCount = 0;

    const realApi: RunnerApiClient = {
      async reconcile() {
        return { recovered_run_ids: [], deploy_unknown_run_ids: [] };
      },
      async claim(input) {
        const res = await claimNextRun(db, runnerId, {
          project_slugs: input.project_slugs,
          lease_ttl_sec: input.lease_ttl_sec ?? 90
        });
        return res.claimed ? res : { claimed: false };
      },
      async heartbeat(input) {
        const res = await recordRunnerHeartbeat(db, runnerId, {
          run_id: input.run_id,
          active_pgid: input.active_pgid,
          lease_ttl_sec: input.lease_ttl_sec ?? 90
        });
        if (!res.ok) {
          heartbeatErrors.push({ status: res.status, code: res.code });
          throw new HttpApiError(res.status, { code: res.code, error: res.error });
        }
        heartbeatOkCount += 1;
        return { ok: true, lease_expires_at: res.lease_expires_at };
      },
      async appendEvent(input) {
        const res = await appendRedactedRunEvent(db, runnerId, {
          ...input,
          level: input.level ?? "info"
        });
        if (!res.ok) {
          throw new HttpApiError(res.status, { code: res.code, error: res.error });
        }
      },
      async transition(input) {
        const res = await transitionRun(db, runnerId, input);
        if (!res.ok) {
          throw new HttpApiError(res.status, { code: res.code, error: res.error });
        }
        return { run: res.run, staging_lock_released: res.staging_lock_released };
      },
      async acquireStagingLock() {
        return { acquired: true };
      },
      async releaseStagingLock() {
        return { released: true };
      },
      async completeShip(input) {
        const res = await completeRunnerShip(db, runnerId, input);
        if (!res.ok) {
          throw new HttpApiError(res.status, { code: res.code, error: res.error });
        }
        return {
          run_id: res.run_id,
          package_id: res.package_id,
          staging_lock_released: res.staging_lock_released
        };
      }
    };

    const config: RunnerConfig = {
      ...repo.makeRunnerConfig(slug, {
        trusted_scripts: {
          ship_cmd: shipScriptPath,
          ship_cmd_sha256: shipSha,
          post_ship_cmd: postShipScriptPath,
          post_ship_cmd_sha256: postShipSha
        }
      }),
      runner: {
        ...repo.makeRunnerConfig(slug).runner,
        heartbeat_interval_sec: 0.03
      }
    };

    const daemon = new ShipQueueDaemon({
      config,
      apiClient: realApi,
      adapters: repo.makeMockAdapters({ planPath: repo.planRelPath })
    });

    const tick = await daemon.tickOnce();
    expect(tick.claimed).toBe(true);
    expect(tick.mode).toBe("ship");
    expect(tick.finalStatus).toBe("SHIPPED");
    expect(heartbeatErrors).toEqual([]);
    expect(heartbeatOkCount).toBeGreaterThanOrEqual(1);
    expect(tick.shipOutcome?.outcome).toBe("shipped");
    if (tick.shipOutcome?.outcome === "shipped") {
      expect(tick.shipOutcome.postShipWarning).toBeUndefined();
    }
    const markerContent = await fs.readFile(postShipMarker, "utf8");
    expect(markerContent.trim()).toBe("done");
  });

  it("15. (Round-2 fix: Bug #3) StageAdapter.deploy rethrows when stage_cmd is aborted by signal instead of transitioning to BLOCKED", async () => {
    const repo = await createTempGitRepoWithPlan({
      planMarkdown: "# Plan\n\n## Phase 1. Stage abort test - [ ]\n"
    });
    tempDirs.push(repo.rootDir);

    const scriptsDir = path.join(repo.rootDir, "trusted-abort");
    await fs.mkdir(scriptsDir, { recursive: true, mode: 0o700 });
    const stageScriptPath = path.join(scriptsDir, "stage-slow.sh");
    const stageScript = "#!/bin/sh\nsleep 5\n";
    await fs.writeFile(stageScriptPath, stageScript, { mode: 0o700 });
    const stageSha = crypto.createHash("sha256").update(stageScript).digest("hex");

    const api = createInMemoryRunnerApi({
      projectSlug: "stage-abort-proj",
      planPath: repo.planRelPath,
      initialStatusOverride: "STAGING"
    });
    const headSha = await getHeadSha(repo.repoDir);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error("lease lost during stage_cmd")), 60);

    const adapter = new StageAdapter();
    try {
      await expect(
        adapter.deploy({
          apiClient: api.client,
          project: {
            id: api.projectId,
            slug: "stage-abort-proj",
            name: "Stage Abort Proj",
            stage_url_template: null,
            active_staging_run_id: api.runId,
            last_event_seq: 0,
            created_at: new Date().toISOString()
          },
          pkg: {
            id: api.packageId,
            project_id: api.projectId,
            key: "PKG-ABT",
            title: "Abort test",
            plan_path: repo.planRelPath,
            audit_path: null,
            status: "STAGING",
            priority_score: 10,
            destructive_gate: false,
            created_at: new Date().toISOString(),
            updated_at: new Date().toISOString()
          },
          run: {
            id: api.runId,
            package_id: api.packageId,
            project_id: api.projectId,
            status: "STAGING",
            attempt_no: 1,
            revision_no: 0,
            runner_id: "r1",
            lease_expires_at: new Date(Date.now() + 90_000).toISOString(),
            base_trunk_sha: headSha,
            head_commit_sha: headSha,
            stage_verified_sha: null,
            plan_sha256: null,
            stage_url: null,
            rollback_target_sha: null,
            min_compatible_rollback_sha: null,
            has_contract_migration: false,
            premerge_verdict_json: GREEN_VERDICT,
            created_at: new Date().toISOString(),
            updated_at: new Date().toISOString()
          },
          projectConfig: repo.makeRunnerConfig("stage-abort-proj", {
            trusted_scripts: {
              stage_cmd: stageScriptPath,
              stage_cmd_sha256: stageSha
            }
          }).projects["stage-abort-proj"]!,
          worktreePath: repo.repoDir,
          headCommitSha: headSha,
          premergeVerdict: GREEN_VERDICT,
          signal: controller.signal
        })
      ).rejects.toThrow(/abort|lease lost/i);
    } finally {
      clearTimeout(timer);
    }

    expect(api.state.transitions).not.toContain("BLOCKED");
  });
});

// Keep imports used for DTO type sanity
void toPublicPackageDto;
void toPublicProjectDto;
void toPublicRunDto;
void os;
void (undefined as unknown as PackageRunStatus);
