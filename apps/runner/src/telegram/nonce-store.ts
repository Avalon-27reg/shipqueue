import crypto from "node:crypto";

export interface ConfirmationNonce {
  nonce: string;
  runId: string;
  commitSha: string;
  chatId: string;
  userId: string;
  expiresAtMs: number;
}

export interface CreateNonceInput {
  runId: string;
  commitSha: string;
  chatId: string;
  userId: string;
  ttlMs?: number;
  nowMs?: number;
  /** Optional server-issued nonce to bind to (chatId, userId, runId, commitSha). */
  nonce?: string;
}

export interface ConsumeNonceInput {
  nonce: string;
  runId: string;
  commitSha: string;
  chatId: string;
  userId: string;
  nowMs?: number;
}

export type ConsumeNonceResult =
  | { ok: true; expiresAtMs: number }
  | { ok: false; reason: "not_found" | "expired" | "mismatch" };

/**
 * In-memory single-use confirmation nonce store with TTL bound strictly to
 * (runId, commitSha, chatId, userId) for 2-step destructive_gate approvals.
 */
export class NonceStore {
  private readonly entries = new Map<string, ConfirmationNonce>();

  createNonce(input: CreateNonceInput): ConfirmationNonce {
    const nowMs = input.nowMs ?? Date.now();
    const ttlMs = input.ttlMs ?? 120_000;
    this.pruneExpired(nowMs);
    const nonce = (input.nonce?.trim() || crypto.randomBytes(8).toString("hex")).toLowerCase();
    const record: ConfirmationNonce = {
      nonce,
      runId: input.runId,
      commitSha: input.commitSha,
      chatId: input.chatId,
      userId: input.userId,
      expiresAtMs: nowMs + Math.max(1, ttlMs)
    };
    this.entries.set(nonce, record);
    return record;
  }

  consumeNonce(input: ConsumeNonceInput): ConsumeNonceResult {
    const nowMs = input.nowMs ?? Date.now();
    const trimmed = input.nonce.trim().toLowerCase();
    const record = this.entries.get(trimmed);
    if (!record) {
      return { ok: false, reason: "not_found" };
    }

    if (nowMs > record.expiresAtMs) {
      this.entries.delete(trimmed);
      return { ok: false, reason: "expired" };
    }

    if (
      record.runId !== input.runId ||
      record.commitSha !== input.commitSha ||
      record.chatId !== input.chatId ||
      record.userId !== input.userId
    ) {
      return { ok: false, reason: "mismatch" };
    }

    // Single-use: remove immediately upon valid consumption
    this.entries.delete(trimmed);
    return { ok: true, expiresAtMs: record.expiresAtMs };
  }

  pruneExpired(nowMs: number = Date.now()): void {
    for (const [key, record] of this.entries.entries()) {
      if (nowMs > record.expiresAtMs) {
        this.entries.delete(key);
      }
    }
  }
}
