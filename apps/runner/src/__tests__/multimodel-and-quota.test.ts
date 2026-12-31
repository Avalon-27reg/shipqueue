import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { auditReportSchema, type PremergeVerdict } from "@shipqueue/contracts";
import {
  buildAgyArgs,
  buildOpenCodeArgs,
  createAgyAdapter,
  createOpenCodeAdapter,
  parseAgyJsonOutput,
  parseAgyUsageJson,
  type AgentAdapter
} from "../adapters/index.js";
import { createCleanWorktree, getHeadSha, runGit } from "../engine/git.js";
import {
  runnerConfigSchema,
  validateProviderPoolsZarubin,
  type ProviderPoolConfig,
  type RunnerConfig
} from "../config.js";
import {
  formatBoundedDiffForPrompt,
  formatCommandFailureOutput,
  HarnessRunner,
  reviewVerdictSchema
} from "../engine/harness.js";
import {
  mergePremergeVerdicts,
  ModelRouter,
  shouldEscalateToComplex,
  type ProviderHealthState
} from "../engine/model-router.js";
import { QuotaManager } from "../engine/quota-manager.js";
import { ShipQueueDaemon } from "../daemon.js";
import { SecretRedactor } from "../security/redactor.js";
import { runInSandbox } from "../security/sandbox.js";
import { TelegramBotClient } from "../telegram/client.js";
import { createInMemoryRunnerApi, createTempGitRepoWithPlan } from "./test-helpers.js";

const GREEN_PREMERGE: PremergeVerdict = {
  regression: { status: "pass", evidence: "full suite passed" },
  side_effects: { status: "pass", evidence: "no breaking API changes" },
  think_ahead: { status: "pass", evidence: "checked zero, large, concurrent cases" },
  compatibility: { status: "pass", evidence: "backward compatible" },
  floor_guard: { status: "pass", exit_code: 0 }
};

function makeStandardPools(overrides?: Partial<Record<string, Partial<ProviderPoolConfig>>>): ProviderPoolConfig[] {
  const base: ProviderPoolConfig[] = [
    {
      id: "agy-gemini",
      adapter: "agy",
      family: "google",
      usage_group: "Gemini Models",
      models_by_tier: {
        standard: "gemini-4-carbon-high",
        complex: "gemini-4-neon-high",
        review: "gemini-4-carbon-high"
      },
      roles: ["implement", "audit", "review", "premerge"],
      priority: 10,
      max_concurrency: 1,
      local_fallback: false,
      probe_kind: "agy_usage",
      min_quota_pct: 15
    },
    {
      id: "agy-claude",
      adapter: "agy",
      family: "anthropic",
      usage_group: "Claude and GPT models",
      models_by_tier: {
        standard: "claude-sonnet-5-5-medium",
        complex: "claude-opus-5-5-high",
        review: "claude-sonnet-5-5-medium"
      },
      roles: ["implement", "audit", "review", "premerge"],
      priority: 20,
      max_concurrency: 1,
      local_fallback: false,
      probe_kind: "agy_usage",
      min_quota_pct: 15
    },
    {
      id: "deepseek-api",
      adapter: "opencode",
      family: "deepseek",
      models_by_tier: {
        standard: "deepseek/deepseek-v4-pro",
        complex: "deepseek/deepseek-v4-pro",
        review: "deepseek/deepseek-v4-pro"
      },
      roles: ["audit", "review", "premerge"],
      priority: 30,
      max_concurrency: 2,
      local_fallback: false,
      probe_kind: "none",
      min_quota_pct: 15
    },
    {
      id: "local-qwen",
      adapter: "opencode",
      family: "qwen",
      models_by_tier: {
        standard: "llama.cpp/coder",
        review: "llama.cpp/coder"
      },
      roles: ["implement"],
      priority: 40,
      max_concurrency: 2,
      local_fallback: true,
      probe_kind: "http_models",
      probe_url: "http://127.0.0.1:8096/v1/models",
      min_quota_pct: 15
    }
  ];

  return base.map((pool) => ({
    ...pool,
    ...(overrides?.[pool.id] ?? {})
  }));
}

describe("Phase 1A: provider_pools, adapters (agy + opencode), ModelRouter, QuotaManager", () => {
  const tempDirs: string[] = [];

  async function makeTempDir(prefix: string): Promise<string> {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(async () => {
    for (const dir of tempDirs.splice(0)) {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("1. 429 mid-phase after file edit commits WIP, puts agy-gemini in cooldown, fails over to agy-claude -> local-qwen without losing edits", async () => {
    const repo = await createTempGitRepoWithPlan({
      planMarkdown: "# Plan\n\n## Фаза 1. Implement widget - `[ ]`\n- create src/widget.ts\n"
    });
    tempDirs.push(repo.rootDir);

    const api = createInMemoryRunnerApi({
      projectSlug: "acme-app",
      planPath: repo.planRelPath
    });

    const pools = makeStandardPools();
    const quotaManager = new QuotaManager({ pools });
    const calls: Array<{ role: string; model: string }> = [];
    let claudeSawGeminiFile = false;
    let qwenSawClaudeEdit = false;

    const adapters = new Map<string, AgentAdapter>([
      [
        "agy",
        {
          name: "agy",
          capabilities: ["audit", "implement", "review"],
          async run(input) {
            calls.push({ role: input.role, model: input.model });
            if (input.role === "audit") {
              return {
                stdout: JSON.stringify({
                  status: "ready",
                  plan_path: repo.planRelPath,
                  scope_files: ["src/widget.ts"],
                  open_questions: [],
                  tier: "standard",
                  local_eligible: true
                }),
                stderr: "",
                exitCode: 0,
                durationMs: 5,
                model: input.model,
                family: "google"
              };
            }
            if (input.model.includes("gemini")) {
              // Edit file mid-phase then fail with 429
              await fs.mkdir(path.join(input.cwd, "src"), { recursive: true });
              await fs.writeFile(path.join(input.cwd, "src/widget.ts"), "export const part1 = 1;\n");
              return {
                stdout: "",
                stderr: "HTTP 429 Too Many Requests: usage limit reached for Gemini Models",
                exitCode: 1,
                durationMs: 5,
                model: input.model,
                family: "google"
              };
            }
            if (input.model.includes("claude")) {
              // Verify WIP edit from gemini is preserved!
              const existing = await fs.readFile(path.join(input.cwd, "src/widget.ts"), "utf8");
              claudeSawGeminiFile = existing.includes("part1 = 1");
              await fs.appendFile(path.join(input.cwd, "src/widget.ts"), "export const part2 = 2;\n");
              return {
                stdout: "",
                stderr: "HTTP 429 rate_limit_exceeded on Claude",
                exitCode: 1,
                durationMs: 5,
                model: input.model,
                family: "anthropic"
              };
            }
            return {
              stdout: JSON.stringify({ verdict: "APPROVED", summary: "ok" }),
              stderr: "",
              exitCode: 0,
              durationMs: 5,
              model: input.model,
              family: "google"
            };
          }
        }
      ],
      [
        "opencode",
        {
          name: "opencode",
          capabilities: ["audit", "implement", "review"],
          async run(input) {
            calls.push({ role: input.role, model: input.model });
            if (input.role === "implement") {
              const existing = await fs.readFile(path.join(input.cwd, "src/widget.ts"), "utf8");
              qwenSawClaudeEdit = existing.includes("part1 = 1") && existing.includes("part2 = 2");
              await fs.appendFile(path.join(input.cwd, "src/widget.ts"), "export const part3 = 3;\n");
              return {
                stdout: "done",
                stderr: "",
                exitCode: 0,
                durationMs: 5,
                model: input.model,
                family: "qwen"
              };
            }
            if (input.prompt.toLowerCase().includes("premerge")) {
              return {
                stdout: JSON.stringify(GREEN_PREMERGE),
                stderr: "",
                exitCode: 0,
                durationMs: 5,
                model: input.model,
                family: "deepseek"
              };
            }
            return {
              stdout: JSON.stringify({ verdict: "APPROVED", summary: "deepseek approved" }),
              stderr: "",
              exitCode: 0,
              durationMs: 5,
              model: input.model,
              family: "deepseek"
            };
          }
        }
      ]
    ]);

    const cfg: RunnerConfig = {
      ...repo.makeRunnerConfig("acme-app"),
      models: undefined,
      provider_pools: pools
    };

    const harness = new HarnessRunner({
      apiClient: api.client,
      config: cfg,
      adapters,
      quotaManager
    });

    const outcome = await harness.runOnce();
    expect(outcome.status).toBe("READY_FOR_STAGING");
    expect(claudeSawGeminiFile).toBe(true);
    expect(qwenSawClaudeEdit).toBe(true);
    expect(quotaManager.getHealth("agy-gemini")?.status).toBe("cooldown");
    expect(quotaManager.getHealth("agy-claude")?.status).toBe("cooldown");
    expect(calls.some((c) => c.role === "implement" && c.model === "llama.cpp/coder")).toBe(true);
  });

  it("2. Zarubin executor_families: [google, anthropic] passes PREMERGE on 1 independent cloud family (deepseek), and 0 remaining families -> immediate BLOCKED (NO_INDEPENDENT_REVIEWER)", () => {
    const pools = makeStandardPools();
    const router = new ModelRouter({ pools });

    // No Codex in pools, both google & anthropic touched code -> deepseek alone satisfies min=1
    const selected = router.selectReviewers({
      role: "premerge",
      executorFamilies: ["google", "anthropic"],
      healthMap: new Map()
    });
    expect(selected.kind).toBe("selected");
    if (selected.kind === "selected") {
      expect(selected.candidates.map((c) => c.family)).toEqual(["deepseek"]);
    }

    // When deepseek is also excluded (or disabled), structurally 0 independent cloud families -> immediate BLOCKED, NOT wait_quota
    const blockedByExclusion = router.selectReviewers({
      role: "premerge",
      executorFamilies: ["google", "anthropic", "deepseek"],
      healthMap: new Map()
    });
    expect(blockedByExclusion.kind).toBe("blocked");
    if (blockedByExclusion.kind === "blocked") {
      expect(blockedByExclusion.code).toBe("NO_INDEPENDENT_REVIEWER");
    }

    const disabledHealth = new Map<string, ProviderHealthState>([
      [
        "deepseek-api",
        {
          pool_id: "deepseek-api",
          adapter: "opencode",
          family: "deepseek",
          status: "disabled",
          cooldown_until: null,
          remaining_5h_pct: null,
          remaining_weekly_pct: null,
          consecutive_failures: 0,
          last_error: null,
          last_probe_at: null,
          probe_requested_at: null
        }
      ]
    ]);
    const blockedByDisable = router.selectReviewers({
      role: "premerge",
      executorFamilies: ["google", "anthropic"],
      healthMap: disabledHealth
    });
    expect(blockedByDisable.kind).toBe("blocked");
    if (blockedByDisable.kind === "blocked") {
      expect(blockedByDisable.code).toBe("NO_INDEPENDENT_REVIEWER");
    }

    // Static config check rejects a pool set where primary implement failover leaves 0 independent cloud reviewers
    expect(() =>
      validateProviderPoolsZarubin(pools.filter((p) => p.id !== "deepseek-api"))
    ).toThrow(/zarubin|independent/i);

    // auditReportSchema rejects empty scope_files: []
    expect(
      auditReportSchema.safeParse({
        status: "ready",
        plan_path: "plans/p.md",
        scope_files: [],
        open_questions: []
      }).success
    ).toBe(false);

    // Deterministic escalation rules
    expect(
      shouldEscalateToComplex({ diffLines: 501, changedFiles: ["src/a.ts"], consecutiveTier2Failures: 0 }).escalate
    ).toBe(true);
    expect(
      shouldEscalateToComplex({ diffLines: 10, changedFiles: ["apps/web/src/auth/login.ts"], consecutiveTier2Failures: 0 }).escalate
    ).toBe(true);
    expect(
      shouldEscalateToComplex({ diffLines: 10, changedFiles: ["src/a.ts"], consecutiveTier2Failures: 2 }).escalate
    ).toBe(true);
    expect(
      shouldEscalateToComplex({ diffLines: 10, changedFiles: ["src/a.ts"], consecutiveTier2Failures: 1 }).escalate
    ).toBe(false);
  });

  it("3. parseAgyUsageJson selects exact usage_group, keeps cooldown at 5h=100% weekly=0%, recovers at min>=15%; probe_kind none/http_models/exhausted rules", async () => {
    const usageJson = JSON.stringify({
      status: "SUCCESS",
      command: {
        name: "usage",
        data: {
          groups: [
            {
              name: "Gemini Models",
              buckets: [
                { window: "weekly", remaining_fraction: 0.0, reset_time: "2026-12-25T10:00:00Z" },
                { window: "5h", remaining_fraction: 1.0, reset_time: "2026-12-23T18:00:00Z" }
              ]
            },
            {
              name: "Claude and GPT models",
              buckets: [
                { window: "weekly", remaining_fraction: 0.42, reset_time: "2026-12-25T10:00:00Z" },
                { window: "5h", remaining_fraction: 0.85, reset_time: "2026-12-23T18:00:00Z" }
              ]
            }
          ]
        }
      }
    });

    const geminiParsed = parseAgyUsageJson(usageJson, "Gemini Models");
    expect(geminiParsed.remaining5hPct).toBe(100);
    expect(geminiParsed.remainingWeeklyPct).toBe(0);
    expect(geminiParsed.minPct).toBe(0);
    expect(geminiParsed.effectiveResetTime).toBe("2026-12-25T10:00:00Z");

    const claudeParsed = parseAgyUsageJson(usageJson, "Claude and GPT models");
    expect(claudeParsed.remaining5hPct).toBe(85);
    expect(claudeParsed.remainingWeeklyPct).toBe(42);
    expect(claudeParsed.minPct).toBe(42);

    // Fail-closed on non-SUCCESS or missing group
    expect(() => parseAgyUsageJson(JSON.stringify({ status: "ERROR" }), "Gemini Models")).toThrow();
    expect(() => parseAgyUsageJson(usageJson, "Nonexistent Group")).toThrow();

    // QuotaManager probe rules
    const pools = makeStandardPools();
    let agyUsageStdout = usageJson;
    let httpStatus = 200;

    const qm = new QuotaManager({
      pools,
      runAgyUsage: async () => agyUsageStdout,
      fetchImpl: (async () => new Response("{}", { status: httpStatus })) as typeof fetch
    });

    const now = new Date("2026-12-23T16:00:00Z");
    await qm.markRateLimited(pools[0]!, { kind: "rate_limit", retryAfterSec: 60 }, "429", now);
    // Probe with 5h=100%, weekly=0% -> MUST remain in cooldown until weekly reset_time!
    const probe1 = await qm.probePool(pools[0]!, new Date("2026-12-23T16:05:00Z"));
    expect(probe1.recovered).toBe(false);
    expect(qm.getHealth("agy-gemini")?.status).toBe("cooldown");
    expect(qm.getHealth("agy-gemini")?.cooldown_until).toBe("2026-12-25T10:00:00Z");

    // Now weekly recovers to 25% -> min(100, 25) = 25 >= 15 -> healthy!
    agyUsageStdout = JSON.stringify({
      status: "SUCCESS",
      command: {
        name: "usage",
        data: {
          groups: [
            {
              name: "Gemini Models",
              buckets: [
                { window: "weekly", remaining_fraction: 0.25, reset_time: "2026-12-25T10:00:00Z" },
                { window: "5h", remaining_fraction: 1.0, reset_time: "2026-12-23T18:00:00Z" }
              ]
            }
          ]
        }
      }
    });
    const probe2 = await qm.probePool(pools[0]!, new Date("2026-12-23T16:10:00Z"));
    expect(probe2.recovered).toBe(true);
    expect(qm.getHealth("agy-gemini")?.status).toBe("healthy");

    // probe_kind="none" (deepseek-api): recovers strictly by cooldown_until
    await qm.markRateLimited(pools[2]!, { kind: "rate_limit", retryAfterSec: 120 }, "429", now);
    expect((await qm.probePool(pools[2]!, new Date("2026-12-23T16:01:00Z"))).recovered).toBe(false);
    expect((await qm.probePool(pools[2]!, new Date("2026-12-23T16:02:01Z"))).recovered).toBe(true);
    expect(qm.getHealth("deepseek-api")?.status).toBe("healthy");

    // probe_kind="http_models" (local-qwen): requires BOTH cooldown_until elapsed AND HTTP 200
    await qm.markRateLimited(pools[3]!, { kind: "rate_limit", retryAfterSec: 60 }, "429", now);
    httpStatus = 503;
    expect((await qm.probePool(pools[3]!, new Date("2026-12-23T16:02:00Z"))).recovered).toBe(false);
    httpStatus = 200;
    expect((await qm.probePool(pools[3]!, new Date("2026-12-23T16:00:30Z"))).recovered).toBe(false);
    expect((await qm.probePool(pools[3]!, new Date("2026-12-23T16:02:00Z"))).recovered).toBe(true);

    // exhausted (402) does NOT recover on simple timer expiry
    await qm.markExhausted(pools[2]!, "HTTP 402 payment past due", now);
    expect((await qm.probePool(pools[2]!, new Date("2026-12-24T16:00:00Z"))).recovered).toBe(false);
    expect(qm.getHealth("deepseek-api")?.status).toBe("exhausted");
  });

  it("4. parallel PREMERGE merges verdicts with AND semantics and aborts + awaits second process BEFORE deleting clones on error", async () => {
    const passA: PremergeVerdict = { ...GREEN_PREMERGE };
    const failB: PremergeVerdict = {
      ...GREEN_PREMERGE,
      regression: { status: "fail", evidence: "test_auth broke" }
    };
    const uncheckedB: PremergeVerdict = {
      ...GREEN_PREMERGE,
      compatibility: { status: "unchecked", evidence: "not checked" }
    };

    const mergedFail = mergePremergeVerdicts(
      [
        { model: "claude-sonnet-5-5-medium", verdict: passA },
        { model: "deepseek/deepseek-v4-pro", verdict: failB }
      ],
      { status: "pass", exit_code: 0, notes: [] }
    );
    expect(mergedFail.regression.status).toBe("fail");
    expect(mergedFail.regression.evidence).toContain("[claude-sonnet-5-5-medium]");
    expect(mergedFail.regression.evidence).toContain("[deepseek/deepseek-v4-pro]");

    const mergedUnchecked = mergePremergeVerdicts(
      [
        { model: "claude-sonnet-5-5-medium", verdict: passA },
        { model: "deepseek/deepseek-v4-pro", verdict: uncheckedB }
      ],
      { status: "pass", exit_code: 0, notes: [] }
    );
    expect(mergedUnchecked.compatibility.status).toBe("unchecked");

    const mergedPass = mergePremergeVerdicts(
      [
        { model: "claude-sonnet-5-5-medium", verdict: passA },
        { model: "deepseek/deepseek-v4-pro", verdict: passA }
      ],
      { status: "pass", exit_code: 0, notes: [] }
    );
    expect(mergedPass.regression.status).toBe("pass");
    expect(mergedPass.side_effects.evidence).toContain("[claude-sonnet-5-5-medium]");
    expect(mergedPass.side_effects.evidence).toContain("[deepseek/deepseek-v4-pro]");

    // Now verify in HarnessRunner PREMERGE: 2 parallel reviewers (agy-claude + deepseek-api) when executor was agy-gemini.
    // Reviewer 1 throws -> Reviewer 2 receives AbortSignal AND finishes BEFORE its clone directory is removed!
    const repo = await createTempGitRepoWithPlan({
      planMarkdown: "# Plan\n\n## Фаза 1. Feature - `[x]`\n"
    });
    tempDirs.push(repo.rootDir);

    const api = createInMemoryRunnerApi({
      projectSlug: "acme-app",
      planPath: repo.planRelPath,
      initialStatusOverride: "PREMERGE"
    });

    let secondAborted = false;
    let cloneExistedWhenSecondFinished = false;
    let secondFinishedAt = 0;

    const pools = makeStandardPools();
    const cfg: RunnerConfig = {
      ...repo.makeRunnerConfig("acme-app"),
      models: undefined,
      provider_pools: pools
    };

    const adapters = new Map<string, AgentAdapter>([
      [
        "agy",
        {
          name: "agy",
          capabilities: ["audit", "implement", "review"],
          async run() {
            // Reviewer 1 fails fast
            await new Promise((r) => setTimeout(r, 20));
            throw new Error("boom in reviewer 1");
          }
        }
      ],
      [
        "opencode",
        {
          name: "opencode",
          capabilities: ["audit", "implement", "review"],
          async run(input) {
            await new Promise<void>((resolve) => {
              const onAbort = () => {
                secondAborted = true;
                setTimeout(async () => {
                  // Verify clone dir STILL exists right before reviewer 2 settles!
                  cloneExistedWhenSecondFinished = await fs
                    .stat(input.cwd)
                    .then(() => true)
                    .catch(() => false);
                  secondFinishedAt = Date.now();
                  resolve();
                }, 40);
              };
              if (input.signal?.aborted) {
                onAbort();
              } else {
                input.signal?.addEventListener("abort", onAbort, { once: true });
              }
            });
            return {
              stdout: "",
              stderr: "aborted",
              exitCode: 1,
              durationMs: 60,
              model: input.model,
              family: "deepseek"
            };
          }
        }
      ]
    ]);

    // Seed executor_families = ["google"] so both anthropic (agy-claude) and deepseek (deepseek-api) are selected!
    const claimed = await api.client.claim({});
    expect(claimed.claimed).toBe(true);
    if (!claimed.claimed) return;
    claimed.run.executor_families_json = ["google"];

    const harness = new HarnessRunner({
      apiClient: api.client,
      config: cfg,
      adapters
    });

    const res = await harness.executeClaimedRun(claimed);
    expect(res.status).toBe("BLOCKED");
    expect(secondAborted).toBe(true);
    expect(secondFinishedAt).toBeGreaterThan(0);
    expect(cloneExistedWhenSecondFinished).toBe(true);
  });

  it("5. agy adapter flags (--model, --no-server, --output-format json, never --mode plan + --disable-slash-commands) and sandbox symlinks ONLY antigravity-oauth-token", async () => {
    const readOnlyArgs = buildAgyArgs({
      model: "gemini-4-carbon-high",
      prompt: "audit plan",
      readOnly: true,
      jsonSchema: '{"type":"object"}'
    });
    expect(readOnlyArgs).toContain("--model");
    expect(readOnlyArgs).toContain("gemini-4-carbon-high");
    expect(readOnlyArgs).toContain("--mode");
    expect(readOnlyArgs).toContain("plan");
    expect(readOnlyArgs).toContain("--no-server");
    expect(readOnlyArgs).toContain("--output-format");
    expect(readOnlyArgs).toContain("json");
    expect(readOnlyArgs).toContain("--json-schema");
    expect(readOnlyArgs).not.toContain("--disable-slash-commands");
    expect(readOnlyArgs).not.toContain("--dangerously-skip-permissions");

    const implArgs = buildAgyArgs({
      model: "claude-sonnet-5-5-medium",
      prompt: "implement feature",
      readOnly: false
    });
    expect(implArgs).toContain("--dangerously-skip-permissions");
    expect(implArgs).toContain("--disable-slash-commands");
    expect(implArgs).toContain("--no-server");
    expect(implArgs).toContain("--output-format");
    expect(implArgs).toContain("json");
    expect(implArgs).not.toContain("--mode");

    const parsedOut = parseAgyJsonOutput(
      JSON.stringify({
        status: "SUCCESS",
        response: '{"verdict":"APPROVED","summary":"ok"}',
        usage: { input_tokens: 120, output_tokens: 45 }
      })
    );
    expect(parsedOut.text).toBe('{"verdict":"APPROVED","summary":"ok"}');
    expect(parsedOut.inputTokens).toBe(120);
    expect(parsedOut.outputTokens).toBe(45);

    // Sandbox symlink isolation test: host has ~/.gemini/{antigravity-cli/antigravity-oauth-token, brain/secret.txt, conversations/private.txt}
    const tmp = await makeTempDir("shipqueue-agy-sandbox-");
    const fakeGemini = path.join(tmp, "host-gemini");
    await fs.mkdir(path.join(fakeGemini, "antigravity-cli"), { recursive: true });
    await fs.mkdir(path.join(fakeGemini, "brain"), { recursive: true });
    await fs.mkdir(path.join(fakeGemini, "conversations"), { recursive: true });
    const tokenFile = path.join(fakeGemini, "antigravity-cli", "antigravity-oauth-token");
    await fs.writeFile(tokenFile, "token-v1", { mode: 0o600 });
    await fs.writeFile(path.join(fakeGemini, "brain", "secret.txt"), "private-brain");
    await fs.writeFile(path.join(fakeGemini, "conversations", "private.txt"), "private-conv");

    const probe = await runInSandbox({
      command: process.execPath,
      args: [
        "-e",
        [
          "const fs = require('node:fs');",
          "const path = require('node:path');",
          "const g = path.join(process.env.HOME, '.gemini');",
          "const tokPath = path.join(g, 'antigravity-cli', 'antigravity-oauth-token');",
          "const st = fs.lstatSync(tokPath);",
          "console.log(JSON.stringify({",
          "  isSymlink: st.isSymbolicLink(),",
          "  tokenContent: fs.readFileSync(tokPath, 'utf8'),",
          "  hasBrain: fs.existsSync(path.join(g, 'brain')),",
          "  hasConversations: fs.existsSync(path.join(g, 'conversations'))",
          "}));"
        ].join(" ")
      ],
      cwd: tmp,
      extraEnv: { AGY_TOKEN_FILE: tokenFile }
    });
    expect(probe.exitCode).toBe(0);
    const report = JSON.parse(probe.stdout.trim()) as Record<string, unknown>;
    expect(report.isSymlink).toBe(true);
    expect(report.tokenContent).toBe("token-v1");
    expect(report.hasBrain).toBe(false);
    expect(report.hasConversations).toBe(false);

    // Refresh token on host -> next sandbox invocation immediately sees updated token via symlink
    await fs.writeFile(tokenFile, "token-v2", { mode: 0o600 });
    const probe2 = await runInSandbox({
      command: process.execPath,
      args: [
        "-e",
        "const fs=require('node:fs'),p=require('node:path'); console.log(fs.readFileSync(p.join(process.env.HOME,'.gemini','antigravity-cli','antigravity-oauth-token'),'utf8'));"
      ],
      cwd: tmp,
      extraEnv: { AGY_TOKEN_FILE: tokenFile }
    });
    expect(probe2.stdout.trim()).toBe("token-v2");
  });

  it("6. unified opencode adapter uses readOnlyConfigPath without --auto in readOnly, passes --auto in implement, and env_from_host respects allowlist + SecretRedactor", async () => {
    const roArgs = buildOpenCodeArgs({
      model: "llama.cpp/coder",
      prompt: "review code",
      readOnly: true,
      format: "json"
    });
    expect(roArgs).toEqual(["run", "--pure", "-m", "llama.cpp/coder", "--format", "json", "--", "review code"]);
    expect(roArgs).not.toContain("--auto");

    const rwArgs = buildOpenCodeArgs({
      model: "llama.cpp/coder",
      prompt: "implement code",
      readOnly: false,
      format: "json"
    });
    expect(rwArgs).toContain("--auto");

    // Verify readOnly switches OPENCODE_CONFIG to readOnlyConfigPath via real fake binary in sandbox
    const tmp = await makeTempDir("shipqueue-opencode-");
    const fakeBin = path.join(tmp, "fake-opencode.sh");
    await fs.writeFile(
      fakeBin,
      "#!/bin/sh\nprintf '{\"type\":\"text\",\"part\":{\"text\":\"CFG=%s ARGS=%s KEY=%s\"}}\\n' \"$OPENCODE_CONFIG\" \"$*\" \"$LOCAL_LLM_API_KEY\"\n",
      { mode: 0o700 }
    );

    const adapter = createOpenCodeAdapter({
      binary: fakeBin,
      readOnlyConfigPath: "/tmp/opencode-ro.json",
      policy: "read-write"
    });

    const roRes = await adapter.run({
      role: "review",
      model: "llama.cpp/coder",
      cwd: tmp,
      prompt: "check",
      readOnly: true,
      extraEnv: {
        OPENCODE_CONFIG: "/tmp/opencode-rw.json",
        LOCAL_LLM_API_KEY: "super-secret-local-key-999"
      }
    });
    expect(roRes.stdout).toContain("CFG=/tmp/opencode-ro.json");
    expect(roRes.stdout).not.toContain("--auto");
    expect(roRes.stdout).toContain("KEY=super-secret-local-key-999");

    const rwRes = await adapter.run({
      role: "implement",
      model: "llama.cpp/coder",
      cwd: tmp,
      prompt: "edit",
      readOnly: false,
      extraEnv: {
        OPENCODE_CONFIG: "/tmp/opencode-rw.json"
      }
    });
    expect(rwRes.stdout).toContain("CFG=/tmp/opencode-rw.json");
    expect(rwRes.stdout).toContain("--auto");

    // Config schema rejects non-allowlisted env_from_host keys
    const badCfg = runnerConfigSchema.safeParse({
      api: { base_url: "http://127.0.0.1:3200", runner_name: "r1" },
      runner: { worktree_root: "/tmp/wt", agent_home: "/tmp/ah" },
      provider_pools: [
        {
          id: "bad-pool",
          adapter: "opencode",
          family: "qwen",
          models_by_tier: { standard: "llama.cpp/coder" },
          roles: ["implement"],
          env_from_host: ["DATABASE_URL"]
        }
      ],
      projects: {}
    });
    expect(badCfg.success).toBe(false);

    // Redactor automatically redacts host secret
    const redactor = new SecretRedactor(["super-secret-local-key-999"]);
    expect(redactor.redactString(roRes.stdout)).not.toContain("super-secret-local-key-999");
  });

  it("7. all cloud pools exhausted (402) dispatches a deduplicated Telegram attention card", async () => {
    const repo = await createTempGitRepoWithPlan({
      planMarkdown: "# Plan\n\n## Фаза 1. Task - `[ ]`\n"
    });
    tempDirs.push(repo.rootDir);

    const sentMessages: string[] = [];
    const tgFetch: typeof fetch = async (_url, init) => {
      const body = typeof init?.body === "string" ? (JSON.parse(init.body) as { text?: string }) : {};
      if (body.text) sentMessages.push(body.text);
      return new Response(JSON.stringify({ ok: true, result: { message_id: sentMessages.length } }), {
        status: 200,
        headers: { "content-type": "application/json" }
      });
    };

    const tgClient = new TelegramBotClient({
      token: "mock-tg-token-for-unit-test",
      fetchImpl: tgFetch
    });

    const pools = makeStandardPools();
    const quotaManager = new QuotaManager({ pools });
    await quotaManager.markExhausted(pools[0]!, "HTTP 402 payment past due");
    await quotaManager.markExhausted(pools[1]!, "HTTP 402 insufficient_quota");
    await quotaManager.markExhausted(pools[2]!, "HTTP 402 out of credits");

    const api = createInMemoryRunnerApi({
      projectSlug: "acme-app",
      planPath: repo.planRelPath
    });

    const cfg: RunnerConfig = {
      ...repo.makeRunnerConfig("acme-app"),
      models: undefined,
      provider_pools: pools,
      telegram: {
        allowed_chat_ids: [10001],
        allowed_user_ids: [10001]
      }
    };

    const daemon = new ShipQueueDaemon({
      config: cfg,
      apiClient: api.client,
      telegramClient: tgClient,
      quotaManager
    });

    const notified1 = await daemon.checkQuotaAttentionAndNotify();
    const notified2 = await daemon.checkQuotaAttentionAndNotify();
    expect(notified1).toBe(true);
    expect(notified2).toBe(false); // Deduplicated!
    expect(sentMessages.length).toBe(1);
    expect(sentMessages[0]).toMatch(/exhausted|квот|402/i);
  });

  it("8. Defect 1: daemon.probeQuotasAndWake skips wakeWaitingQuota when all pools are exhausted/cooldown (0 healthy, 0 recovered)", async () => {
    const repo = await createTempGitRepoWithPlan({
      planMarkdown: "# Plan\n\n## Фаза 1. Task - `[ ]`\n"
    });
    tempDirs.push(repo.rootDir);

    const pools = makeStandardPools();
    const quotaManager = new QuotaManager({ pools });
    for (const p of pools) {
      await quotaManager.markExhausted(p, "HTTP 402 exhausted");
    }

    let wakeCalls = 0;
    const api = createInMemoryRunnerApi({
      projectSlug: "acme-app",
      planPath: repo.planRelPath
    });
    api.client.wakeWaitingQuota = async () => {
      wakeCalls += 1;
      return { woken_run_ids: [], re_audit_run_ids: [] };
    };

    const daemon = new ShipQueueDaemon({
      config: {
        ...repo.makeRunnerConfig("acme-app"),
        models: undefined,
        provider_pools: pools
      },
      apiClient: api.client,
      quotaManager
    });

    await daemon.probeQuotasAndWake(new Date());
    expect(wakeCalls).toBe(0);
  });

  it("9. Defect 2: createCleanWorktree(resetBranch: true) recreates stale branch from moved trunk so re-audit does not hit NO_OPEN_PHASES", async () => {
    const repo = await createTempGitRepoWithPlan({
      planMarkdown: "# Plan\n\n## Фаза 1. Task - `[ ]`\n"
    });
    tempDirs.push(repo.rootDir);

    const wt1 = path.join(repo.rootDir, "worktrees", "wt-reset-1");
    const branchName = "shipqueue/pkg-01-a1-deadbeef";
    await createCleanWorktree({
      repoPath: repo.repoDir,
      worktreePath: wt1,
      baseRef: "main",
      branchName,
      hasRemote: false
    });
    // Mark phase closed on the old branch (simulating pre-drift progress)
    await fs.writeFile(
      path.join(wt1, repo.planRelPath),
      "# Plan\n\n## Фаза 1. Task - `[x]`\n",
      "utf8"
    );
    await runGit(wt1, ["add", "-A"]);
    await runGit(wt1, ["commit", "-m", "old branch closed phase"]);

    // Advance main with a new commit
    await fs.writeFile(path.join(repo.repoDir, "trunk-update.txt"), "new trunk\n", "utf8");
    await runGit(repo.repoDir, ["add", "-A"]);
    await runGit(repo.repoDir, ["commit", "-m", "trunk moved"]);
    const newMainSha = await getHeadSha(repo.repoDir);

    // Recreate worktree with resetBranch: true -> MUST reset branch to newMainSha with open [ ] phase
    await createCleanWorktree({
      repoPath: repo.repoDir,
      worktreePath: wt1,
      baseRef: "main",
      branchName,
      hasRemote: false,
      resetBranch: true
    });
    expect(await getHeadSha(wt1)).toBe(newMainSha);
    const planAfterReset = await fs.readFile(path.join(wt1, repo.planRelPath), "utf8");
    expect(planAfterReset).toContain("`[ ]`");
  });

  it("10. Defect 3: executor_families_json is persisted immediately after WIP commit/implement and preserved on catch -> BLOCKED", async () => {
    const repo = await createTempGitRepoWithPlan({
      planMarkdown: "# Plan\n\n## Фаза 1. Persist family - `[ ]`\n"
    });
    tempDirs.push(repo.rootDir);

    const recordedFamilyUpdates: Array<{ to_status: string; families?: string[] }> = [];
    const api = createInMemoryRunnerApi({
      projectSlug: "acme-app",
      planPath: repo.planRelPath,
      initialStatusOverride: "EXECUTING"
    });
    const origTransition = api.client.transition.bind(api.client);
    api.client.transition = async (req) => {
      recordedFamilyUpdates.push({
        to_status: req.to_status,
        families: req.executor_families_json ? [...req.executor_families_json] : undefined
      });
      return origTransition(req);
    };

    const pools = makeStandardPools();
    const adapters = new Map<string, AgentAdapter>([
      [
        "agy",
        {
          name: "agy",
          capabilities: ["audit", "implement", "review"],
          async run(input) {
            if (input.model.includes("gemini")) {
              await fs.writeFile(path.join(input.cwd, "touched.txt"), "by gemini\n");
              return {
                stdout: "",
                stderr: "429 Too Many Requests",
                exitCode: 1,
                durationMs: 5,
                model: input.model,
                family: "google"
              };
            }
            // Simulate unexpected crash during failover on second pool
            throw new Error("unexpected crash after gemini touched code");
          }
        }
      ],
      [
        "opencode",
        {
          name: "opencode",
          capabilities: ["audit", "implement", "review"],
          async run() {
            throw new Error("unexpected");
          }
        }
      ]
    ]);

    const harness = new HarnessRunner({
      apiClient: api.client,
      config: {
        ...repo.makeRunnerConfig("acme-app"),
        models: undefined,
        provider_pools: pools
      },
      adapters
    });

    const res = await harness.runOnce();
    expect(res.status).toBe("BLOCKED");
    // Same-state persist happened immediately after gemini WIP commit BEFORE crash
    expect(
      recordedFamilyUpdates.some(
        (u) => u.to_status === "EXECUTING" && u.families?.includes("google")
      )
    ).toBe(true);
    // Catch -> BLOCKED transition ALSO preserved executor_families_json
    const blockedTransition = recordedFamilyUpdates.find((u) => u.to_status === "BLOCKED");
    expect(blockedTransition?.families).toContain("google");
  });

  it("11. Defect 4: parallel PREMERGE preserves valid reviewer verdict when sibling hits 429 and does NOT re-run succeeded reviewer", async () => {
    const repo = await createTempGitRepoWithPlan({
      planMarkdown: "# Plan\n\n## Фаза 1. Done - `[x]`\n"
    });
    tempDirs.push(repo.rootDir);

    const api = createInMemoryRunnerApi({
      projectSlug: "acme-app",
      planPath: repo.planRelPath,
      initialStatusOverride: "PREMERGE"
    });
    const claimed = await api.client.claim({});
    expect(claimed.claimed).toBe(true);
    if (!claimed.claimed) return;
    claimed.run.executor_families_json = ["google"];

    let claudeCalls = 0;
    let deepseekCalls = 0;

    const pools = makeStandardPools();
    const adapters = new Map<string, AgentAdapter>([
      [
        "agy",
        {
          name: "agy",
          capabilities: ["audit", "implement", "review"],
          async run(input) {
            claudeCalls += 1;
            return {
              stdout: JSON.stringify(GREEN_PREMERGE),
              stderr: "",
              exitCode: 0,
              durationMs: 5,
              model: input.model,
              family: "anthropic"
            };
          }
        }
      ],
      [
        "opencode",
        {
          name: "opencode",
          capabilities: ["audit", "implement", "review"],
          async run(input) {
            deepseekCalls += 1;
            return {
              stdout: "",
              stderr: "HTTP 429 rate_limit_exceeded",
              exitCode: 1,
              durationMs: 5,
              model: input.model,
              family: "deepseek"
            };
          }
        }
      ]
    ]);

    const harness = new HarnessRunner({
      apiClient: api.client,
      config: {
        ...repo.makeRunnerConfig("acme-app"),
        models: undefined,
        provider_pools: pools
      },
      adapters
    });

    const outcome = await harness.executeClaimedRun(claimed);
    expect(outcome.status).toBe("READY_FOR_STAGING");
    // Succeeded reviewer (agy-claude) was called ONCE and NOT discarded/re-run!
    expect(claudeCalls).toBe(1);
    expect(deepseekCalls).toBe(1);
  });

  it("12. Defect 5: runInSandbox fails closed when AGY_TOKEN_FILE does not exist or is a directory", async () => {
    const tmp = await makeTempDir("shipqueue-missing-agy-token-");
    const missingToken = path.join(tmp, "does-not-exist-token");

    await expect(
      runInSandbox({
        command: process.execPath,
        args: ["-e", "console.log('should not run')"],
        cwd: tmp,
        extraEnv: { AGY_TOKEN_FILE: missingToken }
      })
    ).rejects.toThrow(/AGY_TOKEN_FILE|ENOENT|regular file/i);

    await expect(
      runInSandbox({
        command: process.execPath,
        args: ["-e", "console.log('should not run')"],
        cwd: tmp,
        extraEnv: { AGY_TOKEN_FILE: tmp }
      })
    ).rejects.toThrow(/AGY_TOKEN_FILE|regular file/i);
  });

  it("13. Round 2 Defect 2: runReviewersWithFailover respects routing.min_independent_review_families=2 (waits or blocks instead of passing with 1 verdict)", async () => {
    const repo = await createTempGitRepoWithPlan({
      planMarkdown: "# Plan\n\n## Фаза 1. Done - `[x]`\n"
    });
    tempDirs.push(repo.rootDir);

    const pools = makeStandardPools();

    // Case A: min_independent_review_families=2, anthropic healthy, deepseek hits 429 -> MUST go to WAITING_QUOTA (NOT READY_FOR_STAGING with 1 verdict!)
    const apiWait = createInMemoryRunnerApi({
      projectSlug: "acme-app",
      planPath: repo.planRelPath,
      initialStatusOverride: "PREMERGE"
    });
    const claimedWait = await apiWait.client.claim({});
    expect(claimedWait.claimed).toBe(true);
    if (!claimedWait.claimed) return;
    claimedWait.run.executor_families_json = ["google"];

    const adaptersWait = new Map<string, AgentAdapter>([
      [
        "agy",
        {
          name: "agy",
          capabilities: ["audit", "implement", "review"],
          async run(input) {
            return {
              stdout: JSON.stringify(GREEN_PREMERGE),
              stderr: "",
              exitCode: 0,
              durationMs: 5,
              model: input.model,
              family: "anthropic"
            };
          }
        }
      ],
      [
        "opencode",
        {
          name: "opencode",
          capabilities: ["audit", "implement", "review"],
          async run(input) {
            return {
              stdout: "",
              stderr: "HTTP 429 rate_limit_exceeded",
              exitCode: 1,
              durationMs: 5,
              model: input.model,
              family: "deepseek"
            };
          }
        }
      ]
    ]);

    const harnessWait = new HarnessRunner({
      apiClient: apiWait.client,
      config: {
        ...repo.makeRunnerConfig("acme-app"),
        models: undefined,
        provider_pools: pools,
        routing: {
          preferred_review_families: 2,
          min_independent_review_families: 2,
          max_quota_wait_minutes: 480,
          escalation_after_failures: 2
        }
      },
      adapters: adaptersWait
    });

    const outcomeWait = await harnessWait.executeClaimedRun(claimedWait);
    expect(outcomeWait.status).toBe("WAITING_QUOTA");

    // Case B: min_independent_review_families=2, deepseek disabled -> only 1 structural independent family -> immediate BLOCKED (NO_INDEPENDENT_REVIEWER)
    const apiBlocked = createInMemoryRunnerApi({
      projectSlug: "acme-app",
      planPath: repo.planRelPath,
      initialStatusOverride: "PREMERGE"
    });
    const claimedBlocked = await apiBlocked.client.claim({});
    expect(claimedBlocked.claimed).toBe(true);
    if (!claimedBlocked.claimed) return;
    claimedBlocked.run.executor_families_json = ["google"];

    const qmDisabled = new QuotaManager({ pools });
    (qmDisabled.getHealthMap() as Map<string, ProviderHealthState>).set("deepseek-api", {
      pool_id: "deepseek-api",
      adapter: "opencode",
      family: "deepseek",
      status: "disabled",
      cooldown_until: null,
      remaining_5h_pct: null,
      remaining_weekly_pct: null,
      consecutive_failures: 0,
      last_error: null,
      last_probe_at: null,
      probe_requested_at: null
    });

    const harnessBlocked = new HarnessRunner({
      apiClient: apiBlocked.client,
      config: {
        ...repo.makeRunnerConfig("acme-app"),
        models: undefined,
        provider_pools: pools,
        routing: {
          preferred_review_families: 2,
          min_independent_review_families: 2,
          max_quota_wait_minutes: 480,
          escalation_after_failures: 2
        }
      },
      adapters: adaptersWait,
      quotaManager: qmDisabled
    });

    const outcomeBlocked = await harnessBlocked.executeClaimedRun(claimedBlocked);
    expect(outcomeBlocked.status).toBe("BLOCKED");
    expect(outcomeBlocked.reason).toContain("NO_INDEPENDENT_REVIEWER");
  });

  it("14. Round 2 Defect 3: agent-made git commit before 429 still records family in executor_families_json and excludes it from PREMERGE", async () => {
    const repo = await createTempGitRepoWithPlan({
      planMarkdown: "# Plan\n\n## Фаза 1. Agent commit then 429 - `[ ]`\n"
    });
    tempDirs.push(repo.rootDir);

    const api = createInMemoryRunnerApi({
      projectSlug: "acme-app",
      planPath: repo.planRelPath,
      initialStatusOverride: "EXECUTING"
    });

    const recordedTransitions: Array<{ to_status: string; families?: string[] }> = [];
    const origTransition = api.client.transition.bind(api.client);
    api.client.transition = async (req) => {
      recordedTransitions.push({
        to_status: req.to_status,
        families: req.executor_families_json ? [...req.executor_families_json] : undefined
      });
      return origTransition(req);
    };

    const reviewModelsSeen: string[] = [];
    const pools = makeStandardPools();
    const adapters = new Map<string, AgentAdapter>([
      [
        "agy",
        {
          name: "agy",
          capabilities: ["audit", "implement", "review"],
          async run(input) {
            if (input.role === "implement" && input.model.includes("gemini")) {
              // Agent edits AND runs git commit itself (so working tree is clean!), then fails with 429
              await fs.writeFile(path.join(input.cwd, "agent-committed.ts"), "export const x = 1;\n");
              await runGit(input.cwd, ["add", "-A"]);
              await runGit(input.cwd, [
                "-c",
                "user.name=Agent",
                "-c",
                "user.email=agent@example.com",
                "commit",
                "-m",
                "agent self commit before 429"
              ]);
              return {
                stdout: "",
                stderr: "HTTP 429 usage limit exceeded",
                exitCode: 1,
                durationMs: 5,
                model: input.model,
                family: "google"
              };
            }
            if (input.role === "implement" && input.model.includes("claude")) {
              await fs.appendFile(path.join(input.cwd, "agent-committed.ts"), "export const y = 2;\n");
              return {
                stdout: "done",
                stderr: "",
                exitCode: 0,
                durationMs: 5,
                model: input.model,
                family: "anthropic"
              };
            }
            // Should NEVER be selected as reviewer/premerge once google & anthropic touched code!
            reviewModelsSeen.push(input.model);
            return {
              stdout: JSON.stringify(GREEN_PREMERGE),
              stderr: "",
              exitCode: 0,
              durationMs: 5,
              model: input.model,
              family: input.familyOverride ?? "google"
            };
          }
        }
      ],
      [
        "opencode",
        {
          name: "opencode",
          capabilities: ["audit", "implement", "review"],
          async run(input) {
            reviewModelsSeen.push(input.model);
            if (input.prompt.toLowerCase().includes("premerge")) {
              return {
                stdout: JSON.stringify(GREEN_PREMERGE),
                stderr: "",
                exitCode: 0,
                durationMs: 5,
                model: input.model,
                family: "deepseek"
              };
            }
            return {
              stdout: JSON.stringify({ verdict: "APPROVED", summary: "ok" }),
              stderr: "",
              exitCode: 0,
              durationMs: 5,
              model: input.model,
              family: "deepseek"
            };
          }
        }
      ]
    ]);

    const harness = new HarnessRunner({
      apiClient: api.client,
      config: {
        ...repo.makeRunnerConfig("acme-app"),
        models: undefined,
        provider_pools: pools
      },
      adapters
    });

    const outcome = await harness.runOnce();
    expect(outcome.status).toBe("READY_FOR_STAGING");
    // google MUST have been persisted immediately after agent self-commit + 429!
    expect(
      recordedTransitions.some(
        (t) => t.to_status === "EXECUTING" && t.families?.includes("google")
      )
    ).toBe(true);
    const readyTransition = recordedTransitions.find((t) => t.to_status === "READY_FOR_STAGING");
    expect(readyTransition?.families).toContain("google");
    expect(readyTransition?.families).toContain("anthropic");
    // Only deepseek may have reviewed (NEVER gemini or claude)
    expect(reviewModelsSeen.every((m) => m.includes("deepseek"))).toBe(true);
  });

  it("15. agy readOnly denies command(*) via --settings to avoid headless abort, and agy/opencode surface JSON/NDJSON errors as non-zero exitCode", async () => {
    const readOnlyArgs = buildAgyArgs({
      model: "gemini-4-carbon-high",
      prompt: "audit plan",
      readOnly: true
    });
    const settingsIdx = readOnlyArgs.indexOf("--settings");
    expect(settingsIdx).toBeGreaterThan(-1);
    const settingsObj = JSON.parse(readOnlyArgs[settingsIdx + 1]!) as {
      permissions?: { deny?: string[] };
    };
    expect(settingsObj.permissions?.deny).toContain("command(*)");

    const tmp = await makeTempDir("shipqueue-adapter-err-");
    const fakeAgy = path.join(tmp, "fake-agy.sh");
    await fs.writeFile(
      fakeAgy,
      '#!/bin/sh\nprintf \'{"status":"SUCCESS","response":"","denied_actions":[{"action":"command","display_name":"Bash"}]}\\n\'\nexit 0\n',
      { mode: 0o700 }
    );
    const agyAdapter = createAgyAdapter({ binary: fakeAgy });
    const agyRes = await agyAdapter.run({
      role: "audit",
      model: "gemini-4-carbon-high",
      cwd: tmp,
      prompt: "audit",
      readOnly: true
    });
    expect(agyRes.exitCode).toBe(1);
    expect(agyRes.stderr).toContain("denied_actions");

    const fakeOpenCode = path.join(tmp, "fake-opencode-402.sh");
    await fs.writeFile(
      fakeOpenCode,
      '#!/bin/sh\nprintf \'{"type":"error","error":{"name":"APIError","data":{"statusCode":402,"message":"Insufficient Balance"}}}\\n\'\nexit 0\n',
      { mode: 0o700 }
    );
    const ocAdapter = createOpenCodeAdapter({ binary: fakeOpenCode, policy: "read-write" });
    const ocRes = await ocAdapter.run({
      role: "audit",
      model: "deepseek/deepseek-v4-pro",
      cwd: tmp,
      prompt: "audit",
      readOnly: true
    });
    expect(ocRes.exitCode).toBe(1);
    expect(ocRes.stderr).toContain("402");
    expect(ocRes.stderr).toContain("Insufficient Balance");
  });

  it("16. bounds large git diffs in review and premerge prompts well below Linux MAX_ARG_STRLEN (prevents spawn E2BIG)", async () => {
    const smallDiff = "diff --git a/a.ts b/a.ts\n+export const a = 1;\n";
    const smallOut = formatBoundedDiffForPrompt(smallDiff, ["a.ts"]);
    expect(smallOut).toContain("export const a = 1;");
    expect(smallOut).not.toContain("truncated");

    const hugeDiff =
      "diff --git a/big.ts b/big.ts\n" + `+const x = '${"я".repeat(100)}';\n`.repeat(1200);
    expect(Buffer.byteLength(hugeDiff, "utf8")).toBeGreaterThan(150 * 1024);
    const bounded = formatBoundedDiffForPrompt(hugeDiff, ["src/big.ts", "src/other.ts"]);
    expect(Buffer.byteLength(bounded, "utf8")).toBeLessThan(64 * 1024);
    expect(bounded).toContain("src/big.ts");
    expect(bounded).toContain("src/other.ts");
    expect(bounded).toContain("truncated");

    // End-to-end HarnessRunner check: 180 KiB diff never exceeds 96 KiB in review or premerge prompts
    const repo = await createTempGitRepoWithPlan({
      planMarkdown: "# Plan\n\n## Фаза 1. Large file - `[ ]`\n- create src/big.ts\n"
    });
    tempDirs.push(repo.rootDir);

    const api = createInMemoryRunnerApi({
      projectSlug: "acme-app",
      planPath: repo.planRelPath
    });
    const observedReviewPrompts: string[] = [];

    const adapters = new Map<string, AgentAdapter>([
      [
        "agy",
        {
          name: "agy",
          capabilities: ["audit", "implement", "review"],
          async run(input) {
            if (input.role === "audit") {
              return {
                stdout: JSON.stringify({
                  status: "ready",
                  plan_path: repo.planRelPath,
                  scope_files: ["src/big.ts"],
                  open_questions: [],
                  tier: "standard",
                  local_eligible: false
                }),
                stderr: "",
                exitCode: 0,
                durationMs: 5,
                model: input.model,
                family: "google"
              };
            }
            if (input.role === "review") {
              observedReviewPrompts.push(input.prompt);
              if (input.prompt.toLowerCase().includes("premerge")) {
                return {
                  stdout: JSON.stringify(GREEN_PREMERGE),
                  stderr: "",
                  exitCode: 0,
                  durationMs: 5,
                  model: input.model,
                  family: input.familyOverride ?? "anthropic"
                };
              }
              return {
                stdout: JSON.stringify({ verdict: "APPROVED", summary: "ok" }),
                stderr: "",
                exitCode: 0,
                durationMs: 5,
                model: input.model,
                family: input.familyOverride ?? "anthropic"
              };
            }
            await fs.mkdir(path.join(input.cwd, "src"), { recursive: true });
            await fs.writeFile(
              path.join(input.cwd, "src/big.ts"),
              `${"// ".padEnd(180, "x")}\n`.repeat(1000)
            );
            return {
              stdout: "done",
              stderr: "",
              exitCode: 0,
              durationMs: 5,
              model: input.model,
              family: "google"
            };
          }
        }
      ],
      [
        "opencode",
        {
          name: "opencode",
          capabilities: ["audit", "implement", "review"],
          async run(input) {
            observedReviewPrompts.push(input.prompt);
            if (input.prompt.toLowerCase().includes("premerge")) {
              return {
                stdout: JSON.stringify(GREEN_PREMERGE),
                stderr: "",
                exitCode: 0,
                durationMs: 5,
                model: input.model,
                family: "deepseek"
              };
            }
            return {
              stdout: JSON.stringify({ verdict: "APPROVED", summary: "ok" }),
              stderr: "",
              exitCode: 0,
              durationMs: 5,
              model: input.model,
              family: "deepseek"
            };
          }
        }
      ]
    ]);

    const harness = new HarnessRunner({
      apiClient: api.client,
      config: {
        ...repo.makeRunnerConfig("acme-app"),
        models: undefined,
        provider_pools: makeStandardPools()
      },
      adapters
    });

    const outcome = await harness.runOnce();
    expect(outcome.status).toBe("READY_FOR_STAGING");
    expect(observedReviewPrompts.length).toBeGreaterThanOrEqual(2);
    for (const p of observedReviewPrompts) {
      expect(Buffer.byteLength(p, "utf8")).toBeLessThan(96 * 1024);
      expect(p).toContain("src/big.ts");
    }
  });

  it("17. ShipQueueDaemon respects pool.binary when adapters not injected, reviewVerdictSchema normalizes object findings, and command failure output keeps tail", async () => {
    // (a) formatCommandFailureOutput keeps tail where TAP/vitest failures live
    const longTap =
      "TAP version 13\n" +
      "ok 1 - passing test line that repeats many times\n".repeat(120) +
      "not ok 228 - release-meta rejects bad url\n  expected null\n";
    const formatted = formatCommandFailureOutput(longTap, 3000);
    expect(formatted.length).toBeLessThanOrEqual(3100);
    expect(formatted).toContain("TAP version 13");
    expect(formatted).toContain("not ok 228 - release-meta rejects bad url");

    // (b) reviewVerdictSchema accepts both string and structured object findings while rejecting extra top-level keys
    const objFindings = reviewVerdictSchema.safeParse({
      verdict: "CHANGES_REQUESTED",
      summary: "Found edge case",
      findings: [{ file: "src/a.ts", line: 42, message: "guard null input" }]
    });
    expect(objFindings.success).toBe(true);
    if (objFindings.success) {
      expect(objFindings.data.findings?.[0]).toContain("src/a.ts");
      expect(objFindings.data.findings?.[0]).toContain("guard null input");
    }
    expect(
      reviewVerdictSchema.safeParse({
        verdict: "APPROVED",
        summary: "ok",
        extra_forged: true
      }).success
    ).toBe(false);

    // (c) ShipQueueDaemon without custom adapters MUST invoke pool.binary (e.g. custom opencode wrapper -> 402 exhausted failover)
    const repo = await createTempGitRepoWithPlan({
      planMarkdown: "# Plan\n\n## Фаза 1. Small fix - `[ ]`\n- create src/x.ts\n"
    });
    tempDirs.push(repo.rootDir);

    const binDir = await makeTempDir("shipqueue-pool-bin-");
    const markerFile = path.join(binDir, "wrapper-invoked.txt");
    const fakeDeepSeekWrapper = path.join(binDir, "fake-opencode-deepseek.sh");
    await fs.writeFile(
      fakeDeepSeekWrapper,
      [
        "#!/bin/sh",
        `echo invoked >> "${markerFile}"`,
        'printf \'{"type":"error","error":{"name":"APIError","data":{"statusCode":402,"message":"Insufficient Balance"}}}\\n\'',
        "exit 1"
      ].join("\n"),
      { mode: 0o700 }
    );
    const fakeAgy = path.join(binDir, "fake-agy.sh");
    const auditPayload = JSON.stringify({
      status: "SUCCESS",
      response: JSON.stringify({
        status: "ready",
        plan_path: repo.planRelPath,
        scope_files: ["src/x.ts"],
        open_questions: [],
        tier: "standard",
        local_eligible: false
      })
    });
    await fs.writeFile(
      fakeAgy,
      [
        "#!/bin/sh",
        'case "$*" in',
        '  *"--mode plan"*)',
        "    cat <<'AGY_EOF'",
        auditPayload,
        "AGY_EOF",
        "    ;;",
        "  *)",
        '    mkdir -p src && echo "export const x = 1;" > src/x.ts',
        "    cat <<'AGY_IMPL_EOF'",
        '{"status":"SUCCESS","response":"done"}',
        "AGY_IMPL_EOF",
        "    ;;",
        "esac"
      ].join("\n"),
      { mode: 0o700 }
    );
    const fakeCodex = path.join(binDir, "fake-codex.sh");
    const premergeNdjson = JSON.stringify({
      type: "item.completed",
      item: { type: "agent_message", text: JSON.stringify(GREEN_PREMERGE) }
    });
    const reviewNdjson = JSON.stringify({
      type: "item.completed",
      item: {
        type: "agent_message",
        text: JSON.stringify({ verdict: "APPROVED", summary: "clean", findings: [] })
      }
    });
    await fs.writeFile(
      fakeCodex,
      [
        "#!/bin/sh",
        'case "$*" in',
        "  *premerge*|*PREMERGE*)",
        "    cat <<'CODEX_PM_EOF'",
        premergeNdjson,
        "CODEX_PM_EOF",
        "    ;;",
        "  *)",
        "    cat <<'CODEX_REV_EOF'",
        reviewNdjson,
        "CODEX_REV_EOF",
        "    ;;",
        "esac"
      ].join("\n"),
      { mode: 0o700 }
    );

    const api = createInMemoryRunnerApi({
      projectSlug: "acme-app",
      planPath: repo.planRelPath
    });
    const customPools: ProviderPoolConfig[] = [
      {
        id: "agy-gemini",
        adapter: "agy",
        family: "google",
        binary: fakeAgy,
        models_by_tier: { standard: "gemini-4-carbon-high", complex: "gemini-4-neon-high" },
        roles: ["implement", "audit"],
        priority: 10,
        max_concurrency: 1,
        local_fallback: false,
        probe_kind: "none",
        min_quota_pct: 15
      },
      {
        id: "deepseek-api",
        adapter: "opencode",
        family: "deepseek",
        binary: fakeDeepSeekWrapper,
        models_by_tier: { standard: "deepseek/deepseek-v4-pro", review: "deepseek/deepseek-v4-pro" },
        roles: ["review", "premerge"],
        priority: 20,
        max_concurrency: 1,
        local_fallback: false,
        probe_kind: "none",
        min_quota_pct: 15
      },
      {
        id: "codex-reserve",
        adapter: "codex",
        family: "openai",
        binary: fakeCodex,
        models_by_tier: { standard: "gpt-6.1-sol", review: "gpt-6.1-sol" },
        roles: ["review", "premerge"],
        priority: 90,
        max_concurrency: 1,
        local_fallback: false,
        probe_kind: "none",
        min_quota_pct: 15
      }
    ];

    const quotaManager = new QuotaManager({ pools: customPools });
    const daemon = new ShipQueueDaemon({
      config: {
        ...repo.makeRunnerConfig("acme-app"),
        models: undefined,
        provider_pools: customPools
      },
      apiClient: api.client,
      quotaManager
    });

    const tick = await daemon.tickOnce();
    expect(tick.harnessOutcome?.status).toBe("READY_FOR_STAGING");
    const wrapperCalled = await fs.readFile(markerFile, "utf8").catch(() => "");
    expect(wrapperCalled).toContain("invoked");
    expect(quotaManager.getHealth("deepseek-api")?.status).toBe("exhausted");
  });

  it("18. QuotaManager periodic probeAll marks offline http_models in cooldown and enforces daily_pace_pct weekly glide-path", async () => {
    const pools: ProviderPoolConfig[] = [
      {
        id: "local-qwen",
        adapter: "opencode",
        family: "qwen",
        models_by_tier: { standard: "llama.cpp/coder" },
        roles: ["implement"],
        priority: 5,
        max_concurrency: 1,
        local_fallback: true,
        probe_kind: "http_models",
        probe_url: "http://127.0.0.1:8096/v1/models",
        min_quota_pct: 15
      },
      {
        id: "agy-gemini",
        adapter: "agy",
        family: "google",
        usage_group: "Gemini Models",
        models_by_tier: { standard: "gemini-4-carbon-medium", complex: "gemini-4-neon-medium" },
        roles: ["implement", "audit", "review", "premerge"],
        priority: 20,
        max_concurrency: 1,
        local_fallback: false,
        probe_kind: "agy_usage",
        min_quota_pct: 20,
        daily_pace_pct: 4
      },
      {
        id: "agy-claude",
        adapter: "agy",
        family: "anthropic",
        usage_group: "Claude and GPT models",
        models_by_tier: { standard: "claude-sonnet-5-5-low", complex: "claude-sonnet-5-5-medium" },
        roles: ["implement", "audit", "review", "premerge"],
        priority: 15,
        max_concurrency: 1,
        local_fallback: false,
        probe_kind: "agy_usage",
        min_quota_pct: 20,
        daily_pace_pct: 4
      }
    ];

    let localOnline = true;
    let geminiWeeklyFrac = 0.36;
    const claudeWeeklyFrac = 0.49;

    const makeUsage = () =>
      JSON.stringify({
        status: "SUCCESS",
        command: {
          name: "usage",
          data: {
            groups: [
              {
                name: "Gemini Models",
                buckets: [
                  {
                    window: "weekly",
                    remaining_fraction: geminiWeeklyFrac,
                    reset_time: "2026-12-31T14:00:00Z"
                  },
                  {
                    window: "5h",
                    remaining_fraction: 0.88,
                    reset_time: "2026-12-27T07:00:00Z"
                  }
                ]
              },
              {
                name: "Claude and GPT models",
                buckets: [
                  {
                    window: "weekly",
                    remaining_fraction: claudeWeeklyFrac,
                    reset_time: "2026-12-31T14:00:00Z"
                  },
                  {
                    window: "5h",
                    remaining_fraction: 0.99,
                    reset_time: "2026-12-27T07:00:00Z"
                  }
                ]
              }
            ]
          }
        }
      });

    const qm = new QuotaManager({
      pools,
      runAgyUsage: async () => makeUsage(),
      fetchImpl: (async () => {
        if (!localOnline) {
          throw new Error("connect ECONNREFUSED 127.0.0.1:8096");
        }
        return new Response('{"data":[]}', { status: 200 });
      }) as typeof fetch
    });

    // Initial probe at 4.5 days before weekly reset:
    // futureDays = 3.5 -> dynamicWeeklyFloor = round(20 + 3.5 * 4) = 34%
    // Gemini (36%) >= 34% -> healthy; Claude (49%) >= 34% -> healthy; local-qwen online -> healthy
    const t0 = new Date("2026-12-27T02:00:00Z");
    await qm.probeAll(t0);
    expect(qm.getHealth("local-qwen")?.status).toBe("healthy");
    expect(qm.getHealth("agy-gemini")?.status).toBe("healthy");
    expect(qm.getHealth("agy-claude")?.status).toBe("healthy");

    // 90s later: local-qwen goes offline -> periodic probeAll (>60s) MUST mark local-qwen as cooldown!
    localOnline = false;
    const t1 = new Date("2026-12-27T02:01:30Z");
    await qm.probeAll(t1);
    expect(qm.getHealth("local-qwen")?.status).toBe("cooldown");

    // 6m later: Gemini drops to 31% (< 34% glide-path floor, though > 20% hard reserve), local-qwen comes back online
    localOnline = true;
    geminiWeeklyFrac = 0.31;
    const t2 = new Date("2026-12-27T02:07:30Z");
    const out2 = await qm.probeAll(t2);
    expect(out2.recoveredPoolIds).toContain("local-qwen");
    expect(qm.getHealth("local-qwen")?.status).toBe("healthy");
    expect(qm.getHealth("agy-gemini")?.status).toBe("cooldown");
    // Cooldown unlock is paced a few hours ahead, NOT all the way at 2026-12-31T14:00:00Z
    const geminiUnlock = Date.parse(qm.getHealth("agy-gemini")?.cooldown_until ?? "");
    expect(geminiUnlock).toBeGreaterThan(t2.getTime());
    expect(geminiUnlock).toBeLessThan(Date.parse("2026-12-29T00:00:00Z"));
    expect(qm.getHealth("agy-claude")?.status).toBe("healthy");
  });

  it("19. seamless non-blocking failover when local-qwen is unavailable AND codex hits usage limits, plus 0-token clean-scope re-audit skip", async () => {
    const repo = await createTempGitRepoWithPlan({
      planMarkdown: "# Plan\n\n## Фаза 1. Resilient feature - `[ ]`\n- create src/feature.ts\n"
    });
    tempDirs.push(repo.rootDir);

    const oldTrunkSha = await getHeadSha(repo.repoDir);
    // Advance trunk on an UNRELATED file (README.md) so scope_files ["src/feature.ts"] is untouched!
    await fs.writeFile(path.join(repo.repoDir, "README.md"), "# Updated trunk\n");
    await runGit(repo.repoDir, ["add", "README.md"]);
    await runGit(repo.repoDir, [
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.com",
      "commit",
      "-m",
      "docs: unrelated trunk update"
    ]);
    const planBytes = await fs.readFile(path.join(repo.repoDir, repo.planRelPath));
    const cryptoMod = await import("node:crypto");
    const planSha = cryptoMod.createHash("sha256").update(planBytes).digest("hex");

    const api = createInMemoryRunnerApi({
      projectSlug: "acme-app",
      planPath: repo.planRelPath
    });

    const pools: ProviderPoolConfig[] = [
      {
        id: "local-qwen",
        adapter: "opencode",
        family: "qwen",
        models_by_tier: { standard: "llama.cpp/coder" },
        roles: ["implement"],
        priority: 5,
        max_concurrency: 1,
        local_fallback: true,
        probe_kind: "http_models",
        probe_url: "http://127.0.0.1:8096/v1/models",
        min_quota_pct: 15
      },
      {
        id: "codex-reserve",
        adapter: "codex",
        family: "openai",
        models_by_tier: { standard: "gpt-6.1-sol", complex: "gpt-6.1-sol", review: "gpt-6.1-sol" },
        roles: ["implement", "audit", "review", "premerge"],
        priority: 10,
        max_concurrency: 1,
        local_fallback: false,
        probe_kind: "none",
        min_quota_pct: 15
      },
      {
        id: "agy-claude",
        adapter: "agy",
        family: "anthropic",
        usage_group: "Claude and GPT models",
        models_by_tier: {
          standard: "claude-sonnet-5-5-low",
          complex: "claude-sonnet-5-5-medium",
          review: "claude-sonnet-5-5-low"
        },
        roles: ["implement", "audit", "review", "premerge"],
        priority: 15,
        max_concurrency: 1,
        local_fallback: false,
        probe_kind: "none",
        min_quota_pct: 20
      },
      {
        id: "agy-gemini",
        adapter: "agy",
        family: "google",
        usage_group: "Gemini Models",
        models_by_tier: {
          standard: "gemini-4-carbon-medium",
          complex: "gemini-4-neon-medium",
          review: "gemini-4-carbon-medium"
        },
        roles: ["implement", "audit", "review", "premerge"],
        priority: 80,
        reserve: true,
        max_concurrency: 1,
        local_fallback: false,
        probe_kind: "none",
        min_quota_pct: 20
      }
    ];

    let auditAdapterCalls = 0;
    const implementModelsTried: string[] = [];

    const adapters = new Map<string, AgentAdapter>([
      [
        "opencode",
        {
          name: "opencode",
          capabilities: ["implement"],
          async run(input) {
            implementModelsTried.push(input.model);
            // Simulate partial broken edit before local-qwen crashes with ECONNREFUSED
            await fs.mkdir(path.join(input.cwd, "src"), { recursive: true });
            await fs.writeFile(path.join(input.cwd, "src/feature.ts"), "BROKEN PARTIAL QWEN EDIT");
            return {
              stdout: "",
              stderr: "FetchError: connect ECONNREFUSED 127.0.0.1:8096",
              exitCode: 1,
              durationMs: 5,
              model: input.model,
              family: "qwen"
            };
          }
        }
      ],
      [
        "codex",
        {
          name: "codex",
          capabilities: ["audit", "implement", "review"],
          async run(input) {
            if (input.role === "audit") auditAdapterCalls += 1;
            if (input.role === "implement") implementModelsTried.push(input.model);
            return {
              stdout: "",
              stderr: "You've hit your usage limit. Upgrade to Pro or try again in 45m.",
              exitCode: 1,
              durationMs: 5,
              model: input.model,
              family: "openai"
            };
          }
        }
      ],
      [
        "agy",
        {
          name: "agy",
          capabilities: ["audit", "implement", "review"],
          async run(input) {
            if (input.role === "audit") {
              auditAdapterCalls += 1;
            }
            if (input.role === "implement") {
              implementModelsTried.push(input.model);
              // Verify broken partial edit from crashed local-qwen was cleaned up!
              const leftover = await fs
                .readFile(path.join(input.cwd, "src/feature.ts"), "utf8")
                .catch(() => null);
              expect(leftover).toBeNull();
              await fs.mkdir(path.join(input.cwd, "src"), { recursive: true });
              await fs.writeFile(
                path.join(input.cwd, "src/feature.ts"),
                "export const resilient = true;\n"
              );
              return {
                stdout: "done",
                stderr: "",
                exitCode: 0,
                durationMs: 5,
                model: input.model,
                family: input.model.includes("claude") ? "anthropic" : "google"
              };
            }
            if (input.prompt.toLowerCase().includes("premerge")) {
              return {
                stdout: JSON.stringify(GREEN_PREMERGE),
                stderr: "",
                exitCode: 0,
                durationMs: 5,
                model: input.model,
                family: input.model.includes("claude") ? "anthropic" : "google"
              };
            }
            return {
              stdout: JSON.stringify({ verdict: "APPROVED", summary: "ok", findings: [] }),
              stderr: "",
              exitCode: 0,
              durationMs: 5,
              model: input.model,
              family: input.model.includes("claude") ? "anthropic" : "google"
            };
          }
        }
      ]
    ]);

    const quotaManager = new QuotaManager({ pools });
    const cfg: RunnerConfig = {
      ...repo.makeRunnerConfig("acme-app"),
      models: undefined,
      provider_pools: pools,
      routing: {
        preferred_review_families: 2,
        min_independent_review_families: 1,
        max_quota_wait_minutes: 480,
        escalation_after_failures: 2,
        local_first_for_standard: true
      }
    };

    const claimed = await api.client.claim({});
    expect(claimed.claimed).toBe(true);
    if (!claimed.claimed) return;

    // Inject server-recorded re_audit_scope_hint from WAITING_SCOPE wake (local_eligible was false, tier standard)
    claimed.checkpoints.push({
      step_key: "re_audit_scope_hint",
      commit_sha: oldTrunkSha,
      payload_json: {
        previous_base_sha: oldTrunkSha,
        previous_plan_sha256: planSha,
        previous_scope_files: ["src/feature.ts"],
        previous_tier: "standard",
        previous_local_eligible: false
      }
    });

    const harness = new HarnessRunner({
      apiClient: api.client,
      config: cfg,
      adapters,
      quotaManager
    });

    const outcome = await harness.executeClaimedRun(claimed);
    expect(outcome.status).toBe("READY_FOR_STAGING");
    // 1. Clean-scope re-audit skipped LLM auditor completely (0 audit calls)!
    expect(auditAdapterCalls).toBe(0);
    // 2. local_first_for_standard tried local-qwen first -> failed over to codex -> failed over to agy-claude!
    expect(implementModelsTried).toEqual([
      "llama.cpp/coder",
      "gpt-6.1-sol",
      "claude-sonnet-5-5-low"
    ]);
    // 3. Both local-qwen and codex-reserve were placed into cooldown without blocking the pipeline!
    expect(quotaManager.getHealth("local-qwen")?.status).toBe("cooldown");
    expect(quotaManager.getHealth("codex-reserve")?.status).toBe("cooldown");
  });

  it("20. weekly limit auto-resume: escalates probe_kind=none backoff until real execution succeeds, auto-recovers agy_usage from exhausted on weekly reset, and avoids false wake storms", async () => {
    const pools: ProviderPoolConfig[] = [
      {
        id: "codex-reserve",
        adapter: "codex",
        family: "openai",
        models_by_tier: { standard: "gpt-6.1-sol", complex: "gpt-6.1-sol", review: "gpt-6.1-sol" },
        roles: ["implement"],
        priority: 10,
        max_concurrency: 1,
        local_fallback: false,
        probe_kind: "none",
        min_quota_pct: 15
      },
      {
        id: "agy-claude",
        adapter: "agy",
        family: "anthropic",
        usage_group: "Claude and GPT models",
        models_by_tier: {
          standard: "claude-sonnet-5-5-low",
          complex: "claude-sonnet-5-5-medium",
          review: "claude-sonnet-5-5-low"
        },
        roles: ["implement", "audit", "review", "premerge"],
        priority: 15,
        max_concurrency: 1,
        local_fallback: false,
        probe_kind: "agy_usage",
        min_quota_pct: 10,
        daily_pace_pct: 5
      },
      {
        id: "agy-gemini",
        adapter: "agy",
        family: "google",
        usage_group: "Gemini Models",
        models_by_tier: {
          standard: "gemini-4-carbon-medium",
          complex: "gemini-4-neon-medium",
          review: "gemini-4-carbon-medium"
        },
        roles: ["implement", "audit", "review", "premerge"],
        priority: 80,
        reserve: true,
        max_concurrency: 1,
        local_fallback: false,
        probe_kind: "agy_usage",
        min_quota_pct: 10
      }
    ];

    let claudeWeeklyFrac = 0.02;
    let agyProbeCalls = 0;
    const qm = new QuotaManager({
      pools,
      runAgyUsage: async () => {
        agyProbeCalls += 1;
        return JSON.stringify({
          status: "SUCCESS",
          command: {
            name: "usage",
            data: {
              groups: [
                {
                  name: "Claude and GPT models",
                  buckets: [
                    { window: "weekly", remaining_fraction: claudeWeeklyFrac, reset_time: "2026-12-31T16:13:45Z" },
                    { window: "5h", remaining_fraction: 1.0, reset_time: "2026-12-29T18:00:00Z" }
                  ]
                },
                {
                  name: "Gemini Models",
                  buckets: [
                    { window: "weekly", remaining_fraction: 0.92, reset_time: "2026-12-31T14:01:42Z" },
                    { window: "5h", remaining_fraction: 0.93, reset_time: "2026-12-29T15:00:00Z" }
                  ]
                }
              ]
            }
          }
        });
      }
    });

    // (a) probe_kind="none" MUST preserve consecutive_failures across timer expiry until markHealthyOnSuccess
    const t0 = new Date("2026-12-29T12:00:00Z");
    const rl1 = await qm.markRateLimited(pools[0]!, { kind: "rate_limit" }, "Weekly usage limit reached", t0);
    expect(rl1.consecutive_failures).toBe(1);
    expect(rl1.cooldown_until).toBe("2026-12-29T12:01:00.000Z");

    // Timer expires -> transitions to healthy for a trial call, keeping consecutive_failures = 1
    const probeTrial = await qm.probePool(pools[0]!, new Date("2026-12-29T12:01:05Z"));
    expect(probeTrial.recovered).toBe(true);
    expect(qm.getHealth("codex-reserve")?.status).toBe("healthy");
    expect(qm.getHealth("codex-reserve")?.consecutive_failures).toBe(1);

    // Next trial still hits weekly limit -> backoff doubles to 120s instead of looping forever at 60s!
    const t1 = new Date("2026-12-29T12:01:10Z");
    const rl2 = await qm.markRateLimited(pools[0]!, { kind: "rate_limit" }, "Weekly usage limit reached", t1);
    expect(rl2.consecutive_failures).toBe(2);
    expect(rl2.cooldown_until).toBe("2026-12-29T12:03:10.000Z");

    // Once weekly limit actually resets and an adapter call succeeds, markHealthyOnSuccess resets consecutive_failures to 0
    await qm.markHealthyOnSuccess(pools[0]!, new Date("2026-12-29T12:04:00Z"));
    expect(qm.getHealth("codex-reserve")?.status).toBe("healthy");
    expect(qm.getHealth("codex-reserve")?.consecutive_failures).toBe(0);
    expect(qm.getHealth("codex-reserve")?.last_error).toBeNull();

    // (b) agy_usage pool marked exhausted converts to timed cooldown when usage API reports reset_time,
    // avoids 1-minute probe spam while far before cooldown_until, and auto-recovers when weekly limit resets!
    await qm.markExhausted(pools[1]!, "out of credits on weekly bucket", t0);
    expect(qm.getHealth("agy-claude")?.status).toBe("exhausted");

    // Periodic probeAll (>5m later) probes exhausted agy_usage pool and sets exact weekly cooldown_until
    agyProbeCalls = 0;
    await qm.probeAll(new Date("2026-12-29T12:06:00Z"));
    expect(agyProbeCalls).toBe(2); // claude + gemini
    expect(qm.getHealth("agy-claude")?.status).toBe("cooldown");
    expect(qm.getHealth("agy-claude")?.cooldown_until).toBe("2026-12-31T16:13:45Z");

    // 1 minute later (before 5m periodic refresh and far before Dec 31 cooldown_until) -> 0 redundant agy spawns
    agyProbeCalls = 0;
    await qm.probeAll(new Date("2026-12-29T12:07:00Z"));
    expect(agyProbeCalls).toBe(0);

    // At weekly reset time (2026-12-31T16:13:46Z), weekly quota refreshes to 100% -> immediate probe & auto-recovery!
    claudeWeeklyFrac = 1.0;
    const resetRes = await qm.probeAll(new Date("2026-12-31T16:13:46Z"));
    expect(agyProbeCalls).toBeGreaterThanOrEqual(1);
    expect(resetRes.recoveredPoolIds).toContain("agy-claude");
    expect(qm.getHealth("agy-claude")?.status).toBe("healthy");
    expect(qm.getHealth("agy-claude")?.remaining_weekly_pct).toBe(100);
  });

  it("21. opt-in read-only local_fallback verifier unblocks 3-cloud-family quota cooldowns while preserving cloud-first priority and strict Zarubin family separation", () => {
    const pools: ProviderPoolConfig[] = [
      {
        id: "local-qwen",
        adapter: "opencode",
        family: "qwen",
        read_only_config_path: "/etc/shipqueue/opencode-local-ro.json",
        models_by_tier: {
          standard: "llama.cpp/coder",
          review: "llama.cpp/coder"
        },
        roles: ["implement", "audit", "review", "premerge"],
        priority: 5,
        max_concurrency: 1,
        local_fallback: true,
        probe_kind: "http_models",
        probe_url: "http://127.0.0.1:8096/v1/models",
        min_quota_pct: 15
      },
      {
        id: "agy-gemini",
        adapter: "agy",
        family: "google",
        usage_group: "Gemini Models",
        models_by_tier: {
          standard: "gemini-4-carbon-medium",
          complex: "gemini-4-neon-medium",
          review: "gemini-4-carbon-medium"
        },
        roles: ["implement", "audit", "review", "premerge"],
        priority: 10,
        max_concurrency: 1,
        local_fallback: false,
        probe_kind: "agy_usage",
        min_quota_pct: 10
      },
      {
        id: "codex-reserve",
        adapter: "codex",
        family: "openai",
        models_by_tier: {
          standard: "gpt-6.1-sol",
          complex: "gpt-6.1-sol",
          review: "gpt-6.1-sol"
        },
        roles: ["implement", "audit", "review", "premerge"],
        priority: 15,
        max_concurrency: 1,
        local_fallback: false,
        probe_kind: "none",
        min_quota_pct: 15
      },
      {
        id: "agy-claude",
        adapter: "agy",
        family: "anthropic",
        usage_group: "Claude and GPT models",
        models_by_tier: {
          standard: "claude-sonnet-5-5-low",
          complex: "claude-sonnet-5-5-medium",
          review: "claude-sonnet-5-5-low"
        },
        roles: ["implement", "audit", "review", "premerge"],
        priority: 80,
        reserve: true,
        max_concurrency: 1,
        local_fallback: false,
        probe_kind: "agy_usage",
        min_quota_pct: 10
      }
    ];

    const router = new ModelRouter({
      pools,
      routing: {
        preferred_review_families: 2,
        min_independent_review_families: 1
      }
    });

    const makeCooldown = (poolId: string, family: string): ProviderHealthState => ({
      pool_id: poolId,
      adapter: "agy",
      family,
      status: "cooldown",
      cooldown_until: "2026-12-29T19:39:00.000Z",
      remaining_5h_pct: 0,
      remaining_weekly_pct: 0,
      consecutive_failures: 1,
      last_error: "usage limit",
      last_probe_at: null,
      probe_requested_at: null
    });

    // (a) Cloud-first priority for audit and review despite local-qwen having priority: 5
    const auditHealthyCloud = router.selectForRole({
      role: "audit",
      tier: "complex",
      localEligible: false,
      healthMap: new Map()
    });
    expect(auditHealthyCloud.kind).toBe("selected");
    if (auditHealthyCloud.kind === "selected") {
      expect(auditHealthyCloud.candidate.pool.id).toBe("agy-gemini");
    }

    const revWhenOpenAiHealthy = router.selectReviewers({
      role: "review",
      executorFamilies: ["google", "anthropic"],
      healthMap: new Map([["agy-claude", makeCooldown("agy-claude", "anthropic")]])
    });
    expect(revWhenOpenAiHealthy.kind).toBe("selected");
    if (revWhenOpenAiHealthy.kind === "selected") {
      // Only healthy cloud reviewer (codex-reserve) is chosen; local-qwen is NOT spawned alongside it
      expect(revWhenOpenAiHealthy.candidates.map((c) => c.pool.id)).toEqual(["codex-reserve"]);
    }

    // (b) When both openai and anthropic are in cooldown on a complex run that already touched [anthropic, openai],
    // agy-gemini (google) IS allowed to implement because local-qwen (qwen) remains as an independent review/premerge family!
    const twoCloudCooldowns = new Map<string, ProviderHealthState>([
      ["codex-reserve", makeCooldown("codex-reserve", "openai")],
      ["agy-claude", makeCooldown("agy-claude", "anthropic")]
    ]);

    const implComplex = router.selectForRole({
      role: "implement",
      tier: "complex",
      localEligible: false,
      currentExecutorFamilies: new Set(["anthropic", "openai"]),
      healthMap: twoCloudCooldowns
    });
    expect(implComplex.kind).toBe("selected");
    if (implComplex.kind === "selected") {
      expect(implComplex.candidate.pool.id).toBe("agy-gemini");
      expect(implComplex.candidate.model).toBe("gemini-4-neon-medium");
    }

    // And independent local-qwen (qwen) reviews & premerges [anthropic, openai, google] while cloud peers are in cooldown
    const fallbackRev = router.selectReviewers({
      role: "premerge",
      executorFamilies: ["anthropic", "openai", "google"],
      healthMap: twoCloudCooldowns
    });
    expect(fallbackRev.kind).toBe("selected");
    if (fallbackRev.kind === "selected") {
      expect(fallbackRev.candidates.map((c) => c.pool.id)).toEqual(["local-qwen"]);
    }

    // (c) Audit falls back to local-qwen when all 3 cloud pools are in cooldown
    const allThreeCloudsCooldown = new Map<string, ProviderHealthState>([
      ...twoCloudCooldowns,
      ["agy-gemini", makeCooldown("agy-gemini", "google")]
    ]);
    const fallbackAudit = router.selectForRole({
      role: "audit",
      tier: "complex",
      localEligible: false,
      healthMap: allThreeCloudsCooldown
    });
    expect(fallbackAudit.kind).toBe("selected");
    if (fallbackAudit.kind === "selected") {
      expect(fallbackAudit.candidate.pool.id).toBe("local-qwen");
    }

    // (d) Zarubin invariant remains strict: local-qwen NEVER reviews its own family, and 0 independent families -> BLOCKED
    const qwenExecWithCloudsDown = router.selectReviewers({
      role: "review",
      executorFamilies: ["qwen"],
      healthMap: allThreeCloudsCooldown
    });
    expect(qwenExecWithCloudsDown.kind).toBe("wait_quota");

    const allFourTouched = router.selectReviewers({
      role: "review",
      executorFamilies: ["anthropic", "openai", "google", "qwen"],
      healthMap: new Map()
    });
    expect(allFourTouched.kind).toBe("blocked");
  });

  it("22. phase reviewer model-not-found / local_fallback crash marks pool cooldown and enters WAITING_QUOTA without burning max_fix_attempts into BLOCKED", async () => {
    const repo = await createTempGitRepoWithPlan({
      planMarkdown: "# Plan\n\n## Фаза 1. Base - `[x]`\n\n## Фаза 2. Clean branding - `[ ]`\n"
    });
    tempDirs.push(repo.rootDir);

    const pools: ProviderPoolConfig[] = [
      {
        id: "local-qwen",
        adapter: "opencode",
        family: "qwen",
        models_by_tier: {
          standard: "llama.cpp/coder",
          review: "llama.cpp/coder"
        },
        roles: ["implement", "audit", "review", "premerge"],
        priority: 5,
        max_concurrency: 1,
        local_fallback: true,
        probe_kind: "http_models",
        probe_url: "http://127.0.0.1:8096/v1/models",
        min_quota_pct: 15
      },
      {
        id: "agy-gemini",
        adapter: "agy",
        family: "google",
        usage_group: "Gemini Models",
        models_by_tier: {
          standard: "gemini-4-carbon-medium",
          complex: "gemini-4-carbon-high",
          review: "gemini-4-carbon-low"
        },
        roles: ["implement", "audit", "review", "premerge"],
        priority: 10,
        max_concurrency: 1,
        local_fallback: false,
        probe_kind: "agy_usage",
        min_quota_pct: 10
      },
      {
        id: "agy-claude",
        adapter: "agy",
        family: "anthropic",
        usage_group: "Claude and GPT models",
        models_by_tier: {
          standard: "claude-sonnet-5-5-low",
          complex: "claude-sonnet-5-5-medium",
          review: "claude-sonnet-5-5-low"
        },
        roles: ["implement", "audit", "review", "premerge"],
        priority: 80,
        reserve: true,
        max_concurrency: 1,
        local_fallback: false,
        probe_kind: "agy_usage",
        min_quota_pct: 10
      }
    ];

    const api = createInMemoryRunnerApi({
      projectSlug: "acme-app",
      planPath: repo.planRelPath,
      initialStatusOverride: "EXECUTING"
    });
    const claimed = await api.client.claim({});
    expect(claimed.claimed).toBe(true);
    if (!claimed.claimed) return;
    claimed.run.executor_families_json = ["openai", "google"];
    claimed.run.tier = "complex";
    claimed.run.local_eligible = false;

    const qm = new QuotaManager({ pools });
    (qm.getHealthMap() as Map<string, ProviderHealthState>).set("agy-claude", {
      pool_id: "agy-claude",
      adapter: "agy",
      family: "anthropic",
      status: "cooldown",
      cooldown_until: "2026-12-31T20:00:00.000Z",
      remaining_5h_pct: 100,
      remaining_weekly_pct: 0,
      consecutive_failures: 1,
      last_error: "weekly limit",
      last_probe_at: null,
      probe_requested_at: null
    });

    let implementCalls = 0;
    let reviewCalls = 0;
    const adapters = new Map<string, AgentAdapter>([
      [
        "agy",
        {
          name: "agy",
          capabilities: ["audit", "implement", "review"],
          async run(input) {
            implementCalls += 1;
            await fs.writeFile(path.join(input.cwd, "branding.txt"), `attempt-${implementCalls}\n`, "utf8");
            return {
              stdout: "implemented phase 2",
              stderr: "",
              exitCode: 0,
              durationMs: 5,
              model: input.model,
              family: "google"
            };
          }
        }
      ],
      [
        "opencode",
        {
          name: "opencode",
          capabilities: ["audit", "implement", "review"],
          async run(input) {
            reviewCalls += 1;
            return {
              stdout: "",
              stderr:
                'APIError: HTTP 404: The model `coder` does not exist. Valid aliases: qwen4.: {"error":{"message":"The model `coder` does not exist. Valid aliases: qwen4.","type":"NotFoundError","param":"model","code":404}}',
              exitCode: 1,
              durationMs: 5,
              model: input.model,
              family: "qwen"
            };
          }
        }
      ]
    ]);

    const harness = new HarnessRunner({
      apiClient: api.client,
      config: {
        ...repo.makeRunnerConfig("acme-app"),
        models: undefined,
        provider_pools: pools,
        routing: {
          preferred_review_families: 1,
          min_independent_review_families: 1,
          max_quota_wait_minutes: 480,
          escalation_after_failures: 2
        }
      },
      adapters,
      quotaManager: qm
    });

    const outcome = await harness.executeClaimedRun(claimed);
    expect(outcome.status).toBe("WAITING_QUOTA");
    expect(implementCalls).toBe(1);
    expect(reviewCalls).toBe(1);
    expect(qm.getHealth("local-qwen")?.status).toBe("cooldown");
    expect(outcome.headCommitSha).toBeTruthy();
  });
});
