import { useCallback, useEffect, useRef, useState } from "react";

export const LIVE_REFRESH_INTERVAL_MS = 2_000;
export const PORTAL_LIVE_REFRESH_INTERVAL_MS = 3_000;
export const DEFAULT_LIVE_FETCH_TIMEOUT_MS = 8_000;
export const DEFAULT_LIVE_SYNC_CHANNEL = "shipqueue-live-sync";
export const DEFAULT_MAX_DRAG_HOLD_MS = 10_000;

export type LiveRefreshReason =
  | "initial"
  | "interval"
  | "manual"
  | "mutation"
  | "visibility"
  | "focus"
  | "online"
  | "pageshow"
  | "broadcast";

export interface LiveSyncState {
  status: "live" | "reconnecting";
  consecutiveFailures: number;
  lastSyncedAtMs: number | null;
}

export interface EventTargetLike {
  addEventListener(type: string, listener: (event?: unknown) => void): void;
  removeEventListener(type: string, listener: (event?: unknown) => void): void;
}

export interface DocumentEventTargetLike extends EventTargetLike {
  visibilityState?: string;
}

export interface BroadcastChannelLike {
  onmessage: ((event: { data: unknown }) => void) | null;
  postMessage(data: unknown): void;
  close(): void;
}

export type BroadcastChannelFactory = (name: string) => BroadcastChannelLike | null;

export function buildUncachedUrl(url: string, nowMs: number = Date.now()): string {
  const hashIndex = url.indexOf("#");
  const base = hashIndex >= 0 ? url.slice(0, hashIndex) : url;
  const hash = hashIndex >= 0 ? url.slice(hashIndex) : "";
  const separator = base.includes("?") ? "&" : "?";
  return `${base}${separator}_ts=${nowMs}${hash}`;
}

export type FetchLiveJsonResult<T> =
  | { ok: true; status: number; data: T }
  | { ok: false; kind: "unauthorized"; status: 401 }
  | { ok: false; kind: "http_error"; status: number }
  | { ok: false; kind: "aborted" }
  | { ok: false; kind: "network_error"; error: unknown };

export interface FetchLiveJsonOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  nowMs?: number;
}

export async function fetchLiveJson<T>(
  url: string,
  options?: FetchLiveJsonOptions
): Promise<FetchLiveJsonResult<T>> {
  const fetchFn = options?.fetchImpl ?? (typeof fetch === "function" ? fetch : null);
  if (!fetchFn) {
    return {
      ok: false,
      kind: "network_error",
      error: new Error("fetch is not available in this environment")
    };
  }

  if (options?.signal?.aborted) {
    return { ok: false, kind: "aborted" };
  }

  const controller = new AbortController();
  const timeoutMs = options?.timeoutMs ?? DEFAULT_LIVE_FETCH_TIMEOUT_MS;

  const onExternalAbort = () => {
    controller.abort();
  };
  options?.signal?.addEventListener("abort", onExternalAbort);

  const timeoutId = setTimeout(() => {
    controller.abort();
  }, timeoutMs);

  try {
    const res = await fetchFn(buildUncachedUrl(url, options?.nowMs), {
      method: "GET",
      cache: "no-store",
      credentials: "same-origin",
      headers: {
        "cache-control": "no-cache",
        pragma: "no-cache"
      },
      signal: controller.signal
    });

    if (res.status === 401) {
      return { ok: false, kind: "unauthorized", status: 401 };
    }
    if (!res.ok) {
      return { ok: false, kind: "http_error", status: res.status };
    }

    const data = (await res.json()) as T;
    return { ok: true, status: res.status, data };
  } catch (err) {
    if (
      controller.signal.aborted ||
      options?.signal?.aborted ||
      (err instanceof Error && err.name === "AbortError")
    ) {
      return { ok: false, kind: "aborted" };
    }
    return { ok: false, kind: "network_error", error: err };
  } finally {
    clearTimeout(timeoutId);
    options?.signal?.removeEventListener("abort", onExternalAbort);
  }
}

function defaultBroadcastChannelFactory(name: string): BroadcastChannelLike | null {
  if (typeof BroadcastChannel === "undefined") {
    return null;
  }
  try {
    const native = new BroadcastChannel(name);
    let listener: ((event: { data: unknown }) => void) | null = null;
    native.onmessage = (ev: MessageEvent) => {
      listener?.({ data: ev.data });
    };
    return {
      get onmessage() {
        return listener;
      },
      set onmessage(next) {
        listener = next;
      },
      postMessage: (data: unknown) => {
        native.postMessage(data);
      },
      close: () => {
        native.onmessage = null;
        native.close();
      }
    };
  } catch {
    // Ignore environments where BroadcastChannel construction is restricted
    return null;
  }
}

export function notifyLiveSyncMutation(
  channelName: string = DEFAULT_LIVE_SYNC_CHANNEL,
  factory: BroadcastChannelFactory = defaultBroadcastChannelFactory
): void {
  const channel = factory(channelName);
  if (!channel) return;
  try {
    channel.postMessage({ type: "shipqueue-sync", ts: Date.now() });
  } catch {
    // Ignore cross-tab broadcast errors
  } finally {
    try {
      channel.close();
    } catch {
      // Ignore channel close errors
    }
  }
}

export interface LiveRefreshRunContext {
  seq: number;
  reason: LiveRefreshReason;
  signal: AbortSignal;
  isLatest: () => boolean;
}

export interface CreateLiveRefreshControllerOptions {
  intervalMs?: number;
  maxBackoffMs?: number;
  runImmediatelyOnStart?: boolean;
  channelName?: string;
  eventTargetWindow?: EventTargetLike | null;
  eventTargetDocument?: DocumentEventTargetLike | null;
  broadcastChannelFactory?: BroadcastChannelFactory;
  onStateChange?: (state: LiveSyncState) => void;
  runRefresh: (ctx: LiveRefreshRunContext) => Promise<boolean>;
}

export interface LiveRefreshController {
  start: () => void;
  stop: () => void;
  refresh: (reason?: LiveRefreshReason) => Promise<boolean>;
  getState: () => LiveSyncState;
}

export function createLiveRefreshController(
  options: CreateLiveRefreshControllerOptions
): LiveRefreshController {
  const intervalMs = Math.max(250, options.intervalMs ?? LIVE_REFRESH_INTERVAL_MS);
  const maxBackoffMs = Math.max(intervalMs, options.maxBackoffMs ?? 5_000);
  const runImmediatelyOnStart = options.runImmediatelyOnStart ?? true;
  const channelName = options.channelName ?? DEFAULT_LIVE_SYNC_CHANNEL;

  const win =
    options.eventTargetWindow !== undefined
      ? options.eventTargetWindow
      : typeof window !== "undefined"
        ? (window as unknown as EventTargetLike)
        : null;
  const doc =
    options.eventTargetDocument !== undefined
      ? options.eventTargetDocument
      : typeof document !== "undefined"
        ? (document as unknown as DocumentEventTargetLike)
        : null;
  const channelFactory = options.broadcastChannelFactory ?? defaultBroadcastChannelFactory;

  let running = false;
  let latestSeq = 0;
  let activeTask: { seq: number; controller: AbortController } | null = null;
  let timerId: ReturnType<typeof setTimeout> | null = null;
  let channel: BroadcastChannelLike | null = null;

  let state: LiveSyncState = {
    status: "live",
    consecutiveFailures: 0,
    lastSyncedAtMs: null
  };

  function isDocumentHidden(): boolean {
    return Boolean(doc && doc.visibilityState === "hidden");
  }

  function clearTimer(): void {
    if (timerId !== null) {
      clearTimeout(timerId);
      timerId = null;
    }
  }

  function emitState(next: LiveSyncState): void {
    state = next;
    options.onStateChange?.(state);
  }

  function computeDelayMs(): number {
    if (state.consecutiveFailures <= 1) {
      return intervalMs;
    }
    return Math.min(maxBackoffMs, intervalMs * Math.min(3, state.consecutiveFailures));
  }

  function scheduleNext(): void {
    clearTimer();
    if (!running || isDocumentHidden() || activeTask !== null) {
      return;
    }
    timerId = setTimeout(() => {
      timerId = null;
      void refresh("interval");
    }, computeDelayMs());
  }

  async function refresh(reason: LiveRefreshReason = "manual"): Promise<boolean> {
    if (!running && reason === "interval") {
      return false;
    }

    if (reason === "interval") {
      if (isDocumentHidden() || activeTask !== null) {
        return false;
      }
    } else {
      clearTimer();
      if (activeTask !== null) {
        activeTask.controller.abort();
      }
    }

    const seq = ++latestSeq;
    const controller = new AbortController();
    activeTask = { seq, controller };

    const isLatest = () => running && seq === latestSeq && !controller.signal.aborted;

    let succeeded = false;
    try {
      succeeded = await options.runRefresh({
        seq,
        reason,
        signal: controller.signal,
        isLatest
      });
    } catch {
      succeeded = false;
    }

    if (running && seq === latestSeq) {
      if (succeeded) {
        emitState({
          status: "live",
          consecutiveFailures: 0,
          lastSyncedAtMs: Date.now()
        });
      } else if (!controller.signal.aborted) {
        const failures = state.consecutiveFailures + 1;
        emitState({
          status: "reconnecting",
          consecutiveFailures: failures,
          lastSyncedAtMs: state.lastSyncedAtMs
        });
      }
    }

    if (activeTask?.seq === seq) {
      activeTask = null;
      scheduleNext();
    }

    return succeeded;
  }

  const handleVisibilityChange = () => {
    if (!running) return;
    if (isDocumentHidden()) {
      clearTimer();
    } else {
      void refresh("visibility");
    }
  };

  const handleFocus = () => {
    if (!running) return;
    void refresh("focus");
  };

  const handleOnline = () => {
    if (!running) return;
    void refresh("online");
  };

  const handlePageShow = () => {
    if (!running) return;
    void refresh("pageshow");
  };

  function start(): void {
    if (running) return;
    running = true;

    doc?.addEventListener("visibilitychange", handleVisibilityChange);
    win?.addEventListener("focus", handleFocus);
    win?.addEventListener("online", handleOnline);
    win?.addEventListener("pageshow", handlePageShow);

    channel = channelFactory(channelName);
    if (channel) {
      channel.onmessage = (event) => {
        if (!running) return;
        const payload = event?.data as { type?: unknown } | null | undefined;
        if (payload && typeof payload === "object" && payload.type === "shipqueue-sync") {
          void refresh("broadcast");
        }
      };
    }

    if (runImmediatelyOnStart && !isDocumentHidden()) {
      void refresh("initial");
    } else {
      scheduleNext();
    }
  }

  function stop(): void {
    if (!running) return;
    running = false;
    clearTimer();

    if (activeTask !== null) {
      activeTask.controller.abort();
      activeTask = null;
    }

    doc?.removeEventListener("visibilitychange", handleVisibilityChange);
    win?.removeEventListener("focus", handleFocus);
    win?.removeEventListener("online", handleOnline);
    win?.removeEventListener("pageshow", handlePageShow);

    if (channel) {
      channel.onmessage = null;
      try {
        channel.close();
      } catch {
        // Ignore BroadcastChannel close errors during unmount
      }
      channel = null;
    }
  }

  return {
    start,
    stop,
    refresh,
    getState: () => state
  };
}

export interface CreateDragSafeStateBufferOptions<T> {
  onApply: (next: T) => void;
  maxDragHoldMs?: number;
  nowFn?: () => number;
}

export interface DragSafeStateBuffer<T> {
  setDragging: (dragging: boolean) => void;
  push: (next: T, options?: { force?: boolean }) => void;
  clearDeferred: () => void;
}

export function createDragSafeStateBuffer<T>(
  options: CreateDragSafeStateBufferOptions<T>
): DragSafeStateBuffer<T> {
  const maxDragHoldMs = options.maxDragHoldMs ?? DEFAULT_MAX_DRAG_HOLD_MS;
  const nowFn = options.nowFn ?? Date.now;

  let dragging = false;
  let dragStartedAt = 0;
  let hasDeferred = false;
  let deferredValue: T | undefined;

  function isActivelyHolding(): boolean {
    if (!dragging) return false;
    if (nowFn() - dragStartedAt > maxDragHoldMs) {
      dragging = false;
      return false;
    }
    return true;
  }

  function clearDeferred(): void {
    hasDeferred = false;
    deferredValue = undefined;
  }

  function setDragging(nextDragging: boolean): void {
    if (nextDragging) {
      dragging = true;
      dragStartedAt = nowFn();
      return;
    }
    dragging = false;
    if (hasDeferred) {
      const valueToFlush = deferredValue as T;
      clearDeferred();
      options.onApply(valueToFlush);
    }
  }

  function push(next: T, pushOptions?: { force?: boolean }): void {
    if (pushOptions?.force || !isActivelyHolding()) {
      clearDeferred();
      options.onApply(next);
      return;
    }
    hasDeferred = true;
    deferredValue = next;
  }

  return {
    setDragging,
    push,
    clearDeferred
  };
}

export interface UseLiveAutoRefreshOptions {
  enabled?: boolean;
  intervalMs?: number;
  runImmediatelyOnMount?: boolean;
  channelName?: string;
  runRefresh: (ctx: LiveRefreshRunContext) => Promise<boolean>;
}

export function useLiveAutoRefresh(options: UseLiveAutoRefreshOptions): {
  liveState: LiveSyncState;
  triggerRefresh: (reason?: LiveRefreshReason) => Promise<boolean>;
} {
  const {
    enabled = true,
    intervalMs = LIVE_REFRESH_INTERVAL_MS,
    runImmediatelyOnMount = true,
    channelName = DEFAULT_LIVE_SYNC_CHANNEL
  } = options;

  const runRefreshRef = useRef(options.runRefresh);
  runRefreshRef.current = options.runRefresh;

  const controllerRef = useRef<LiveRefreshController | null>(null);
  const [liveState, setLiveState] = useState<LiveSyncState>({
    status: "live",
    consecutiveFailures: 0,
    lastSyncedAtMs: null
  });

  useEffect(() => {
    if (!enabled) return;
    const ctrl = createLiveRefreshController({
      intervalMs,
      runImmediatelyOnStart: runImmediatelyOnMount,
      channelName,
      onStateChange: (next) => setLiveState(next),
      runRefresh: (ctx) => runRefreshRef.current(ctx)
    });
    controllerRef.current = ctrl;
    ctrl.start();
    return () => {
      ctrl.stop();
      if (controllerRef.current === ctrl) {
        controllerRef.current = null;
      }
    };
  }, [enabled, intervalMs, runImmediatelyOnMount, channelName]);

  const triggerRefresh = useCallback(async (reason: LiveRefreshReason = "manual") => {
    if (controllerRef.current) {
      return controllerRef.current.refresh(reason);
    }
    const fallbackController = new AbortController();
    return runRefreshRef.current({
      seq: 1,
      reason,
      signal: fallbackController.signal,
      isLatest: () => !fallbackController.signal.aborted
    });
  }, []);

  return {
    liveState,
    triggerRefresh
  };
}
