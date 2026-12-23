import { BuildSemaphore } from "./build-semaphore.js";

export interface PoolLimitEntry {
  id: string;
  max_concurrency: number;
}

/**
 * Per-pool concurrency limiter backed by fair FIFO BuildSemaphores.
 * Guarantees each provider pool (e.g. local-qwen with max_concurrency=2)
 * never exceeds its configured concurrent invocation limit.
 */
export class PoolSemaphore {
  private readonly semaphores = new Map<string, BuildSemaphore>();
  private readonly defaultLimit: number;

  constructor(
    pools?: ReadonlyArray<PoolLimitEntry> | Record<string, number>,
    defaultLimit = 1
  ) {
    this.defaultLimit = Math.max(1, defaultLimit);
    if (Array.isArray(pools)) {
      for (const pool of pools) {
        this.semaphores.set(pool.id, new BuildSemaphore(Math.max(1, pool.max_concurrency)));
      }
    } else if (pools) {
      for (const [poolId, limit] of Object.entries(pools)) {
        this.semaphores.set(poolId, new BuildSemaphore(Math.max(1, limit)));
      }
    }
  }

  private getOrCreate(poolId: string, limitOverride?: number): BuildSemaphore {
    let sem = this.semaphores.get(poolId);
    if (!sem) {
      const limit = Math.max(1, limitOverride ?? this.defaultLimit);
      sem = new BuildSemaphore(limit);
      this.semaphores.set(poolId, sem);
    }
    return sem;
  }

  getLimit(poolId: string): number {
    return this.semaphores.get(poolId)?.maxConcurrent ?? this.defaultLimit;
  }

  getActiveCount(poolId: string): number {
    return this.semaphores.get(poolId)?.activeCount ?? 0;
  }

  getWaitingCount(poolId: string): number {
    return this.semaphores.get(poolId)?.waitingCount ?? 0;
  }

  acquire(
    poolId: string,
    signal?: AbortSignal,
    limitOverride?: number
  ): Promise<() => void> {
    return this.getOrCreate(poolId, limitOverride).acquire(signal);
  }

  withPermit<T>(
    poolId: string,
    fn: () => Promise<T>,
    signal?: AbortSignal,
    limitOverride?: number
  ): Promise<T> {
    return this.getOrCreate(poolId, limitOverride).withPermit(fn, signal);
  }
}
