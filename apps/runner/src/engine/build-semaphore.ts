export class SemaphoreAbortError extends Error {
  constructor(message = "Semaphore acquire aborted") {
    super(message);
    this.name = "AbortError";
  }
}

interface Waiter {
  settled: boolean;
  resolve: (release: () => void) => void;
  reject: (err: unknown) => void;
  cleanup?: () => void;
}

/**
 * Fair FIFO async semaphore with AbortSignal support.
 * Used to serialize heavy build/verification/stage commands (max_concurrent_builds)
 * and to bound per-provider-pool concurrency (PoolSemaphore).
 */
export class BuildSemaphore {
  readonly maxConcurrent: number;
  private active = 0;
  private readonly queue: Waiter[] = [];

  constructor(maxConcurrent = 1) {
    if (!Number.isInteger(maxConcurrent) || maxConcurrent < 1) {
      throw new RangeError(`BuildSemaphore maxConcurrent must be an integer >= 1, got ${maxConcurrent}`);
    }
    this.maxConcurrent = maxConcurrent;
  }

  get activeCount(): number {
    return this.active;
  }

  get waitingCount(): number {
    return this.queue.length;
  }

  private createRelease(): () => void {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.releaseSlot();
    };
  }

  private releaseSlot(): void {
    while (this.queue.length > 0) {
      const next = this.queue.shift()!;
      if (next.settled) continue;
      next.settled = true;
      next.cleanup?.();
      // Transfer permit directly to the next FIFO waiter without decrementing active
      next.resolve(this.createRelease());
      return;
    }
    this.active = Math.max(0, this.active - 1);
  }

  acquire(signal?: AbortSignal): Promise<() => void> {
    if (signal?.aborted) {
      const reason =
        signal.reason instanceof Error
          ? signal.reason
          : new SemaphoreAbortError(
              typeof signal.reason === "string" ? signal.reason : "Semaphore acquire aborted"
            );
      return Promise.reject(reason);
    }

    if (this.active < this.maxConcurrent) {
      this.active += 1;
      return Promise.resolve(this.createRelease());
    }

    return new Promise<() => void>((resolve, reject) => {
      const waiter: Waiter = {
        settled: false,
        resolve,
        reject
      };

      if (signal) {
        const onAbort = () => {
          if (waiter.settled) return;
          waiter.settled = true;
          const idx = this.queue.indexOf(waiter);
          if (idx !== -1) {
            this.queue.splice(idx, 1);
          }
          const reason =
            signal.reason instanceof Error
              ? signal.reason
              : new SemaphoreAbortError(
                  typeof signal.reason === "string" ? signal.reason : "Semaphore acquire aborted"
                );
          reject(reason);
        };
        signal.addEventListener("abort", onAbort, { once: true });
        waiter.cleanup = () => {
          signal.removeEventListener("abort", onAbort);
        };
      }

      this.queue.push(waiter);
    });
  }

  async withPermit<T>(fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    const release = await this.acquire(signal);
    try {
      return await fn();
    } finally {
      release();
    }
  }
}
