import { killProcessGroup } from "../security/sandbox.js";

function isTerminalLeaseLostError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const rec = err as { status?: unknown; code?: unknown; body?: unknown };
  const bodyCode =
    rec.body && typeof rec.body === "object"
      ? (rec.body as { code?: unknown }).code
      : undefined;
  const code =
    typeof rec.code === "string"
      ? rec.code
      : typeof bodyCode === "string"
        ? bodyCode
        : "";
  if (rec.status === 409) {
    return !code || code === "LEASE_LOST" || code === "RUNNER_MISMATCH";
  }
  return code === "LEASE_LOST" || code === "RUNNER_MISMATCH";
}

export class HeartbeatLostError extends Error {
  readonly consecutiveFailures: number;

  constructor(consecutiveFailures: number, cause?: unknown) {
    super(
      `Heartbeat failed ${consecutiveFailures} consecutive times; killed active process group`
    );
    this.name = "HeartbeatLostError";
    this.consecutiveFailures = consecutiveFailures;
    if (cause !== undefined) {
      (this as { cause?: unknown }).cause = cause;
    }
  }
}

export interface HeartbeatControllerOptions {
  intervalMs: number;
  maxConsecutiveFailures?: number;
  killGraceMs?: number;
  sandboxUser?: string;
  sendHeartbeat: (activePgid: number | null) => Promise<void>;
}

/**
 * Non-blocking async heartbeat loop. Tracks active child process group (pgid).
 * After `maxConsecutiveFailures` (default 3) consecutive failures, immediately
 * aborts the controller signal and kills the active `-pgid` process group.
 */
export class HeartbeatController {
  private readonly intervalMs: number;
  private readonly maxConsecutiveFailures: number;
  private readonly killGraceMs: number;
  private readonly sandboxUser?: string;
  private readonly sendHeartbeat: (activePgid: number | null) => Promise<void>;
  private readonly abortController = new AbortController();

  private activePgid: number | null = null;
  private timer: NodeJS.Timeout | null = null;
  private inFlightTick: Promise<void> | null = null;
  private stopped = false;
  private consecutiveFailures = 0;
  private tickCount = 0;

  constructor(options: HeartbeatControllerOptions) {
    this.intervalMs = options.intervalMs;
    this.maxConsecutiveFailures = options.maxConsecutiveFailures ?? 3;
    this.killGraceMs = options.killGraceMs ?? 200;
    this.sandboxUser = options.sandboxUser;
    this.sendHeartbeat = options.sendHeartbeat;
  }

  get signal(): AbortSignal {
    return this.abortController.signal;
  }

  get ticks(): number {
    return this.tickCount;
  }

  setActivePgid(pgid: number | null): void {
    this.activePgid = pgid;
  }

  start(): void {
    if (this.stopped) return;
    this.scheduleNext();
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  async stopAndWait(): Promise<void> {
    this.stop();
    if (this.inFlightTick) {
      await this.inFlightTick.catch(() => undefined);
    }
  }

  private scheduleNext(): void {
    if (this.stopped) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      const tickPromise = this.tick().finally(() => {
        if (this.inFlightTick === tickPromise) {
          this.inFlightTick = null;
        }
      });
      this.inFlightTick = tickPromise;
    }, this.intervalMs);
    this.timer.unref?.();
  }

  private async tick(): Promise<void> {
    if (this.stopped) return;
    try {
      await this.sendHeartbeat(this.activePgid);
      if (this.stopped) return;
      this.consecutiveFailures = 0;
      this.tickCount += 1;
      this.scheduleNext();
    } catch (err) {
      if (this.stopped) return;
      this.consecutiveFailures += 1;
      if (
        isTerminalLeaseLostError(err) ||
        this.consecutiveFailures >= this.maxConsecutiveFailures
      ) {
        const lostErr = new HeartbeatLostError(this.consecutiveFailures, err);
        this.stop();
        const pgidToKill = this.activePgid;
        this.abortController.abort(lostErr);
        if (pgidToKill !== null) {
          await killProcessGroup(pgidToKill, this.killGraceMs, this.sandboxUser);
        }
        return;
      }
      this.scheduleNext();
    }
  }
}
