export interface TelegramUser {
  id: number;
  username?: string;
  first_name?: string;
}

export interface TelegramChat {
  id: number;
  type?: string;
}

export interface TelegramPhotoSize {
  file_id: string;
  width?: number;
  height?: number;
  file_size?: number;
}

export interface TelegramMessage {
  message_id: number;
  from?: TelegramUser;
  chat: TelegramChat;
  text?: string;
  caption?: string;
  photo?: TelegramPhotoSize[];
  reply_to_message?: {
    message_id: number;
  };
}

export interface TelegramCallbackQuery {
  id: string;
  from: TelegramUser;
  message?: TelegramMessage;
  data?: string;
}

export interface TelegramUpdate {
  update_id: number;
  message?: TelegramMessage;
  callback_query?: TelegramCallbackQuery;
}

export interface UnauthorizedTelegramAuditEvent {
  updateType: "message" | "callback_query";
  chatId: string | null;
  userId: string | null;
  reason: string;
}

export interface TelegramAuthConfig {
  allowedChatIds: readonly (string | number)[];
  allowedUserIds?: readonly (string | number)[];
  onUnauthorized?: (event: UnauthorizedTelegramAuditEvent) => void;
}

export type TelegramAuthResult =
  | {
      allowed: true;
      updateType: "message" | "callback_query";
      chatId: string;
      userId: string;
    }
  | {
      allowed: false;
      reason: string;
    };

function toNormalizedIdSet(ids: readonly (string | number)[]): Set<string> {
  return new Set(ids.map((id) => String(id).trim()).filter(Boolean));
}

/**
 * Strictly validates both chat_id and user_id on every incoming Telegram message
 * or callback_query (fail-closed when allowlists are empty or missing fields).
 */
export function authorizeTelegramUpdate(
  update: TelegramUpdate,
  config: TelegramAuthConfig
): TelegramAuthResult {
  const allowedChats = toNormalizedIdSet(config.allowedChatIds);
  const hasUserAllowlist = config.allowedUserIds !== undefined;
  const allowedUsers = hasUserAllowlist ? toNormalizedIdSet(config.allowedUserIds!) : null;

  let updateType: "message" | "callback_query";
  let chatId: string | null = null;
  let chatType: string | null = null;
  let userId: string | null = null;

  if (update.callback_query) {
    updateType = "callback_query";
    chatId =
      update.callback_query.message?.chat?.id !== undefined
        ? String(update.callback_query.message.chat.id)
        : null;
    chatType = update.callback_query.message?.chat?.type ?? null;
    userId =
      update.callback_query.from?.id !== undefined ? String(update.callback_query.from.id) : null;
  } else if (update.message) {
    updateType = "message";
    chatId = update.message.chat?.id !== undefined ? String(update.message.chat.id) : null;
    chatType = update.message.chat?.type ?? null;
    userId = update.message.from?.id !== undefined ? String(update.message.from.id) : null;
  } else {
    return { allowed: false, reason: "unsupported_update_type" };
  }

  const reject = (reason: string): TelegramAuthResult => {
    config.onUnauthorized?.({ updateType, chatId, userId, reason });
    return { allowed: false, reason };
  };

  if (allowedChats.size === 0) {
    return reject("empty_allowed_chat_ids");
  }
  if (!chatId || !allowedChats.has(chatId)) {
    return reject("chat_id_not_allowed");
  }
  if (!userId) {
    return reject("missing_user_id");
  }

  if (allowedUsers !== null) {
    if (allowedUsers.size === 0 || !allowedUsers.has(userId)) {
      return reject("user_id_not_allowed");
    }
  } else {
    // Without explicit allowedUserIds, only a 1:1 private chat where chatId === userId is permitted.
    // Group / supergroup / channel chats (negative chat_id or non-private type) fail closed.
    const isGroupChat =
      chatId.startsWith("-") ||
      Number(chatId) <= 0 ||
      (chatType !== null && chatType !== "private");
    if (isGroupChat) {
      return reject("user_allowlist_required_for_group");
    }
    if (chatId !== userId) {
      return reject("user_id_not_allowed");
    }
  }

  return {
    allowed: true,
    updateType,
    chatId,
    userId
  };
}
