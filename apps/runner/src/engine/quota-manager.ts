import { parseAgyUsageJson } from "../adapters/agy.js";
import { filterAllowedAdapterEnv } from "../adapters/types.js";
import { resolvePoolFamily, resolvePoolHostEnv, type ProviderPoolConfig } from "../config.js";
import { SecretRedactor } from "../security/redactor.js";
import { runInSandbox } from "../security/sandbox.js";
import type { RunnerApiClient } from "./api-client.js";
import type { ProviderHealthState } from "./model-router.js";
import type { QuotaErrorClassification } from "./quota-patterns.js";

export interface QuotaManagerOptions {
  pools: readonly ProviderPoolConfig[];
  apiClient?: RunnerApiClient;
  agentHomeBaseDir?: string;
  sandboxUser?: string;
  adapterEnv?: Record<string, Record<string, string>>;
  redactor?: SecretRedactor;
  hostEnv?: NodeJS.ProcessEnv;
  runAgyUsage?: (pool: ProviderPoolConfig) => Promise<string>;
  fetchImpl?: typeof fetch;
}

export interface PoolProbeOutcome {
  poolId: string;
  recovered: boolean;
  status: ProviderHealthState["status"];
}

const HTTP_MODELS_HEALTHY_PROBE_INTERVAL_MS = 60_000;
const AGY_USAGE_HEALTHY_PROBE_INTERVAL_MS = 300_000;
const HTTP_MODELS_PROBE_TIMEOUT_MS = 3_000;
const MIN_PACE_COOLDOWN_MS = 15 * 60_000;

function evaluateAgyPoolPacing(
  pool: ProviderPoolConfig,
  parsed: ReturnType<typeof parseAgyUsageJson>,
  now: Date
): { healthy: boolean; cooldownUntil: string | null } {
  const meets5h = parsed.remaining5hPct >= pool.min_quota_pct;
  const meetsHardWeekly = parsed.remainingWeeklyPct >= pool.min_quota_pct;

  let dynamicWeeklyFloor = pool.min_quota_pct;
  let paceUnlockIso: string | null = null;

  if (
    typeof pool.daily_pace_pct === "number" &&
    pool.daily_pace_pct > 0 &&
    parsed.resetWeeklyTime
  ) {
    const resetMs = Date.parse(parsed.resetWeeklyTime);
    if (!Number.isNaN(resetMs) && resetMs > now.getTime()) {
      const daysUntilReset = (resetMs - now.getTime()) / 86_400_000;
      const futureDays = Math.max(0, daysUntilReset - 1);
      dynamicWeeklyFloor = Math.min(
        95,
        Math.round(pool.min_quota_pct + futureDays * pool.daily_pace_pct)
      );
      if (meetsHardWeekly && parsed.remainingWeeklyPct < dynamicWeeklyFloor) {
        const futureDaysAtUnlock =
          (parsed.remainingWeeklyPct - pool.min_quota_pct) / pool.daily_pace_pct;
        const rawUnlockMs = resetMs - (futureDaysAtUnlock + 1) * 86_400_000;
        const clampedUnlockMs = Math.min(
          resetMs,
          Math.max(now.getTime() + MIN_PACE_COOLDOWN_MS, Math.round(rawUnlockMs))
        );
        paceUnlockIso = new Date(clampedUnlockMs).toISOString();
      }
    }
  }

  if (meets5h && parsed.remainingWeeklyPct >= dynamicWeeklyFloor) {
    return { healthy: true, cooldownUntil: null };
  }

  const blockingCandidates: string[] = [];
  if (!meets5h && parsed.reset5hTime) {
    blockingCandidates.push(parsed.reset5hTime);
  }
  if (!meetsHardWeekly && parsed.resetWeeklyTime) {
    blockingCandidates.push(parsed.resetWeeklyTime);
  } else if (paceUnlockIso) {
    blockingCandidates.push(paceUnlockIso);
  }

  let cooldownUntil: string | null = null;
  if (blockingCandidates.length > 0) {
    cooldownUntil =
      blockingCandidates.sort((a, b) => Date.parse(b) - Date.parse(a))[0] ?? null;
  } else {
    cooldownUntil = parsed.effectiveResetTime;
  }

  return { healthy: false, cooldownUntil };
}

export class QuotaManager {
  private readonly poolsById: Map<string, ProviderPoolConfig>;
  private readonly pools: readonly ProviderPoolConfig[];
  private readonly healthMap = new Map<string, ProviderHealthState>();
  private readonly seededPoolIds = new Set<string>();
  private readonly apiClient?: RunnerApiClient;
  private readonly agentHomeBaseDir?: string;
  private readonly sandboxUser?: string;
  private readonly adapterEnv?: Record<string, Record<string, string>>;
  private readonly redactor: SecretRedactor;
  private readonly hostEnv: NodeJS.ProcessEnv;
  private readonly runAgyUsageImpl?: (pool: ProviderPoolConfig) => Promise<string>;
  private readonly fetchImpl: typeof fetch;

  constructor(options: QuotaManagerOptions) {
    this.pools = [...options.pools];
    this.poolsById = new Map(this.pools.map((p) => [p.id, p]));
    this.apiClient = options.apiClient;
    this.agentHomeBaseDir = options.agentHomeBaseDir;
    this.sandboxUser = options.sandboxUser;
    this.adapterEnv = options.adapterEnv;
    this.redactor = options.redactor ?? new SecretRedactor();
    this.hostEnv = options.hostEnv ?? process.env;
    this.runAgyUsageImpl = options.runAgyUsage;
    this.fetchImpl = options.fetchImpl ?? fetch;

    for (const pool of this.pools) {
      this.healthMap.set(pool.id, {
        pool_id: pool.id,
        adapter: pool.adapter,
        family: resolvePoolFamily(pool),
        status: "healthy",
        cooldown_until: null,
        remaining_5h_pct: null,
        remaining_weekly_pct: null,
        consecutive_failures: 0,
        last_error: null,
        last_probe_at: null,
        probe_requested_at: null
      });
    }
  }

  getHealth(poolId: string): ProviderHealthState | undefined {
    return this.healthMap.get(poolId);
  }

  getHealthMap(): ReadonlyMap<string, ProviderHealthState> {
    return this.healthMap;
  }

  hasPendingProbeRequests(): boolean {
    for (const h of this.healthMap.values()) {
      if (h.status !== "disabled" && h.probe_requested_at !== null) {
        return true;
      }
    }
    return false;
  }

  areAllCloudPoolsExhausted(): boolean {
    const cloudPools = this.pools.filter((p) => !p.local_fallback);
    const activeCloud = cloudPools.filter(
      (p) => (this.healthMap.get(p.id)?.status ?? "healthy") !== "disabled"
    );
    return (
      activeCloud.length > 0 &&
      activeCloud.every((p) => this.healthMap.get(p.id)?.status === "exhausted")
    );
  }

  async syncFromServer(): Promise<void> {
    if (!this.apiClient?.listProviders) return;
    const { providers } = await this.apiClient.listProviders();
    this.seededPoolIds.clear();
    for (const p of providers) {
      if (!this.poolsById.has(p.pool_id)) continue;
      this.seededPoolIds.add(p.pool_id);
      this.healthMap.set(p.pool_id, {
        pool_id: p.pool_id,
        adapter: p.adapter,
        family: p.family,
        status: p.status,
        cooldown_until: p.cooldown_until,
        remaining_5h_pct: p.remaining_5h_pct,
        remaining_weekly_pct: p.remaining_weekly_pct,
        consecutive_failures: p.consecutive_failures,
        last_error: p.last_error,
        last_probe_at: p.last_probe_at,
        probe_requested_at: p.probe_requested_at
      });
    }
  }

  private async persistHealth(
    state: ProviderHealthState,
    clearProbeRequest = false
  ): Promise<void> {
    this.healthMap.set(state.pool_id, state);
    if (!this.apiClient?.upsertProviderHealth) return;
    await this.apiClient
      .upsertProviderHealth({
        pool_id: state.pool_id,
        adapter: state.adapter,
        family: state.family,
        status: state.status,
        cooldown_until: state.cooldown_until,
        remaining_5h_pct: state.remaining_5h_pct,
        remaining_weekly_pct: state.remaining_weekly_pct,
        consecutive_failures: state.consecutive_failures,
        last_error: state.last_error,
        last_probe_at: state.last_probe_at,
        clear_probe_request: clearProbeRequest
      })
      .then(() => {
        this.seededPoolIds.add(state.pool_id);
      })
      .catch(() => undefined);
  }

  private async runAgyUsage(pool: ProviderPoolConfig): Promise<string> {
    if (this.runAgyUsageImpl) {
      return this.runAgyUsageImpl(pool);
    }
    const mergedEnv: Record<string, string> = {
      ...(this.adapterEnv?.agy ?? {}),
      ...(this.adapterEnv?.[pool.adapter] ?? {}),
      ...resolvePoolHostEnv(pool, this.hostEnv).env
    };
    const filteredEnv = filterAllowedAdapterEnv(mergedEnv, { includeHostSecrets: true });
    const res = await runInSandbox({
      command: pool.binary ?? "agy",
      args: ["usage", "--json"],
      cwd: process.cwd(),
      timeoutMs: 30_000,
      agentHomeBaseDir: this.agentHomeBaseDir,
      sandboxUser: this.sandboxUser,
      extraEnv: filteredEnv
    });
    if (res.exitCode !== 0) {
      throw new Error(`agy usage --json exited ${res.exitCode}: ${res.stderr.trim()}`);
    }
    return res.stdout;
  }

  async markRateLimited(
    pool: ProviderPoolConfig,
    classification: QuotaErrorClassification,
    rawError: string,
    now: Date = new Date()
  ): Promise<ProviderHealthState> {
    const prev = this.healthMap.get(pool.id);
    const failures = (prev?.consecutive_failures ?? 0) + 1;
    let cooldownUntil: string | null = classification.resetAtIso ?? null;
    let remaining5hPct = prev?.remaining_5h_pct ?? null;
    let remainingWeeklyPct = prev?.remaining_weekly_pct ?? null;
    let lastProbeAt = prev?.last_probe_at ?? null;

    if (!cooldownUntil && pool.probe_kind === "agy_usage" && pool.usage_group) {
      try {
        const usageOut = await this.runAgyUsage(pool);
        const parsed = parseAgyUsageJson(usageOut, pool.usage_group, pool.min_quota_pct);
        remaining5hPct = parsed.remaining5hPct;
        remainingWeeklyPct = parsed.remainingWeeklyPct;
        lastProbeAt = now.toISOString();
        if (parsed.effectiveResetTime) {
          cooldownUntil = parsed.effectiveResetTime;
        }
      } catch {
        // Fall back to retryAfterSec / exponential backoff
      }
    }

    if (!cooldownUntil) {
      const backoffSec =
        classification.retryAfterSec ?? Math.min(3600, 60 * 2 ** Math.min(failures - 1, 5));
      cooldownUntil = new Date(now.getTime() + backoffSec * 1000).toISOString();
    }

    const next: ProviderHealthState = {
      pool_id: pool.id,
      adapter: pool.adapter,
      family: resolvePoolFamily(pool),
      status: "cooldown",
      cooldown_until: cooldownUntil,
      remaining_5h_pct: remaining5hPct,
      remaining_weekly_pct: remainingWeeklyPct,
      consecutive_failures: failures,
      last_error: this.redactor.redactString(rawError).slice(0, 1000),
      last_probe_at: lastProbeAt,
      probe_requested_at: prev?.probe_requested_at ?? null
    };

    await this.persistHealth(next);
    return next;
  }

  async markExhausted(
    pool: ProviderPoolConfig,
    rawError: string,
    now: Date = new Date()
  ): Promise<ProviderHealthState> {
    const prev = this.healthMap.get(pool.id);
    const next: ProviderHealthState = {
      pool_id: pool.id,
      adapter: pool.adapter,
      family: resolvePoolFamily(pool),
      status: "exhausted",
      cooldown_until: null,
      remaining_5h_pct: prev?.remaining_5h_pct ?? null,
      remaining_weekly_pct: prev?.remaining_weekly_pct ?? null,
      consecutive_failures: (prev?.consecutive_failures ?? 0) + 1,
      last_error: this.redactor.redactString(rawError).slice(0, 1000),
      last_probe_at: now.toISOString(),
      probe_requested_at: prev?.probe_requested_at ?? null
    };

    await this.persistHealth(next);
    return next;
  }

  async markHealthyOnSuccess(
    pool: ProviderPoolConfig,
    now: Date = new Date()
  ): Promise<void> {
    const current = this.healthMap.get(pool.id);
    if (!current || current.status === "disabled") {
      return;
    }
    if (
      current.status === "healthy" &&
      current.consecutive_failures === 0 &&
      current.last_error === null &&
      current.cooldown_until === null
    ) {
      return;
    }
    const next: ProviderHealthState = {
      ...current,
      status: "healthy",
      cooldown_until: null,
      consecutive_failures: 0,
      last_error: null,
      last_probe_at: current.last_probe_at ?? now.toISOString()
    };
    await this.persistHealth(next, false);
  }

  async markTransientUnavailable(
    pool: ProviderPoolConfig,
    rawError: string,
    cooldownSec = 180,
    now: Date = new Date()
  ): Promise<ProviderHealthState> {
    const prev = this.healthMap.get(pool.id);
    const failures = (prev?.consecutive_failures ?? 0) + 1;
    const nextStatus = prev?.status === "exhausted" ? "exhausted" : "cooldown";
    const cooldownUntil =
      nextStatus === "cooldown"
        ? new Date(now.getTime() + Math.max(15, cooldownSec) * 1000).toISOString()
        : null;
    const next: ProviderHealthState = {
      pool_id: pool.id,
      adapter: pool.adapter,
      family: resolvePoolFamily(pool),
      status: nextStatus,
      cooldown_until: cooldownUntil,
      remaining_5h_pct: prev?.remaining_5h_pct ?? null,
      remaining_weekly_pct: prev?.remaining_weekly_pct ?? null,
      consecutive_failures: failures,
      last_error: this.redactor.redactString(rawError).slice(0, 1000),
      last_probe_at: now.toISOString(),
      probe_requested_at: prev?.probe_requested_at ?? null
    };

    await this.persistHealth(next);
    return next;
  }

  async probePool(
    pool: ProviderPoolConfig,
    now: Date = new Date()
  ): Promise<PoolProbeOutcome> {
    const current = this.healthMap.get(pool.id) ?? {
      pool_id: pool.id,
      adapter: pool.adapter,
      family: resolvePoolFamily(pool),
      status: "healthy" as const,
      cooldown_until: null,
      remaining_5h_pct: null,
      remaining_weekly_pct: null,
      consecutive_failures: 0,
      last_error: null,
      last_probe_at: null,
      probe_requested_at: null
    };

    if (current.status === "disabled") {
      return { poolId: pool.id, recovered: false, status: "disabled" };
    }

    const wasUnavailable = current.status !== "healthy";

    if (pool.probe_kind === "agy_usage") {
      if (!pool.usage_group) {
        return { poolId: pool.id, recovered: false, status: current.status };
      }
      try {
        const stdout = await this.runAgyUsage(pool);
        const parsed = parseAgyUsageJson(stdout, pool.usage_group, pool.min_quota_pct);
        const pacing = evaluateAgyPoolPacing(pool, parsed, now);

        if (pacing.healthy) {
          const next: ProviderHealthState = {
            ...current,
            status: "healthy",
            cooldown_until: null,
            remaining_5h_pct: parsed.remaining5hPct,
            remaining_weekly_pct: parsed.remainingWeeklyPct,
            consecutive_failures: 0,
            last_error: null,
            last_probe_at: now.toISOString(),
            probe_requested_at: null
          };
          await this.persistHealth(next, true);
          return { poolId: pool.id, recovered: wasUnavailable, status: "healthy" };
        }

        const resolvedCooldownUntil = pacing.cooldownUntil ?? current.cooldown_until;
        const nextStatus =
          current.status === "exhausted" && !resolvedCooldownUntil ? "exhausted" : "cooldown";
        const next: ProviderHealthState = {
          ...current,
          status: nextStatus,
          cooldown_until: nextStatus === "cooldown" ? resolvedCooldownUntil : null,
          remaining_5h_pct: parsed.remaining5hPct,
          remaining_weekly_pct: parsed.remainingWeeklyPct,
          last_probe_at: now.toISOString(),
          probe_requested_at: null
        };
        await this.persistHealth(next, true);
        return { poolId: pool.id, recovered: false, status: nextStatus };
      } catch (err) {
        const next: ProviderHealthState = {
          ...current,
          last_error: this.redactor.redactString(
            err instanceof Error ? err.message : String(err)
          ),
          last_probe_at: now.toISOString(),
          probe_requested_at: null
        };
        await this.persistHealth(next, true);
        return { poolId: pool.id, recovered: false, status: current.status };
      }
    }

    if (pool.probe_kind === "http_models") {
      // Exhausted (402) does not auto-recover on timer
      if (current.status === "exhausted") {
        if (current.probe_requested_at !== null) {
          await this.persistHealth(
            { ...current, last_probe_at: now.toISOString(), probe_requested_at: null },
            true
          );
        }
        return { poolId: pool.id, recovered: false, status: "exhausted" };
      }
      const cooldownTs = current.cooldown_until ? Date.parse(current.cooldown_until) : 0;
      const cooldownElapsed =
        !current.cooldown_until || Number.isNaN(cooldownTs) || now.getTime() >= cooldownTs;
      if (!cooldownElapsed && current.probe_requested_at === null) {
        return { poolId: pool.id, recovered: false, status: current.status };
      }
      if (!pool.probe_url) {
        if (current.probe_requested_at !== null) {
          await this.persistHealth(
            { ...current, last_probe_at: now.toISOString(), probe_requested_at: null },
            true
          );
        }
        return { poolId: pool.id, recovered: false, status: current.status };
      }
      try {
        const res = await this.fetchImpl(pool.probe_url, {
          method: "GET",
          signal: AbortSignal.timeout(HTTP_MODELS_PROBE_TIMEOUT_MS)
        });
        if (res.status === 200) {
          const canRecoverNow = cooldownElapsed;
          const nextStatus = canRecoverNow ? "healthy" : current.status;
          const next: ProviderHealthState = {
            ...current,
            status: nextStatus,
            cooldown_until: canRecoverNow ? null : current.cooldown_until,
            consecutive_failures: canRecoverNow ? 0 : current.consecutive_failures,
            last_error: canRecoverNow ? null : current.last_error,
            last_probe_at: now.toISOString(),
            probe_requested_at: null
          };
          await this.persistHealth(next, true);
          return {
            poolId: pool.id,
            recovered: canRecoverNow && wasUnavailable,
            status: nextStatus
          };
        }
        const nextCooldownUntil =
          current.status === "cooldown"
            ? current.cooldown_until
            : new Date(now.getTime() + HTTP_MODELS_HEALTHY_PROBE_INTERVAL_MS).toISOString();
        const next: ProviderHealthState = {
          ...current,
          status: "cooldown",
          cooldown_until: nextCooldownUntil,
          consecutive_failures: current.consecutive_failures + 1,
          last_error: `HTTP ${res.status} from ${pool.probe_url}`,
          last_probe_at: now.toISOString(),
          probe_requested_at: null
        };
        await this.persistHealth(next, true);
        return { poolId: pool.id, recovered: false, status: "cooldown" };
      } catch (err) {
        const nextCooldownUntil =
          current.status === "cooldown"
            ? current.cooldown_until
            : new Date(now.getTime() + HTTP_MODELS_HEALTHY_PROBE_INTERVAL_MS).toISOString();
        const next: ProviderHealthState = {
          ...current,
          status: "cooldown",
          cooldown_until: nextCooldownUntil,
          consecutive_failures: current.consecutive_failures + 1,
          last_error: this.redactor.redactString(
            err instanceof Error ? err.message : String(err)
          ),
          last_probe_at: now.toISOString(),
          probe_requested_at: null
        };
        await this.persistHealth(next, true);
        return { poolId: pool.id, recovered: false, status: "cooldown" };
      }
    }

    // probe_kind === "none": exhausted never recovers by timer; cooldown recovers once now >= cooldown_until
    // Preserve consecutive_failures until a real adapter call succeeds (markHealthyOnSuccess) so
    // unparsed weekly limits escalate exponential backoff instead of looping every 60s.
    if (current.status === "exhausted") {
      if (current.probe_requested_at !== null) {
        await this.persistHealth(
          { ...current, last_probe_at: now.toISOString(), probe_requested_at: null },
          true
        );
      }
      return { poolId: pool.id, recovered: false, status: "exhausted" };
    }
    if (current.status === "cooldown" && current.cooldown_until) {
      const ts = Date.parse(current.cooldown_until);
      if (!Number.isNaN(ts) && now.getTime() >= ts) {
        const next: ProviderHealthState = {
          ...current,
          status: "healthy",
          cooldown_until: null,
          last_probe_at: now.toISOString(),
          probe_requested_at: null
        };
        await this.persistHealth(next, true);
        return { poolId: pool.id, recovered: true, status: "healthy" };
      }
    }

    if (current.probe_requested_at !== null) {
      const next: ProviderHealthState = {
        ...current,
        last_probe_at: now.toISOString(),
        probe_requested_at: null
      };
      await this.persistHealth(next, true);
    }

    return { poolId: pool.id, recovered: false, status: current.status };
  }

  async probeAll(now: Date = new Date()): Promise<{
    recoveredPoolIds: string[];
    allCloudExhausted: boolean;
  }> {
    await this.syncFromServer().catch(() => undefined);

    const recoveredPoolIds: string[] = [];
    for (const pool of this.pools) {
      const health = this.healthMap.get(pool.id);
      const lastProbeMs = health?.last_probe_at ? Date.parse(health.last_probe_at) : Number.NaN;
      const periodicRefreshDue =
        pool.probe_kind === "http_models"
          ? Number.isNaN(lastProbeMs) ||
            now.getTime() - lastProbeMs >= HTTP_MODELS_HEALTHY_PROBE_INTERVAL_MS
          : pool.probe_kind === "agy_usage"
            ? Number.isNaN(lastProbeMs) ||
              now.getTime() - lastProbeMs >= AGY_USAGE_HEALTHY_PROBE_INTERVAL_MS
            : false;
      const cooldownTs = health?.cooldown_until ? Date.parse(health.cooldown_until) : Number.NaN;
      const cooldownElapsed =
        !health?.cooldown_until || Number.isNaN(cooldownTs) || now.getTime() >= cooldownTs;
      const shouldProbe =
        pool.probe_kind === "agy_usage"
          ? !health ||
            health.probe_requested_at !== null ||
            (health.status === "cooldown" && cooldownElapsed) ||
            (health.status !== "disabled" && periodicRefreshDue)
          : !health ||
            health.status === "cooldown" ||
            health.probe_requested_at !== null ||
            (health.status === "healthy" && periodicRefreshDue);

      if (shouldProbe) {
        const outcome = await this.probePool(pool, now);
        if (outcome.recovered) {
          recoveredPoolIds.push(pool.id);
        }
      }

      if (!this.seededPoolIds.has(pool.id)) {
        const current = this.healthMap.get(pool.id);
        if (current) {
          await this.persistHealth(current, false);
        }
      }
    }

    return {
      recoveredPoolIds,
      allCloudExhausted: this.areAllCloudPoolsExhausted()
    };
  }
}
