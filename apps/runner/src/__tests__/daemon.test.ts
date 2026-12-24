import crypto from "node:crypto";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type {
  PackageRunStatus,
  PremergeVerdict,
  PublicPackageDto,
  PublicProjectDto,
  PublicRunDto
} from "@shipqueue/contracts";
import { createCodexAdapter } from "../adapters/codex.js";
import { runCli } from "../cli.js";
import { runnerConfigSchema, type RunnerConfig } from "../config.js";
import { ShipQueueDaemon } from "../daemon.js";
import type {
  ClaimedWorkResponse,
  ClaimResponse,
  PendingCardItem,
  RunnerApiClient,
  RunnerRunContextResponse,
  TransitionRequest
} from "../engine/api-client.js";
import { HarnessRunner } from "../engine/harness.js";
import { getHeadSha } from "../engine/git.js";
import { createTempGitRepoWithPlan } from "./test-helpers.js";

interface RecordedTgCall {
  method: string;
  body: Record<string, unknown>;
}

async function createMockTelegramServer(): Promise<{
  baseUrl: string;
  calls: RecordedTgCall[];
  enqueueUpdate: (update: Record<string, unknown>) => void;
  close: () => Promise<void>;
}> {
  const calls: RecordedTgCall[] = [];
  const pendingUpdates: Array<Record<string, unknown>> = [];
  let msgSeq = 100;

  const server = http.createServer(async (req, res) => {
    const method = (req.url ?? "").split("/").pop() ?? "";
    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    const raw = Buffer.concat(chunks).toString("utf8");
    let body: Record<string, unknown> = {};
    try {
      body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
    } catch {
      body = { raw };
    }
    calls.push({ method, body });

    res.setHeader("content-type", "application/json");
    if (method === "getUpdates") {
      const batch = pendingUpdates.splice(0, pendingUpdates.length);
      res.end(JSON.stringify({ ok: true, result: batch }));
      return;
    }
    if (method === "sendMessage" || method === "sendPhoto") {
      msgSeq += 1;
      res.end(JSON.stringify({ ok: true, result: { message_id: msgSeq } }));
      return;
    }
    if (method === "answerCallbackQuery") {
      res.end(JSON.stringify({ ok: true, result: true }));
      return;
    }
    res.end(JSON.stringify({ ok: true, result: {} }));
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  if (!addr || typeof addr === "string") {
    throw new Error("Failed to bind mock Telegram server");
  }

  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    calls,
    enqueueUpdate(update) {
      pendingUpdates.push(update);
    },
    async close() {
      await new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve()))
      );
    }
  };
}

function makeFakeInMemoryDaemonBackend(options: {
  projectSlug: string;
  planPath: string;
}) {
  const nowIso = new Date().toISOString();
  const projectId = crypto.randomUUID();
  const packageId = crypto.randomUUID();
  const runId = crypto.randomUUID();

  let reconcileCalls = 0;
  let activeStagingRunId: string | null = null;
  let ownerApprovedExpand = false;
  let claimedActive = false;

  const project: PublicProjectDto = {
    id: projectId,
    slug: options.projectSlug,
    name: "Demo Service",
    stage_url_template: "https://stage.example.com",
    active_staging_run_id: null,
    last_event_seq: 0,
    created_at: nowIso
  };

  const pkg: PublicPackageDto = {
    id: packageId,
    project_id: projectId,
    key: "PKG-01",
    title: "Add end-to-end daemon",
    plan_path: options.planPath,
    audit_path: null,
    status: "QUEUED",
    priority_score: 100,
    destructive_gate: false,
    created_at: nowIso,
    updated_at: nowIso
  };

  const run: PublicRunDto = {
    id: runId,
    package_id: packageId,
    project_id: projectId,
    status: "QUEUED",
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
    created_at: nowIso,
    updated_at: nowIso
  };

  const checkpoints: Array<{
    step_key: string;
    commit_sha: string | null;
    payload_json: Record<string, unknown> | null;
  }> = [];

  const events: Array<{ event_type: string; level: string; message: string; payload_json?: Record<string, unknown> | null }> = [];
  const decisions: Array<Record<string, unknown>> = [];

  const cloneProject = (): PublicProjectDto => ({
    ...project,
    active_staging_run_id: activeStagingRunId
  });

  const PENDING_STATUSES = new Set<PackageRunStatus>([
    "AWAITING_OWNER_INPUT",
    "AWAITING_ACCEPTANCE",
    "AWAITING_OWNER_MIGRATION",
    "PAUSED_RECOVERY",
    "PAUSED",
    "PAUSED_BUDGET",
    "BLOCKED",
    "CONFLICT_BLOCKED",
    "SHIP_LOCK_BUSY",
    "NEEDS_RESCOPE",
    "DEPLOY_UNKNOWN"
  ]);

  const apiClient: RunnerApiClient = {
    async reconcile() {
      reconcileCalls += 1;
      return { recovered_run_ids: [], deploy_unknown_run_ids: [] };
    },
    async claim(): Promise<ClaimResponse> {
      if (claimedActive) {
        return { claimed: false };
      }

      if (run.status === "SHIPPING" && run.runner_id === null) {
        run.runner_id = "runner-1";
        run.lease_expires_at = new Date(Date.now() + 90_000).toISOString();
        claimedActive = true;
        return {
          claimed: true,
          mode: "ship",
          run: { ...run },
          package: { ...pkg },
          project: cloneProject(),
          revision_draft: [],
          checkpoints: [...checkpoints],
          approved_protected_commit_sha: null,
          owner_approved_expand_migrations: ownerApprovedExpand
        };
      }

      if (
        run.status === "READY_FOR_STAGING" &&
        (activeStagingRunId === null || activeStagingRunId === run.id)
      ) {
        run.runner_id = "runner-1";
        run.lease_expires_at = new Date(Date.now() + 90_000).toISOString();
        claimedActive = true;
        return {
          claimed: true,
          mode: "stage",
          run: { ...run },
          package: { ...pkg },
          project: cloneProject(),
          revision_draft: [],
          checkpoints: [...checkpoints],
          approved_protected_commit_sha: null,
          owner_approved_expand_migrations: false
        };
      }

      if (run.status === "QUEUED") {
        run.status = "AUDITING";
        pkg.status = "AUDITING";
        run.runner_id = "runner-1";
        run.lease_expires_at = new Date(Date.now() + 90_000).toISOString();
        claimedActive = true;
        const res: ClaimedWorkResponse = {
          claimed: true,
          mode: "plan",
          run: { ...run },
          package: { ...pkg },
          project: cloneProject(),
          revision_draft: [],
          checkpoints: [...checkpoints],
          approved_protected_commit_sha: null,
          owner_approved_expand_migrations: false
        };
        return res;
      }

      return { claimed: false };
    },
    async heartbeat() {
      return { ok: true, lease_expires_at: new Date(Date.now() + 90_000).toISOString() };
    },
    async appendEvent(ev) {
      events.push({
        event_type: ev.event_type,
        level: ev.level ?? "info",
        message: ev.message,
        payload_json: ev.payload_json ?? null
      });
    },
    async transition(req: TransitionRequest) {
      run.status = req.to_status;
      pkg.status = req.to_status;
      if (req.head_commit_sha !== undefined) run.head_commit_sha = req.head_commit_sha;
      if (req.base_trunk_sha !== undefined) run.base_trunk_sha = req.base_trunk_sha;
      if (req.stage_verified_sha !== undefined) run.stage_verified_sha = req.stage_verified_sha;
      if (req.plan_sha256 !== undefined) run.plan_sha256 = req.plan_sha256;
      if (req.stage_url !== undefined) run.stage_url = req.stage_url;
      if (req.premerge_verdict_json !== undefined) {
        run.premerge_verdict_json = req.premerge_verdict_json as PremergeVerdict | null;
      }
      if (req.has_contract_migration !== undefined) {
        run.has_contract_migration = req.has_contract_migration;
      }
      if (req.checkpoint) {
        const idx = checkpoints.findIndex((c) => c.step_key === req.checkpoint!.step_key);
        const item = {
          step_key: req.checkpoint.step_key,
          commit_sha: req.checkpoint.commit_sha ?? null,
          payload_json: req.checkpoint.payload_json ?? null
        };
        if (idx >= 0) checkpoints[idx] = item;
        else checkpoints.push(item);
      }
      const working = new Set<PackageRunStatus>([
        "AUDITING",
        "EXECUTING",
        "VERIFYING",
        "PREMERGE",
        "STAGING",
        "SHIPPING"
      ]);
      if (!working.has(req.to_status)) {
        claimedActive = false;
      }
      if (
        req.to_status === "BLOCKED" ||
        req.to_status === "AWAITING_ACCEPTANCE" ||
        req.to_status === "AWAITING_OWNER_MIGRATION" ||
        req.to_status === "SHIPPED" ||
        req.to_status === "DEPLOY_UNKNOWN"
      ) {
        if (req.to_status !== "AWAITING_ACCEPTANCE") {
          run.runner_id = null;
        }
      }
      return { run: { ...run }, staging_lock_released: false };
    },
    async acquireStagingLock(_projectId, reqRunId) {
      if (activeStagingRunId === null || activeStagingRunId === reqRunId) {
        activeStagingRunId = reqRunId;
        return { acquired: true };
      }
      return { acquired: false };
    },
    async releaseStagingLock(_projectId, reqRunId) {
      if (activeStagingRunId === reqRunId) {
        activeStagingRunId = null;
        return { released: true };
      }
      return { released: false };
    },
    async completeShip(input) {
      run.status = "SHIPPED";
      pkg.status = "SHIPPED";
      run.runner_id = null;
      run.rollback_target_sha = input.rollback_target_sha ?? null;
      claimedActive = false;
      const released = activeStagingRunId === input.run_id;
      if (released) activeStagingRunId = null;
      return {
        run_id: input.run_id,
        package_id: input.package_id,
        staging_lock_released: released
      };
    },
    async getRunContext(id): Promise<RunnerRunContextResponse> {
      if (id !== run.id) {
        throw new Error("RUN_NOT_FOUND");
      }
      return {
        run: { ...run },
        package: { ...pkg },
        project: cloneProject(),
        checkpoints: [...checkpoints],
        approved_protected_commit_sha: null,
        external_gates: [],
        revision_draft: []
      };
    },
    async getPendingCards(): Promise<{ cards: PendingCardItem[] }> {
      if (!PENDING_STATUSES.has(run.status)) {
        return { cards: [] };
      }
      const last = events[events.length - 1];
      return {
        cards: [
          {
            run: { ...run },
            package: { ...pkg },
            project: cloneProject(),
            checkpoints: [...checkpoints],
            external_gates: [],
            latest_event: last
              ? {
                  event_type: last.event_type,
                  level: last.level,
                  message: last.message,
                  payload_json: last.payload_json ?? null,
                  created_at: nowIso
                }
              : null
          }
        ]
      };
    },
    async decideRun(input) {
      decisions.push(input);
      if (input.action === "ship") {
        run.status = "SHIPPING";
        pkg.status = "SHIPPING";
        run.runner_id = null;
        claimedActive = false;
      } else if (input.action === "apply_expand_migrations") {
        ownerApprovedExpand = true;
        run.status = "SHIPPING";
        pkg.status = "SHIPPING";
        run.runner_id = null;
        claimedActive = false;
      }
      return {
        idempotent: false,
        run: { ...run },
        staging_lock_released: false
      };
    },
    async satisfyGate(input) {
      return { gate: { id: input.gate_id, status: "satisfied" } };
    },
    async getRevisionDraft() {
      return { run_id: run.id, chat_id: null, items: [], updated_at: null };
    },
    async putRevisionDraft(input) {
      return {
        run_id: input.run_id,
        chat_id: input.chat_id,
        items: input.items,
        updated_at: new Date().toISOString()
      };
    },
    async deleteRevisionDraft(id) {
      return { deleted: true, run_id: id };
    }
  };

  return {
    apiClient,
    run,
    pkg,
    getReconcileCalls: () => reconcileCalls,
    getActiveStagingRunId: () => activeStagingRunId,
    decisions
  };
}

describe("ShipQueueDaemon end-to-end orchestration, adapter_env isolation, and CLI", () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    for (const dir of tempDirs.splice(0)) {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("1-3. runs startup reconcile, drives plan -> READY_FOR_STAGING -> StageAdapter -> AWAITING_ACCEPTANCE with deduped Telegram card, then handles owner 'В прод' callback -> executeShipFlow -> SHIPPED", async () => {
    const repo = await createTempGitRepoWithPlan({
      planMarkdown: "# Plan\n\n## Фаза 1. Add daemon feature - [ ]\n"
    });
    tempDirs.push(repo.rootDir);

    // Create trusted stage_cmd and ship_cmd outside worktree
    const scriptsDir = path.join(repo.rootDir, "trusted-scripts");
    await fs.mkdir(scriptsDir, { recursive: true, mode: 0o700 });

    const stageScriptPath = path.join(scriptsDir, "stage.sh");
    const stageScriptBody = [
      "#!/bin/sh",
      "set -eu",
      'echo "STAGE_VERIFIED_SHA=$SHIPQUEUE_HEAD_COMMIT_SHA" >> "$SHIPQUEUE_OUTPUT"',
      'echo "STAGE_URL=https://stage.example.com/pkg-01" >> "$SHIPQUEUE_OUTPUT"',
      'echo "STATUS=ok" >> "$SHIPQUEUE_OUTPUT"'
    ].join("\n");
    await fs.writeFile(stageScriptPath, `${stageScriptBody}\n`, { mode: 0o700 });
    const stageSha = crypto.createHash("sha256").update(`${stageScriptBody}\n`).digest("hex");

    const shipScriptPath = path.join(scriptsDir, "ship.sh");
    const shipScriptBody = [
      "#!/bin/sh",
      "set -eu",
      'echo "DEPLOY_START=1" >> "$SHIPQUEUE_OUTPUT"',
      'echo "ROLLBACK_TARGET=$SHIPQUEUE_BASE_TRUNK_SHA" >> "$SHIPQUEUE_OUTPUT"',
      'echo "STATUS=ok" >> "$SHIPQUEUE_OUTPUT"'
    ].join("\n");
    await fs.writeFile(shipScriptPath, `${shipScriptBody}\n`, { mode: 0o700 });
    const shipSha = crypto.createHash("sha256").update(`${shipScriptBody}\n`).digest("hex");

    const tgServer = await createMockTelegramServer();
    try {
      const config: RunnerConfig = {
        ...repo.makeRunnerConfig("demo-app", {
          trusted_scripts: {
            stage_cmd: stageScriptPath,
            stage_cmd_sha256: stageSha,
            ship_cmd: shipScriptPath,
            ship_cmd_sha256: shipSha
          }
        }),
        telegram: {
          bot_token_env: "TEST_TG_BOT_TOKEN",
          allowed_chat_ids: [777001],
          allowed_user_ids: [777001],
          api_base_url: tgServer.baseUrl
        }
      };

      const backend = makeFakeInMemoryDaemonBackend({
        projectSlug: "demo-app",
        planPath: repo.planRelPath
      });
      const adapters = repo.makeMockAdapters({ planPath: repo.planRelPath });

      const daemon = new ShipQueueDaemon({
        config,
        apiClient: backend.apiClient,
        adapters,
        telegramToken: "fake-unit-test-tg-token-001",
        screenshotCapturer: {
          async capture() {
            return { warnings: [] };
          }
        }
      });

      // 1. Startup reconcile is called first
      await daemon.reconcile();
      expect(backend.getReconcileCalls()).toBe(1);

      // 2. First tickOnce(): plan -> READY_FOR_STAGING -> StageAdapter -> AWAITING_ACCEPTANCE -> 1 Telegram Acceptance card
      const tick1 = await daemon.tickOnce();
      expect(tick1.claimed).toBe(true);
      expect(backend.run.status).toBe("AWAITING_ACCEPTANCE");
      expect(backend.getActiveStagingRunId()).toBe(backend.run.id);

      const acceptanceMsgsAfterTick1 = tgServer.calls.filter((c) => c.method === "sendMessage");
      expect(acceptanceMsgsAfterTick1).toHaveLength(1);
      const markup = acceptanceMsgsAfterTick1[0]?.body.reply_markup as {
        inline_keyboard: Array<Array<{ text: string; callback_data: string }>>;
      };
      const shipButton = markup.inline_keyboard.flat().find((b) => b.text === "В прод");
      expect(shipButton).toBeTruthy();

      // Repeated tickOnce() while still in AWAITING_ACCEPTANCE must NOT send duplicate card
      const tickDup = await daemon.tickOnce();
      expect(tickDup.claimed).toBe(false);
      expect(tgServer.calls.filter((c) => c.method === "sendMessage")).toHaveLength(1);

      // 3. Owner clicks "В прод" -> TelegramAcceptanceBridge calls decideRun("ship")
      const bridge = daemon.getTelegramBridge();
      expect(bridge).toBeTruthy();
      const handleRes = await bridge!.handleUpdate({
        update_id: 1,
        callback_query: {
          id: "cb-ship-1",
          from: { id: 777001 },
          message: { message_id: 101, chat: { id: 777001 } },
          data: shipButton!.callback_data
        }
      });
      expect(handleRes.handled).toBe(true);
      expect(backend.run.status).toBe("SHIPPING");

      // Next tickOnce() claims mode="ship", executes executeShipFlow -> SHIPPED, releases staging lock, notifies owner
      const tickShip = await daemon.tickOnce();
      expect(tickShip.claimed).toBe(true);
      expect(tickShip.mode).toBe("ship");
      expect(backend.run.status).toBe("SHIPPED");
      expect(backend.getActiveStagingRunId()).toBeNull();

      const allMsgs = tgServer.calls
        .filter((c) => c.method === "sendMessage")
        .map((c) => String(c.body.text ?? ""));
      expect(allMsgs.some((t) => t.includes("SHIPPED") || t.includes("выкачен в прод"))).toBe(true);

      // Verify initial repo commit exists
      expect(await getHeadSha(repo.repoDir)).toMatch(/^[0-9a-f]{40}$/);
    } finally {
      await tgServer.close();
    }
  });

  it("4. forwards allowlisted adapter_env (CODEX_HOME) ONLY to the matching CLI adapter, rejects non-allowlisted keys in schema, and NEVER leaks CODEX_HOME or CANARY_SECRET to verify_cmds", async () => {
    const repo = await createTempGitRepoWithPlan({
      planMarkdown: "# Plan\n\n## Фаза 1. Verify env isolation - [ ]\n"
    });
    tempDirs.push(repo.rootDir);

    // Schema must reject non-allowlisted keys like CANARY_SECRET / SHIPQUEUE_RUNNER_TOKEN
    const badConfig = repo.makeRunnerConfig("env-proj");
    const parsedBad = runnerConfigSchema.safeParse({
      ...badConfig,
      runner: {
        ...badConfig.runner,
        adapter_env: {
          codex: {
            CODEX_HOME: "/tmp/codex-auth",
            CANARY_SECRET: "must-be-rejected"
          }
        }
      }
    });
    expect(parsedBad.success).toBe(false);

    // Schema accepts allowlisted CODEX_HOME / CLAUDE_CONFIG_DIR / OPENCODE_CONFIG_DIR / XDG_CONFIG_HOME
    const codexAuthDir = path.join(repo.rootDir, "codex-auth-dir");
    await fs.mkdir(codexAuthDir, { recursive: true, mode: 0o700 });
    const parsedGood = runnerConfigSchema.safeParse({
      ...badConfig,
      runner: {
        ...badConfig.runner,
        adapter_env: {
          codex: { CODEX_HOME: codexAuthDir },
          claude: { CLAUDE_CONFIG_DIR: path.join(repo.rootDir, "claude-auth") }
        }
      }
    });
    expect(parsedGood.success).toBe(true);

    // Create a fake codex executable that records its CODEX_HOME & CANARY_SECRET and edits a file
    const fakeBinDir = path.join(repo.rootDir, "fake-bin");
    await fs.mkdir(fakeBinDir, { recursive: true, mode: 0o700 });
    const codexEnvLog = path.join(repo.rootDir, "codex-env.json");
    const verifyEnvLog = path.join(repo.rootDir, "verify-env.json");

    const fakeCodexPath = path.join(fakeBinDir, "fake-codex");
    await fs.writeFile(
      fakeCodexPath,
      [
        `#!${process.execPath}`,
        "const fs = require('node:fs');",
        "const path = require('node:path');",
        `fs.writeFileSync(${JSON.stringify(codexEnvLog)}, JSON.stringify({ CODEX_HOME: process.env.CODEX_HOME ?? null, CANARY_SECRET: process.env.CANARY_SECRET ?? null }));`,
        "fs.writeFileSync(path.join(process.cwd(), 'implemented.txt'), 'ok\\n');",
        "console.log('ok');"
      ].join("\n"),
      { mode: 0o700 }
    );

    const verifyProbeScript = path.join(fakeBinDir, "verify-probe.cjs");
    await fs.writeFile(
      verifyProbeScript,
      [
        "const fs = require('node:fs');",
        `fs.writeFileSync(${JSON.stringify(verifyEnvLog)}, JSON.stringify({ CODEX_HOME: process.env.CODEX_HOME ?? null, CANARY_SECRET: process.env.CANARY_SECRET ?? null }));`
      ].join("\n"),
      { mode: 0o600 }
    );

    const prevCanary = process.env.CANARY_SECRET;
    const prevCodexHome = process.env.CODEX_HOME;
    process.env.CANARY_SECRET = "TOP_SECRET_CANARY_VALUE_987654";
    process.env.CODEX_HOME = path.join(repo.rootDir, "ambient-codex-home");

    try {
      const cfg: RunnerConfig = {
        ...repo.makeRunnerConfig("env-proj", {
          phase_verify_cmds: [`"${process.execPath}" "${verifyProbeScript}"`],
          verify_cmds: [`"${process.execPath}" "${verifyProbeScript}"`]
        }),
        runner: {
          ...repo.makeRunnerConfig("env-proj").runner,
          adapter_env: {
            codex: { CODEX_HOME: codexAuthDir }
          }
        },
        models: {
          executor: { adapter: "codex", model: "gpt-6.1-sol" },
          reviewer: { adapter: "mock-claude", model: "claude-opus-5-5-high" },
          auditor: { adapter: "mock-deepseek", model: "deepseek/deepseek-v4-pro" }
        }
      };

      const adapters = repo.makeMockAdapters({ planPath: repo.planRelPath });
      adapters.set("codex", createCodexAdapter(fakeCodexPath));

      const backend = makeFakeInMemoryDaemonBackend({
        projectSlug: "env-proj",
        planPath: repo.planRelPath
      });
      const harness = new HarnessRunner({
        apiClient: backend.apiClient,
        config: cfg,
        adapters
      });

      const outcome = await harness.runOnce();
      expect(outcome.status).toBe("READY_FOR_STAGING");

      const codexSeen = JSON.parse(await fs.readFile(codexEnvLog, "utf8")) as {
        CODEX_HOME: string | null;
        CANARY_SECRET: string | null;
      };
      expect(codexSeen.CODEX_HOME).toBe(codexAuthDir);
      expect(codexSeen.CANARY_SECRET).toBeNull();

      const verifySeen = JSON.parse(await fs.readFile(verifyEnvLog, "utf8")) as {
        CODEX_HOME: string | null;
        CANARY_SECRET: string | null;
      };
      expect(verifySeen.CODEX_HOME).toBeNull();
      expect(verifySeen.CANARY_SECRET).toBeNull();
    } finally {
      if (prevCanary === undefined) delete process.env.CANARY_SECRET;
      else process.env.CANARY_SECRET = prevCanary;
      if (prevCodexHome === undefined) delete process.env.CODEX_HOME;
      else process.env.CODEX_HOME = prevCodexHome;
    }
  });

  it("5. CLI supports `shipqueue daemon --config <path> --poll-interval-ms <ms>`", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "sq-cli-daemon-"));
    tempDirs.push(tmp);
    const configPath = path.join(tmp, "config.yaml");
    await fs.writeFile(
      configPath,
      [
        "api:",
        "  base_url: http://127.0.0.1:3200",
        "  runner_name: cli-test-runner",
        "  token_env: TEST_RUNNER_TOKEN",
        "runner:",
        `  worktree_root: ${path.join(tmp, "wt")}`,
        `  agent_home: ${path.join(tmp, "ah")}`,
        "models:",
        "  executor:",
        "    adapter: codex",
        "    model: gpt-6.1-sol",
        "  reviewer:",
        "    adapter: claude",
        "    model: claude-opus-5-5-high",
        "projects: {}"
      ].join("\n"),
      { mode: 0o600 }
    );

    let capturedOptions: { configPath: string; pollIntervalMs: number; token: string } | null = null;
    let stderr = "";
    const code = await runCli(
      ["daemon", "--config", configPath, "--poll-interval-ms", "2500"],
      {
        env: { TEST_RUNNER_TOKEN: "runner-secret-abc" },
        writeStderr: (s) => {
          stderr += s;
        },
        runDaemonImpl: async (opts) => {
          capturedOptions = {
            configPath: opts.configPath,
            pollIntervalMs: opts.pollIntervalMs,
            token: opts.runnerToken
          };
        }
      }
    );

    expect(stderr).toBe("");
    expect(code).toBe(0);
    expect(capturedOptions).toEqual({
      configPath: path.resolve(configPath),
      pollIntervalMs: 2500,
      token: "runner-secret-abc"
    });
  });

  it("6. start() calls reconcile() before any claim, dispatches pending cards on startup, and stops cleanly via AbortController", async () => {
    const repo = await createTempGitRepoWithPlan({
      planMarkdown: "# Plan\n\n## Фаза 1. Graceful shutdown - [ ]\n"
    });
    tempDirs.push(repo.rootDir);

    const callOrder: string[] = [];
    const tgServer = await createMockTelegramServer();
    try {
      const config: RunnerConfig = {
        ...repo.makeRunnerConfig("shutdown-app"),
        telegram: {
          bot_token_env: "TEST_TG_BOT_TOKEN",
          allowed_chat_ids: [888001],
          allowed_user_ids: [888001],
          api_base_url: tgServer.baseUrl
        }
      };

      const nowIso = new Date().toISOString();
      const pendingRunId = crypto.randomUUID();
      const projId = crypto.randomUUID();
      const pkgId = crypto.randomUUID();
      const controller = new AbortController();

      const apiClient: RunnerApiClient = {
        async reconcile() {
          callOrder.push("reconcile");
          return { recovered_run_ids: [pendingRunId], deploy_unknown_run_ids: [] };
        },
        async claim() {
          callOrder.push("claim");
          return { claimed: false };
        },
        async heartbeat() {
          return { ok: true, lease_expires_at: nowIso };
        },
        async appendEvent() {},
        async transition() {
          throw new Error("not expected");
        },
        async acquireStagingLock() {
          return { acquired: false };
        },
        async releaseStagingLock() {
          return { released: false };
        },
        async completeShip() {
          throw new Error("not expected");
        },
        async getPendingCards() {
          callOrder.push("pending-cards");
          // Abort after first tick completes so start() exits cleanly
          controller.abort();
          return {
            cards: [
              {
                run: {
                  id: pendingRunId,
                  package_id: pkgId,
                  project_id: projId,
                  status: "PAUSED_RECOVERY",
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
                  created_at: nowIso,
                  updated_at: nowIso
                },
                package: {
                  id: pkgId,
                  project_id: projId,
                  key: "REC-01",
                  title: "Recovered Package",
                  plan_path: repo.planRelPath,
                  audit_path: null,
                  status: "PAUSED_RECOVERY",
                  priority_score: 10,
                  destructive_gate: false,
                  created_at: nowIso,
                  updated_at: nowIso
                },
                project: {
                  id: projId,
                  slug: "shutdown-app",
                  name: "Shutdown App",
                  stage_url_template: null,
                  active_staging_run_id: null,
                  last_event_seq: 0,
                  created_at: nowIso
                },
                checkpoints: [],
                external_gates: [],
                latest_event: {
                  event_type: "runner.reconcile.recovery",
                  level: "warn",
                  message: "Interrupted EXECUTING run moved to PAUSED_RECOVERY",
                  payload_json: null,
                  created_at: nowIso
                }
              }
            ]
          };
        }
      };

      const daemon = new ShipQueueDaemon({
        config,
        apiClient,
        telegramToken: "fake-unit-test-tg-token-002",
        pollIntervalMs: 50,
        logger: { info: () => {}, warn: () => {}, error: () => {} }
      });

      await daemon.start(controller.signal);

      expect(callOrder[0]).toBe("reconcile");
      expect(callOrder[1]).toBe("claim");
      expect(callOrder[2]).toBe("pending-cards");
      const sent = tgServer.calls.filter((c) => c.method === "sendMessage");
      expect(sent).toHaveLength(1);
      expect(String(sent[0]?.body.text ?? "")).toContain("PAUSED_RECOVERY");
    } finally {
      await tgServer.close();
    }
  });

  it("7. ship shared_merge_regenerate failure updates head_commit_sha and sends CONFLICT_BLOCKED Telegram card strictly once (no duplicate from dispatchPendingCards)", async () => {
    const repo = await createTempGitRepoWithPlan({
      planMarkdown: "# Plan\n\n## Фаза 1. Shared merge regen - `[x]`\n"
    });
    tempDirs.push(repo.rootDir);

    // Create shared file on main
    const sharedFile = path.join(repo.repoDir, "release-list.txt");
    await fs.writeFile(sharedFile, "v1\n", "utf8");
    const { commitAll, createCleanWorktree, runGit } = await import("../engine/git.js");
    const oldBaseSha = await commitAll(repo.repoDir, "chore: init release-list v1");

    // Create run branch from oldBaseSha modifying release-list.txt
    const runId = crypto.randomUUID();
    const branchName = `shipqueue/shared-regen-a1-${runId.slice(0, 8)}`;
    const prepWt = path.join(repo.rootDir, "prep-wt");
    await createCleanWorktree({
      repoPath: repo.repoDir,
      worktreePath: prepWt,
      baseRef: "main",
      branchName,
      hasRemote: false
    });
    await fs.writeFile(path.join(prepWt, "release-list.txt"), "v1\nv2-branch\n", "utf8");
    const oldHeadSha = await commitAll(prepWt, "feat: add v2-branch");
    await runGit(repo.repoDir, ["worktree", "remove", "--force", prepWt]);

    // Advance main with conflicting edit to release-list.txt
    await fs.writeFile(sharedFile, "v1\nv2-main\n", "utf8");
    await commitAll(repo.repoDir, "feat: add v2-main on trunk");

    const tgServer = await createMockTelegramServer();
    try {
      const baseCfg = repo.makeRunnerConfig("regen-app", {
        shared_merge_files: ["release-list.txt"],
        shared_merge_regenerate_cmds: ["exit 1"]
      });
      const config: RunnerConfig = {
        ...baseCfg,
        projects: {
          ...baseCfg.projects,
          "regen-app": {
            ...baseCfg.projects["regen-app"]!,
            base_ref: "main",
            has_remote: false
          }
        },
        telegram: {
          bot_token_env: "TEST_TG_BOT_TOKEN",
          allowed_chat_ids: [888002],
          allowed_user_ids: [888002],
          api_base_url: tgServer.baseUrl
        }
      };

      const backend = makeFakeInMemoryDaemonBackend({
        projectSlug: "regen-app",
        planPath: repo.planRelPath
      });
      // Put backend run into SHIPPING with matching package key and oldBaseSha & oldHeadSha
      backend.pkg.key = "shared-regen";
      backend.run.id = runId;
      backend.run.status = "SHIPPING";
      backend.run.base_trunk_sha = oldBaseSha;
      backend.run.head_commit_sha = oldHeadSha;
      backend.run.stage_verified_sha = oldHeadSha;

      const daemon = new ShipQueueDaemon({
        config,
        apiClient: backend.apiClient,
        telegramToken: "fake-unit-test-tg-token-007",
        logger: { info: () => {}, warn: () => {}, error: () => {} }
      });

      const tick = await daemon.tickOnce();
      expect(tick.finalStatus).toBe("CONFLICT_BLOCKED");
      expect(backend.run.head_commit_sha).not.toBe(oldHeadSha);

      const sent = tgServer.calls.filter((c) => c.method === "sendMessage");
      expect(sent).toHaveLength(1);
    } finally {
      await tgServer.close();
    }
  });
});
