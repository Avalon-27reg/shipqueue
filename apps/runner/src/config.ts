import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { parse as parseYaml } from "yaml";
import { z } from "zod";
import { ADAPTER_ENV_ALLOWLIST, resolveModelFamily } from "./adapters/types.js";
import { SANDBOX_USER_RE } from "./security/sandbox.js";

const ALLOWED_ADAPTER_ENV_KEY_SET = new Set<string>(ADAPTER_ENV_ALLOWLIST);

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
    post_ship_cmd: z.string().trim().min(1).optional(),
    post_ship_cmd_sha256: z.string().trim().min(1).optional()
  })
  .strict();

export const projectConfigSchema = z
  .object({
    repo_path: z.string().trim().min(1),
    base_ref: z.string().trim().min(1).default("origin/main"),
    has_remote: z.boolean().default(true),
    stage_url_template: z.string().trim().min(1).optional(),
    protected_paths: z.array(z.string().trim().min(1)).default([]),
    budget_cap: budgetCapSchema.default({
      max_phase_minutes: 30,
      max_run_minutes: 180,
      max_tokens: 500_000
    }),
    worktree_setup_cmds: z.array(z.string().trim().min(1)).default([]),
    phase_verify_cmds: z.array(z.string().trim().min(1)).default([]),
    verify_cmds: z.array(z.string().trim().min(1)).default([]),
    trusted_scripts: trustedScriptsSchema.optional()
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
        max_concurrent_runs: z.literal(1).default(1),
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
        api_base_url: z.string().url().optional()
      })
      .strict()
      .optional(),
    models: modelsConfigSchema,
    projects: z.record(z.string().min(1), projectConfigSchema)
  })
  .strict();

export type ModelRoleConfig = z.infer<typeof modelRoleConfigSchema>;
export type ModelsConfig = z.infer<typeof modelsConfigSchema>;
export type BudgetCapConfig = z.infer<typeof budgetCapSchema>;
export type TrustedScriptsConfig = z.infer<typeof trustedScriptsSchema>;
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
  const workflowPath = path.join(repoRoot, ".shipqueue", "WORKFLOW.md");
  try {
    const stat = await fs.lstat(workflowPath);
    if (!stat.isFile()) return null;
    return await fs.readFile(workflowPath, "utf8");
  } catch {
    return null;
  }
}

export async function loadRunnerConfig(configPath = getDefaultConfigPath()): Promise<RunnerConfig> {
  await checkConfigPermissions(configPath);
  const rawYaml = await fs.readFile(configPath, "utf8");
  const parsedYaml = parseYaml(rawYaml) as unknown;
  const config = runnerConfigSchema.parse(parsedYaml);

  validateZarubinModelSeparation(config.models);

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

  return {
    ...config,
    runner: {
      ...config.runner,
      worktree_root: expandHomePath(config.runner.worktree_root),
      agent_home: expandHomePath(config.runner.agent_home),
      adapter_env: expandedAdapterEnv
    },
    projects: expandedProjects
  };
}
