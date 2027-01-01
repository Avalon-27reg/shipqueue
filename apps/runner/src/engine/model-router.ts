import type {
  FloorGuardVerdict,
  PremergeCheckItem,
  PremergeItemStatus,
  PremergeVerdict,
  ProviderHealthStatus
} from "@shipqueue/contracts";
import {
  resolvePoolFamily,
  type ProviderPoolConfig,
  type RoutingConfig
} from "../config.js";

export interface ProviderHealthState {
  pool_id: string;
  adapter: string;
  family: string;
  status: ProviderHealthStatus;
  cooldown_until: string | null;
  remaining_5h_pct: number | null;
  remaining_weekly_pct: number | null;
  consecutive_failures: number;
  last_error: string | null;
  last_probe_at: string | null;
  probe_requested_at: string | null;
}

export interface ResolvedPoolCandidate {
  pool: ProviderPoolConfig;
  model: string;
  family: string;
}

export type RoleSelectionResult =
  | { kind: "selected"; candidate: ResolvedPoolCandidate }
  | { kind: "wait_quota"; reason: string; earliestResumeAt: string | null; allCloudExhausted: boolean }
  | { kind: "blocked"; code: string; reason: string };

export type ReviewerSelectionResult =
  | { kind: "selected"; candidates: ResolvedPoolCandidate[] }
  | { kind: "wait_quota"; reason: string; earliestResumeAt: string | null; allCloudExhausted: boolean }
  | { kind: "blocked"; code: "NO_INDEPENDENT_REVIEWER"; reason: string };

export interface ModelRouterOptions {
  pools: readonly ProviderPoolConfig[];
  routing?: Partial<RoutingConfig>;
}

const COMPLEX_PATH_RE = /(^|\/)(auth|billing|migrations?)(\/|\.)/i;

export function shouldEscalateToComplex(params: {
  diffLines: number;
  changedFiles: readonly string[];
  consecutiveTier2Failures: number;
  escalationThreshold?: number;
}): { escalate: boolean; reason?: string } {
  const threshold = params.escalationThreshold ?? 2;
  if (params.diffLines > 500) {
    return { escalate: true, reason: `diff_lines=${params.diffLines} > 500` };
  }
  const sensitive = params.changedFiles.filter((f) => COMPLEX_PATH_RE.test(f));
  if (sensitive.length > 0) {
    return { escalate: true, reason: `sensitive_paths=${sensitive.slice(0, 5).join(",")}` };
  }
  if (params.consecutiveTier2Failures >= threshold) {
    return {
      escalate: true,
      reason: `consecutive_tier2_failures=${params.consecutiveTier2Failures} >= ${threshold}`
    };
  }
  return { escalate: false };
}

function combineStatuses(statuses: readonly PremergeItemStatus[]): PremergeItemStatus {
  if (statuses.some((s) => s === "fail")) return "fail";
  if (statuses.some((s) => s === "unchecked")) return "unchecked";
  return "pass";
}

function mergeCheckField(
  entries: ReadonlyArray<{ model: string; item: PremergeCheckItem }>
): PremergeCheckItem {
  const status = combineStatuses(entries.map((e) => e.item.status));
  const evidenceParts = entries
    .map((e) => {
      const ev = e.item.evidence.trim();
      return ev ? `[${e.model}] ${ev}` : "";
    })
    .filter(Boolean);
  return {
    status,
    evidence: evidenceParts.join("\n")
  };
}

/**
 * Deterministic AND-merge of 1 or 2 independent premerge verdicts.
 * `floor_guard` is always supplied by harness-executed scripts/floor-guard.mjs.
 */
export function mergePremergeVerdicts(
  entries: ReadonlyArray<{ model: string; verdict: PremergeVerdict }>,
  realFloorGuard: FloorGuardVerdict
): PremergeVerdict {
  if (entries.length === 0) {
    throw new Error("mergePremergeVerdicts requires at least one verdict");
  }
  const humanSummaries = entries
    .map((e) => e.verdict.human_summary?.trim() ?? "")
    .filter((s) => s.length > 0);
  const humanSummary =
    humanSummaries.length > 0 ? humanSummaries[0]!.slice(0, 800) : undefined;

  // Conservative OR for user_visible_changes:
  // - If any reviewer reports true -> true
  // - Only if ALL reviewers explicitly report false -> false
  // - Otherwise undefined (fail-closed -> requires manual acceptance)
  const visValues = entries.map((e) => e.verdict.user_visible_changes);
  let userVisibleChanges: boolean | undefined;
  if (visValues.some((v) => v === true)) {
    userVisibleChanges = true;
  } else if (visValues.every((v) => v === false)) {
    userVisibleChanges = false;
  }

  const checkPath =
    entries
      .map((e) => e.verdict.check_path?.trim() ?? "")
      .find((p) => p.length > 0 && p.startsWith("/")) ?? undefined;

  const checkSteps =
    entries
      .map((e) => e.verdict.check_steps)
      .find((steps) => Array.isArray(steps) && steps.length > 0) ?? undefined;

  return {
    regression: mergeCheckField(entries.map((e) => ({ model: e.model, item: e.verdict.regression }))),
    side_effects: mergeCheckField(
      entries.map((e) => ({ model: e.model, item: e.verdict.side_effects }))
    ),
    think_ahead: mergeCheckField(
      entries.map((e) => ({ model: e.model, item: e.verdict.think_ahead }))
    ),
    compatibility: mergeCheckField(
      entries.map((e) => ({ model: e.model, item: e.verdict.compatibility }))
    ),
    floor_guard: realFloorGuard,
    ...(humanSummary !== undefined ? { human_summary: humanSummary } : {}),
    ...(userVisibleChanges !== undefined ? { user_visible_changes: userVisibleChanges } : {}),
    ...(checkPath !== undefined ? { check_path: checkPath } : {}),
    ...(checkSteps !== undefined ? { check_steps: checkSteps } : {})
  };
}

function getPoolStatus(
  pool: ProviderPoolConfig,
  healthMap: ReadonlyMap<string, ProviderHealthState>
): ProviderHealthStatus {
  return healthMap.get(pool.id)?.status ?? "healthy";
}

function computeWaitMeta(
  pools: readonly ProviderPoolConfig[],
  healthMap: ReadonlyMap<string, ProviderHealthState>
): { earliestResumeAt: string | null; allCloudExhausted: boolean } {
  const cooldownTimes: number[] = [];
  const cloudPools = pools.filter((p) => !p.local_fallback);

  for (const pool of pools) {
    const h = healthMap.get(pool.id);
    if (h?.status === "cooldown" && h.cooldown_until) {
      const ts = Date.parse(h.cooldown_until);
      if (!Number.isNaN(ts)) cooldownTimes.push(ts);
    }
  }

  const nonDisabledCloud = cloudPools.filter((p) => getPoolStatus(p, healthMap) !== "disabled");
  const allCloudExhausted =
    nonDisabledCloud.length > 0 &&
    nonDisabledCloud.every((p) => getPoolStatus(p, healthMap) === "exhausted");

  cooldownTimes.sort((a, b) => a - b);
  return {
    earliestResumeAt: cooldownTimes[0] !== undefined ? new Date(cooldownTimes[0]).toISOString() : null,
    allCloudExhausted
  };
}

export class ModelRouter {
  private readonly pools: readonly ProviderPoolConfig[];
  private readonly preferredReviewFamilies: number;
  private readonly minIndependentReviewFamilies: number;
  private readonly localFirstForReview: boolean;

  constructor(options: ModelRouterOptions) {
    this.pools = [...options.pools].sort(
      (a, b) => a.priority - b.priority || a.id.localeCompare(b.id)
    );
    this.preferredReviewFamilies = options.routing?.preferred_review_families ?? 2;
    this.minIndependentReviewFamilies = options.routing?.min_independent_review_families ?? 1;
    this.localFirstForReview = Boolean(options.routing?.local_first_for_review);
  }

  getPools(): readonly ProviderPoolConfig[] {
    return this.pools;
  }

  selectForRole(params: {
    role: "implement" | "audit";
    tier: "standard" | "complex";
    localEligible: boolean;
    allowLocalOnComplex?: boolean;
    healthMap: ReadonlyMap<string, ProviderHealthState>;
    excludePoolIds?: ReadonlySet<string>;
    currentExecutorFamilies?: ReadonlySet<string>;
  }): RoleSelectionResult {
    const existingExecFamilies = new Set(
      Array.from(params.currentExecutorFamilies ?? [])
        .map((f) => f.trim().toLowerCase())
        .filter(Boolean)
    );
    const nonDisabledReviewFamilies = new Set(
      this.pools
        .filter(
          (p) =>
            p.roles.includes("review") &&
            getPoolStatus(p, params.healthMap) !== "disabled"
        )
        .map((p) => resolvePoolFamily(p))
    );
    const nonDisabledPremergeFamilies = new Set(
      this.pools
        .filter(
          (p) =>
            p.roles.includes("premerge") &&
            getPoolStatus(p, params.healthMap) !== "disabled"
        )
        .map((p) => resolvePoolFamily(p))
    );

    const wouldPreserveZarubinReviewer = (pool: ProviderPoolConfig): boolean => {
      if (params.role !== "implement") return true;
      const fam = resolvePoolFamily(pool);
      if (existingExecFamilies.has(fam)) return true;
      const nextExec = new Set([...existingExecFamilies, fam]);
      const remRev = Array.from(nonDisabledReviewFamilies).filter((f) => !nextExec.has(f));
      const remPm = Array.from(nonDisabledPremergeFamilies).filter((f) => !nextExec.has(f));
      return (
        remRev.length >= this.minIndependentReviewFamilies &&
        remPm.length >= this.minIndependentReviewFamilies
      );
    };

    const eligible = this.pools.filter((pool) => {
      if (!pool.roles.includes(params.role)) return false;
      if (params.excludePoolIds?.has(pool.id)) return false;
      if (pool.local_fallback && params.role === "implement") {
        if (params.tier === "complex" && !params.allowLocalOnComplex) return false;
        if (!params.localEligible) return false;
      }
      return true;
    });

    const nonDisabled = eligible.filter(
      (p) => getPoolStatus(p, params.healthMap) !== "disabled"
    );
    if (nonDisabled.length === 0) {
      return {
        kind: "blocked",
        code: "NO_ELIGIBLE_POOL",
        reason: `No enabled provider pool for role=${params.role}, tier=${params.tier}`
      };
    }

    const zarubinSafe = nonDisabled.filter(wouldPreserveZarubinReviewer);
    const candidatePools = zarubinSafe.length > 0 ? zarubinSafe : [];
    if (candidatePools.length === 0) {
      return {
        kind: "blocked",
        code: "NO_INDEPENDENT_REVIEWER",
        reason: `Selecting another implement family beyond [${Array.from(existingExecFamilies).join(", ")}] would leave < ${this.minIndependentReviewFamilies} independent cloud review/premerge family`
      };
    }

    const orderedCandidates =
      params.role === "audit"
        ? [...candidatePools].sort(
            (a, b) => Number(Boolean(a.local_fallback)) - Number(Boolean(b.local_fallback))
          )
        : candidatePools;

    for (const pool of orderedCandidates) {
      if (getPoolStatus(pool, params.healthMap) === "healthy") {
        const model =
          params.role === "audit"
            ? (pool.models_by_tier.review ?? pool.models_by_tier.standard)
            : params.tier === "complex"
              ? (pool.models_by_tier.complex ?? pool.models_by_tier.standard)
              : pool.models_by_tier.standard;
        return {
          kind: "selected",
          candidate: {
            pool,
            model,
            family: resolvePoolFamily(pool)
          }
        };
      }
    }

    const waitMeta = computeWaitMeta(candidatePools, params.healthMap);
    return {
      kind: "wait_quota",
      reason: `All ${candidatePools.length} eligible pool(s) for ${params.role}/${params.tier} are in cooldown or exhausted`,
      earliestResumeAt: waitMeta.earliestResumeAt,
      allCloudExhausted: waitMeta.allCloudExhausted
    };
  }

  /**
   * Selects independent cloud (!local_fallback) reviewers strictly outside `executorFamilies`.
   * - Hard Zarubin minimum: >= minIndependentReviewFamilies (default 1)
   * - Preferred parallel diversity: up to preferredReviewFamilies (default 2) distinct families
   * - If structurally 0 independent non-disabled cloud families exist -> immediate BLOCKED (NO_INDEPENDENT_REVIEWER)
   * - If structurally >= min exist, but all are currently in cooldown/exhausted -> wait_quota
   */
  selectReviewers(params: {
    role: "review" | "premerge";
    executorFamilies: readonly string[];
    healthMap: ReadonlyMap<string, ProviderHealthState>;
    preferredFamilies?: number;
    minIndependentFamilies?: number;
    excludePoolIds?: ReadonlySet<string>;
    preferLocalFirst?: boolean;
  }): ReviewerSelectionResult {
    const excludedFamilies = new Set(
      params.executorFamilies.map((f) => f.trim().toLowerCase()).filter(Boolean)
    );
    const minIndependent = params.minIndependentFamilies ?? this.minIndependentReviewFamilies;
    const preferred = Math.max(
      minIndependent,
      params.preferredFamilies ?? this.preferredReviewFamilies
    );
    const preferLocalFirst =
      params.preferLocalFirst ?? (this.localFirstForReview && params.role === "review");

    const structurallyAvailable = this.pools.filter((pool) => {
      if (!pool.roles.includes(params.role)) return false;
      if (params.excludePoolIds?.has(pool.id)) return false;
      if (getPoolStatus(pool, params.healthMap) === "disabled") return false;
      const fam = resolvePoolFamily(pool);
      return !excludedFamilies.has(fam);
    });

    const distinctStructuralFamilies = new Set(
      structurallyAvailable.map((p) => resolvePoolFamily(p))
    );

    if (distinctStructuralFamilies.size < minIndependent) {
      return {
        kind: "blocked",
        code: "NO_INDEPENDENT_REVIEWER",
        reason: `NO_INDEPENDENT_REVIEWER: executor_families=[${Array.from(excludedFamilies).join(", ")}] leaves ${distinctStructuralFamilies.size} independent cloud ${params.role} families (required >= ${minIndependent})`
      };
    }

    const selected: ResolvedPoolCandidate[] = [];
    const chosenFamilies = new Set<string>();

    if (preferLocalFirst) {
      for (const pool of structurallyAvailable) {
        if (selected.length >= preferred) break;
        if (getPoolStatus(pool, params.healthMap) !== "healthy") continue;
        const fam = resolvePoolFamily(pool);
        if (chosenFamilies.has(fam)) continue;
        chosenFamilies.add(fam);
        selected.push({
          pool,
          model: pool.models_by_tier.review ?? pool.models_by_tier.standard,
          family: fam
        });
      }
    } else {
      const cloudAvailable = structurallyAvailable.filter((p) => !p.local_fallback);
      const localAvailable = structurallyAvailable.filter((p) => Boolean(p.local_fallback));

      for (const pool of cloudAvailable) {
        if (selected.length >= preferred) break;
        if (getPoolStatus(pool, params.healthMap) !== "healthy") continue;
        const fam = resolvePoolFamily(pool);
        if (chosenFamilies.has(fam)) continue;
        chosenFamilies.add(fam);
        selected.push({
          pool,
          model: pool.models_by_tier.review ?? pool.models_by_tier.standard,
          family: fam
        });
      }

      if (selected.length < minIndependent) {
        for (const pool of localAvailable) {
          if (selected.length >= minIndependent) break;
          if (getPoolStatus(pool, params.healthMap) !== "healthy") continue;
          const fam = resolvePoolFamily(pool);
          if (chosenFamilies.has(fam)) continue;
          chosenFamilies.add(fam);
          selected.push({
            pool,
            model: pool.models_by_tier.review ?? pool.models_by_tier.standard,
            family: fam
          });
        }
      }
    }

    if (selected.length >= minIndependent) {
      return { kind: "selected", candidates: selected };
    }

    const waitMeta = computeWaitMeta(structurallyAvailable, params.healthMap);
    return {
      kind: "wait_quota",
      reason: `All structurally independent cloud ${params.role} pools are currently in cooldown or exhausted`,
      earliestResumeAt: waitMeta.earliestResumeAt,
      allCloudExhausted: waitMeta.allCloudExhausted
    };
  }
}
