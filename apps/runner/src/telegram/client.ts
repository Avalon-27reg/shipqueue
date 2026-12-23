import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { SecretRedactor } from "../security/redactor.js";
import type { TelegramUpdate } from "./auth.js";

export interface InlineKeyboardButton {
  text: string;
  callback_data: string;
}

export interface InlineKeyboardMarkup {
  inline_keyboard: InlineKeyboardButton[][];
}

export interface TelegramBotClientOptions {
  token: string;
  apiBaseUrl?: string;
  fetchImpl?: typeof fetch;
  forbiddenTokens?: readonly string[];
  redactor?: SecretRedactor;
}

export class TelegramApiError extends Error {
  readonly status: number;
  readonly errorCode?: number;

  constructor(status: number, message: string, errorCode?: number) {
    super(message);
    this.name = "TelegramApiError";
    this.status = status;
    this.errorCode = errorCode;
  }
}

function constantTimeTokenMatch(a: string, b: string): boolean {
  const ha = crypto.createHash("sha256").update(a, "utf8").digest();
  const hb = crypto.createHash("sha256").update(b, "utf8").digest();
  return crypto.timingSafeEqual(ha, hb);
}

/**
 * Lightweight Telegram Bot API client built on native fetch (zero third-party or GPL deps).
 * Supports custom apiBaseUrl for isolated local HTTP testing and protects against token leakage.
 */
export class TelegramBotClient {
  private readonly token: string;
  private readonly apiBaseUrl: string;
  private readonly fetchImpl: typeof fetch;
  private readonly redactor: SecretRedactor;

  constructor(options: TelegramBotClientOptions) {
    const trimmed = options.token.trim();
    if (!trimmed) {
      throw new Error("Telegram bot token must be non-empty");
    }

    for (const forbidden of options.forbiddenTokens ?? []) {
      const f = forbidden.trim();
      if (f && constantTimeTokenMatch(trimmed, f)) {
        throw new Error(
          "Refusing to start TelegramBotClient with a forbidden/shared bot token; use a dedicated ShipQueue bot token"
        );
      }
    }

    this.token = trimmed;
    this.apiBaseUrl = (options.apiBaseUrl ?? "https://api.telegram.org").replace(/\/+$/, "");
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.redactor = options.redactor ?? new SecretRedactor([trimmed]);
  }

  private endpoint(method: string): string {
    return `${this.apiBaseUrl}/bot${this.token}/${method}`;
  }

  private sanitizeErrorText(text: string): string {
    return this.redactor.redactString(text).replace(/\/bot[^/\s]+/g, "/bot[REDACTED]");
  }

  private async callJson<T>(
    method: string,
    payload: Record<string, unknown>,
    signal?: AbortSignal
  ): Promise<T> {
    let res: Response;
    try {
      res = await this.fetchImpl(this.endpoint(method), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
        signal
      });
    } catch (err) {
      if (signal?.aborted) {
        throw err;
      }
      throw new TelegramApiError(
        0,
        this.sanitizeErrorText(
          `Telegram ${method} network error: ${err instanceof Error ? err.message : String(err)}`
        )
      );
    }

    const rawText = await res.text();
    interface TelegramApiEnvelope {
      ok?: boolean;
      result?: T;
      description?: string;
      error_code?: number;
    }
    let parsed: TelegramApiEnvelope | null = null;
    try {
      parsed = rawText ? (JSON.parse(rawText) as TelegramApiEnvelope) : null;
    } catch {
      parsed = null;
    }

    if (!res.ok || !parsed?.ok) {
      const desc = parsed?.description ?? rawText.slice(0, 300);
      throw new TelegramApiError(
        res.status,
        this.sanitizeErrorText(`Telegram ${method} failed (${res.status}): ${desc}`),
        parsed?.error_code ?? res.status
      );
    }

    return parsed.result as T;
  }

  getMe(signal?: AbortSignal): Promise<{ id: number; username?: string; first_name?: string }> {
    return this.callJson("getMe", {}, signal);
  }

  getUpdates(options: {
    offset?: number;
    timeoutSec?: number;
    allowedUpdates?: readonly string[];
    signal?: AbortSignal;
  }): Promise<TelegramUpdate[]> {
    return this.callJson<TelegramUpdate[]>(
      "getUpdates",
      {
        offset: options.offset ?? 0,
        timeout: options.timeoutSec ?? 25,
        allowed_updates: options.allowedUpdates ?? ["message", "callback_query"]
      },
      options.signal
    );
  }

  sendMessage(options: {
    chatId: string | number;
    text: string;
    replyMarkup?: InlineKeyboardMarkup;
    parseMode?: "HTML" | "MarkdownV2";
    signal?: AbortSignal;
  }): Promise<{ message_id: number }> {
    const payload: Record<string, unknown> = {
      chat_id: options.chatId,
      text: this.redactor.redactString(options.text)
    };
    if (options.replyMarkup) {
      payload.reply_markup = options.replyMarkup;
    }
    if (options.parseMode) {
      payload.parse_mode = options.parseMode;
    }
    return this.callJson<{ message_id: number }>("sendMessage", payload, options.signal);
  }

  async sendPhoto(options: {
    chatId: string | number;
    photo: string;
    caption?: string;
    signal?: AbortSignal;
  }): Promise<{ message_id: number }> {
    const safeCaption = options.caption ? this.redactor.redactString(options.caption) : undefined;
    const looksLikeLocalPath =
      options.photo.startsWith("/") || options.photo.startsWith("./") || options.photo.startsWith("../");

    if (!looksLikeLocalPath) {
      const payload: Record<string, unknown> = {
        chat_id: options.chatId,
        photo: options.photo
      };
      if (safeCaption) payload.caption = safeCaption;
      return this.callJson<{ message_id: number }>("sendPhoto", payload, options.signal);
    }

    const bytes = await fs.readFile(options.photo);
    const form = new FormData();
    form.set("chat_id", String(options.chatId));
    if (safeCaption) form.set("caption", safeCaption);
    form.set(
      "photo",
      new Blob([bytes], { type: "image/png" }),
      path.basename(options.photo) || "screenshot.png"
    );

    const res = await this.fetchImpl(this.endpoint("sendPhoto"), {
      method: "POST",
      body: form,
      signal: options.signal
    });
    const rawText = await res.text();
    const parsed = rawText
      ? (JSON.parse(rawText) as { ok?: boolean; result?: { message_id: number }; description?: string })
      : null;
    if (!res.ok || !parsed?.ok) {
      throw new TelegramApiError(
        res.status,
        this.sanitizeErrorText(`Telegram sendPhoto failed (${res.status}): ${parsed?.description ?? rawText}`)
      );
    }
    return parsed.result!;
  }

  answerCallbackQuery(options: {
    callbackQueryId: string;
    text?: string;
    showAlert?: boolean;
    signal?: AbortSignal;
  }): Promise<boolean> {
    const payload: Record<string, unknown> = {
      callback_query_id: options.callbackQueryId
    };
    if (options.text) {
      payload.text = this.redactor.redactString(options.text).slice(0, 190);
    }
    if (options.showAlert !== undefined) {
      payload.show_alert = options.showAlert;
    }
    return this.callJson<boolean>("answerCallbackQuery", payload, options.signal);
  }

  editMessageText(options: {
    chatId: string | number;
    messageId: number;
    text: string;
    replyMarkup?: InlineKeyboardMarkup;
    signal?: AbortSignal;
  }): Promise<unknown> {
    const payload: Record<string, unknown> = {
      chat_id: options.chatId,
      message_id: options.messageId,
      text: this.redactor.redactString(options.text)
    };
    if (options.replyMarkup) {
      payload.reply_markup = options.replyMarkup;
    }
    return this.callJson("editMessageText", payload, options.signal);
  }

  /**
   * Long-polling loop controlled strictly by AbortSignal.
   */
  async startPolling(options: {
    onUpdate: (update: TelegramUpdate) => Promise<void>;
    onError?: (error: Error) => void;
    pollTimeoutSec?: number;
    retryDelayMs?: number;
    initialOffset?: number;
    signal: AbortSignal;
  }): Promise<void> {
    let offset = options.initialOffset ?? 0;
    const pollTimeoutSec = options.pollTimeoutSec ?? 25;
    const retryDelayMs = options.retryDelayMs ?? 500;

    while (!options.signal.aborted) {
      try {
        const updates = await this.getUpdates({
          offset,
          timeoutSec: pollTimeoutSec,
          signal: options.signal
        });
        for (const update of updates) {
          offset = Math.max(offset, update.update_id + 1);
          if (options.signal.aborted) break;
          await options.onUpdate(update);
        }
      } catch (err) {
        if (options.signal.aborted) {
          break;
        }
        const wrapped = err instanceof Error ? err : new Error(String(err));
        options.onError?.(wrapped);
        await new Promise<void>((resolve) => {
          const t = setTimeout(resolve, retryDelayMs);
          options.signal.addEventListener(
            "abort",
            () => {
              clearTimeout(t);
              resolve();
            },
            { once: true }
          );
        });
      }
    }
  }
}
