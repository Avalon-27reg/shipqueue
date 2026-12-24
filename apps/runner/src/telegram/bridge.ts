import type {
  PublicPackageDto,
  PublicProjectDto,
  PublicRunDto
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
  decodeCallbackData
} from "./cards.js";
import type { TelegramBotClient } from "./client.js";
import { NonceStore } from "./nonce-store.js";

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

export interface TelegramBridgeApi {
  getRunContext(runId: string): Promise<TelegramRunContext | null>;
  findAwaitingOwnerInputRun?(): Promise<TelegramRunContext | null>;
  decideRun(input: DecideRunRequest): Promise<DecideRunResult>;
  satisfyGate(input: {
    gate_id: string;
    satisfied_by: string;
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
  checkProdStatus?(runId: string): Promise<{ summary: string }>;
  verifyRollbackCompatible?(runId: string): Promise<boolean>;
  executeRollback?(runId: string): Promise<{ ok: boolean; summary: string }>;
}

export interface TelegramAcceptanceBridgeOptions {
  telegramClient: TelegramBotClient;
  authConfig: TelegramAuthConfig;
  api: TelegramBridgeApi;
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
  private readonly nonceStore: NonceStore;
  private readonly destructiveNonceTtlMs: number;
  private readonly maxRevisionRounds: number;
  private readonly adminPublicUrl: string | null;
  private readonly redactor: SecretRedactor;

  constructor(options: TelegramAcceptanceBridgeOptions) {
    this.tg = options.telegramClient;
    this.authConfig = options.authConfig;
    this.api = options.api;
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
    input: { gateId: string; projectName?: string; packageKey: string; label: string }
  ): Promise<void> {
    const card = buildExternalGateCard(input, this.redactor);
    await this.tg.sendMessage({ chatId, text: card.text, replyMarkup: card.replyMarkup });
  }

  async handleUpdate(update: TelegramUpdate): Promise<BridgeHandleResult> {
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

  private async handleMessage(
    msg: TelegramMessage,
    chatId: string,
    userId: string
  ): Promise<BridgeHandleResult> {
    const nowIso = new Date().toISOString();

    // 1. Check persistent revision_drafts in DB for this chat (survives runner restarts)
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
      } else if (msg.text && msg.text.trim().length > 0) {
        incomingItems.push({
          type: "text",
          text: this.redactor.redactString(msg.text.trim()),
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

    // 2. Otherwise check if a run is waiting for owner audit input (AWAITING_OWNER_INPUT)
    if (msg.text && msg.text.trim().length > 0 && this.api.findAwaitingOwnerInputRun) {
      const awaitingCtx = await this.api.findAwaitingOwnerInputRun();
      if (awaitingCtx && awaitingCtx.run.status === "AWAITING_OWNER_INPUT") {
        const res = await this.api.decideRun({
          run_id: awaitingCtx.run.id,
          action: "submit_owner_input",
          idempotency_key: `tg:owner_input:${awaitingCtx.run.id}:${msg.message_id}`,
          actor: `telegram:${userId}`,
          source: "telegram",
          comment: this.redactor.redactString(msg.text.trim())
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

    // External gate closure
    if (parsed.op === "gt") {
      const res = await this.api.satisfyGate({ gate_id: parsed.id, satisfied_by: actor });
      if (res.ok) {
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

    const ctx = await this.api.getRunContext(parsed.id);
    if (!ctx) {
      await this.tg.answerCallbackQuery({
        callbackQueryId: cb.id,
        text: "Запуск не найден",
        showAlert: true
      });
      return { handled: true, reason: "run_not_found" };
    }

    switch (parsed.op) {
      case "sh": {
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
