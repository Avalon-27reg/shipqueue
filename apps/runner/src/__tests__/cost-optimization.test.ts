import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { AgentAdapter } from "../adapters/index.js";
import type { RunnerConfig } from "../config.js";
import { HarnessRunner } from "../engine/harness.js";
import { ModelRouter, type ProviderHealthState } from "../engine/model-router.js";
import { createInMemoryRunnerApi, createTempGitRepoWithPlan } from "./test-helpers.js";

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  }
});

function makeCostSaverConfig(baseConfig: RunnerConfig): RunnerConfig {
  return {
    ...baseConfig,
    models: undefined,
    runner: {
      ...baseConfig.runner,
      max_fix_attempts: 2
    },
    routing: {
      preferred_review_families: 1,
      min_independent_review_families: 1,
      max_quota_wait_minutes: 60,
      escalation_after_failures: 2,
      local_first_for_standard: true,
      local_first_for_all_phases: true,
      local_first_for_review: true,
      plan_audit: {
        mode: "basic",
        council_policy: "off",
        max_council_rounds: 1,
        preferred_council_families: 1,
        size_l_min_scope_files: 10,
        apply_plan_updates: true
      }
    },
    provider_pools: [
      {
        id: "local-qwen",
        adapter: "mock-qwen",
        family: "qwen",
        models_by_tier: {
          standard: "llama.cpp/coder",
          review: "llama.cpp/coder"
        },
        max_concurrency: 1,
        roles: ["implement", "review", "premerge"],
        priority: 5,
        local_fallback: true,
        probe_kind: "none",
        min_quota_pct: 15
      },
      {
        id: "agy-gemini",
        adapter: "mock-google",
        family: "google",
        models_by_tier: {
          standard: "gemini-4-carbon-medium",
          complex: "gemini-4-carbon-high",
          review: "gemini-4-carbon-low"
        },
        max_concurrency: 1,
        roles: ["implement", "audit", "review", "premerge"],
        priority: 10,
        local_fallback: false,
        probe_kind: "none",
        min_quota_pct: 10
      },
      {
        id: "agy-claude",
        adapter: "mock-anthropic",
        family: "anthropic",
        models_by_tier: {
          standard: "claude-sonnet-5-5-low",
          complex: "claude-sonnet-5-5-medium",
          review: "claude-sonnet-5-5-low"
        },
        max_concurrency: 1,
        roles: ["implement", "audit", "review", "premerge"],
        priority: 80,
        reserve: true,
        local_fallback: false,
        probe_kind: "none",
        min_quota_pct: 10
      }
    ]
  };
}

describe("Cost & quota optimization: local_first_for_all_phases and local_first_for_review", () => {
  it("1. ModelRouter with local_first_for_review uses free local-qwen for phase review when cloud coded, while keeping PREMERGE strictly cloud-first", () => {
    const pools: NonNullable<RunnerConfig["provider_pools"]> = [
      {
        id: "local-qwen",
        adapter: "opencode",
        family: "qwen",
        models_by_tier: { standard: "llama.cpp/coder", review: "llama.cpp/coder" },
        max_concurrency: 1,
        roles: ["implement", "review", "premerge"],
        priority: 5,
        local_fallback: true,
        probe_kind: "none",
        min_quota_pct: 15
      },
      {
        id: "agy-gemini",
        adapter: "agy",
        family: "google",
        models_by_tier: {
          standard: "gemini-4-carbon-medium",
          complex: "gemini-4-carbon-high",
          review: "gemini-4-carbon-low"
        },
        max_concurrency: 1,
        roles: ["implement", "audit", "review", "premerge"],
        priority: 10,
        local_fallback: false,
        probe_kind: "none",
        min_quota_pct: 10
      },
      {
        id: "agy-claude",
        adapter: "agy",
        family: "anthropic",
        models_by_tier: {
          standard: "claude-sonnet-5-5-low",
          review: "claude-sonnet-5-5-low"
        },
        max_concurrency: 1,
        roles: ["audit", "review", "premerge"],
        priority: 80,
        reserve: true,
        local_fallback: false,
        probe_kind: "none",
        min_quota_pct: 10
      }
    ];

    const router = new ModelRouter({
      pools,
      routing: {
        preferred_review_families: 1,
        min_independent_review_families: 1,
        local_first_for_review: true
      }
    });

    const healthMap = new Map<string, ProviderHealthState>();

    // Phase review after Google implemented -> picks priority-5 local-qwen (0 cloud quota!)
    const phaseRev = router.selectReviewers({
      role: "review",
      executorFamilies: ["google"],
      healthMap
    });
    expect(phaseRev.kind).toBe("selected");
    if (phaseRev.kind === "selected") {
      expect(phaseRev.candidates.map((c) => c.pool.id)).toEqual(["local-qwen"]);
    }

    // Final PREMERGE after Google implemented -> still picks cloud agy-claude first!
    const premergeRev = router.selectReviewers({
      role: "premerge",
      executorFamilies: ["google"],
      healthMap
    });
    expect(premergeRev.kind).toBe("selected");
    if (premergeRev.kind === "selected") {
      expect(premergeRev.candidates.map((c) => c.pool.id)).toEqual(["agy-claude"]);
    }
  });

  it("2. complex-tier package tries local-qwen first on each phase, reverts broken local edits on phase_verify failure without burning cloud retry slots, and tries standard cloud model before complex high", async () => {
    const planMd = [
      "# Complex Plan",
      "",
      "## Фаза 1. Простая обвязка - `[ ]`",
      "- Создать `src/phase1.ts`.",
      "",
      "## Фаза 2. Сложная миграция - `[ ]`",
      "- Создать `src/phase2.ts`."
    ].join("\n");

    const repo = await createTempGitRepoWithPlan({
      planMarkdown: planMd,
      planRelPath: "plans/complex-cost.md"
    });
    tempDirs.push(repo.rootDir);

    const implementCalls: Array<{ phase: string; pool: string; model: string; sawBrokenFile: boolean }> = [];
    const phaseReviewCalls: Array<{ model: string }> = [];

    const adapters = new Map<string, AgentAdapter>([
      [
        "mock-qwen",
        {
          name: "mock-qwen",
          capabilities: ["implement", "review"],
          async run(input) {
            if (input.role === "implement") {
              const isPhase1 = input.prompt.startsWith('Implement phase "Фаза 1');
              implementCalls.push({
                phase: isPhase1 ? "p1" : "p2",
                pool: "local-qwen",
                model: input.model,
                sawBrokenFile: false
              });
              if (isPhase1) {
                const abs = path.join(input.cwd, "src/phase1.ts");
                await fs.mkdir(path.dirname(abs), { recursive: true });
                await fs.writeFile(abs, 'export const p1 = "ok";\n', "utf8");
              } else {
                // Write a broken file that fails phase_verify_cmds
                const abs = path.join(input.cwd, "src/broken-local.ts");
                await fs.mkdir(path.dirname(abs), { recursive: true });
                await fs.writeFile(abs, "BROKEN_LOCAL_JUNK\n", "utf8");
              }
              return {
                stdout: "done",
                stderr: "",
                exitCode: 0,
                durationMs: 5,
                model: input.model,
                family: "qwen"
              };
            }
            phaseReviewCalls.push({ model: input.model });
            return {
              stdout: JSON.stringify({ verdict: "APPROVED", summary: "qwen approved" }),
              stderr: "",
              exitCode: 0,
              durationMs: 5,
              model: input.model,
              family: "qwen"
            };
          }
        }
      ],
      [
        "mock-google",
        {
          name: "mock-google",
          capabilities: ["audit", "implement", "review"],
          async run(input) {
            if (input.role === "audit") {
              return {
                stdout: JSON.stringify({
                  status: "ready",
                  plan_path: repo.planRelPath,
                  scope_files: ["src/phase1.ts", "src/phase2.ts", "src/broken-local.ts"],
                  open_questions: [],
                  tier: "complex",
                  local_eligible: false
                }),
                stderr: "",
                exitCode: 0,
                durationMs: 5,
                model: input.model,
                family: "google"
              };
            }
            if (input.role === "implement") {
              const brokenExists = await fs
                .stat(path.join(input.cwd, "src/broken-local.ts"))
                .then(() => true)
                .catch(() => false);
              implementCalls.push({
                phase: "p2",
                pool: "agy-gemini",
                model: input.model,
                sawBrokenFile: brokenExists
              });
              const abs = path.join(input.cwd, "src/phase2.ts");
              await fs.mkdir(path.dirname(abs), { recursive: true });
              await fs.writeFile(abs, 'export const p2 = "ok";\n', "utf8");
              return {
                stdout: "done",
                stderr: "",
                exitCode: 0,
                durationMs: 5,
                model: input.model,
                family: "google"
              };
            }
            phaseReviewCalls.push({ model: input.model });
            return {
              stdout: JSON.stringify({ verdict: "APPROVED", summary: "gemini-low approved" }),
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
        "mock-anthropic",
        {
          name: "mock-anthropic",
          capabilities: ["audit", "implement", "review"],
          async run(input) {
            if (input.prompt.toLowerCase().includes("premerge")) {
              return {
                stdout: JSON.stringify({
                  regression: { status: "pass", evidence: "ok" },
                  side_effects: { status: "pass", evidence: "ok" },
                  think_ahead: { status: "pass", evidence: "ok" },
                  compatibility: { status: "pass", evidence: "ok" },
                  floor_guard: { status: "pass", exit_code: 0 }
                }),
                stderr: "",
                exitCode: 0,
                durationMs: 5,
                model: input.model,
                family: "anthropic"
              };
            }
            phaseReviewCalls.push({ model: input.model });
            return {
              stdout: JSON.stringify({ verdict: "APPROVED", summary: "claude approved" }),
              stderr: "",
              exitCode: 0,
              durationMs: 5,
              model: input.model,
              family: "anthropic"
            };
          }
        }
      ]
    ]);

    const api = createInMemoryRunnerApi({
      projectSlug: "cost-proj",
      planPath: repo.planRelPath
    });
    const baseCfg = repo.makeRunnerConfig("cost-proj", {
      has_remote: false,
      base_ref: "main"
    });
    // Fail phase_verify_cmds whenever broken-local.ts is present
    baseCfg.projects["cost-proj"]!.phase_verify_cmds = ["test ! -f src/broken-local.ts"];

    const harness = new HarnessRunner({
      apiClient: api.client,
      config: makeCostSaverConfig(baseCfg),
      adapters
    });

    const outcome = await harness.runOnce();
    expect(outcome.status).toBe("READY_FOR_STAGING");

    // Phase 1 succeeded on free local-qwen!
    expect(implementCalls[0]).toEqual({
      phase: "p1",
      pool: "local-qwen",
      model: "llama.cpp/coder",
      sawBrokenFile: false
    });
    // Phase 2 tried local-qwen first, failed phase_verify_cmds, reverted broken-local.ts, and fell back to standard gemini-4-carbon-medium (NOT expensive high!)
    expect(implementCalls[1]?.pool).toBe("local-qwen");
    expect(implementCalls[2]).toEqual({
      phase: "p2",
      pool: "agy-gemini",
      model: "gemini-4-carbon-medium",
      sawBrokenFile: false
    });
  });
});
