import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { parse as parseYaml } from "yaml";
import { z } from "zod";
import {
  ADAPTER_ENV_ALLOWLIST,
  HOST_SECRET_ENV_ALLOWLIST,
  resolveModelFamily
} from "./adapters/types.js";
import { resolveSafeRepoFile } from "./security/protected-paths.js";
import { SANDBOX_USER_RE } from "./security/sandbox.js";

const ALLOWED_ADAPTER_ENV_KEY_SET = new Set<string>(ADAPTER_ENV_ALLOWLIST);
const ALLOWED_HOST_SECRET_ENV_KEY_SET = new Set<string>(HOST_SECRET_ENV_ALLOWLIST);

const adapterEnvEntrySchema = z
  .record(z.string().trim().min(1), z.string().trim().min(1))
  .superRefine((entry, ctx) => {
    for (const key of Object.keys(entry)) {
      if (!ALLOWED_ADAPTER_ENV_KEY_SET.has(key)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: [key],
          message: `adapter_env key "${key}" is not allowed (allowed: ${ADAPTER_ENV_ALLOWLIST.join(", ")})`
        });
      }
    }
  });

export const adapterEnvSchema = z.record(z.string().trim().min(1), adapterEnvEntrySchema);

const modelRoleConfigSchema = z
  .object({
    adapter: z.string().trim().min(1),
    model: z.string().trim().min(1)
  })
  .strict();

export const modelsConfigSchema = z
  .object({
    executor: modelRoleConfigSchema,
    reviewer: modelRoleConfigSchema,
    auditor: modelRoleConfigSchema.optional(),
    premerge: modelRoleConfigSchema.optional()
  })
  .strict();

export const providerPoolRoleSchema = z.enum(["implement", "audit", "review", "premerge"]);

export const providerPoolModelsByTierSchema = z
  .object({
    standard: z.string().trim().min(1),
    complex: z.string().trim().min(1).optional(),
    review: z.string().trim().min(1).optional()
  })
  .strict();

export const providerPoolSchema = z
  .object({
    id: z.string().trim().min(1),
    adapter: z.string().trim().min(1),
    family: z.string().trim().min(1).optional(),
    models_by_tier: providerPoolModelsByTierSchema,
    usage_group: z.string().trim().min(1).optional(),
    binary: z.string().trim().min(1).optional(),
    read_only_config_path: z.string().trim().min(1).optional(),
    env: adapterEnvEntrySchema.optional(),
    env_from_host: z.array(z.string().trim().min(1)).optional(),
    max_concurrency: z.number().int().min(1).default(1),
    roles: z.array(providerPoolRoleSchema).min(1),
    priority: z.number().int().default(50),
    reserve: z.boolean().optional(),
    local_fallback: z.boolean().default(false),
    probe_kind: z.enum(["agy_usage", "http_models", "none"]).default("none"),
    probe_url: z.string().url().optional(),
    min_quota_pct: z.number().int().min(1).max(100).default(15),
    daily_pace_pct: z.number().min(0).max(50).optional()
  })
  .strict()
  .superRefine((pool, ctx) => {
    if (pool.env_from_host) {
      for (let i = 0; i < pool.env_from_host.length; i += 1) {
        const key = pool.env_from_host[i]!;
        if (!ALLOWED_HOST_SECRET_ENV_KEY_SET.has(key)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["env_from_host", i],
            message: `env_from_host key "${key}" is not allowed (allowed: ${HOST_SECRET_ENV_ALLOWLIST.join(", ")})`
          });
        }
      }
    }
    if (pool.adapter === "opencode-deepseek" && pool.roles.includes("implement")) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["roles"],
        message: 'Adapter "opencode-deepseek" is strictly read-only and cannot have implement role'
      });
    }
    if (pool.probe_kind === "http_models" && !pool.probe_url) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["probe_url"],
        message: 'probe_url is required when probe_kind is "http_models"'
      });
    }
    if (pool.probe_kind === "agy_usage" && !pool.usage_group) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["usage_group"],
        message: 'usage_group is required when probe_kind is "agy_usage"'
      });
    }
  });

export const planAuditModeSchema = z.enum(["basic", "full"]);

export const planAuditCouncilPolicySchema = z.enum(["off", "size_l", "always"]);

export const planAuditConfigSchema = z
  .object({
    mode: planAuditModeSchema.default("basic"),
    council_policy: planAuditCouncilPolicySchema.default("size_l"),
    max_council_rounds: z.number().int().min(1).max(3).default(2),
    preferred_council_families: z.number().int().min(1).max(4).default(2),
    size_l_min_scope_files: z.number().int().min(2).max(100).default(10),
    apply_plan_updates: z.boolean().default(true)
  })
  .strict();

export const routingConfigSchema = z
  .object({
    preferred_review_families: z.number().int().min(1).max(4).default(2),
    min_independent_review_families: z.number().int().min(1).max(4).default(1),
    max_quota_wait_minutes: z.number().positive().default(480),
    escalation_after_failures: z.number().int().min(1).default(2),
    local_first_for_standard: z.boolean().default(false),
    local_first_for_all_phases: z.boolean().default(false),
    local_first_for_review: z.boolean().default(false),
    plan_audit: planAuditConfigSchema.optional()
  })
  .strict();

export const budgetCapSchema = z
  .object({
    max_phase_minutes: z.number().positive().default(30),
    max_run_minutes: z.number().positive().default(180),
    max_tokens: z.number().int().positive().default(500_000)
  })
  .strict();

export const trustedScriptsSchema = z
  .object({
    stage_cmd: z.string().trim().min(1).optional(),
    stage_cmd_sha256: z.string().trim().min(1).optional(),
    migrate_cmd: z.string().trim().min(1).optional(),
    migrate_cmd_sha256: z.string().trim().min(1).optional(),
    ship_cmd: z.string().trim().min(1).optional(),
    ship_cmd_sha256: z.string().trim().min(1).optional(),
    ship_timeout_sec: z.number().int().min(10).max(14_400).optional(),
    rollback_cmd: z.string().trim().min(1).optional(),
    rollback_cmd_sha256: z.string().trim().min(1).optional(),
    post_ship_cmd: z.string().trim().min(1).optional(),
    post_ship_cmd_sha256: z.string().trim().min(1).optional()
  })
  .strict();

export const DEFAULT_UI_PATH_PATTERNS = [
  "**/*.tsx",
  "**/*.jsx",
  "**/*.css",
  "**/*.scss",
  "**/*.html",
  "**/components/**",
  "**/pages/**",
  "**/app/**"
] as const;

export const acceptancePolicySchema = z.enum(["manual", "auto_ship_safe", "auto_ship_green"]);

export const projectConfigSchema = z
  .object({
    repo_path: z.string().trim().min(1),
    base_ref: z.string().trim().min(1).default("origin/main"),
    has_remote: z.boolean().default(true),
    stage_url_template: z.string().trim().min(1).optional(),
    acceptance_policy: acceptancePolicySchema.default("manual"),
    auto_ship_packages: z.array(z.string().trim().min(1)).optional(),
    auto_approve_expand_migrations: z.boolean().optional(),
    auto_heal_ship_failures: z.boolean().optional(),
    max_ship_heal_rounds: z.number().int().min(0).max(5).optional(),
    max_ship_transient_retries: z.number().int().min(0).max(20).optional(),
    ship_retry_backoff_sec: z.number().int().min(1).max(600).optional(),
    ui_path_patterns: z
      .array(z.string().trim().min(1))
      .default([...DEFAULT_UI_PATH_PATTERNS]),
    protected_paths: z.array(z.string().trim().min(1)).default([]),
    budget_cap: budgetCapSchema.default({
      max_phase_minutes: 30,
      max_run_minutes: 180,
      max_tokens: 500_000
    }),
    worktree_setup_cmds: z.array(z.string().trim().min(1)).default([]),
    phase_verify_cmds: z.array(z.string().trim().min(1)).default([]),
    verify_cmds: z.array(z.string().trim().min(1)).default([]),
    shared_merge_files: z.array(z.string().trim().min(1)).default([]),
    shared_merge_regenerate_cmds: z.array(z.string().trim().min(1)).default([]),
    auto_resolve_conflicts: z.boolean().optional(),
    plan_audit: planAuditConfigSchema.optional(),
    trusted_scripts: trustedScriptsSchema.optional()
  })
  .strict();

export const selfImproveConfigSchema = z
  .object({
    enabled: z.boolean().default(false),
    auto_apply: z.boolean().default(false),
    incident_threshold: z.number().int().min(1).max(20).default(2),
    draining_timeout_min: z.number().int().min(1).max(60).default(15)
  })
  .strict();

export const runnerConfigSchema = z
  .object({
    api: z
      .object({
        base_url: z.string().url(),
        runner_name: z.string().trim().min(1),
        token_env: z.string().trim().min(1).default("SHIPQUEUE_RUNNER_TOKEN"),
        bridge_token_env: z.string().trim().min(1).optional()
      })
      .strict(),
    runner: z
      .object({
        max_concurrent_runs: z.number().int().min(1).max(8).default(2),
        max_concurrent_runs_per_project: z.number().int().min(1).max(8).optional(),
        max_concurrent_builds: z.number().int().min(1).max(4).default(1),
        min_free_disk_gb: z.number().positive().default(20),
        heartbeat_interval_sec: z.number().positive().default(20),
        lease_ttl_sec: z.number().positive().default(90),
        max_fix_attempts: z.number().int().min(1).default(3),
        max_revision_rounds: z.number().int().min(1).default(3),
        worktree_root: z.string().trim().min(1),
        agent_home: z.string().trim().min(1),
        sandbox_user: z
          .string()
          .trim()
          .regex(SANDBOX_USER_RE, "sandbox_user must match ^[a-z_][a-z0-9_-]{0,31}$")
          .optional(),
        adapter_env: adapterEnvSchema.optional()
      })
      .strict(),
    telegram: z
      .object({
        bot_token_env: z.string().trim().min(1).optional(),
        forbidden_bot_token_envs: z.array(z.string().trim().min(1)).optional(),
        allowed_chat_ids: z.array(z.union([z.string(), z.number()])).default([]),
        allowed_user_ids: z.array(z.union([z.string(), z.number()])).optional(),
        api_base_url: z.string().url().optional(),
        admin_public_url: z.string().url().optional()
      })
      .strict()
      .optional(),
    models: modelsConfigSchema.optional(),
    provider_pools: z.array(providerPoolSchema).min(1).optional(),
    routing: routingConfigSchema.optional(),
    self_improve: selfImproveConfigSchema.optional(),
    projects: z.record(z.string().min(1), projectConfigSchema)
  })
  .strict()
  .superRefine((cfg, ctx) => {
    if (!cfg.models && (!cfg.provider_pools || cfg.provider_pools.length === 0)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["provider_pools"],
        message: "Either provider_pools or legacy models configuration must be provided"
      });
    }
    if (cfg.provider_pools) {
      const seenIds = new Set<string>();
      for (let i = 0; i < cfg.provider_pools.length; i += 1) {
        const pool = cfg.provider_pools[i]!;
        if (seenIds.has(pool.id)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["provider_pools", i, "id"],
            message: `Duplicate provider_pools id "${pool.id}"`
          });
        }
        seenIds.add(pool.id);
      }
    }
  });

export type ModelRoleConfig = z.infer<typeof modelRoleConfigSchema>;
export type ModelsConfig = z.infer<typeof modelsConfigSchema>;
export type ProviderPoolRole = z.infer<typeof providerPoolRoleSchema>;
export type ProviderPoolConfig = z.infer<typeof providerPoolSchema>;
export type PlanAuditMode = z.infer<typeof planAuditModeSchema>;
export type PlanAuditCouncilPolicy = z.infer<typeof planAuditCouncilPolicySchema>;
export type PlanAuditConfig = z.infer<typeof planAuditConfigSchema>;
export type RoutingConfig = z.infer<typeof routingConfigSchema>;
export type SelfImproveConfig = z.infer<typeof selfImproveConfigSchema>;
export type BudgetCapConfig = z.infer<typeof budgetCapSchema>;
export type TrustedScriptsConfig = z.infer<typeof trustedScriptsSchema>;
export type AcceptancePolicy = z.infer<typeof acceptancePolicySchema>;
export type ProjectConfig = z.infer<typeof projectConfigSchema>;
export type RunnerConfig = z.infer<typeof runnerConfigSchema>;

export class ConfigPermissionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConfigPermissionError";
  }
}

export class ZarubinViolationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ZarubinViolationError";
  }
}

export function getDefaultConfigPath(): string {
  return path.join(os.homedir(), ".config", "shipqueue", "config.yaml");
}

function expandHomePath(raw: string): string {
  const home = os.homedir();
  if (raw === "$HOME" || raw === "~") return home;
  if (raw.startsWith("$HOME/")) return path.join(home, raw.slice("$HOME/".length));
  if (raw.startsWith("~/")) return path.join(home, raw.slice(2));
  return raw;
}

/**
 * Enforces strict 0600 permissions on trusted runner config (fail-closed if
 * group or other has any r/w/x bits).
 */
export async function checkConfigPermissions(filePath: string): Promise<void> {
  const stat = await fs.stat(filePath);
  if (!stat.isFile()) {
    throw new ConfigPermissionError(`Trusted config path is not a regular file: ${filePath}`);
  }
  const perms = stat.mode & 0o777;
  if ((perms & 0o077) !== 0) {
    throw new ConfigPermissionError(
      `Trusted config ${filePath} has insecure permissions 0${perms.toString(8)}; required 0600 (no group/other access)`
    );
  }
}

/**
 * Enforces Zarubin model independence strictly by actual model family
 * (not by CLI wrapper name) and rejects read-only adapters on implement.
 */
export function validateZarubinModelSeparation(models: ModelsConfig): void {
  if (models.executor.adapter === "opencode-deepseek") {
    throw new ZarubinViolationError(
      'Adapter "opencode-deepseek" is strictly read-only and cannot be used for implement/executor role'
    );
  }

  const executorFamily = resolveModelFamily(models.executor.model);
  const reviewerFamily = resolveModelFamily(models.reviewer.model);
  if (executorFamily === reviewerFamily) {
    throw new ZarubinViolationError(
      `Zarubin violation: executor model "${models.executor.model}" (${executorFamily}) and reviewer model "${models.reviewer.model}" (${reviewerFamily}) belong to the same model family`
    );
  }

  const premergeModel = models.premerge ?? models.reviewer;
  const premergeFamily = resolveModelFamily(premergeModel.model);
  if (executorFamily === premergeFamily) {
    throw new ZarubinViolationError(
      `Zarubin violation: executor model "${models.executor.model}" (${executorFamily}) and premerge model "${premergeModel.model}" (${premergeFamily}) belong to the same model family`
    );
  }
}

export function resolvePoolFamily(pool: Pick<ProviderPoolConfig, "family" | "models_by_tier">): string {
  if (pool.family && pool.family.trim().length > 0) {
    return pool.family.trim().toLowerCase();
  }
  return resolveModelFamily(pool.models_by_tier.standard);
}

/**
 * Static Zarubin validation for provider_pools:
 * - Rejects read-only adapter opencode-deepseek on implement
 * - Requires >= 2 distinct model families in config
 * - Guarantees that for every implement pool AND for the primary (non-reserve) cloud implement
 *   failover chain, at least 1 independent cloud (!local_fallback) review/premerge family remains.
 */
export function validateProviderPoolsZarubin(pools: readonly ProviderPoolConfig[]): void {
  if (pools.length === 0) {
    throw new ZarubinViolationError("provider_pools must contain at least one pool");
  }

  for (const pool of pools) {
    if (pool.adapter === "opencode-deepseek" && pool.roles.includes("implement")) {
      throw new ZarubinViolationError(
        `Pool "${pool.id}" uses read-only adapter "opencode-deepseek" on implement role`
      );
    }
  }

  const allFamilies = new Set(pools.map((p) => resolvePoolFamily(p)));
  if (allFamilies.size < 2) {
    throw new ZarubinViolationError(
      `Zarubin violation: provider_pools must span at least 2 distinct model families (found: ${Array.from(allFamilies).join(", ")})`
    );
  }

  const implementPools = pools.filter((p) => p.roles.includes("implement"));
  const cloudReviewPools = pools.filter((p) => !p.local_fallback && p.roles.includes("review"));
  const cloudPremergePools = pools.filter((p) => !p.local_fallback && p.roles.includes("premerge"));

  if (implementPools.length === 0) {
    return;
  }

  const cloudReviewFamilies = new Set(cloudReviewPools.map((p) => resolvePoolFamily(p)));
  const cloudPremergeFamilies = new Set(cloudPremergePools.map((p) => resolvePoolFamily(p)));

  for (const impl of implementPools) {
    const implFam = resolvePoolFamily(impl);
    const hasIndepReview = Array.from(cloudReviewFamilies).some((f) => f !== implFam);
    const hasIndepPremerge = Array.from(cloudPremergeFamilies).some((f) => f !== implFam);
    if (!hasIndepReview || !hasIndepPremerge) {
      throw new ZarubinViolationError(
        `Zarubin violation: implement pool "${impl.id}" (${implFam}) has no independent cloud review/premerge family`
      );
    }
  }

  // Primary (non-reserve, non-local) implement failover chain must leave >= 1 independent cloud review/premerge family
  const primaryCloudImplement = implementPools.filter(
    (p) => !p.local_fallback && !(p.reserve ?? p.priority >= 80)
  );
  const failoverChain =
    primaryCloudImplement.length > 0
      ? primaryCloudImplement
      : implementPools.filter((p) => !p.local_fallback);

  const failoverFamilies = new Set(failoverChain.map((p) => resolvePoolFamily(p)));
  const remainingReview = Array.from(cloudReviewFamilies).filter((f) => !failoverFamilies.has(f));
  const remainingPremerge = Array.from(cloudPremergeFamilies).filter(
    (f) => !failoverFamilies.has(f)
  );

  if (remainingReview.length < 1 || remainingPremerge.length < 1) {
    throw new ZarubinViolationError(
      `Zarubin violation: implement failover families [${Array.from(failoverFamilies).join(", ")}] leave 0 independent cloud review/premerge families`
    );
  }
}

export function normalizeProviderPools(config: RunnerConfig): ProviderPoolConfig[] {
  if (config.provider_pools && config.provider_pools.length > 0) {
    return [...config.provider_pools].sort((a, b) => a.priority - b.priority || a.id.localeCompare(b.id));
  }
  if (!config.models) {
    return [];
  }

  const pools: ProviderPoolConfig[] = [];
  const { executor, reviewer, auditor, premerge } = config.models;

  pools.push({
    id: `legacy-executor-${executor.adapter}`,
    adapter: executor.adapter,
    family: resolveModelFamily(executor.model),
    models_by_tier: {
      standard: executor.model,
      complex: executor.model
    },
    roles: ["implement"],
    priority: 10,
    max_concurrency: 1,
    local_fallback: false,
    probe_kind: "none",
    min_quota_pct: 15
  });

  const reviewerRoles: ProviderPoolRole[] = ["review"];
  if (!premerge) reviewerRoles.push("premerge");
  if (!auditor) reviewerRoles.push("audit");

  pools.push({
    id: `legacy-reviewer-${reviewer.adapter}`,
    adapter: reviewer.adapter,
    family: resolveModelFamily(reviewer.model),
    models_by_tier: {
      standard: reviewer.model,
      review: reviewer.model
    },
    roles: reviewerRoles,
    priority: 20,
    max_concurrency: 1,
    local_fallback: false,
    probe_kind: "none",
    min_quota_pct: 15
  });

  if (premerge) {
    pools.push({
      id: `legacy-premerge-${premerge.adapter}`,
      adapter: premerge.adapter,
      family: resolveModelFamily(premerge.model),
      models_by_tier: {
        standard: premerge.model,
        review: premerge.model
      },
      roles: ["premerge"],
      priority: 25,
      max_concurrency: 1,
      local_fallback: false,
      probe_kind: "none",
      min_quota_pct: 15
    });
  }

  if (auditor) {
    pools.push({
      id: `legacy-auditor-${auditor.adapter}`,
      adapter: auditor.adapter,
      family: resolveModelFamily(auditor.model),
      models_by_tier: {
        standard: auditor.model,
        review: auditor.model
      },
      roles: ["audit"],
      priority: 30,
      max_concurrency: 1,
      local_fallback: false,
      probe_kind: "none",
      min_quota_pct: 15
    });
  }

  return pools;
}

export function validateRunnerConfigModels(config: RunnerConfig): void {
  if (config.provider_pools && config.provider_pools.length > 0) {
    validateProviderPoolsZarubin(config.provider_pools);
  } else if (config.models) {
    validateZarubinModelSeparation(config.models);
  }
}

export function resolvePoolHostEnv(
  pool: ProviderPoolConfig,
  hostEnv: NodeJS.ProcessEnv = process.env
): { env: Record<string, string>; secretValues: string[] } {
  const env: Record<string, string> = {};
  const secretValues: string[] = [];

  if (pool.env) {
    for (const [k, v] of Object.entries(pool.env)) {
      if (ALLOWED_ADAPTER_ENV_KEY_SET.has(k) && v.length > 0) {
        env[k] = v;
      }
    }
  }

  if (pool.env_from_host) {
    for (const key of pool.env_from_host) {
      if (!ALLOWED_HOST_SECRET_ENV_KEY_SET.has(key)) continue;
      const val = hostEnv[key]?.trim();
      if (val) {
        env[key] = val;
        secretValues.push(val);
      }
    }
  }

  return { env, secretValues };
}

/**
 * Verifies pinned SHA-256 of a trusted deploy/stage/migrate script before execution.
 */
export async function verifyPinnedScriptSha256(
  scriptPath: string,
  expectedSha256: string
): Promise<void> {
  const normalizedExpected = expectedSha256.trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(normalizedExpected)) {
    throw new Error(`Invalid pinned sha256 format for ${scriptPath}`);
  }

  const bytes = await fs.readFile(scriptPath);
  const actualHex = crypto.createHash("sha256").update(bytes).digest("hex");
  const expectedBuf = Buffer.from(normalizedExpected, "hex");
  const actualBuf = Buffer.from(actualHex, "hex");

  if (expectedBuf.length !== actualBuf.length || !crypto.timingSafeEqual(expectedBuf, actualBuf)) {
    throw new Error(
      `Pinned script sha256 mismatch for ${scriptPath}: expected ${normalizedExpected}, got ${actualHex}`
    );
  }
}

/**
 * Reads declarative .shipqueue/WORKFLOW.md strictly as plain text context for models.
 * Never parses or executes any shell commands from target repository files.
 */
export async function readDeclarativeWorkflowContext(repoRoot: string): Promise<string | null> {
  try {
    const safeWorkflowPath = await resolveSafeRepoFile(repoRoot, ".shipqueue/WORKFLOW.md");
    return await fs.readFile(safeWorkflowPath, "utf8");
  } catch {
    return null;
  }
}

export async function loadRunnerConfig(configPath = getDefaultConfigPath()): Promise<RunnerConfig> {
  await checkConfigPermissions(configPath);
  const rawYaml = await fs.readFile(configPath, "utf8");
  const parsedYaml = parseYaml(rawYaml) as unknown;
  const config = runnerConfigSchema.parse(parsedYaml);

  validateRunnerConfigModels(config);

  // Expand $HOME in local filesystem paths
  const expandedProjects: Record<string, ProjectConfig> = {};
  for (const [slug, proj] of Object.entries(config.projects)) {
    const trusted = proj.trusted_scripts
      ? {
          ...proj.trusted_scripts,
          stage_cmd: proj.trusted_scripts.stage_cmd
            ? expandHomePath(proj.trusted_scripts.stage_cmd)
            : undefined,
          migrate_cmd: proj.trusted_scripts.migrate_cmd
            ? expandHomePath(proj.trusted_scripts.migrate_cmd)
            : undefined,
          ship_cmd: proj.trusted_scripts.ship_cmd
            ? expandHomePath(proj.trusted_scripts.ship_cmd)
            : undefined,
          post_ship_cmd: proj.trusted_scripts.post_ship_cmd
            ? expandHomePath(proj.trusted_scripts.post_ship_cmd)
            : undefined
        }
      : undefined;

    expandedProjects[slug] = {
      ...proj,
      repo_path: expandHomePath(proj.repo_path),
      trusted_scripts: trusted
    };
  }

  let expandedAdapterEnv: Record<string, Record<string, string>> | undefined;
  if (config.runner.adapter_env) {
    expandedAdapterEnv = {};
    for (const [adapterName, envMap] of Object.entries(config.runner.adapter_env)) {
      const expandedMap: Record<string, string> = {};
      for (const [k, v] of Object.entries(envMap)) {
        expandedMap[k] = expandHomePath(v);
      }
      expandedAdapterEnv[adapterName] = expandedMap;
    }
  }

  let expandedPools: ProviderPoolConfig[] | undefined;
  if (config.provider_pools) {
    expandedPools = config.provider_pools.map((pool) => {
      let expandedPoolEnv: Record<string, string> | undefined;
      if (pool.env) {
        expandedPoolEnv = {};
        for (const [k, v] of Object.entries(pool.env)) {
          expandedPoolEnv[k] = expandHomePath(v);
        }
      }
      return {
        ...pool,
        binary: pool.binary ? expandHomePath(pool.binary) : undefined,
        read_only_config_path: pool.read_only_config_path
          ? expandHomePath(pool.read_only_config_path)
          : undefined,
        env: expandedPoolEnv
      };
    });
  }

  return {
    ...config,
    provider_pools: expandedPools,
    runner: {
      ...config.runner,
      worktree_root: expandHomePath(config.runner.worktree_root),
      agent_home: expandHomePath(config.runner.agent_home),
      adapter_env: expandedAdapterEnv
    },
    projects: expandedProjects
  };
}
