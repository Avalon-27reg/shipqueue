/**
 * Streams a Request body up to maxBytes without buffering unbounded memory.
 * Rejects early on Content-Length overflow and cancels the stream immediately
 * once streamed chunks exceed maxBytes.
 */
export async function readBodyWithByteLimit(
  request: Request,
  maxBytes: number
): Promise<{ ok: true; bytes: Buffer } | { ok: false; tooLarge: true }> {
  const clHeader = request.headers.get("content-length")?.trim();
  if (clHeader !== undefined && clHeader !== "") {
    const declared = Number(clHeader);
    if (Number.isFinite(declared) && declared > maxBytes) {
      return { ok: false, tooLarge: true };
    }
  }

  const stream = request.body;
  if (!stream) {
    return { ok: true, bytes: Buffer.alloc(0) };
  }

  const reader = stream.getReader();
  const chunks: Buffer[] = [];
  let total = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        return { ok: false, tooLarge: true };
      }
      chunks.push(Buffer.from(value));
    }
  } finally {
    reader.releaseLock();
  }

  return { ok: true, bytes: Buffer.concat(chunks, total) };
}

/**
 * Lightweight bounded concurrency semaphore used to cap simultaneous
 * multipart upload parsing and in-memory image sanitization.
 */
export class ConcurrencySemaphore {
  private active = 0;
  private readonly waiters: Array<() => void> = [];

  constructor(private readonly maxConcurrent: number) {
    if (!Number.isInteger(maxConcurrent) || maxConcurrent < 1) {
      throw new Error("maxConcurrent must be a positive integer");
    }
  }

  async run<T>(fn: () => Promise<T>): Promise<T> {
    if (this.active >= this.maxConcurrent) {
      await new Promise<void>((resolve) => {
        this.waiters.push(resolve);
      });
    }
    this.active += 1;
    try {
      return await fn();
    } finally {
      this.active -= 1;
      const next = this.waiters.shift();
      if (next) next();
    }
  }
}

export const portalUploadSemaphore = new ConcurrencySemaphore(2);
