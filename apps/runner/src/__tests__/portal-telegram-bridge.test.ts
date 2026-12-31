import { describe, expect, it, vi } from "vitest";
import { runCli } from "../cli.js";
import type { RunnerConfig } from "../config.js";
import { ShipQueueDaemon } from "../daemon.js";
import type {
  ClaimedPortalNotificationDto,
  RunnerApiClient
} from "../engine/api-client.js";
import {
  TelegramAcceptanceBridge,
  TelegramBotClient,
  type TelegramBridgeApi,
  type TelegramUpdate
} from "../telegram/index.js";
import {
  handleSubscriberCommand,
  type SubscriberCommandsApi
} from "../telegram/subscriber-commands.js";

function makeMockTelegram() {
  const sentMessages: Array<{ chatId: string; text: string }> = [];
  const commandCalls: Array<{ commands: unknown[]; scope?: unknown }> = [];

  const mockFetch: typeof fetch = async (input, init) => {
    const url = String(input);
    const body = init?.body ? JSON.parse(String(init.body)) : {};
    if (url.endsWith("/sendMessage")) {
      sentMessages.push({
        chatId: String(body.chat_id),
        text: String(body.text ?? "")
      });
      return new Response(
        JSON.stringify({ ok: true, result: { message_id: sentMessages.length } }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    }
    if (url.endsWith("/setMyCommands")) {
      commandCalls.push({ commands: body.commands ?? [], scope: body.scope });
      return new Response(JSON.stringify({ ok: true, result: true }), {
        status: 200,
        headers: { "content-type": "application/json" }
      });
    }
    if (url.endsWith("/getUpdates")) {
      // Wait until aborted
      await new Promise<void>((resolve) => {
        if (init?.signal?.aborted) {
          resolve();
          return;
        }
        init?.signal?.addEventListener("abort", () => resolve(), { once: true });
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
    token: "000000000:TEST_PORTAL_MOCK_TOKEN_NOT_REAL_00000",
    apiBaseUrl: "http://127.0.0.1:19998",
    fetchImpl: mockFetch
  });

  return { client, sentMessages, commandCalls };
}

function makeDummyOwnerApi(): TelegramBridgeApi {
  return {
    getRunContext: vi.fn(async () => null),
    decideRun: vi.fn(async () => ({
      ok: false as const,
      status: 400,
      code: "TEST",
      error: "should not be called"
    })),
    satisfyGate: vi.fn(async () => ({ ok: false })),
    getRevisionDraft: vi.fn(async () => null),
    findActiveRevisionDraftByChat: vi.fn(async () => null),
    saveRevisionDraft: vi.fn(async () => ({
      run_id: "",
      chat_id: "",
      items: [],
      updated_at: new Date().toISOString()
    })),
    deleteRevisionDraft: vi.fn(async () => undefined),
    setQueuePaused: vi.fn(async () => ({ ok: false as const, error: "nope" }))
  };
}

describe("Wave 2 Phase 2: Subscriber commands isolation, daemon.start() notification dispatch & CLI", () => {
  it("routes /start sub_<token>, /unsubscribe, /stop, and /feedback to isolated subscriber-commands BEFORE owner auth while silently blocking owner commands from non-owners", async () => {
    const { client, sentMessages } = makeMockTelegram();
    const ownerApi = makeDummyOwnerApi();

    const linkSubscription = vi.fn(async ({ token }: { token: string; chatId: string }) => ({
      linked: token === "validTok123"
    }));
    const unlinkSubscription = vi.fn(async () => ({ unlinked: true }));
    const subscriberApi: SubscriberCommandsApi = {
      linkSubscription,
      unlinkSubscription
    };

    const bridge = new TelegramAcceptanceBridge({
      telegramClient: client,
      authConfig: { allowedChatIds: ["999001"], allowedUserIds: ["999001"] },
      api: ownerApi,
      subscriberApi,
      portalBaseUrl: "https://shipqueue.example.com"
    });

    // 1. Non-owner private chat sends /start sub_validTok123 -> handled via subscriberApi
    const subUpdate: TelegramUpdate = {
      update_id: 1,
      message: {
        message_id: 10,
        from: { id: 555001 },
        chat: { id: 555001, type: "private" },
        text: "/start sub_validTok123"
      }
    };
    const r1 = await bridge.handleUpdate(subUpdate);
    expect(r1.handled).toBe(true);
    expect(linkSubscription).toHaveBeenCalledWith({ token: "validTok123", chatId: "555001" });
    expect(sentMessages.at(-1)?.chatId).toBe("555001");
    expect(ownerApi.decideRun).not.toHaveBeenCalled();

    // 2. Non-owner private chat sends /unsubscribe -> handled
    const r2 = await bridge.handleUpdate({
      update_id: 2,
      message: {
        message_id: 11,
        from: { id: 555001 },
        chat: { id: 555001, type: "private" },
        text: "/unsubscribe"
      }
    });
    expect(r2.handled).toBe(true);
    expect(unlinkSubscription).toHaveBeenCalledWith({ chatId: "555001" });

    // 3. Non-owner private chat sends /stop -> also unlinks
    const r3 = await bridge.handleUpdate({
      update_id: 3,
      message: {
        message_id: 12,
        from: { id: 555001 },
        chat: { id: 555001, type: "private" },
        text: "/stop"
      }
    });
    expect(r3.handled).toBe(true);
    expect(unlinkSubscription).toHaveBeenCalledTimes(2);

    // 4. Non-owner private chat sends /feedback -> replies with portal info
    const r4 = await bridge.handleUpdate({
      update_id: 4,
      message: {
        message_id: 13,
        from: { id: 555001 },
        chat: { id: 555001, type: "private" },
        text: "/feedback"
      }
    });
    expect(r4.handled).toBe(true);
    expect(sentMessages.at(-1)?.text).toContain("https://shipqueue.example.com");

    // 5. Non-owner attempting /pause or /status -> silently ignored (unauthorized), 0 replies
    const countBefore = sentMessages.length;
    const r5 = await bridge.handleUpdate({
      update_id: 5,
      message: {
        message_id: 14,
        from: { id: 555001 },
        chat: { id: 555001, type: "private" },
        text: "/pause"
      }
    });
    expect(r5.handled).toBe(false);
    expect(r5.reason).toBe("unauthorized");
    expect(sentMessages.length).toBe(countBefore);
    expect(ownerApi.setQueuePaused).not.toHaveBeenCalled();

    // 6. Group chat attempting /start sub_validTok123 -> ignored by subscriber-commands
    const rGroup = await handleSubscriberCommand(
      {
        update_id: 6,
        message: {
          message_id: 15,
          from: { id: 555001 },
          chat: { id: -100123456, type: "supergroup" },
          text: "/start sub_validTok123"
        }
      },
      { telegramClient: client, api: subscriberApi }
    );
    expect(rGroup.handled).toBe(false);
  });

  it("ShipQueueDaemon.start() dispatches owner and subscriber portal notifications even when queue is paused and sets BotCommandScopeChat", async () => {
    const { client, sentMessages, commandCalls } = makeMockTelegram();

    let claimedOnce = false;
    const reported: Array<{ id: string; outcome: string }> = [];
    const pendingNotifs: ClaimedPortalNotificationDto[] = [
      {
        id: "notif-owner-1",
        project_id: "proj-1",
        item_id: "item-1",
        target_kind: "owner_telegram",
        target_ref: "owner",
        event_kind: "new_bug",
        message_text: "Новый баг #1 в Acme CRM",
        attempts: 1
      },
      {
        id: "notif-sub-1",
        project_id: "proj-1",
        item_id: "item-1",
        target_kind: "subscriber_telegram",
        target_ref: "777001",
        event_kind: "item_shipped",
        message_text: "Сделано в Acme CRM: исправление #1 выкачено.",
        attempts: 1
      }
    ];

    const apiClient: RunnerApiClient = {
      reconcile: vi.fn(async () => ({
        recovered_run_ids: [],
        deploy_unknown_run_ids: [],
        pending_self_update: null
      })),
      // Simulates paused queue (claim returns false)
      claim: vi.fn(async () => ({ claimed: false as const })),
      heartbeat: vi.fn(async () => ({ ok: true as const, lease_expires_at: new Date().toISOString() })),
      appendEvent: vi.fn(async () => undefined),
      transition: vi.fn(async () => {
        throw new Error("not used");
      }),
      acquireStagingLock: vi.fn(async () => ({ acquired: true })),
      releaseStagingLock: vi.fn(async () => ({ released: true })),
      completeShip: vi.fn(async () => {
        throw new Error("not used");
      }),
      getPendingCards: vi.fn(async () => ({ cards: [], pending_gates: [] })),
      claimPortalNotifications: vi.fn(async () => {
        if (claimedOnce) return { notifications: [] };
        claimedOnce = true;
        return { notifications: pendingNotifs };
      }),
      reportPortalNotification: vi.fn(async (id, input) => {
        reported.push({ id, outcome: input.outcome });
        return { ok: true };
      })
    };

    const config: RunnerConfig = {
      api: { base_url: "http://127.0.0.1:3200", token_env: "SHIPQUEUE_RUNNER_TOKEN" },
      runner: {
        name: "portal-daemon-test",
        max_concurrent_runs: 1,
        lease_ttl_sec: 90,
        heartbeat_interval_sec: 30,
        max_revision_rounds: 3,
        max_phase_attempts: 2
      },
      models: {
        executor: { adapter: "claude", model: "sonnet" },
        reviewer: { adapter: "codex", model: "gpt-5" }
      },
      routing: {
        preferred_review_families: 2,
        min_independent_review_families: 1,
        max_quota_wait_minutes: 60,
        escalation_after_failures: 2
      },
      budget: { max_phase_minutes: 30, max_run_minutes: 180, max_tokens: 500_000 },
      telegram: {
        bot_token_env: "SHIPQUEUE_TG_TOKEN",
        allowed_chat_ids: ["999001"],
        allowed_user_ids: ["999001"],
        admin_public_url: "https://shipqueue.example.com/admin"
      },
      projects: {}
    };

    const daemon = new ShipQueueDaemon({
      config,
      apiClient,
      telegramClient: client,
      pollIntervalMs: 25
    });

    const ac = new AbortController();
    const runPromise = daemon.start(ac.signal);

    // Wait until both notifications are reported
    const deadline = Date.now() + 2000;
    while (reported.length < 2 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 15));
    }
    ac.abort();
    await runPromise;

    expect(reported).toEqual([
      { id: "notif-owner-1", outcome: "sent" },
      { id: "notif-sub-1", outcome: "sent" }
    ]);
    expect(sentMessages.some((m) => m.chatId === "999001" && m.text.includes("Новый баг #1"))).toBe(
      true
    );
    expect(
      sentMessages.some((m) => m.chatId === "777001" && m.text.includes("Сделано в Acme CRM"))
    ).toBe(true);

    // Verify BotCommandScopeChat was used for owner chat and includes 'feedback'
    const ownerChatCmdCall = commandCalls.find(
      (c) =>
        typeof c.scope === "object" &&
        c.scope !== null &&
        (c.scope as { type?: string; chat_id?: string | number }).type === "chat" &&
        String((c.scope as { chat_id?: string | number }).chat_id) === "999001"
    );
    expect(ownerChatCmdCall).toBeDefined();
    expect(
      (ownerChatCmdCall?.commands as Array<{ command?: string }> | undefined)?.some(
        (cmd) => cmd.command === "feedback"
      )
    ).toBe(true);
  });

  it("ShipQueueDaemon /feedback builds /p/shipqueue?from=tg-shipqueue-bot&v=<git_sha> from /api/health with caching and safe v1 fallback", async () => {
    const { client, sentMessages } = makeMockTelegram();

    let healthCalls = 0;
    const mockHealthFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.endsWith("/api/health")) {
        healthCalls += 1;
        return new Response(
          JSON.stringify({
            status: "ok",
            db: "ok",
            git_sha: "50fe909abcdef1234567890abcdef1234567890a"
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      }
      return new Response("not found", { status: 404 });
    };

    const baseConfig: RunnerConfig = {
      api: { base_url: "http://127.0.0.1:3200", token_env: "SHIPQUEUE_RUNNER_TOKEN" },
      runner: {
        name: "portal-feedback-url-test",
        max_concurrent_runs: 1,
        lease_ttl_sec: 90,
        heartbeat_interval_sec: 30,
        max_revision_rounds: 3,
        max_phase_attempts: 2
      },
      models: {
        executor: { adapter: "claude", model: "sonnet" },
        reviewer: { adapter: "codex", model: "gpt-5" }
      },
      routing: {
        preferred_review_families: 2,
        min_independent_review_families: 1,
        max_quota_wait_minutes: 60,
        escalation_after_failures: 2
      },
      budget: { max_phase_minutes: 30, max_run_minutes: 180, max_tokens: 500_000 },
      telegram: {
        bot_token_env: "SHIPQUEUE_TG_TOKEN",
        allowed_chat_ids: ["999001"],
        allowed_user_ids: ["999001"],
        admin_public_url: "https://shipqueue.example.com/admin"
      },
      projects: {}
    };

    const dummyApiClient = {
      reconcile: vi.fn(async () => ({
        recovered_run_ids: [],
        deploy_unknown_run_ids: [],
        pending_self_update: null
      })),
      claim: vi.fn(async () => ({ claimed: false as const })),
      heartbeat: vi.fn(async () => ({ ok: true as const, lease_expires_at: "" })),
      appendEvent: vi.fn(async () => undefined),
      transition: vi.fn(async () => {
        throw new Error("unused");
      }),
      acquireStagingLock: vi.fn(async () => ({ acquired: true })),
      releaseStagingLock: vi.fn(async () => ({ released: true })),
      completeShip: vi.fn(async () => {
        throw new Error("unused");
      }),
      getPendingCards: vi.fn(async () => ({ cards: [], pending_gates: [] }))
    } as unknown as RunnerApiClient;

    const daemon = new ShipQueueDaemon({
      config: baseConfig,
      apiClient: dummyApiClient,
      telegramClient: client,
      fetchImpl: mockHealthFetch,
      gitSha: null
    });

    const bridge = daemon.getTelegramBridge()!;
    const r1 = await bridge.handleUpdate({
      update_id: 101,
      message: {
        message_id: 201,
        from: { id: 999001 },
        chat: { id: 999001, type: "private" },
        text: "/feedback"
      }
    });
    expect(r1.handled).toBe(true);
    expect(sentMessages.at(-1)?.text).toContain(
      "https://shipqueue.example.com/p/shipqueue?from=tg-shipqueue-bot&v=50fe909"
    );
    expect(healthCalls).toBe(1);

    // Second /feedback reuses cached version without hitting /api/health again
    const r2 = await bridge.handleUpdate({
      update_id: 102,
      message: {
        message_id: 202,
        from: { id: 555002 },
        chat: { id: 555002, type: "private" },
        text: "/feedback"
      }
    });
    expect(r2.handled).toBe(true);
    expect(sentMessages.at(-1)?.text).toContain(
      "https://shipqueue.example.com/p/shipqueue?from=tg-shipqueue-bot&v=50fe909"
    );
    expect(healthCalls).toBe(1);

    // Fallback to v1 when /api/health fails or returns invalid git_sha
    const failingDaemon = new ShipQueueDaemon({
      config: baseConfig,
      apiClient: dummyApiClient,
      telegramClient: client,
      fetchImpl: async () => {
        throw new Error("health unreachable");
      },
      gitSha: null
    });
    const r3 = await failingDaemon.getTelegramBridge()!.handleUpdate({
      update_id: 103,
      message: {
        message_id: 203,
        from: { id: 999001 },
        chat: { id: 999001, type: "private" },
        text: "/feedback"
      }
    });
    expect(r3.handled).toBe(true);
    expect(sentMessages.at(-1)?.text).toContain(
      "https://shipqueue.example.com/p/shipqueue?from=tg-shipqueue-bot&v=v1"
    );
  });

  it("CLI supports package cancel and portal mint-ticket commands", async () => {
    const calls: Array<{ url: string; body: unknown }> = [];
    const mockFetch: typeof fetch = async (input, init) => {
      calls.push({ url: String(input), body: JSON.parse(String(init?.body ?? "{}")) });
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "content-type": "application/json" }
      });
    };

    let out = "";
    const c1 = await runCli(
      ["package", "cancel", "--project", "acme-crm", "--key", "pkg-1", "--token", "tok1"],
      { fetchImpl: mockFetch, writeStdout: (s) => (out += s), writeStderr: () => undefined }
    );
    expect(c1).toBe(0);
    expect(calls[0]?.url).toContain("/api/cli/packages/cancel");
    expect(calls[0]?.body).toEqual({ project_slug: "acme-crm", package_key: "pkg-1" });

    const c2 = await runCli(
      [
        "portal",
        "mint-ticket",
        "--project",
        "acme-crm",
        "--uid",
        "u42",
        "--role",
        "PM",
        "--ttl",
        "120",
        "--token",
        "tok1"
      ],
      { fetchImpl: mockFetch, writeStdout: (s) => (out += s), writeStderr: () => undefined }
    );
    expect(c2).toBe(0);
    expect(calls[1]?.url).toContain("/api/cli/portal/mint-ticket");
    expect(calls[1]?.body).toEqual({
      project_slug: "acme-crm",
      actor_uid: "u42",
      role_label: "PM",
      ttl_sec: 120
    });
    expect(out.length).toBeGreaterThan(0);
  });
});
