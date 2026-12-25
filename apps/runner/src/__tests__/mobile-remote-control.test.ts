import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { AgentAdapter } from "../adapters/index.js";
import { runCli } from "../cli.js";
import { ShipQueueDaemon } from "../daemon.js";
import { HarnessRunner } from "../engine/harness.js";
import {
  TelegramAcceptanceBridge,
  TelegramBotClient,
  buildExternalGateCard,
  buildOwnerInputCard,
  decodeCallbackData,
  encodeCallbackData,
  type CallbackOp,
  type TelegramBridgeApi,
  type TelegramRunContext
} from "../telegram/index.js";
import { createInMemoryRunnerApi, createTempGitRepoWithPlan } from "./test-helpers.js";

function makeMockTg() {
  const sentMessages: Array<{ chatId: string; text: string; replyMarkup?: unknown }> = [];
  const answeredCallbacks: Array<{ callbackQueryId: string; text?: string; showAlert?: boolean }> = [];
  const setCommandsCalls: Array<unknown> = [];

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
    if (url.endsWith("/setMyCommands")) {
      setCommandsCalls.push(body.commands);
      return new Response(JSON.stringify({ ok: true, result: true }), {
        status: 200,
        headers: { "content-type": "application/json" }
      });
    }
    if (url.endsWith("/getUpdates")) {
      await new Promise<void>((resolve) => {
        const t = setTimeout(resolve, 15);
        init?.signal?.addEventListener(
          "abort",
          () => {
            clearTimeout(t);
            resolve();
          },
          { once: true }
        );
      });
      return new Response(JSON.stringify({ ok: true, result: [] }), {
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

  return { client, sentMessages, answeredCallbacks, setCommandsCalls };
}

function makeRunCtx(overrides: {
  runId: string;
  packageKey: string;
  status: TelegramRunContext["run"]["status"];
  openQuestions?: string[];
}): TelegramRunContext {
  const nowIso = "2026-12-24T12:00:00.000Z";
  const projectId = "11111111-1111-4111-8111-111111111111";
  const packageId = crypto.randomUUID();
  return {
    run: {
      id: overrides.runId,
      package_id: packageId,
      project_id: projectId,
      status: overrides.status,
      attempt_no: 1,
      revision_no: 0,
      runner_id: null,
      lease_expires_at: null,
      base_trunk_sha: "aaaaaaa",
      head_commit_sha: "bbbbbbb123456",
      stage_verified_sha: "bbbbbbb123456",
      plan_sha256: null,
      stage_url: "https://stage.acme-crm.example.com",
      rollback_target_sha: null,
      min_compatible_rollback_sha: null,
      has_contract_migration: false,
      premerge_verdict_json: null,
      created_at: nowIso,
      updated_at: nowIso
    },
    package: {
      id: packageId,
      project_id: projectId,
      key: overrides.packageKey,
      title: `Feature ${overrides.packageKey}`,
      plan_path: `plans/${overrides.packageKey}.md`,
      audit_path: null,
      status: overrides.status,
      priority_score: 10,
      destructive_gate: false,
      created_at: nowIso,
      updated_at: nowIso
    },
    project: {
      id: projectId,
      slug: "acme-crm",
      name: "Acme CRM",
      stage_url_template: "https://stage.acme-crm.example.com",
      active_staging_run_id: null,
      last_event_seq: 1,
      created_at: nowIso
    },
    openQuestions: overrides.openQuestions
  };
}

describe("Mobile remote control: CLI --note, HarnessRunner owner context injection, and Telegram mobile console", () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    for (const dir of tempDirs.splice(0)) {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("1. CLI `shipqueue gate satisfy <id> --note <text>` sends resolution_note to /api/cli/gates/satisfy", async () => {
    let capturedBody: Record<string, unknown> | null = null;
    const gateId = "11111111-2222-4333-8444-555555555555";

    const code = await runCli(
      ["gate", "satisfy", gateId, "--by", "owner:cli", "--note", "Use port 8081 and region eu-central"],
      {
        env: { SHIPQUEUE_CLI_TOKEN: "test-cli-token" },
        writeStdout: () => undefined,
        writeStderr: () => undefined,
        fetchImpl: async (_url, init) => {
          capturedBody = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
          return new Response(JSON.stringify({ gate: { id: gateId, status: "satisfied" } }), {
            status: 200,
            headers: { "content-type": "application/json" }
          });
        }
      }
    );

    expect(code).toBe(0);
    expect(capturedBody).toEqual({
      gate_id: gateId,
      satisfied_by: "owner:cli",
      resolution_note: "Use port 8081 and region eu-central"
    });
  });

  it("2. HarnessRunner injects redacted external_gates resolution_note and owner_input into AUDITING, EXECUTING, REVIEW, and PREMERGE prompts", async () => {
    const repo = await createTempGitRepoWithPlan({
      planMarkdown: "# Plan\n\n## Фаза 1. Implement webhook handler - `[ ]`\n"
    });
    tempDirs.push(repo.rootDir);

    const capturedPrompts: {
      audit: string[];
      implement: string[];
      review: string[];
      premerge: string[];
    } = {
      audit: [],
      implement: [],
      review: [],
      premerge: []
    };

    const secretVal = "gate_super_secret_token_777";
    const api = createInMemoryRunnerApi({
      projectSlug: "acme-crm",
      planPath: repo.planRelPath,
      initialCheckpoints: [
        {
          step_key: "owner_input",
          commit_sha: null,
          payload_json: {
            response: `Keep retry limit at 5 and hide ${secretVal}`
          }
        }
      ]
    });

    const origClaim = api.client.claim.bind(api.client);
    api.client.claim = async (req) => {
      const res = await origClaim(req);
      if (!res.claimed) return res;
      return {
        ...res,
        external_gates: [
          {
            id: crypto.randomUUID(),
            package_id: res.package.id,
            label: "Select webhook port",
            status: "satisfied",
            satisfied_by: "telegram:1",
            satisfied_at: new Date().toISOString(),
            resolution_note: `Listen on 8443 with ${secretVal}`,
            created_at: new Date().toISOString()
          },
          {
            id: crypto.randomUUID(),
            package_id: res.package.id,
            label: "Confirm DNS cutover",
            status: "satisfied",
            satisfied_by: "owner:admin",
            satisfied_at: new Date().toISOString(),
            resolution_note: null,
            created_at: new Date().toISOString()
          }
        ]
      };
    };

    const adapters = new Map<string, AgentAdapter>([
      [
        "mock-deepseek",
        {
          name: "mock-deepseek",
          capabilities: ["audit", "review"],
          async run(input) {
            capturedPrompts.audit.push(input.prompt);
            return {
              stdout: JSON.stringify({
                status: "ready",
                plan_path: repo.planRelPath,
                scope_files: ["src/webhook.ts"],
                open_questions: []
              }),
              stderr: "",
              exitCode: 0,
              durationMs: 5,
              model: "deepseek/deepseek-v4-pro",
              family: "deepseek"
            };
          }
        }
      ],
      [
        "mock-codex",
        {
          name: "mock-codex",
          capabilities: ["implement"],
          async run(input) {
            capturedPrompts.implement.push(input.prompt);
            const abs = path.join(input.cwd, "src/webhook.ts");
            await fs.mkdir(path.dirname(abs), { recursive: true });
            await fs.writeFile(abs, "export const WEBHOOK_PORT = 8443;\n", "utf8");
            return {
              stdout: "done",
              stderr: "",
              exitCode: 0,
              durationMs: 5,
              model: "gpt-6.1-sol",
              family: "openai"
            };
          }
        }
      ],
      [
        "mock-claude",
        {
          name: "mock-claude",
          capabilities: ["review"],
          async run(input) {
            const isPremerge = input.prompt.toLowerCase().includes("4-point premerge");
            if (isPremerge) {
              capturedPrompts.premerge.push(input.prompt);
              return {
                stdout: JSON.stringify({
                  regression: { status: "pass", evidence: "all tests green" },
                  side_effects: { status: "pass", evidence: "no broken consumers" },
                  think_ahead: { status: "pass", evidence: "edge cases verified" },
                  compatibility: { status: "pass", evidence: "backward compatible" },
                  floor_guard: { status: "pass", exit_code: 0 }
                }),
                stderr: "",
                exitCode: 0,
                durationMs: 5,
                model: "claude-opus-5-5-high",
                family: "anthropic"
              };
            }
            capturedPrompts.review.push(input.prompt);
            return {
              stdout: JSON.stringify({ verdict: "APPROVED", summary: "Matches owner decisions" }),
              stderr: "",
              exitCode: 0,
              durationMs: 5,
              model: "claude-opus-5-5-high",
              family: "anthropic"
            };
          }
        }
      ]
    ]);

    const harness = new HarnessRunner({
      apiClient: api.client,
      config: repo.makeRunnerConfig("acme-crm"),
      adapters,
      secretsToRedact: [secretVal]
    });

    const outcome = await harness.runOnce();
    expect(outcome.status).toBe("READY_FOR_STAGING");
    expect(capturedPrompts.audit).toHaveLength(1);
    expect(capturedPrompts.implement).toHaveLength(1);
    expect(capturedPrompts.review).toHaveLength(1);
    expect(capturedPrompts.premerge).toHaveLength(1);

    for (const [stageName, list] of Object.entries(capturedPrompts)) {
      const prompt = list[0]!;
      expect(prompt, `missing gate section in ${stageName}`).toContain(
        "## Owner External Gate Decisions"
      );
      expect(prompt, `missing gate note in ${stageName}`).toContain(
        "Select webhook port: Listen on 8443 with [REDACTED]"
      );
      expect(prompt, `missing confirmed fallback in ${stageName}`).toContain(
        "Confirm DNS cutover: confirmed"
      );
      expect(prompt, `missing owner_input section in ${stageName}`).toContain(
        "## Owner Clarification (owner_input)"
      );
      expect(prompt, `missing owner_input text in ${stageName}`).toContain(
        "Keep retry limit at 5 and hide [REDACTED]"
      );
      expect(prompt).not.toContain(secretVal);
    }
  });

  it("3. encodes new mobile CallbackOps within 64 bytes and supports gate textual reply (gr/cx) and targeted multi-run owner_input (oi)", async () => {
    const id = crypto.randomUUID();
    const opsWithId: CallbackOp[] = ["gr", "oi", "gt"];
    for (const op of opsWithId) {
      const encoded = encodeCallbackData({ op, id });
      expect(Buffer.byteLength(encoded, "utf8")).toBeLessThanOrEqual(64);
      expect(decodeCallbackData(encoded)).toEqual({ op, id });
    }

    const idlessOps: CallbackOp[] = ["cx", "qp", "qr", "gl", "pl", "st"];
    for (const op of idlessOps) {
      const compactEncoded = encodeCallbackData({ op });
      expect(Buffer.byteLength(compactEncoded, "utf8")).toBeLessThanOrEqual(64);
      expect(decodeCallbackData(compactEncoded)?.op).toBe(op);

      const uuidEncoded = encodeCallbackData({
        op,
        id: "00000000-0000-0000-0000-000000000000"
      });
      expect(Buffer.byteLength(uuidEncoded, "utf8")).toBeLessThanOrEqual(64);
      expect(decodeCallbackData(uuidEncoded)?.op).toBe(op);
    }

    const gateCard = buildExternalGateCard({
      gateId: id,
      projectName: "Acme CRM",
      packageKey: "pkg-01",
      label: "Указать URL вебхука"
    });
    const gateOps = gateCard.replyMarkup.inline_keyboard
      .flat()
      .map((b) => decodeCallbackData(b.callback_data)?.op);
    expect(gateOps).toContain("gr");
    expect(gateOps).toContain("gt");

    const ownerCard = buildOwnerInputCard({
      ...makeRunCtx({
        runId: id,
        packageKey: "pkg-01",
        status: "AWAITING_OWNER_INPUT",
        openQuestions: ["Какой порт?"]
      }),
      openQuestions: ["Какой порт?"]
    });
    const ownerOps = ownerCard.replyMarkup.inline_keyboard
      .flat()
      .map((b) => decodeCallbackData(b.callback_data)?.op);
    expect(ownerOps).toContain("oi");

    // Interactive bridge flow: gr -> text reply -> satisfyGate with resolution_note; multiple AWAITING_OWNER_INPUT -> oi targeting
    const tg = makeMockTg();
    const run1 = makeRunCtx({
      runId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      packageKey: "pkg-01",
      status: "AWAITING_OWNER_INPUT",
      openQuestions: ["Вопрос 1?"]
    });
    const run2 = makeRunCtx({
      runId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
      packageKey: "pkg-02",
      status: "AWAITING_OWNER_INPUT",
      openQuestions: ["Вопрос 2?"]
    });
    const gateId = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
    const satisfiedGates: Array<{ gate_id: string; satisfied_by: string; resolution_note?: string | null }> = [];
    const submittedDecisions: Array<{ run_id: string; action: string; comment?: string | null }> = [];

    const bridgeApi = {
      async getRunContext(rid: string) {
        if (rid === run1.run.id) return run1;
        if (rid === run2.run.id) return run2;
        return null;
      },
      async decideRun(req) {
        submittedDecisions.push({ run_id: req.run_id, action: req.action, comment: req.comment });
        return { ok: true as const, data: { idempotent: false, run: run2.run } };
      },
      async satisfyGate(req: { gate_id: string; satisfied_by: string; resolution_note?: string | null }) {
        satisfiedGates.push(req);
        return { ok: true };
      },
      async getRevisionDraft() {
        return null;
      },
      async findActiveRevisionDraftByChat() {
        return null;
      },
      async saveRevisionDraft() {
        throw new Error("not used");
      },
      async deleteRevisionDraft() {
        return;
      },
      async listPendingCardsAndGates() {
        return {
          cards: [
            { ctx: run1, reason: "Ждёт ответа" },
            { ctx: run2, reason: "Ждёт ответа" }
          ],
          openGates: [
            {
              gateId,
              projectName: "Acme CRM",
              packageKey: "pkg-01",
              label: "Указать порт"
            }
          ]
        };
      }
    } as unknown as TelegramBridgeApi;

    const bridge = new TelegramAcceptanceBridge({
      telegramClient: tg.client,
      authConfig: { allowedChatIds: ["100"], allowedUserIds: ["200"] },
      api: bridgeApi,
      adminPublicUrl: "https://queue.acme-crm.example.com"
    });

    // 1) Tap gr on gate -> prompts for text with cancel button
    await bridge.handleUpdate({
      update_id: 1,
      callback_query: {
        id: "cb-gr-1",
        from: { id: 200 },
        message: { message_id: 10, chat: { id: 100 } },
        data: encodeCallbackData({ op: "gr" as CallbackOp, id: gateId })
      }
    });
    expect(tg.sentMessages.at(-1)?.text).toContain(
      "Напишите решение для гейта одним сообщением - я передам его агенту и закрою гейт."
    );

    // 2) Send text -> closes gate with resolution_note and clears input mode
    await bridge.handleUpdate({
      update_id: 2,
      message: {
        message_id: 11,
        from: { id: 200 },
        chat: { id: 100 },
        text: "Используй порт 8443 и таймаут 10с"
      }
    });
    expect(satisfiedGates).toEqual([
      {
        gate_id: gateId,
        satisfied_by: "telegram:200",
        resolution_note: "Используй порт 8443 и таймаут 10с"
      }
    ]);
    expect(tg.sentMessages.at(-1)?.text).toContain("Решение сохранено, гейт закрыт.");

    // 3) Multiple runs in AWAITING_OWNER_INPUT without selecting target -> asks to pick card via "Ответить на вопросы"
    await bridge.handleUpdate({
      update_id: 3,
      message: {
        message_id: 12,
        from: { id: 200 },
        chat: { id: 100 },
        text: "Ответ без выбора карточки"
      }
    });
    expect(submittedDecisions).toHaveLength(0);
    expect(tg.sentMessages.at(-1)?.text).toContain("pkg-01");
    expect(tg.sentMessages.at(-1)?.text).toContain("pkg-02");
    expect(tg.sentMessages.at(-1)?.text).toContain("Ответить на вопросы");

    // 4) Tap oi on run2, then tap cx (cancel), then tap oi on run2 and send answer
    await bridge.handleUpdate({
      update_id: 4,
      callback_query: {
        id: "cb-oi-1",
        from: { id: 200 },
        message: { message_id: 13, chat: { id: 100 } },
        data: encodeCallbackData({ op: "oi" as CallbackOp, id: run2.run.id })
      }
    });
    await bridge.handleUpdate({
      update_id: 5,
      callback_query: {
        id: "cb-cx-1",
        from: { id: 200 },
        message: { message_id: 14, chat: { id: 100 } },
        data: encodeCallbackData({
          op: "cx" as CallbackOp,
          id: "00000000-0000-0000-0000-000000000000"
        })
      }
    });
    await bridge.handleUpdate({
      update_id: 6,
      callback_query: {
        id: "cb-oi-2",
        from: { id: 200 },
        message: { message_id: 15, chat: { id: 100 } },
        data: encodeCallbackData({ op: "oi" as CallbackOp, id: run2.run.id })
      }
    });
    await bridge.handleUpdate({
      update_id: 7,
      message: {
        message_id: 16,
        from: { id: 200 },
        chat: { id: 100 },
        text: "Для pkg-02 ставим лимит 100"
      }
    });
    expect(submittedDecisions).toEqual([
      {
        run_id: run2.run.id,
        action: "submit_owner_input",
        comment: "Для pkg-02 ставим лимит 100"
      }
    ]);
  });

  it("4. handles /status (@BotName), /gates, /pending, /pause, /resume, /help, /start and registers setMyCommands on daemon startup", async () => {
    const tg = makeMockTg();
    let pausedState = {
      paused: false,
      paused_by: null as string | null,
      paused_at: null as string | null,
      reason: null as string | null
    };

    const waitingRun = makeRunCtx({
      runId: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
      packageKey: "pkg-03",
      status: "PAUSED_RECOVERY"
    });
    const gateId = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";

    const bridgeApi = {
      async getRunContext(rid: string) {
        return rid === waitingRun.run.id ? waitingRun : null;
      },
      async decideRun() {
        return { ok: true as const, data: { idempotent: false, run: waitingRun.run } };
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
        throw new Error("not used");
      },
      async deleteRevisionDraft() {
        return;
      },
      async getMobileStatusSummary() {
        return {
          queuePaused: pausedState,
          draining: false,
          activeRunsCount: 2,
          pendingDecisionRunsCount: 1,
          openGatesCount: 1,
          providers: [
            {
              pool_id: "openai-main",
              adapter: "codex",
              family: "openai",
              status: "healthy" as const,
              cooldown_until: null,
              remaining_5h_pct: 82,
              remaining_weekly_pct: 64,
              consecutive_failures: 0,
              last_error: null,
              last_probe_at: null,
              probe_requested_at: null,
              updated_at: new Date().toISOString()
            }
          ]
        };
      },
      async listPendingCardsAndGates() {
        return {
          cards: [{ ctx: waitingRun, reason: "Runner restarted" }],
          openGates: [
            {
              gateId,
              projectName: "Acme CRM",
              packageKey: "pkg-03",
              label: "Подтвердить ключ API"
            }
          ]
        };
      },
      async setQueuePaused(input: { paused: boolean; actor: string; reason?: string | null }) {
        pausedState = input.paused
          ? {
              paused: true,
              paused_by: input.actor,
              paused_at: "2026-12-24T12:00:00.000Z",
              reason: input.reason ?? null
            }
          : {
              paused: false,
              paused_by: null,
              paused_at: null,
              reason: null
            };
        return { ok: true as const, queue_paused: pausedState };
      }
    } as unknown as TelegramBridgeApi;

    const bridge = new TelegramAcceptanceBridge({
      telegramClient: tg.client,
      authConfig: { allowedChatIds: ["100"], allowedUserIds: ["200"] },
      api: bridgeApi,
      adminPublicUrl: "https://queue.acme-crm.example.com"
    });

    // /status@ShipQueue_bot
    await bridge.handleUpdate({
      update_id: 10,
      message: {
        message_id: 20,
        from: { id: 200 },
        chat: { id: 100 },
        text: "/status@ShipQueue_bot"
      }
    });
    const statusMsg = tg.sentMessages.at(-1)!;
    expect(statusMsg.text).toContain("работает");
    expect(statusMsg.text).toContain("openai-main");
    expect(statusMsg.text).toContain("https://queue.acme-crm.example.com/admin");

    // /pause В самолёте
    await bridge.handleUpdate({
      update_id: 11,
      message: {
        message_id: 21,
        from: { id: 200 },
        chat: { id: 100 },
        text: "/pause В самолёте"
      }
    });
    expect(pausedState.paused).toBe(true);
    expect(pausedState.reason).toBe("В самолёте");
    expect(tg.sentMessages.at(-1)?.text).toContain("пауз");

    // /resume
    await bridge.handleUpdate({
      update_id: 12,
      message: {
        message_id: 22,
        from: { id: 200 },
        chat: { id: 100 },
        text: "/resume"
      }
    });
    expect(pausedState.paused).toBe(false);

    // /gates
    await bridge.handleUpdate({
      update_id: 13,
      message: {
        message_id: 23,
        from: { id: 200 },
        chat: { id: 100 },
        text: "/gates"
      }
    });
    expect(tg.sentMessages.at(-1)?.text).toContain("Подтвердить ключ API");

    // /pending
    await bridge.handleUpdate({
      update_id: 14,
      message: {
        message_id: 24,
        from: { id: 200 },
        chat: { id: 100 },
        text: "/pending"
      }
    });
    expect(tg.sentMessages.at(-1)?.text).toContain("pkg-03");

    // /help
    await bridge.handleUpdate({
      update_id: 15,
      message: {
        message_id: 25,
        from: { id: 200 },
        chat: { id: 100 },
        text: "/help"
      }
    });
    expect(tg.sentMessages.at(-1)?.text).toContain("/status");
    expect(tg.sentMessages.at(-1)?.text).toContain("/gates");
    expect(tg.sentMessages.at(-1)?.text).toContain("/pause");

    // Daemon startup calls setMyCommands
    const repo = await createTempGitRepoWithPlan({
      planMarkdown: "# Plan\n\n## Фаза 1. Feature - `[ ]`\n"
    });
    tempDirs.push(repo.rootDir);
    const api = createInMemoryRunnerApi({
      projectSlug: "acme-crm",
      planPath: repo.planRelPath
    });
    api.client.claim = async () => ({ claimed: false });
    api.client.getPendingCards = async () => ({ cards: [], pending_gates: [] });

    const cfg = repo.makeRunnerConfig("acme-crm");
    cfg.telegram = {
      bot_token_env: "SHIPQUEUE_TG_BOT_TOKEN",
      allowed_chat_ids: ["100"],
      allowed_user_ids: ["200"]
    };

    const daemon = new ShipQueueDaemon({
      config: cfg,
      apiClient: api.client,
      telegramClient: tg.client,
      pollIntervalMs: 30
    });

    const abortCtrl = new AbortController();
    setTimeout(() => abortCtrl.abort(), 80);
    await daemon.start(abortCtrl.signal);

    expect(tg.setCommandsCalls.length).toBeGreaterThanOrEqual(1);
    const registeredCommands = (tg.setCommandsCalls[0] as Array<{ command: string }>).map(
      (c) => c.command
    );
    expect(registeredCommands).toEqual(
      expect.arrayContaining(["status", "pending", "gates", "pause", "resume", "cancel", "help"])
    );
  });

  it("5. omits Telegram inline URL button for non-public/HTTP/IP/localhost adminPublicUrl while keeping text link, and includes button for public HTTPS domain", async () => {
    const makeStatusBridge = (adminPublicUrl: string) => {
      const tg = makeMockTg();
      const api = {
        async getRunContext() {
          return null;
        },
        async decideRun() {
          throw new Error("not used");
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
          throw new Error("not used");
        },
        async deleteRevisionDraft() {
          return;
        },
        async getMobileStatusSummary() {
          return {
            queuePaused: { paused: false, paused_by: null, paused_at: null, reason: null },
            draining: false,
            activeRunsCount: 0,
            pendingDecisionRunsCount: 0,
            openGatesCount: 0,
            providers: []
          };
        }
      } as unknown as TelegramBridgeApi;

      const bridge = new TelegramAcceptanceBridge({
        telegramClient: tg.client,
        authConfig: { allowedChatIds: ["100"], allowedUserIds: ["200"] },
        api,
        adminPublicUrl
      });
      return { tg, bridge };
    };

    for (const nonPublicUrl of [
      "http://127.0.0.1:3200",
      "https://localhost:3200",
      "https://queue.local",
      "https://queue.internal",
      "https://192.0.2.25:8443"
    ]) {
      const { tg, bridge } = makeStatusBridge(nonPublicUrl);
      await bridge.handleUpdate({
        update_id: 1,
        message: { message_id: 1, from: { id: 200 }, chat: { id: 100 }, text: "/status" }
      });
      const msg = tg.sentMessages.at(-1)!;
      expect(msg.text).toContain(`${nonPublicUrl}/admin`);
      const buttons = (
        msg.replyMarkup as { inline_keyboard: Array<Array<{ text: string; url?: string }>> }
      ).inline_keyboard.flat();
      expect(buttons.some((b) => Boolean(b.url))).toBe(false);
    }

    const pub = makeStatusBridge("https://shipqueue.example.com");
    await pub.bridge.handleUpdate({
      update_id: 2,
      message: { message_id: 2, from: { id: 200 }, chat: { id: 100 }, text: "/status" }
    });
    const pubMsg = pub.tg.sentMessages.at(-1)!;
    expect(pubMsg.text).toContain("https://shipqueue.example.com/admin");
    const pubButtons = (
      pubMsg.replyMarkup as { inline_keyboard: Array<Array<{ text: string; url?: string }>> }
    ).inline_keyboard.flat();
    expect(pubButtons).toContainEqual({
      text: "Открыть /admin",
      url: "https://shipqueue.example.com/admin"
    });
  });

  it("6. prioritizes explicit activeReplyTargets (oi/gr) over active revision_draft, and clears activeReplyTargets when switching to rv or cancelling/pausing/shipping", async () => {
    const tg = makeMockTg();
    const runAccept = makeRunCtx({
      runId: "12121212-1212-4212-8212-121212121212",
      packageKey: "pkg-accept",
      status: "AWAITING_ACCEPTANCE"
    });
    const runOwnerInput = makeRunCtx({
      runId: "34343434-3434-4434-8434-343434343434",
      packageKey: "pkg-audit",
      status: "AWAITING_OWNER_INPUT",
      openQuestions: ["Какой лимит?"]
    });
    const gateId = "56565656-5656-4656-8656-565656565656";

    let activeDraft: {
      run_id: string;
      chat_id: string;
      items: Array<{ type: "text" | "photo"; text?: string; at: string }>;
      updated_at: string;
    } | null = {
      run_id: runAccept.run.id,
      chat_id: "100",
      items: [],
      updated_at: "2026-12-24T12:00:00.000Z"
    };
    const decisions: Array<{ run_id: string; action: string; comment?: string | null }> = [];
    const satisfiedGates: Array<string> = [];

    const api = {
      async getRunContext(rid: string) {
        if (rid === runAccept.run.id) return runAccept;
        if (rid === runOwnerInput.run.id) return runOwnerInput;
        return null;
      },
      async decideRun(req: { run_id: string; action: string; comment?: string | null }) {
        decisions.push({ run_id: req.run_id, action: req.action, comment: req.comment });
        return { ok: true as const, data: { idempotent: false, run: runOwnerInput.run } };
      },
      async satisfyGate(req: { gate_id: string }) {
        satisfiedGates.push(req.gate_id);
        return { ok: true };
      },
      async getRevisionDraft(rid: string) {
        return activeDraft && activeDraft.run_id === rid ? activeDraft : null;
      },
      async findActiveRevisionDraftByChat(cid: string) {
        return activeDraft && activeDraft.chat_id === cid ? activeDraft : null;
      },
      async saveRevisionDraft(input: {
        run_id: string;
        chat_id: string;
        items: Array<{ type: "text" | "photo"; text?: string; at: string }>;
        append?: boolean;
      }) {
        const prev = input.append && activeDraft ? activeDraft.items : [];
        activeDraft = {
          run_id: input.run_id,
          chat_id: input.chat_id,
          items: [...prev, ...input.items],
          updated_at: new Date().toISOString()
        };
        return activeDraft;
      },
      async deleteRevisionDraft() {
        activeDraft = null;
      }
    } as unknown as TelegramBridgeApi;

    const bridge = new TelegramAcceptanceBridge({
      telegramClient: tg.client,
      authConfig: { allowedChatIds: ["100"], allowedUserIds: ["200"] },
      api
    });

    // (a) Active revision_draft exists for runAccept, owner taps oi on runOwnerInput and replies -> goes to submit_owner_input, NOT draft!
    await bridge.handleUpdate({
      update_id: 1,
      callback_query: {
        id: "cb-oi",
        from: { id: 200 },
        message: { message_id: 1, chat: { id: 100 } },
        data: encodeCallbackData({ op: "oi", id: runOwnerInput.run.id })
      }
    });
    await bridge.handleUpdate({
      update_id: 2,
      message: {
        message_id: 2,
        from: { id: 200 },
        chat: { id: 100 },
        text: "Лимит 50 запросов в секунду"
      }
    });
    expect(decisions).toEqual([
      {
        run_id: runOwnerInput.run.id,
        action: "submit_owner_input",
        comment: "Лимит 50 запросов в секунду"
      }
    ]);
    expect(activeDraft?.items).toHaveLength(0);

    // (b) Owner taps gr on gate, then switches to rv on runAccept -> gr is cleared, next message appends to revision_draft!
    await bridge.handleUpdate({
      update_id: 3,
      callback_query: {
        id: "cb-gr",
        from: { id: 200 },
        message: { message_id: 3, chat: { id: 100 } },
        data: encodeCallbackData({ op: "gr", id: gateId })
      }
    });
    await bridge.handleUpdate({
      update_id: 4,
      callback_query: {
        id: "cb-rv",
        from: { id: 200 },
        message: { message_id: 4, chat: { id: 100 } },
        data: encodeCallbackData({ op: "rv", id: runAccept.run.id })
      }
    });
    await bridge.handleUpdate({
      update_id: 5,
      message: {
        message_id: 5,
        from: { id: 200 },
        chat: { id: 100 },
        text: "Поправить отступ кнопки"
      }
    });
    expect(satisfiedGates).toHaveLength(0);
    expect(activeDraft?.items).toHaveLength(1);
    expect(activeDraft?.items[0]?.text).toBe("Поправить отступ кнопки");

    // (c) Owner taps oi on runOwnerInput, then taps cn on runOwnerInput -> oi target is cleared
    await bridge.handleUpdate({
      update_id: 6,
      callback_query: {
        id: "cb-oi-2",
        from: { id: 200 },
        message: { message_id: 6, chat: { id: 100 } },
        data: encodeCallbackData({ op: "oi", id: runOwnerInput.run.id })
      }
    });
    await bridge.handleUpdate({
      update_id: 7,
      callback_query: {
        id: "cb-cn-2",
        from: { id: 200 },
        message: { message_id: 7, chat: { id: 100 } },
        data: encodeCallbackData({ op: "cn", id: runOwnerInput.run.id })
      }
    });
    await bridge.handleUpdate({
      update_id: 8,
      message: {
        message_id: 8,
        from: { id: 200 },
        chat: { id: 100 },
        text: "Ещё одна правка в черновик"
      }
    });
    expect(decisions.filter((d) => d.action === "submit_owner_input")).toHaveLength(1);
    expect(activeDraft?.items).toHaveLength(2);
  });

  it("7. handles /cancel (clears reply target and deletes active revision_draft without cancelling run) and prevents unknown /commands from leaking into revision_draft", async () => {
    const tg = makeMockTg();
    const runAccept = makeRunCtx({
      runId: "78787878-7878-4878-8878-787878787878",
      packageKey: "pkg-draft",
      status: "AWAITING_ACCEPTANCE"
    });
    let draftDeletedForRun: string | null = null;
    let draftSaveCalls = 0;
    let decideCalls = 0;
    let activeDraft: {
      run_id: string;
      chat_id: string;
      items: Array<{ type: "text"; text: string; at: string }>;
      updated_at: string;
    } | null = {
      run_id: runAccept.run.id,
      chat_id: "100",
      items: [{ type: "text", text: "Первая правка", at: "2026-12-24T12:00:00.000Z" }],
      updated_at: "2026-12-24T12:00:00.000Z"
    };

    const api = {
      async getRunContext(rid: string) {
        return rid === runAccept.run.id ? runAccept : null;
      },
      async decideRun() {
        decideCalls += 1;
        return { ok: true as const, data: { idempotent: false, run: runAccept.run } };
      },
      async satisfyGate() {
        return { ok: true };
      },
      async getRevisionDraft() {
        return activeDraft;
      },
      async findActiveRevisionDraftByChat() {
        return activeDraft;
      },
      async saveRevisionDraft() {
        draftSaveCalls += 1;
        throw new Error("saveRevisionDraft should not be called for slash commands");
      },
      async deleteRevisionDraft(runId: string) {
        draftDeletedForRun = runId;
        activeDraft = null;
      }
    } as unknown as TelegramBridgeApi;

    const bridge = new TelegramAcceptanceBridge({
      telegramClient: tg.client,
      authConfig: { allowedChatIds: ["100"], allowedUserIds: ["200"] },
      api
    });

    // Typo command /stat must NOT be saved into active revision_draft
    const unknownRes = await bridge.handleUpdate({
      update_id: 1,
      message: { message_id: 1, from: { id: 200 }, chat: { id: 100 }, text: "/stat" }
    });
    expect(unknownRes.handled).toBe(true);
    expect(draftSaveCalls).toBe(0);
    expect(tg.sentMessages.at(-1)?.text).toContain("/help");

    // /cancel clears active input mode and deletes active revision_draft without cancelling the run
    const cancelRes = await bridge.handleUpdate({
      update_id: 2,
      message: { message_id: 2, from: { id: 200 }, chat: { id: 100 }, text: "/cancel" }
    });
    expect(cancelRes.handled).toBe(true);
    expect(draftDeletedForRun).toBe(runAccept.run.id);
    expect(decideCalls).toBe(0);

    // /help lists /cancel
    await bridge.handleUpdate({
      update_id: 3,
      message: { message_id: 3, from: { id: 200 }, chat: { id: 100 }, text: "/help" }
    });
    expect(tg.sentMessages.at(-1)?.text).toContain("/cancel");
  });

  it("8. injects ownerDecisionsContext into VERIFYING auto-fix implementer prompt", async () => {
    const repo = await createTempGitRepoWithPlan({
      planMarkdown: "# Plan\n\n## Фаза 1. Add config endpoint - `[ ]`\n"
    });
    tempDirs.push(repo.rootDir);

    const implementPrompts: string[] = [];
    let verifyRuns = 0;

    const api = createInMemoryRunnerApi({
      projectSlug: "acme-crm",
      planPath: repo.planRelPath,
      initialCheckpoints: [
        {
          step_key: "owner_input",
          commit_sha: null,
          payload_json: { response: "Return HTTP 202 on async webhook" }
        }
      ]
    });
    const origClaim = api.client.claim.bind(api.client);
    api.client.claim = async (req) => {
      const res = await origClaim(req);
      if (!res.claimed) return res;
      return {
        ...res,
        external_gates: [
          {
            id: crypto.randomUUID(),
            package_id: res.package.id,
            label: "Webhook timeout",
            status: "satisfied",
            satisfied_by: "owner:admin",
            satisfied_at: new Date().toISOString(),
            resolution_note: "Set timeout to 12000ms",
            created_at: new Date().toISOString()
          }
        ]
      };
    };

    const baseAdapters = repo.makeMockAdapters({ planPath: repo.planRelPath });
    baseAdapters.set("mock-codex", {
      name: "mock-codex",
      capabilities: ["implement"],
      async run(input) {
        implementPrompts.push(input.prompt);
        const abs = path.join(input.cwd, "src/feature.ts");
        await fs.mkdir(path.dirname(abs), { recursive: true });
        await fs.writeFile(abs, `export const ATTEMPT = ${implementPrompts.length};\n`, "utf8");
        return {
          stdout: "fixed",
          stderr: "",
          exitCode: 0,
          durationMs: 5,
          model: "gpt-6.1-sol",
          family: "openai"
        };
      }
    });

    // verify_cmds fails on first run (when feature.ts has ATTEMPT = 1) and passes after VERIFYING auto-fix writes ATTEMPT = 2
    const cfg = repo.makeRunnerConfig("acme-crm", {
      verify_cmds: [
        "node -e \"const fs=require('fs'); const s=fs.readFileSync('src/feature.ts','utf8'); process.exit(s.includes('ATTEMPT = 2') ? 0 : 1)\""
      ],
      max_fix_attempts: 2
    });

    const harness = new HarnessRunner({
      apiClient: api.client,
      config: cfg,
      adapters: baseAdapters,
      onVerifyCommandStart: () => {
        verifyRuns += 1;
      }
    });

    const outcome = await harness.runOnce();
    expect(outcome.status).toBe("READY_FOR_STAGING");
    expect(verifyRuns).toBe(2);
    expect(implementPrompts).toHaveLength(2);

    const verifyFixPrompt = implementPrompts[1]!;
    expect(verifyFixPrompt).toContain("Fix verification failure");
    expect(verifyFixPrompt).toContain("## Owner External Gate Decisions");
    expect(verifyFixPrompt).toContain("Webhook timeout: Set timeout to 12000ms");
    expect(verifyFixPrompt).toContain("## Owner Clarification (owner_input)");
    expect(verifyFixPrompt).toContain("Return HTTP 202 on async webhook");
  });
});
