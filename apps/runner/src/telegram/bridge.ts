import net from "node:net";
import type {
  PublicPackageDto,
  PublicProjectDto,
  PublicProviderHealthDto,
  PublicRunDto,
  QueuePausedStateSnapshot
} from "@shipqueue/contracts";
import type { AcceptanceBrief } from "../deploy/stage-adapter.js";
import { SecretRedactor } from "../security/redactor.js";
import {
  authorizeTelegramUpdate,
  type TelegramAuthConfig,
  type TelegramCallbackQuery,
  type TelegramMessage,
  type TelegramUpdate
} from "./auth.js";
import {
  buildAcceptanceCard,
  buildAttentionCard,
  buildDeployUnknownCard,
  buildDestructiveConfirmCard,
  buildExternalGateCard,
  buildNeedsRescopeCard,
  buildOwnerInputCard,
  buildOwnerMigrationCard,
  buildRevisionDraftCard,
  decodeCallbackData,
  encodeCallbackData
} from "./cards.js";
import type { InlineKeyboardButton, TelegramBotClient } from "./client.js";
import { NonceStore } from "./nonce-store.js";
import {
  handleSubscriberCommand,
  type SubscriberCommandsApi
} from "./subscriber-commands.js";

export interface RevisionDraftItem {
  type: "text" | "photo";
  text?: string;
  file_id?: string;
  caption?: string;
  at: string;
}

export interface RevisionDraftRecord {
  run_id: string;
  chat_id: string;
  items: RevisionDraftItem[];
  updated_at: string;
}

export interface TelegramRunContext {
  run: PublicRunDto;
  package: PublicPackageDto;
  project: PublicProjectDto;
  protectedPaths?: string[];
  migrationFiles?: string[];
  rollbackCompatible?: boolean;
  openQuestions?: string[];
}

export interface DecideRunRequest {
  run_id: string;
  action:
    | "resume"
    | "pause"
    | "cancel"
    | "release_staging"
    | "approve_protected_paths"
    | "retry"
    | "rescope_restart"
    | "request_revision"
    | "ship"
    | "apply_expand_migrations"
    | "mark_shipped"
    | "submit_owner_input"
    | "rollback";
  idempotency_key: string;
  expected_commit_sha?: string | null;
  target_status?: string;
  actor?: string;
  source: string;
  comment?: string | null;
  confirm_nonce?: string | null;
  confirm_nonce_expires_at?: string | null;
  requires_expand_migration?: boolean;
  rollback_target_sha?: string | null;
}

export type DecideRunResult =
  | {
      ok: true;
      data: {
        idempotent: boolean;
        run: PublicRunDto;
        new_run?: PublicRunDto;
        staging_lock_released?: boolean;
      };
    }
  | {
      ok: false;
      status: number;
      code: string;
      error: string;
      confirm_nonce?: string;
      expires_at?: string;
    };

export interface MobilePendingCard {
  ctx: TelegramRunContext;
  reason: string;
  brief?: AcceptanceBrief;
}

export interface MobileOpenGate {
  gateId: string;
  projectName?: string;
  packageKey: string;
  label: string;
  description?: string | null;
  defaultDecision?: string | null;
  options?: string[];
  waitingOnKeys?: string[];
  isBlockingNow?: boolean;
}

export type MobileProviderHealthSummary = Omit<PublicProviderHealthDto, "updated_at"> & {
  updated_at?: string;
};

export interface MobileStatusSummary {
  queuePaused: QueuePausedStateSnapshot;
  draining: boolean;
  activeRunsCount: number;
  pendingDecisionRunsCount: number;
  openGatesCount: number;
  providers: MobileProviderHealthSummary[];
}

export type ActiveChatReplyTarget =
  | {
      kind: "gate_reply";
      gateId: string;
      packageKey?: string;
      label?: string;
      options?: string[];
    }
  | { kind: "owner_input"; runId: string; packageKey?: string };

export interface TelegramBridgeApi {
  getRunContext(runId: string): Promise<TelegramRunContext | null>;
  findAwaitingOwnerInputRun?(): Promise<TelegramRunContext | null>;
  decideRun(input: DecideRunRequest): Promise<DecideRunResult>;
  satisfyGate(input: {
    gate_id: string;
    satisfied_by: string;
    resolution_note?: string | null;
  }): Promise<{ ok: boolean; error?: string }>;
  getRevisionDraft(runId: string): Promise<RevisionDraftRecord | null>;
  findActiveRevisionDraftByChat(chatId: string): Promise<RevisionDraftRecord | null>;
  saveRevisionDraft(input: {
    run_id: string;
    chat_id: string;
    items: RevisionDraftItem[];
    append?: boolean;
  }): Promise<RevisionDraftRecord>;
  deleteRevisionDraft(runId: string): Promise<void>;
  getMobileStatusSummary?(): Promise<MobileStatusSummary>;
  listPendingCardsAndGates?(options?: { includeFutureGates?: boolean }): Promise<{
    cards: MobilePendingCard[];
    openGates: MobileOpenGate[];
    futureGatesCount?: number;
  }>;
  setQueuePaused?(input: {
    paused: boolean;
    actor: string;
    reason?: string | null;
  }): Promise<{ ok: true; queue_paused: QueuePausedStateSnapshot } | { ok: false; error: string }>;
  checkProdStatus?(runId: string): Promise<{ summary: string }>;
  verifyRollbackCompatible?(runId: string): Promise<boolean>;
  executeRollback?(runId: string): Promise<{ ok: boolean; summary: string }>;
}

export interface TelegramAcceptanceBridgeOptions {
  telegramClient: TelegramBotClient;
  authConfig: TelegramAuthConfig;
  api: TelegramBridgeApi;
  subscriberApi?: SubscriberCommandsApi;
  portalBaseUrl?: string | null;
  nonceStore?: NonceStore;
  destructiveNonceTtlMs?: number;
  maxRevisionRounds?: number;
  adminPublicUrl?: string | null;
  redactor?: SecretRedactor;
}

export interface BridgeHandleResult {
  handled: boolean;
  reason?: string;
}

export class TelegramAcceptanceBridge {
  private readonly tg: TelegramBotClient;
  private readonly authConfig: TelegramAuthConfig;
  private readonly api: TelegramBridgeApi;
  private readonly subscriberApi: SubscriberCommandsApi | null;
  private readonly portalBaseUrl: string | null;
  private readonly nonceStore: NonceStore;
  private readonly destructiveNonceTtlMs: number;
  private readonly maxRevisionRounds: number;
  private readonly adminPublicUrl: string | null;
  private readonly redactor: SecretRedactor;
  private readonly activeReplyTargets = new Map<string, ActiveChatReplyTarget>();

  constructor(options: TelegramAcceptanceBridgeOptions) {
    this.tg = options.telegramClient;
    this.authConfig = options.authConfig;
    this.api = options.api;
    this.subscriberApi = options.subscriberApi ?? null;
    this.portalBaseUrl = options.portalBaseUrl ?? null;
    this.nonceStore = options.nonceStore ?? new NonceStore();
    this.destructiveNonceTtlMs = options.destructiveNonceTtlMs ?? 120_000;
    this.maxRevisionRounds = options.maxRevisionRounds ?? 3;
    this.adminPublicUrl = options.adminPublicUrl ?? null;
    this.redactor = options.redactor ?? new SecretRedactor();
  }

  async sendOwnerInputCard(chatId: string | number, ctx: TelegramRunContext): Promise<void> {
    const card = buildOwnerInputCard(
      {
        run: ctx.run,
        package: ctx.package,
        project: ctx.project,
        openQuestions: ctx.openQuestions ?? []
      },
      this.redactor
    );
    await this.tg.sendMessage({ chatId, text: card.text, replyMarkup: card.replyMarkup });
  }

  async sendAcceptanceCard(
    chatId: string | number,
    ctx: TelegramRunContext,
    brief: AcceptanceBrief
  ): Promise<void> {
    if (brief.userVisibleChanges !== false) {
      if (brief.screenshots.desktopPath) {
        await this.tg
          .sendPhoto({
            chatId,
            photo: brief.screenshots.desktopPath,
            caption: `[${ctx.project.name}] ${ctx.package.key} - desktop`
          })
          .catch(() => undefined);
      }
      if (brief.screenshots.mobilePath) {
        await this.tg
          .sendPhoto({
            chatId,
            photo: brief.screenshots.mobilePath,
            caption: `[${ctx.project.name}] ${ctx.package.key} - mobile`
          })
          .catch(() => undefined);
      }
    }

    const card = buildAcceptanceCard(
      { run: ctx.run, package: ctx.package, project: ctx.project, brief },
      this.redactor
    );
    await this.tg.sendMessage({ chatId, text: card.text, replyMarkup: card.replyMarkup });
  }

  async sendOwnerMigrationCard(
    chatId: string | number,
    ctx: TelegramRunContext,
    reasons?: readonly string[]
  ): Promise<void> {
    const card = buildOwnerMigrationCard(
      {
        run: ctx.run,
        package: ctx.package,
        project: ctx.project,
        migrationFiles: ctx.migrationFiles ?? [],
        reasons
      },
      this.redactor
    );
    await this.tg.sendMessage({ chatId, text: card.text, replyMarkup: card.replyMarkup });
  }

  async sendAttentionCard(
    chatId: string | number,
    ctx: TelegramRunContext,
    reason: string
  ): Promise<void> {
    const card = buildAttentionCard(
      {
        run: ctx.run,
        package: ctx.package,
        project: ctx.project,
        reason,
        protectedPaths: ctx.protectedPaths,
        adminPublicUrl: this.adminPublicUrl
      },
      this.redactor
    );
    await this.tg.sendMessage({ chatId, text: card.text, replyMarkup: card.replyMarkup });
  }

  async sendNeedsRescopeCard(
    chatId: string | number,
    ctx: TelegramRunContext,
    reason: string
  ): Promise<void> {
    const card = buildNeedsRescopeCard(
      { run: ctx.run, package: ctx.package, project: ctx.project, reason },
      this.redactor
    );
    await this.tg.sendMessage({ chatId, text: card.text, replyMarkup: card.replyMarkup });
  }

  async sendDeployUnknownCard(
    chatId: string | number,
    ctx: TelegramRunContext,
    reason?: string
  ): Promise<void> {
    const compatible =
      !ctx.run.has_contract_migration &&
      (this.api.verifyRollbackCompatible
        ? await this.api.verifyRollbackCompatible(ctx.run.id)
        : Boolean(ctx.rollbackCompatible));
    const card = buildDeployUnknownCard(
      {
        run: ctx.run,
        package: ctx.package,
        project: ctx.project,
        rollbackCompatible: compatible,
        reason
      },
      this.redactor
    );
    await this.tg.sendMessage({ chatId, text: card.text, replyMarkup: card.replyMarkup });
  }

  async sendExternalGateCard(
    chatId: string | number,
    input: MobileOpenGate
  ): Promise<void> {
    const card = buildExternalGateCard(input, this.redactor);
    await this.tg.sendMessage({ chatId, text: card.text, replyMarkup: card.replyMarkup });
  }

  async handleUpdate(update: TelegramUpdate): Promise<BridgeHandleResult> {
    // Route private subscriber commands (/start sub_*, /unsubscribe, /stop, /feedback)
    // strictly BEFORE owner authorization into the isolated subscriber-commands module.
    if (this.subscriberApi) {
      const subResult = await handleSubscriberCommand(update, {
        telegramClient: this.tg,
        api: this.subscriberApi,
        portalBaseUrl: this.portalBaseUrl
      });
      if (subResult.handled) {
        return subResult;
      }
    }

    const auth = authorizeTelegramUpdate(update, this.authConfig);
    if (!auth.allowed) {
      // Strictly silent ignore for unauthorized users/chats (no reply, no DB mutation)
      return { handled: false, reason: "unauthorized" };
    }

    if (auth.updateType === "callback_query" && update.callback_query) {
      return this.handleCallbackQuery(update.callback_query, auth.chatId, auth.userId);
    }

    if (auth.updateType === "message" && update.message) {
      return this.handleMessage(update.message, auth.chatId, auth.userId);
    }

    return { handled: false, reason: "ignored" };
  }

  private resolveAdminLink(): string | null {
    if (!this.adminPublicUrl) return null;
    const cleaned = this.adminPublicUrl.trim().replace(/\/+$/, "");
    if (!/^https?:\/\//i.test(cleaned)) return null;
    return cleaned.endsWith("/admin") ? cleaned : `${cleaned}/admin`;
  }

  private isTelegramInlineButtonPublicUrl(rawUrl: string): boolean {
    let parsed: URL;
    try {
      parsed = new URL(rawUrl);
    } catch {
      return false;
    }
    if (parsed.protocol !== "https:") return false;
    const host = parsed.hostname.replace(/^\[|\]$/g, "").toLowerCase();
    if (!host || net.isIP(host) !== 0) return false;
    if (
      host === "localhost" ||
      host.endsWith(".localhost") ||
      host.endsWith(".local") ||
      host.endsWith(".internal")
    ) {
      return false;
    }
    return host.includes(".");
  }

  private clearRunReplyTarget(chatId: string, runId: string): void {
    const cur = this.activeReplyTargets.get(chatId);
    if (cur?.kind === "owner_input" && cur.runId === runId) {
      this.activeReplyTargets.delete(chatId);
    }
  }

  private async handleCancelCommand(chatId: string): Promise<BridgeHandleResult> {
    const hadTarget = this.activeReplyTargets.delete(chatId);
    const activeDraft = await this.api.findActiveRevisionDraftByChat(chatId);
    if (activeDraft) {
      await this.api.deleteRevisionDraft(activeDraft.run_id);
    }
    const text =
      hadTarget || activeDraft
        ? "Активный режим ввода и черновик правок сброшены. Сам запуск остаётся без изменений."
        : "Сейчас нет активного режима ввода или черновика правок.";
    await this.tg.sendMessage({ chatId, text });
    return { handled: true, reason: "input_cancelled" };
  }

  private async sendHelpMessage(chatId: string): Promise<BridgeHandleResult> {
    const adminLink = this.resolveAdminLink();
    const lines = [
      "[ShipQueue] Мобильный пульт конвейера",
      "",
      "Команды:",
      "/status - сводка очереди, активных потоков и квот",
      "/pending - показать все пакеты, ожидающие вашего решения",
      "/gates - актуальные внешние гейты (/gates all - включая будущие)",
      "/pause [причина] - поставить конвейер на глобальную паузу",
      "/resume - снять конвейер с глобальной паузы",
      "/cancel - сбросить режим ввода ответа или черновик правок",
      "/help - список команд"
    ];
    if (adminLink) {
      lines.push("", `Веб-доска: ${adminLink}`);
    }
    const rows: InlineKeyboardButton[][] = [
      [{ text: "Статус очереди", callback_data: encodeCallbackData({ op: "st" }) }]
    ];
    if (adminLink && this.isTelegramInlineButtonPublicUrl(adminLink)) {
      rows.push([{ text: "Открыть /admin", url: adminLink }]);
    }
    await this.tg.sendMessage({
      chatId,
      text: this.redactor.redactString(lines.join("\n")),
      replyMarkup: { inline_keyboard: rows }
    });
    return { handled: true, reason: "help_sent" };
  }

  private async sendStatusSummary(chatId: string): Promise<BridgeHandleResult> {
    if (!this.api.getMobileStatusSummary) {
      await this.tg.sendMessage({
        chatId,
        text: "Сводка статуса очереди недоступна в текущей конфигурации раннера."
      });
      return { handled: true, reason: "status_not_configured" };
    }

    const summary = await this.api.getMobileStatusSummary();
    const adminLink = this.resolveAdminLink();
    const queueLabel = summary.queuePaused.paused
      ? `на паузе${summary.queuePaused.reason ? ` (${summary.queuePaused.reason})` : ""}`
      : summary.draining
        ? "дренируется перед обновлением"
        : "работает";

    const lines = [
      "[ShipQueue] Статус конвейера",
      `Очередь: ${queueLabel}`,
      `В работе: ${summary.activeRunsCount}`,
      `Ждут решения: ${summary.pendingDecisionRunsCount}`,
      `Открытых гейтов: ${summary.openGatesCount}`
    ];

    if (summary.providers.length > 0) {
      lines.push("", "Пулы моделей:");
      for (const pool of summary.providers) {
        const quotas: string[] = [];
        if (pool.remaining_5h_pct != null) quotas.push(`5ч ${pool.remaining_5h_pct}%`);
        if (pool.remaining_weekly_pct != null) quotas.push(`нед ${pool.remaining_weekly_pct}%`);
        const quotaSuffix = quotas.length > 0 ? ` (${quotas.join(", ")})` : "";
        lines.push(`- ${pool.pool_id}: ${pool.status}${quotaSuffix}`);
      }
    }

    if (adminLink) {
      lines.push("", `Панель: ${adminLink}`);
    }

    const rows: InlineKeyboardButton[][] = [
      [
        summary.queuePaused.paused
          ? { text: "Возобновить очередь", callback_data: encodeCallbackData({ op: "qr" }) }
          : { text: "Пауза очереди", callback_data: encodeCallbackData({ op: "qp" }) }
      ],
      [
        {
          text: `Открытые гейты (${summary.openGatesCount})`,
          callback_data: encodeCallbackData({ op: "gl" })
        },
        {
          text: `Ждут решения (${summary.pendingDecisionRunsCount})`,
          callback_data: encodeCallbackData({ op: "pl" })
        }
      ]
    ];
    if (adminLink && this.isTelegramInlineButtonPublicUrl(adminLink)) {
      rows.push([{ text: "Открыть /admin", url: adminLink }]);
    }

    await this.tg.sendMessage({
      chatId,
      text: this.redactor.redactString(lines.join("\n")),
      replyMarkup: { inline_keyboard: rows }
    });
    return { handled: true, reason: "status_sent" };
  }

  private async sendOpenGatesList(
    chatId: string,
    includeAll = false
  ): Promise<BridgeHandleResult> {
    if (!this.api.listPendingCardsAndGates) {
      await this.tg.sendMessage({
        chatId,
        text: "Чтение внешних гейтов недоступно в текущей конфигурации раннера."
      });
      return { handled: true, reason: "gates_not_configured" };
    }

    const res = await this.api.listPendingCardsAndGates({ includeFutureGates: true });
    const isGateBlocking = (g: MobileOpenGate): boolean =>
      g.isBlockingNow ?? ((g.waitingOnKeys?.length ?? 0) === 0);
    const blockingGates = res.openGates.filter(isGateBlocking);
    const futureGates = res.openGates.filter((g) => !isGateBlocking(g));
    const futureCount =
      futureGates.length > 0 ? futureGates.length : (res.futureGatesCount ?? 0);

    if (!includeAll) {
      if (blockingGates.length === 0) {
        if (futureCount > 0) {
          await this.tg.sendMessage({
            chatId,
            text: `Сейчас ни один вопрос не держит очередь (в будущих пакетах дальше по очереди есть ${futureCount} развилок - отвечать на них пока не нужно. Отправьте /gates all, если хотите посмотреть или предзаполнить их заранее).`
          });
          return { handled: true, reason: "gates_future_only" };
        }
        await this.tg.sendMessage({
          chatId,
          text: "Открытых внешних гейтов сейчас нет."
        });
        return { handled: true, reason: "gates_empty" };
      }

      for (const gate of blockingGates) {
        await this.sendExternalGateCard(chatId, gate);
      }
      return { handled: true, reason: "gates_sent" };
    }

    const orderedGates = [...blockingGates, ...futureGates];
    if (orderedGates.length === 0) {
      await this.tg.sendMessage({
        chatId,
        text: "Открытых внешних гейтов сейчас нет."
      });
      return { handled: true, reason: "gates_empty" };
    }

    for (const gate of orderedGates) {
      await this.sendExternalGateCard(chatId, gate);
    }
    return { handled: true, reason: "gates_sent" };
  }

  private async sendPendingDecisionsList(chatId: string): Promise<BridgeHandleResult> {
    if (!this.api.listPendingCardsAndGates) {
      await this.tg.sendMessage({
        chatId,
        text: "Список ожидающих пакетов недоступен в текущей конфигурации раннера."
      });
      return { handled: true, reason: "pending_not_configured" };
    }

    const { cards } = await this.api.listPendingCardsAndGates();
    const actionable = cards.filter((c) => c.ctx.run.status !== "WAITING_QUOTA");
    if (actionable.length === 0) {
      await this.tg.sendMessage({
        chatId,
        text: "Сейчас ни один пакет не ждёт решения."
      });
      return { handled: true, reason: "pending_empty" };
    }

    for (const item of actionable) {
      const { ctx, reason, brief } = item;
      switch (ctx.run.status) {
        case "AWAITING_OWNER_INPUT":
          await this.sendOwnerInputCard(chatId, ctx);
          break;
        case "AWAITING_ACCEPTANCE":
          if (brief) {
            await this.sendAcceptanceCard(chatId, ctx, brief);
          } else {
            await this.sendAttentionCard(chatId, ctx, reason);
          }
          break;
        case "AWAITING_OWNER_MIGRATION":
          await this.sendOwnerMigrationCard(chatId, ctx);
          break;
        case "NEEDS_RESCOPE":
          await this.sendNeedsRescopeCard(chatId, ctx, reason);
          break;
        case "DEPLOY_UNKNOWN":
          await this.sendDeployUnknownCard(chatId, ctx, reason);
          break;
        default:
          await this.sendAttentionCard(chatId, ctx, reason);
          break;
      }
    }
    return { handled: true, reason: "pending_sent" };
  }

  private async handleSetQueuePaused(
    chatId: string,
    userId: string,
    paused: boolean,
    reason?: string
  ): Promise<BridgeHandleResult> {
    if (!this.api.setQueuePaused) {
      await this.tg.sendMessage({
        chatId,
        text: "Управление глобальной паузой недоступно в текущей конфигурации раннера."
      });
      return { handled: true, reason: "queue_pause_not_configured" };
    }

    const trimmedReason = reason?.trim() || null;
    const res = await this.api.setQueuePaused({
      paused,
      actor: `telegram:${userId}`,
      reason: trimmedReason
    });

    if (!res.ok) {
      await this.tg.sendMessage({
        chatId,
        text: this.redactor.redactString(`Не удалось обновить статус очереди: ${res.error}`)
      });
      return { handled: true, reason: "queue_pause_error" };
    }

    if (paused) {
      const suffix = res.queue_paused.reason ? ` Причина: ${res.queue_paused.reason}.` : "";
      await this.tg.sendMessage({
        chatId,
        text: this.redactor.redactString(
          `Конвейер поставлен на глобальную паузу - новые пакеты не берутся в работу.${suffix}`
        ),
        replyMarkup: {
          inline_keyboard: [
            [{ text: "Возобновить очередь", callback_data: encodeCallbackData({ op: "qr" }) }]
          ]
        }
      });
      return { handled: true, reason: "queue_paused" };
    }

    await this.tg.sendMessage({
      chatId,
      text: "Глобальная пауза снята - очередь снова берёт пакеты в работу.",
      replyMarkup: {
        inline_keyboard: [
          [{ text: "Статус очереди", callback_data: encodeCallbackData({ op: "st" }) }]
        ]
      }
    });
    return { handled: true, reason: "queue_resumed" };
  }

  private async resolveAwaitingOwnerInputRuns(): Promise<TelegramRunContext[]> {
    if (this.api.listPendingCardsAndGates) {
      const { cards } = await this.api.listPendingCardsAndGates();
      const awaiting = cards
        .filter((c) => c.ctx.run.status === "AWAITING_OWNER_INPUT")
        .map((c) => c.ctx);
      if (awaiting.length > 0) {
        return awaiting;
      }
    }
    if (this.api.findAwaitingOwnerInputRun) {
      const single = await this.api.findAwaitingOwnerInputRun();
      if (single && single.run.status === "AWAITING_OWNER_INPUT") {
        return [single];
      }
    }
    return [];
  }

  private async handleMessage(
    msg: TelegramMessage,
    chatId: string,
    userId: string
  ): Promise<BridgeHandleResult> {
    const nowIso = new Date().toISOString();
    const rawText = msg.text?.trim() ?? "";

    // 0. Bot slash commands (supports both /status and /status@BotName)
    if (rawText.startsWith("/")) {
      const cmdMatch = /^\/([a-z_]+)(?:@[a-z0-9_]+)?(?:\s+([\s\S]*))?$/i.exec(rawText);
      const command = cmdMatch?.[1]?.toLowerCase() ?? "";
      const cmdArgs = cmdMatch?.[2]?.trim() ?? "";

      switch (command) {
        case "status":
          return this.sendStatusSummary(chatId);
        case "gates": {
          const includeAll = cmdArgs.toLowerCase() === "all";
          return this.sendOpenGatesList(chatId, includeAll);
        }
        case "pending":
          return this.sendPendingDecisionsList(chatId);
        case "pause":
          return this.handleSetQueuePaused(chatId, userId, true, cmdArgs || undefined);
        case "resume":
          return this.handleSetQueuePaused(chatId, userId, false);
        case "cancel":
          return this.handleCancelCommand(chatId);
        case "help":
        case "start":
          return this.sendHelpMessage(chatId);
        default:
          await this.tg.sendMessage({
            chatId,
            text: "Неизвестная команда. Отправьте /help для списка доступных команд."
          });
          return { handled: true, reason: "unknown_command" };
      }
    }

    const activeTarget = this.activeReplyTargets.get(chatId);

    // 1a. Explicit gate textual reply mode ("gr") - strictly higher priority than revision_draft
    if (activeTarget?.kind === "gate_reply" && rawText.length > 0 && !rawText.startsWith("/")) {
      let gateOptions = activeTarget.options;
      if (!gateOptions && this.api.listPendingCardsAndGates && /^[1-9]\d*$/.test(rawText)) {
        const pending = await this.api
          .listPendingCardsAndGates({ includeFutureGates: true })
          .catch(() => null);
        gateOptions = pending?.openGates.find((g) => g.gateId === activeTarget.gateId)?.options;
      }

      let resolvedNote = rawText;
      if (gateOptions && gateOptions.length > 0 && /^[1-9]\d*$/.test(rawText)) {
        const optionIdx = Number.parseInt(rawText, 10) - 1;
        if (optionIdx >= 0 && optionIdx < gateOptions.length) {
          resolvedNote = gateOptions[optionIdx]!;
        }
      }

      const res = await this.api.satisfyGate({
        gate_id: activeTarget.gateId,
        satisfied_by: `telegram:${userId}`,
        resolution_note: this.redactor.redactString(resolvedNote)
      });
      if (res.ok) {
        this.activeReplyTargets.delete(chatId);
        await this.tg.sendMessage({
          chatId,
          text: "Решение сохранено, гейт закрыт."
        });
        return { handled: true, reason: "gate_reply_satisfied" };
      }
      await this.tg.sendMessage({
        chatId,
        text: this.redactor.redactString(
          `Не удалось закрыть гейт: ${res.error ?? "ошибка сервера"}`
        )
      });
      return { handled: true, reason: "gate_reply_error" };
    }

    // 1b. Explicit targeted AWAITING_OWNER_INPUT mode ("oi") - strictly higher priority than revision_draft
    if (activeTarget?.kind === "owner_input" && rawText.length > 0 && !rawText.startsWith("/")) {
      const targetedCtx = await this.api.getRunContext(activeTarget.runId);
      const targetLabel =
        targetedCtx?.package.key ?? activeTarget.packageKey ?? activeTarget.runId.slice(0, 8);
      const res = await this.api.decideRun({
        run_id: activeTarget.runId,
        action: "submit_owner_input",
        idempotency_key: `tg:owner_input:${activeTarget.runId}:${msg.message_id}`,
        actor: `telegram:${userId}`,
        source: "telegram",
        comment: this.redactor.redactString(rawText)
      });
      if (res.ok) {
        this.activeReplyTargets.delete(chatId);
        await this.tg.sendMessage({
          chatId,
          text: `Ответ принят для ${targetLabel}. Повторный аудит поставлен в очередь.`
        });
        return { handled: true, reason: "owner_input_submitted" };
      }
      await this.tg.sendMessage({ chatId, text: `Ошибка принятия ответа: ${res.error}` });
      return { handled: true, reason: "owner_input_error" };
    }

    // 2. Check persistent revision_drafts in DB for this chat (survives runner restarts)
    const activeDraft = await this.api.findActiveRevisionDraftByChat(chatId);
    if (activeDraft) {
      const incomingItems: RevisionDraftItem[] = [];
      if (msg.photo && msg.photo.length > 0) {
        const largest = msg.photo[msg.photo.length - 1]!;
        incomingItems.push({
          type: "photo",
          file_id: largest.file_id,
          caption: msg.caption ? this.redactor.redactString(msg.caption) : undefined,
          at: nowIso
        });
      } else if (rawText.length > 0 && !rawText.startsWith("/")) {
        incomingItems.push({
          type: "text",
          text: this.redactor.redactString(rawText),
          at: nowIso
        });
      }

      if (incomingItems.length === 0) {
        return { handled: false, reason: "empty_message" };
      }

      const saved = await this.api.saveRevisionDraft({
        run_id: activeDraft.run_id,
        chat_id: chatId,
        items: incomingItems,
        append: true
      });
      const ctx = await this.api.getRunContext(activeDraft.run_id);
      if (ctx) {
        const card = buildRevisionDraftCard(
          { run: ctx.run, package: ctx.package, project: ctx.project, itemCount: saved.items.length },
          this.redactor
        );
        await this.tg.sendMessage({ chatId, text: card.text, replyMarkup: card.replyMarkup });
      }
      return { handled: true, reason: "revision_draft_appended" };
    }

    // 3. Implicit single AWAITING_OWNER_INPUT run (or ambiguity hint when multiple await)
    if (rawText.length > 0 && !rawText.startsWith("/")) {
      const awaitingRuns = await this.resolveAwaitingOwnerInputRuns();
      if (awaitingRuns.length === 1) {
        const awaitingCtx = awaitingRuns[0]!;
        const res = await this.api.decideRun({
          run_id: awaitingCtx.run.id,
          action: "submit_owner_input",
          idempotency_key: `tg:owner_input:${awaitingCtx.run.id}:${msg.message_id}`,
          actor: `telegram:${userId}`,
          source: "telegram",
          comment: this.redactor.redactString(rawText)
        });
        if (res.ok) {
          await this.tg.sendMessage({
            chatId,
            text: `Ответ принят для ${awaitingCtx.package.key}. Повторный аудит поставлен в очередь.`
          });
          return { handled: true, reason: "owner_input_submitted" };
        }
        await this.tg.sendMessage({ chatId, text: `Ошибка принятия ответа: ${res.error}` });
        return { handled: true, reason: "owner_input_error" };
      }

      if (awaitingRuns.length > 1) {
        const listLines = awaitingRuns.map(
          (item) => `- [${item.project.name}] ${item.package.key}: ${item.package.title}`
        );
        await this.tg.sendMessage({
          chatId,
          text: this.redactor.redactString(
            [
              "Сейчас ответа владельца ждут несколько пакетов:",
              ...listLines,
              "",
              "Нажмите «Ответить на вопросы» на нужной карточке (или вызовите /pending), чтобы привязать ответ к конкретному запуску."
            ].join("\n")
          )
        });
        return { handled: true, reason: "owner_input_ambiguous" };
      }
    }

    return { handled: false, reason: "no_active_prompt" };
  }

  private async handleCallbackQuery(
    cb: TelegramCallbackQuery,
    chatId: string,
    userId: string
  ): Promise<BridgeHandleResult> {
    const parsed = cb.data ? decodeCallbackData(cb.data) : null;
    if (!parsed) {
      await this.tg.answerCallbackQuery({
        callbackQueryId: cb.id,
        text: "Некорректная кнопка",
        showAlert: true
      });
      return { handled: false, reason: "invalid_callback_data" };
    }

    const msgTag = cb.message?.message_id ? String(cb.message.message_id) : cb.id;
    const actor = `telegram:${userId}`;

    // External gate closure without text
    if (parsed.op === "gt") {
      const res = await this.api.satisfyGate({ gate_id: parsed.id, satisfied_by: actor });
      if (res.ok) {
        const curTarget = this.activeReplyTargets.get(chatId);
        if (curTarget?.kind === "gate_reply" && curTarget.gateId === parsed.id) {
          this.activeReplyTargets.delete(chatId);
        }
        await this.tg.answerCallbackQuery({ callbackQueryId: cb.id, text: "Гейт закрыт" });
        await this.tg.sendMessage({ chatId, text: `Ручной гейт ${parsed.id.slice(0, 8)} закрыт.` });
        return { handled: true, reason: "gate_satisfied" };
      }
      await this.tg.answerCallbackQuery({
        callbackQueryId: cb.id,
        text: res.error ?? "Не удалось закрыть гейт",
        showAlert: true
      });
      return { handled: true, reason: "gate_error" };
    }

    // External gate textual reply mode
    if (parsed.op === "gr") {
      let packageKey: string | undefined;
      let label: string | undefined;
      let options: string[] | undefined;
      if (this.api.listPendingCardsAndGates) {
        const pending = await this.api
          .listPendingCardsAndGates({ includeFutureGates: true })
          .catch(() => null);
        const found = pending?.openGates.find((g) => g.gateId === parsed.id);
        packageKey = found?.packageKey;
        label = found?.label;
        options = found?.options;
      }
      this.activeReplyTargets.set(chatId, {
        kind: "gate_reply",
        gateId: parsed.id,
        packageKey,
        label,
        options
      });
      await this.tg.answerCallbackQuery({ callbackQueryId: cb.id, text: "Жду текст решения" });
      const header =
        packageKey || label
          ? `Гейт${packageKey ? ` (${packageKey})` : ""}${label ? `: ${label}` : ""}\n`
          : "";
      const optionsHint =
        options && options.length > 0
          ? `\nМожно отправить просто номер готового варианта (1-${options.length}):\n${options
              .map((opt, idx) => `${idx + 1}) ${opt}`)
              .join("\n")}`
          : "";
      await this.tg.sendMessage({
        chatId,
        text: this.redactor.redactString(
          `${header}Напишите решение для гейта одним сообщением - я передам его агенту и закрою гейт.${optionsHint}`
        ),
        replyMarkup: {
          inline_keyboard: [
            [{ text: "Отменить ввод", callback_data: encodeCallbackData({ op: "cx" }) }]
          ]
        }
      });
      return { handled: true, reason: "gate_reply_prompted" };
    }

    // Cancel active text reply mode
    if (parsed.op === "cx") {
      this.activeReplyTargets.delete(chatId);
      await this.tg.answerCallbackQuery({ callbackQueryId: cb.id, text: "Ввод отменён" });
      await this.tg.sendMessage({ chatId, text: "Режим ожидания ответа отменён." });
      return { handled: true, reason: "reply_cancelled" };
    }

    // Mobile dashboard quick actions
    if (parsed.op === "qp") {
      await this.tg.answerCallbackQuery({ callbackQueryId: cb.id, text: "Ставлю на паузу" });
      return this.handleSetQueuePaused(chatId, userId, true);
    }
    if (parsed.op === "qr") {
      await this.tg.answerCallbackQuery({ callbackQueryId: cb.id, text: "Возобновляю очередь" });
      return this.handleSetQueuePaused(chatId, userId, false);
    }
    if (parsed.op === "gl") {
      await this.tg.answerCallbackQuery({ callbackQueryId: cb.id });
      return this.sendOpenGatesList(chatId);
    }
    if (parsed.op === "pl") {
      await this.tg.answerCallbackQuery({ callbackQueryId: cb.id });
      return this.sendPendingDecisionsList(chatId);
    }
    if (parsed.op === "st") {
      await this.tg.answerCallbackQuery({ callbackQueryId: cb.id });
      return this.sendStatusSummary(chatId);
    }

    const ctx = await this.api.getRunContext(parsed.id);
    if (!ctx) {
      await this.tg.answerCallbackQuery({
        callbackQueryId: cb.id,
        text: "Запуск не найден",
        showAlert: true
      });
      return { handled: true, reason: "run_not_found" };
    }

    if (parsed.op === "oi") {
      if (ctx.run.status !== "AWAITING_OWNER_INPUT") {
        await this.tg.answerCallbackQuery({
          callbackQueryId: cb.id,
          text: `Запуск уже не ждёт ответа (статус: ${ctx.run.status})`,
          showAlert: true
        });
        return { handled: true, reason: "owner_input_not_awaiting" };
      }
      this.activeReplyTargets.set(chatId, {
        kind: "owner_input",
        runId: ctx.run.id,
        packageKey: ctx.package.key
      });
      await this.tg.answerCallbackQuery({ callbackQueryId: cb.id, text: "Жду ваш ответ" });
      await this.tg.sendMessage({
        chatId,
        text: this.redactor.redactString(
          `Напишите ответ на вопросы аудита для пакета ${ctx.package.key} одним сообщением - я передам его в аудит.`
        ),
        replyMarkup: {
          inline_keyboard: [
            [{ text: "Отменить ввод", callback_data: encodeCallbackData({ op: "cx" }) }]
          ]
        }
      });
      return { handled: true, reason: "owner_input_prompted" };
    }

    switch (parsed.op) {
      case "sh": {
        this.clearRunReplyTarget(chatId, ctx.run.id);
        const currentSha = ctx.run.head_commit_sha ?? "";
        if (!currentSha || !parsed.sha || !currentSha.toLowerCase().startsWith(parsed.sha)) {
          await this.tg.answerCallbackQuery({
            callbackQueryId: cb.id,
            text: "Устаревший коммит - кнопка больше не актуальна",
            showAlert: true
          });
          return { handled: true, reason: "stale_commit_sha" };
        }

        if (ctx.run.has_contract_migration) {
          await this.tg.answerCallbackQuery({
            callbackQueryId: cb.id,
            text: "Контрактная миграция - автовыкат запрещён, используйте ручной runbook",
            showAlert: true
          });
          return { handled: true, reason: "CONTRACT_MIGRATION_MANUAL_ONLY" };
        }

        // Destructive gate requires 2-step confirmation with server-issued single-use nonce bound to (chatId, userId)
        if (ctx.package.destructive_gate) {
          const challengeRes = await this.api.decideRun({
            run_id: ctx.run.id,
            action: "ship",
            expected_commit_sha: currentSha,
            idempotency_key: `tg:ship_challenge:${ctx.run.id}:${currentSha}:${msgTag}`,
            actor,
            source: "telegram"
          });
          if (
            !challengeRes.ok &&
            challengeRes.code === "DESTRUCTIVE_CONFIRMATION_REQUIRED" &&
            challengeRes.confirm_nonce
          ) {
            const serverExpiresMs = challengeRes.expires_at
              ? Date.parse(challengeRes.expires_at)
              : NaN;
            const ttlMs =
              !Number.isNaN(serverExpiresMs) && serverExpiresMs > Date.now()
                ? Math.min(this.destructiveNonceTtlMs, serverExpiresMs - Date.now())
                : this.destructiveNonceTtlMs;
            const bound = this.nonceStore.createNonce({
              nonce: challengeRes.confirm_nonce,
              runId: ctx.run.id,
              commitSha: currentSha,
              chatId,
              userId,
              ttlMs
            });
            const confirmCard = buildDestructiveConfirmCard(
              {
                run: ctx.run,
                package: ctx.package,
                project: ctx.project,
                nonce: bound.nonce,
                ttlSec: Math.ceil(ttlMs / 1000)
              },
              this.redactor
            );
            await this.tg.answerCallbackQuery({
              callbackQueryId: cb.id,
              text: "Требуется 2-й шаг подтверждения"
            });
            await this.tg.sendMessage({
              chatId,
              text: confirmCard.text,
              replyMarkup: confirmCard.replyMarkup
            });
            return { handled: true, reason: "destructive_confirm_requested" };
          }
          return this.replyDecision(
            cb.id,
            chatId,
            challengeRes,
            `Выкат ${ctx.package.key} в прод запущен.`
          );
        }

        const res = await this.api.decideRun({
          run_id: ctx.run.id,
          action: "ship",
          expected_commit_sha: currentSha,
          idempotency_key: `tg:ship:${ctx.run.id}:${currentSha}:${msgTag}`,
          actor,
          source: "telegram"
        });
        return this.replyDecision(cb.id, chatId, res, `Выкат ${ctx.package.key} в прод запущен.`);
      }

      case "cs": {
        this.clearRunReplyTarget(chatId, ctx.run.id);
        const currentSha = ctx.run.head_commit_sha ?? "";
        const consumed = this.nonceStore.consumeNonce({
          nonce: parsed.nonce ?? "",
          runId: ctx.run.id,
          commitSha: currentSha,
          chatId,
          userId
        });
        if (!consumed.ok) {
          const alertText =
            consumed.reason === "expired"
              ? "Срок подтверждения истёк - нажмите «В прод» заново"
              : "Неверный, чужой или уже использованный код подтверждения";
          await this.tg.answerCallbackQuery({
            callbackQueryId: cb.id,
            text: alertText,
            showAlert: true
          });
          return { handled: true, reason: `nonce_${consumed.reason}` };
        }

        const res = await this.api.decideRun({
          run_id: ctx.run.id,
          action: "ship",
          expected_commit_sha: currentSha,
          confirm_nonce: parsed.nonce,
          idempotency_key: `tg:ship_confirm:${ctx.run.id}:${currentSha}:${parsed.nonce}`,
          actor,
          source: "telegram"
        });
        return this.replyDecision(
          cb.id,
          chatId,
          res,
          `Подтверждённый выкат ${ctx.package.key} в прод запущен.`
        );
      }

      case "rv": {
        this.activeReplyTargets.delete(chatId);
        const existing = await this.api.getRevisionDraft(ctx.run.id);
        const saved = await this.api.saveRevisionDraft({
          run_id: ctx.run.id,
          chat_id: chatId,
          items: existing?.items ?? [],
          append: false
        });
        const card = buildRevisionDraftCard(
          { run: ctx.run, package: ctx.package, project: ctx.project, itemCount: saved.items.length },
          this.redactor
        );
        await this.tg.answerCallbackQuery({ callbackQueryId: cb.id, text: "Режим правок открыт" });
        await this.tg.sendMessage({ chatId, text: card.text, replyMarkup: card.replyMarkup });
        return { handled: true, reason: "revision_draft_opened" };
      }

      case "rs": {
        this.clearRunReplyTarget(chatId, ctx.run.id);
        const draft = await this.api.getRevisionDraft(ctx.run.id);
        if (!draft || draft.items.length === 0) {
          await this.tg.answerCallbackQuery({
            callbackQueryId: cb.id,
            text: "Черновик правок пуст - сначала пришлите текст или скриншот",
            showAlert: true
          });
          return { handled: true, reason: "revision_draft_empty" };
        }

        if (ctx.run.revision_no >= this.maxRevisionRounds) {
          const res = await this.api.decideRun({
            run_id: ctx.run.id,
            action: "retry",
            target_status: "NEEDS_RESCOPE",
            idempotency_key: `tg:needs_rescope:${ctx.run.id}:${msgTag}`,
            actor,
            source: "telegram",
            comment: `Превышен лимит раундов правок (${this.maxRevisionRounds})`
          });
          return this.replyDecision(
            cb.id,
            chatId,
            res,
            `Достигнут лимит правок (${this.maxRevisionRounds}) - пакет переведён в NEEDS_RESCOPE.`
          );
        }

        const res = await this.api.decideRun({
          run_id: ctx.run.id,
          action: "request_revision",
          idempotency_key: `tg:request_revision:${ctx.run.id}:${msgTag}`,
          actor,
          source: "telegram"
        });
        return this.replyDecision(
          cb.id,
          chatId,
          res,
          `Правки (${draft.items.length} шт.) отправлены в работу для ${ctx.package.key}.`
        );
      }

      case "ps": {
        this.clearRunReplyTarget(chatId, ctx.run.id);
        const res = await this.api.decideRun({
          run_id: ctx.run.id,
          action: "pause",
          idempotency_key: `tg:pause:${ctx.run.id}:${msgTag}`,
          actor,
          source: "telegram"
        });
        return this.replyDecision(cb.id, chatId, res, `Пакет ${ctx.package.key} поставлен на паузу.`);
      }

      case "cn": {
        this.clearRunReplyTarget(chatId, ctx.run.id);
        const res = await this.api.decideRun({
          run_id: ctx.run.id,
          action: "cancel",
          idempotency_key: `tg:cancel:${ctx.run.id}:${msgTag}`,
          actor,
          source: "telegram"
        });
        return this.replyDecision(cb.id, chatId, res, `Запуск ${ctx.package.key} отменён.`);
      }

      case "mg": {
        if (ctx.run.has_contract_migration) {
          await this.tg.answerCallbackQuery({
            callbackQueryId: cb.id,
            text: "Контрактные миграции запрещено запускать автоматически - только ручной runbook",
            showAlert: true
          });
          return { handled: true, reason: "contract_migration_blocked" };
        }
        const res = await this.api.decideRun({
          run_id: ctx.run.id,
          action: "apply_expand_migrations",
          idempotency_key: `tg:apply_expand:${ctx.run.id}:${msgTag}`,
          actor,
          source: "telegram"
        });
        return this.replyDecision(
          cb.id,
          chatId,
          res,
          `Применение expand-миграций и выкат ${ctx.package.key} запущены.`
        );
      }

      case "rm": {
        const action =
          ctx.run.status === "BLOCKED" || ctx.run.status === "CONFLICT_BLOCKED"
            ? "retry"
            : "resume";
        const res = await this.api.decideRun({
          run_id: ctx.run.id,
          action,
          idempotency_key: `tg:${action}:${ctx.run.id}:${msgTag}`,
          actor,
          source: "telegram"
        });
        return this.replyDecision(cb.id, chatId, res, `Работа по ${ctx.package.key} возобновлена.`);
      }

      case "rl": {
        const res = await this.api.decideRun({
          run_id: ctx.run.id,
          action: "release_staging",
          idempotency_key: `tg:release_staging:${ctx.run.id}:${msgTag}`,
          actor,
          source: "telegram"
        });
        return this.replyDecision(cb.id, chatId, res, `Стенд освобождён для ${ctx.project.name}.`);
      }

      case "ap": {
        const currentSha = ctx.run.head_commit_sha ?? "";
        const expectedSha =
          currentSha && parsed.sha && currentSha.toLowerCase().startsWith(parsed.sha)
            ? currentSha
            : (parsed.sha ?? "stale");
        const res = await this.api.decideRun({
          run_id: ctx.run.id,
          action: "approve_protected_paths",
          expected_commit_sha: expectedSha,
          idempotency_key: `tg:approve_protected:${ctx.run.id}:${expectedSha}:${msgTag}`,
          actor,
          source: "telegram"
        });
        return this.replyDecision(
          cb.id,
          chatId,
          res,
          `Защищённые пути одобрены для коммита ${expectedSha.slice(0, 12)}.`
        );
      }

      case "rr": {
        const res = await this.api.decideRun({
          run_id: ctx.run.id,
          action: "rescope_restart",
          idempotency_key: `tg:rescope_restart:${ctx.run.id}:${msgTag}`,
          actor,
          source: "telegram"
        });
        return this.replyDecision(
          cb.id,
          chatId,
          res,
          `Создан новый запуск для ${ctx.package.key} по обновлённому плану.`
        );
      }

      case "ck": {
        const summary = this.api.checkProdStatus
          ? (await this.api.checkProdStatus(ctx.run.id)).summary
          : `Статус запуска ${ctx.run.id.slice(0, 8)}: ${ctx.run.status}, rollback_target=${ctx.run.rollback_target_sha ?? "нет"}`;
        await this.tg.answerCallbackQuery({ callbackQueryId: cb.id, text: "Проверка выполнена" });
        await this.tg.sendMessage({ chatId, text: this.redactor.redactString(summary) });
        return { handled: true, reason: "prod_status_checked" };
      }

      case "rb": {
        if (ctx.run.status !== "DEPLOY_UNKNOWN") {
          await this.tg.answerCallbackQuery({
            callbackQueryId: cb.id,
            text: `Откат доступен только в статусе DEPLOY_UNKNOWN (текущий статус: ${ctx.run.status})`,
            showAlert: true
          });
          return { handled: true, reason: "rollback_invalid_status" };
        }

        const compatible =
          !ctx.run.has_contract_migration &&
          (this.api.verifyRollbackCompatible
            ? await this.api.verifyRollbackCompatible(ctx.run.id)
            : Boolean(ctx.rollbackCompatible));
        if (!compatible) {
          await this.tg.answerCallbackQuery({
            callbackQueryId: cb.id,
            text: "Откат заблокирован (has_contract_migration или несовместимый коммит)",
            showAlert: true
          });
          return { handled: true, reason: "rollback_blocked" };
        }

        if (!this.api.executeRollback) {
          const rollbackTarget = ctx.run.rollback_target_sha ?? "ROLLBACK_TARGET";
          await this.tg.answerCallbackQuery({
            callbackQueryId: cb.id,
            text: "Автоматический откат образа не настроен - выполните ручной откат",
            showAlert: true
          });
          await this.tg.sendMessage({
            chatId,
            text: this.redactor.redactString(
              `Автоматический откат образа для ${ctx.package.key} не настроен в раннере. Выполните ручной откат на коммит ${rollbackTarget}, затем выберите дальнейший статус запуска.`
            )
          });
          return { handled: true, reason: "rollback_not_configured" };
        }

        // Persist and claim idempotency lock via decideRun BEFORE executing external rollback side-effect
        const res = await this.api.decideRun({
          run_id: ctx.run.id,
          action: "rollback",
          idempotency_key: `tg:rollback:${ctx.run.id}:${msgTag}`,
          actor,
          source: "telegram"
        });
        if (!res.ok || res.data.idempotent) {
          return this.replyDecision(
            cb.id,
            chatId,
            res,
            `Выполнен откат образа для ${ctx.package.key}.`
          );
        }

        const rbExec = await this.api.executeRollback(ctx.run.id);
        if (!rbExec.ok) {
          await this.tg.answerCallbackQuery({
            callbackQueryId: cb.id,
            text: rbExec.summary,
            showAlert: true
          });
          await this.tg.sendMessage({
            chatId,
            text: this.redactor.redactString(
              `Откат образа для ${ctx.package.key} завершился ошибкой: ${rbExec.summary}`
            )
          });
          return { handled: true, reason: "rollback_exec_failed" };
        }

        return this.replyDecision(cb.id, chatId, res, `Выполнен откат образа для ${ctx.package.key}.`);
      }

      case "ms": {
        const res = await this.api.decideRun({
          run_id: ctx.run.id,
          action: "mark_shipped",
          idempotency_key: `tg:mark_shipped:${ctx.run.id}:${msgTag}`,
          actor,
          source: "telegram"
        });
        return this.replyDecision(
          cb.id,
          chatId,
          res,
          `Пакет ${ctx.package.key} помечен как выкаченный (SHIPPED), стенд освобождён.`
        );
      }
    }
  }

  private async replyDecision(
    callbackQueryId: string,
    chatId: string,
    res: DecideRunResult,
    okText: string
  ): Promise<BridgeHandleResult> {
    if (!res.ok) {
      await this.tg.answerCallbackQuery({
        callbackQueryId,
        text: `${res.code}: ${res.error}`,
        showAlert: true
      });
      return { handled: true, reason: res.code };
    }

    if (res.data.idempotent) {
      await this.tg.answerCallbackQuery({
        callbackQueryId,
        text: "Решение уже было применено ранее"
      });
      return { handled: true, reason: "idempotent" };
    }

    await this.tg.answerCallbackQuery({ callbackQueryId, text: "Принято" });
    await this.tg.sendMessage({ chatId, text: this.redactor.redactString(okText) });
    return { handled: true, reason: "applied" };
  }
}
