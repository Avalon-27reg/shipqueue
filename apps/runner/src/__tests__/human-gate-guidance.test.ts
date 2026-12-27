import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { ShipQueueDaemon } from "../daemon.js";
import type { RunnerApiClient } from "../engine/api-client.js";
import {
  TelegramAcceptanceBridge,
  TelegramBotClient,
  buildExternalGateCard,
  encodeCallbackData,
  type CallbackOp,
  type TelegramBridgeApi
} from "../telegram/index.js";

function makeMockTg() {
  const sentMessages: Array<{ chatId: string; text: string; replyMarkup?: unknown }> = [];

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
    return new Response(JSON.stringify({ ok: true, result: true }), {
      status: 200,
      headers: { "content-type": "application/json" }
    });
  };

  const client = new TelegramBotClient({
    token: "000000000:TEST_LOCAL_MOCK_TOKEN_NOT_REAL_00000",
    apiBaseUrl: "http://127.0.0.1:19999",
    fetchImpl: mockFetch
  });

  return { client, sentMessages };
}

describe("Telegram human gate guidance, /gates vs /gates all, and numeric option selection", () => {
  it("1. renders human explanation, default decision, numbered options, future dependency status, and renamed buttons in buildExternalGateCard", () => {
    const cardWithDefault = buildExternalGateCard({
      gateId: "11111111-1111-4111-8111-111111111111",
      projectName: "Acme Portal",
      packageKey: "mod-04",
      label: "Правило округления скидок",
      description: "Влияет на итоговую сумму в счёте клиента.",
      defaultDecision: "Округлять до рублей в пользу клиента",
      options: [
        "Округлять до рублей в пользу клиента",
        "Оставлять копейки без округления",
        "Математическое округление до рублей"
      ],
      waitingOnKeys: ["mod-01", "mod-02"],
      isBlockingNow: false
    });

    expect(cardWithDefault.text).toContain("На будущее (после: mod-01, mod-02)");
    expect(cardWithDefault.text).toContain("О чём речь: Влияет на итоговую сумму в счёте клиента.");
    expect(cardWithDefault.text).toContain(
      "Рекомендуемое решение: Округлять до рублей в пользу клиента"
    );
    expect(cardWithDefault.text).toContain("1) Округлять до рублей в пользу клиента");
    expect(cardWithDefault.text).toContain("2) Оставлять копейки без округления");
    expect(cardWithDefault.text).toContain("3) Математическое округление до рублей");

    const buttonLabelsWithDefault = cardWithDefault.replyMarkup.inline_keyboard
      .flat()
      .map((b) => b.text);
    expect(buttonLabelsWithDefault).toContain("Принять рекомендацию");
    expect(buttonLabelsWithDefault).toContain("Написать своё решение");

    const cardWithoutDefault = buildExternalGateCard({
      gateId: "22222222-2222-4222-8222-222222222222",
      projectName: "Acme Portal",
      packageKey: "mod-01",
      label: "Подтвердить готовность домена"
    });
    const buttonLabelsWithoutDefault = cardWithoutDefault.replyMarkup.inline_keyboard
      .flat()
      .map((b) => b.text);
    expect(buttonLabelsWithoutDefault).toContain("Закрыть без комментария");
    expect(buttonLabelsWithoutDefault).toContain("Написать своё решение");
  });

  it("2. /gates hides future gates with a calm Russian message when 0 gates block now, while /gates all displays future cards and numeric reply '2' picks options[1]", async () => {
    const tg = makeMockTg();
    const futureGateId1 = "aaaaaaaa-1111-4111-8111-111111111111";
    const futureGateId2 = "bbbbbbbb-2222-4222-8222-222222222222";
    const satisfiedCalls: Array<{
      gate_id: string;
      satisfied_by: string;
      resolution_note?: string | null;
    }> = [];

    const bridgeApi = {
      async getRunContext() {
        return null;
      },
      async decideRun() {
        throw new Error("unused");
      },
      async satisfyGate(req: {
        gate_id: string;
        satisfied_by: string;
        resolution_note?: string | null;
      }) {
        satisfiedCalls.push(req);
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
      async deleteRevisionDraft() {
        return;
      },
      async listPendingCardsAndGates() {
        return {
          cards: [],
          futureGatesCount: 2,
          openGates: [
            {
              gateId: futureGateId1,
              projectName: "Acme Portal",
              packageKey: "mod-05",
              label: "Лимит вложений в заявку",
              description: "Максимальный размер загружаемых файлов.",
              defaultDecision: "До 25 МБ на файл",
              options: [
                "До 10 МБ на файл",
                "До 25 МБ на файл",
                "До 100 МБ на файл"
              ],
              waitingOnKeys: ["mod-01", "mod-02"],
              isBlockingNow: false
            },
            {
              gateId: futureGateId2,
              projectName: "Acme Portal",
              packageKey: "mod-06",
              label: "Срок хранения логов",
              waitingOnKeys: ["mod-05"],
              isBlockingNow: false
            }
          ]
        };
      }
    } as unknown as TelegramBridgeApi;

    const bridge = new TelegramAcceptanceBridge({
      telegramClient: tg.client,
      authConfig: { allowedChatIds: ["100"], allowedUserIds: ["200"] },
      api: bridgeApi
    });

    // 1) /gates -> 0 blocking gates, 2 future gates -> calm summary, no card flood
    await bridge.handleUpdate({
      update_id: 1,
      message: {
        message_id: 10,
        from: { id: 200 },
        chat: { id: 100 },
        text: "/gates"
      }
    });
    expect(tg.sentMessages).toHaveLength(1);
    expect(tg.sentMessages[0]!.text).toBe(
      "Сейчас ни один вопрос не держит очередь (в будущих пакетах дальше по очереди есть 2 развилок - отвечать на них пока не нужно. Отправьте /gates all, если хотите посмотреть или предзаполнить их заранее)."
    );

    // 2) /gates all -> outputs both future cards with "На будущее (после: ...)"
    await bridge.handleUpdate({
      update_id: 2,
      message: {
        message_id: 11,
        from: { id: 200 },
        chat: { id: 100 },
        text: "/gates all"
      }
    });
    expect(tg.sentMessages).toHaveLength(3);
    expect(tg.sentMessages[1]!.text).toContain("На будущее (после: mod-01, mod-02)");
    expect(tg.sentMessages[1]!.text).toContain("2) До 25 МБ на файл");
    expect(tg.sentMessages[2]!.text).toContain("На будущее (после: mod-05)");

    // 3) Owner taps gr ("Написать своё решение") on futureGateId1 and replies with "3" -> substitutes options[2]!
    await bridge.handleUpdate({
      update_id: 3,
      callback_query: {
        id: "cb-gr-opt",
        from: { id: 200 },
        message: { message_id: 12, chat: { id: 100 } },
        data: encodeCallbackData({ op: "gr" as CallbackOp, id: futureGateId1 })
      }
    });

    await bridge.handleUpdate({
      update_id: 4,
      message: {
        message_id: 13,
        from: { id: 200 },
        chat: { id: 100 },
        text: "3"
      }
    });

    expect(satisfiedCalls).toEqual([
      {
        gate_id: futureGateId1,
        satisfied_by: "telegram:200",
        resolution_note: "До 100 МБ на файл"
      }
    ]);
  });

  it("3. ShipQueueDaemon.dispatchPendingCards dispatches only blocking-now gates with full human guidance and suppresses future gates", async () => {
    const tg = makeMockTg();
    const nowIso = "2026-12-25T02:15:00.000Z";
    const projectDto = {
      id: "11111111-1111-4111-8111-111111111111",
      slug: "acme-portal",
      name: "Acme Portal",
      stage_url_template: null,
      active_staging_run_id: null,
      last_event_seq: 1,
      created_at: nowIso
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
          cards: [],
          future_gates_count: 1,
          pending_gates: [
            {
              gate: {
                id: "33333333-3333-4333-8333-333333333333",
                package_id: "44444444-4444-4444-8444-444444444444",
                label: "Выбрать тарифный лимит по умолчанию",
                description: "Применяется к новым пробным аккаунтам.",
                default_decision: "100 заявок в месяц",
                options: ["50 заявок в месяц", "100 заявок в месяц"],
                waiting_on_keys: [],
                is_blocking_now: true,
                status: "pending",
                satisfied_by: null,
                satisfied_at: null,
                resolution_note: null,
                created_at: nowIso
              },
              package: {
                id: "44444444-4444-4444-8444-444444444444",
                project_id: projectDto.id,
                key: "mod-01",
                title: "Trial onboarding",
                plan_path: "plans/mod-01.md",
                audit_path: null,
                status: "QUEUED",
                priority_score: 100,
                destructive_gate: false,
                created_at: nowIso,
                updated_at: nowIso
              },
              project: projectDto,
              waiting_on_keys: [],
              is_blocking_now: true
            },
            {
              gate: {
                id: "55555555-5555-4555-8555-555555555555",
                package_id: "66666666-6666-4666-8666-666666666666",
                label: "Далёкий будущий вопрос",
                waiting_on_keys: ["mod-01"],
                is_blocking_now: false,
                status: "pending",
                satisfied_by: null,
                satisfied_at: null,
                resolution_note: null,
                created_at: nowIso
              },
              package: {
                id: "66666666-6666-4666-8666-666666666666",
                project_id: projectDto.id,
                key: "mod-09",
                title: "Future package",
                plan_path: "plans/mod-09.md",
                audit_path: null,
                status: "QUEUED",
                priority_score: 10,
                destructive_gate: false,
                created_at: nowIso,
                updated_at: nowIso
              },
              project: projectDto,
              waiting_on_keys: ["mod-01"],
              is_blocking_now: false
            }
          ]
        };
      }
    };

    const tmpAgentHome = await fs.mkdtemp(path.join(os.tmpdir(), "sq-gate-home-"));
    try {
      const daemon = new ShipQueueDaemon({
        config: {
          api: { base_url: "http://127.0.0.1:3200", token_env: "SHIPQUEUE_RUNNER_TOKEN" },
          runner: {
            worktree_root: path.join(tmpAgentHome, "wt"),
            agent_home: tmpAgentHome,
            max_concurrent_runs: 1,
            max_concurrent_builds: 1,
            lease_ttl_sec: 90,
            heartbeat_interval_sec: 15,
            max_revision_rounds: 3
          },
          projects: {
            "acme-portal": {
              repo_path: "/tmp/acme-portal",
              base_ref: "main",
              has_remote: false,
              verify_cmds: []
            }
          },
          telegram: {
            bot_token_env: "SHIPQUEUE_TG_TOKEN",
            allowed_chat_ids: ["100"],
            allowed_user_ids: ["200"]
          }
        },
        apiClient,
        telegramClient: tg.client
      });

      const dispatched = await daemon.dispatchPendingCards();
      expect(dispatched).toBe(1);
      expect(tg.sentMessages).toHaveLength(1);
      expect(tg.sentMessages[0]!.text).toContain("Выбрать тарифный лимит по умолчанию");
      expect(tg.sentMessages[0]!.text).toContain("О чём речь: Применяется к новым пробным аккаунтам.");
      expect(tg.sentMessages[0]!.text).toContain("Рекомендуемое решение: 100 заявок в месяц");
      expect(tg.sentMessages[0]!.text).not.toContain("Далёкий будущий вопрос");
    } finally {
      await fs.rm(tmpAgentHome, { recursive: true, force: true });
    }
  });
});
