import type { TelegramUpdate } from "./auth.js";
import type { TelegramBotClient } from "./client.js";

/**
 * Strictly isolated API surface for portal subscriber commands.
 * Deliberately exposes ZERO owner / runner control methods (no decideRun,
 * no setQueuePaused, no satisfyGate, no revision drafts).
 */
export interface SubscriberCommandsApi {
  linkSubscription(input: {
    token: string;
    chatId: string;
  }): Promise<{ linked: boolean; reason?: string }>;
  unlinkSubscription(input: { chatId: string }): Promise<{ unlinked: boolean }>;
  getFeedbackPortalUrl?: (input: { chatId: string; userId: string }) => Promise<string | null>;
}

export interface SubscriberCommandDeps {
  telegramClient: Pick<TelegramBotClient, "sendMessage">;
  api: SubscriberCommandsApi;
  portalBaseUrl?: string | null;
}

export interface SubscriberCommandResult {
  handled: boolean;
  reason?: string;
}

function isPrivateTextMessage(update: TelegramUpdate): update is TelegramUpdate & {
  message: NonNullable<TelegramUpdate["message"]> & { text: string };
} {
  if (update.callback_query) return false;
  const msg = update.message;
  if (!msg || typeof msg.text !== "string" || !msg.chat || msg.chat.id === undefined) {
    return false;
  }
  const chatType = msg.chat.type;
  if (chatType !== undefined && chatType !== "private") {
    return false;
  }
  if (msg.chat.id <= 0) {
    return false;
  }
  if (msg.from?.id !== undefined && msg.from.id !== msg.chat.id && chatType === undefined) {
    return false;
  }
  return true;
}

function normalizeCommandToken(rawToken: string): string {
  const trimmed = rawToken.trim().toLowerCase();
  const atIdx = trimmed.indexOf("@");
  return atIdx === -1 ? trimmed : trimmed.slice(0, atIdx);
}

/**
 * Handles public/subscriber Telegram commands in private chats strictly BEFORE
 * owner authorization runs. Never touches runner control plane or leaks owner info.
 */
export async function handleSubscriberCommand(
  update: TelegramUpdate,
  deps: SubscriberCommandDeps
): Promise<SubscriberCommandResult> {
  if (!isPrivateTextMessage(update)) {
    return { handled: false };
  }

  const text = update.message.text.trim();
  if (!text.startsWith("/")) {
    return { handled: false };
  }

  const chatId = String(update.message.chat.id);
  const userId = String(update.message.from?.id ?? update.message.chat.id);
  const parts = text.split(/\s+/);
  const cmd = normalizeCommandToken(parts[0] ?? "");
  const arg = (parts[1] ?? "").trim();

  if (cmd === "/start" && arg.startsWith("sub_")) {
    const token = arg.slice("sub_".length).trim();
    if (!token) {
      await deps.telegramClient.sendMessage({
        chatId,
        text: "Ссылка подписки повреждена. Запросите новую ссылку на странице портала."
      });
      return { handled: true, reason: "subscriber_link_invalid" };
    }

    const res = await deps.api.linkSubscription({ token, chatId });
    await deps.telegramClient.sendMessage({
      chatId,
      text: res.linked
        ? "Подписка на уведомления портала подключена. Когда задача будет выкачена, вы получите сообщение здесь. Отписаться можно командой /unsubscribe."
        : "Ссылка для подписки недействительна или уже истекла (действует 30 минут). Создайте новую ссылку на странице портала."
    });
    return { handled: true, reason: res.linked ? "subscriber_linked" : "subscriber_link_failed" };
  }

  if (cmd === "/unsubscribe" || cmd === "/stop") {
    const res = await deps.api.unlinkSubscription({ chatId });
    await deps.telegramClient.sendMessage({
      chatId,
      text: res.unlinked
        ? "Вы отписаны от уведомлений портала ShipQueue."
        : "Активных подписок на уведомления для этого чата не найдено."
    });
    return { handled: true, reason: "subscriber_unsubscribed" };
  }

  if (cmd === "/feedback") {
    let url: string | null = null;
    if (deps.api.getFeedbackPortalUrl) {
      url = await deps.api.getFeedbackPortalUrl({ chatId, userId });
    }
    if (!url && deps.portalBaseUrl) {
      url = deps.portalBaseUrl.trim().replace(/\/+$/, "");
    }
    await deps.telegramClient.sendMessage({
      chatId,
      text: url
        ? `Сообщить о баге или предложить идею можно на портале: ${url}`
        : "Адрес портала обратной связи пока не настроен."
    });
    return { handled: true, reason: "subscriber_feedback" };
  }

  return { handled: false };
}
