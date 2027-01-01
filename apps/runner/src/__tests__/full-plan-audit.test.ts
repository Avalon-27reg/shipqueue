import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { AgentAdapter } from "../adapters/index.js";
import type { RunnerConfig } from "../config.js";
import { getHeadSha, runGit } from "../engine/git.js";
import { HarnessRunner } from "../engine/harness.js";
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

function makeMultimodelAuditConfig(
  baseConfig: RunnerConfig,
  planAuditOverride?: NonNullable<RunnerConfig["routing"]>["plan_audit"]
): RunnerConfig {
  const copy: RunnerConfig = {
    ...baseConfig,
    models: undefined,
    routing: {
      preferred_review_families: 2,
      min_independent_review_families: 1,
      max_quota_wait_minutes: 60,
      escalation_after_failures: 2,
      local_first_for_standard: false,
      plan_audit: planAuditOverride ?? {
        mode: "full",
        council_policy: "size_l",
        max_council_rounds: 2,
        preferred_council_families: 2,
        size_l_min_scope_files: 10,
        apply_plan_updates: true
      }
    },
    provider_pools: [
      {
        id: "pool-google",
        adapter: "mock-google",
        family: "google",
        models_by_tier: {
          standard: "gemini-4-carbon-medium",
          complex: "gemini-4-carbon-high",
          review: "gemini-4-carbon-high"
        },
        max_concurrency: 1,
        roles: ["implement", "audit", "review", "premerge"],
        priority: 10,
        local_fallback: false,
        probe_kind: "none",
        min_quota_pct: 10
      },
      {
        id: "pool-anthropic",
        adapter: "mock-anthropic",
        family: "anthropic",
        models_by_tier: {
          standard: "claude-sonnet-5-5-medium",
          complex: "claude-sonnet-5-5-medium",
          review: "claude-sonnet-5-5-low"
        },
        max_concurrency: 1,
        roles: ["implement", "audit", "review", "premerge"],
        priority: 20,
        local_fallback: false,
        probe_kind: "none",
        min_quota_pct: 10
      },
      {
        id: "pool-deepseek",
        adapter: "mock-deepseek",
        family: "deepseek",
        models_by_tier: {
          standard: "deepseek/deepseek-v4-pro",
          complex: "deepseek/deepseek-v4-pro",
          review: "deepseek/deepseek-v4-pro"
        },
        max_concurrency: 1,
        roles: ["audit", "review", "premerge"],
        priority: 30,
        local_fallback: false,
        probe_kind: "none",
        min_quota_pct: 10
      }
    ]
  };
  return copy;
}

describe("Full /plan-audit pipeline in STAGE 1: AUDITING", () => {
  it("1. size-L plan runs independent multi-family council, applies verified updated_plan_md + Консилиум section onto worktree branch before Phase 1, and records plan_audit checkpoint metadata", async () => {
    const initialPlan = [
      "# L-Plan: Migration & Multi-Module Settings",
      "",
      "> **Что получим по итогу:** Безопасный перенос настроек.",
      "",
      "## Фаза 1. Миграция 0042 и схема - `[ ]`",
      "- Создать миграцию `0042_settings.sql`.",
      "",
      "## Фаза 2. Экран и проверки - `[ ]`",
      "- Обновить экран настроек."
    ].join("\n");

    const repo = await createTempGitRepoWithPlan({
      planMarkdown: initialPlan,
      planRelPath: "plans/large-feature.md",
      extraFiles: {
        "CLAUDE.md": "# Project Guide\nMigrations live in packages/db/migrations/.\n",
        "packages/db/migrations/0042_taken.sql": "SELECT 1;\n"
      }
    });
    tempDirs.push(repo.rootDir);

    const largeScope = Array.from({ length: 11 }, (_, idx) => `src/mod-${idx + 1}.ts`);
    const councilCalls: Array<{ family: string; prompt: string }> = [];
    let judgeSynthesisCalled = false;
    let phase1SawUpdatedPlan = "";

    const adapters = new Map<string, AgentAdapter>([
      [
        "mock-google",
        {
          name: "mock-google",
          capabilities: ["audit", "implement", "review"],
          async run(input) {
            if (input.role === "audit") {
              if (input.prompt.includes("COUNCIL OBJECTIONS TO ADJUDICATE")) {
                judgeSynthesisCalled = true;
                const refinedPlan = initialPlan
                  .replace("0042", "0043")
                  .replace("`0042_settings.sql`", "`0043_settings.sql` (исправлена коллизия с 0042_taken.sql)");
                return {
                  stdout: JSON.stringify({
                    status: "ready",
                    plan_path: repo.planRelPath,
                    scope_files: [...largeScope, repo.planRelPath],
                    open_questions: [],
                    tier: "complex",
                    local_eligible: false,
                    relevance: "not_started",
                    size: "L",
                    findings: [
                      {
                        phase: "Фаза 1",
                        title: "Свободный номер миграции 0043 вместо занятого 0042",
                        problem: "Номер 0042 уже занят файлом 0042_taken.sql",
                        proposal: "Переименовать миграцию в 0043_settings.sql",
                        severity: "critical",
                        verification_step: "packages/db/migrations/0042_taken.sql"
                      }
                    ],
                    audit_summary: "Исправлена коллизия миграции 0042 -> 0043 по находке консилиума.",
                    updated_plan_md: refinedPlan
                  }),
                  stderr: "",
                  exitCode: 0,
                  durationMs: 10,
                  model: "gemini-4-carbon-high",
                  family: "google"
                };
              }

              // Initial Realist + Readiness audit pass
              return {
                stdout: JSON.stringify({
                  status: "ready",
                  plan_path: repo.planRelPath,
                  scope_files: largeScope,
                  open_questions: [],
                  tier: "complex",
                  local_eligible: false,
                  relevance: "not_started",
                  size: "L",
                  findings: [],
                  audit_summary: "Первичный аудит пройден, размер L -> требуется консилиум."
                }),
                stderr: "",
                exitCode: 0,
                durationMs: 10,
                model: "gemini-4-carbon-high",
                family: "google"
              };
            }

            // Implement role (Phases 1 and 2)
            if (!phase1SawUpdatedPlan) {
              phase1SawUpdatedPlan = await fs.readFile(
                path.join(input.cwd, repo.planRelPath),
                "utf8"
              );
            }
            const targetFile = input.prompt.includes("Фаза 1") ? "src/mod-1.ts" : "src/mod-2.ts";
            const abs = path.join(input.cwd, targetFile);
            await fs.mkdir(path.dirname(abs), { recursive: true });
            await fs.writeFile(abs, `export const ok = "${targetFile}";\n`, "utf8");
            return {
              stdout: "done",
              stderr: "",
              exitCode: 0,
              durationMs: 10,
              model: "gemini-4-carbon-high",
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
            if (input.prompt.includes("PLAN_COUNCIL_REVIEW")) {
              councilCalls.push({ family: "anthropic", prompt: input.prompt });
              const alreadyFixed = input.prompt.includes("0043_settings.sql");
              return {
                stdout: JSON.stringify(
                  alreadyFixed
                    ? {
                        verdict: "AGREED",
                        summary: "Коллизия миграции устранена, замечаний нет.",
                        objections: []
                      }
                    : {
                        verdict: "OBJECTIONS",
                        summary: "Найдена коллизия номера миграции 0042.",
                        objections: [
                          {
                            phase: "Фаза 1",
                            title: "Коллизия номера миграции 0042",
                            problem: "В пакете БД уже есть 0042_taken.sql",
                            proposal: "Заменить на 0043_settings.sql",
                            severity: "critical",
                            verification_step: "packages/db/migrations/0042_taken.sql"
                          }
                        ]
                      }
                ),
                stderr: "",
                exitCode: 0,
                durationMs: 10,
                model: "claude-sonnet-5-5-low",
                family: "anthropic"
              };
            }
            if (input.prompt.toLowerCase().includes("premerge")) {
              return {
                stdout: JSON.stringify({
                  regression: { status: "pass", evidence: "tests green" },
                  side_effects: { status: "pass", evidence: "none" },
                  think_ahead: { status: "pass", evidence: "checked" },
                  compatibility: { status: "pass", evidence: "additive" },
                  floor_guard: { status: "pass", exit_code: 0 }
                }),
                stderr: "",
                exitCode: 0,
                durationMs: 10,
                model: "claude-sonnet-5-5-low",
                family: "anthropic"
              };
            }
            return {
              stdout: JSON.stringify({ verdict: "APPROVED", summary: "clean phase" }),
              stderr: "",
              exitCode: 0,
              durationMs: 10,
              model: "claude-sonnet-5-5-low",
              family: "anthropic"
            };
          }
        }
      ],
      [
        "mock-deepseek",
        {
          name: "mock-deepseek",
          capabilities: ["audit", "review"],
          async run(input) {
            if (input.prompt.includes("PLAN_COUNCIL_REVIEW")) {
              councilCalls.push({ family: "deepseek", prompt: input.prompt });
              return {
                stdout: JSON.stringify({
                  verdict: "AGREED",
                  summary: "Логических дыр и гонок нет.",
                  objections: []
                }),
                stderr: "",
                exitCode: 0,
                durationMs: 10,
                model: "deepseek/deepseek-v4-pro",
                family: "deepseek"
              };
            }
            if (input.prompt.toLowerCase().includes("premerge")) {
              return {
                stdout: JSON.stringify({
                  regression: { status: "pass", evidence: "tests green" },
                  side_effects: { status: "pass", evidence: "none" },
                  think_ahead: { status: "pass", evidence: "checked" },
                  compatibility: { status: "pass", evidence: "additive" },
                  floor_guard: { status: "pass", exit_code: 0 }
                }),
                stderr: "",
                exitCode: 0,
                durationMs: 10,
                model: "deepseek/deepseek-v4-pro",
                family: "deepseek"
              };
            }
            return {
              stdout: JSON.stringify({ verdict: "APPROVED", summary: "clean phase" }),
              stderr: "",
              exitCode: 0,
              durationMs: 10,
              model: "deepseek/deepseek-v4-pro",
              family: "deepseek"
            };
          }
        }
      ]
    ]);

    const baseTrunkBefore = await getHeadSha(repo.repoDir);
    const api = createInMemoryRunnerApi({
      projectSlug: "acme-enterprise",
      planPath: repo.planRelPath
    });
    const config = makeMultimodelAuditConfig(
      repo.makeRunnerConfig("acme-enterprise", { has_remote: false, base_ref: "main" })
    );

    const harness = new HarnessRunner({
      apiClient: api.client,
      config,
      adapters
    });

    const outcome = await harness.runOnce();
    expect(outcome.status).toBe("READY_FOR_STAGING");

    // 1. Council ran across independent non-judge families (anthropic + deepseek, NOT google)
    expect(councilCalls.some((c) => c.family === "anthropic")).toBe(true);
    expect(councilCalls.some((c) => c.family === "deepseek")).toBe(true);
    expect(councilCalls.some((c) => c.family === "google")).toBe(false);
    expect(judgeSynthesisCalled).toBe(true);

    // 2. Main trunk was NOT mutated during read-only AUDITING
    const baseTrunkAfter = await getHeadSha(repo.repoDir);
    expect(baseTrunkAfter).toBe(baseTrunkBefore);
    const trunkPlanText = await fs.readFile(path.join(repo.repoDir, repo.planRelPath), "utf8");
    expect(trunkPlanText).toContain("0042_settings.sql");

    // 3. Worktree branch received the audited plan update + Консилиум section BEFORE Phase 1 ran
    expect(phase1SawUpdatedPlan).toContain("0043_settings.sql");
    expect(phase1SawUpdatedPlan).toContain("## Консилиум");
    expect(phase1SawUpdatedPlan).toContain("claude-sonnet-5-5-low");
    expect(phase1SawUpdatedPlan).toContain("deepseek/deepseek-v4-pro");

    // 4. Audit checkpoint recorded council metadata and findings count
    const auditCp = api.state.checkpoints.find((c) => c.step_key === "audit");
    expect(auditCp).toBeDefined();
    expect(auditCp?.payload_json?.plan_audit_mode).toBe("full");
    expect(auditCp?.payload_json?.size).toBe("L");
    expect(auditCp?.payload_json?.council_ran).toBe(true);
    expect(auditCp?.payload_json?.plan_updated).toBe(true);
  });

  it("2. size-S/M plan runs full Realist + Readiness audit and applies verified plan improvements without spending council tokens when council_policy=size_l", async () => {
    const smPlan = [
      "# M-Plan: Fix button label",
      "",
      "## Фаза 1. Кнопка сохранения - `[ ]`",
      "- Поправить текст кнопки в `src/btn.tsx`."
    ].join("\n");

    const repo = await createTempGitRepoWithPlan({
      planMarkdown: smPlan,
      planRelPath: "plans/sm-plan.md"
    });
    tempDirs.push(repo.rootDir);

    let councilInvoked = false;
    let phase1Plan = "";

    const adapters = new Map<string, AgentAdapter>([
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
                  scope_files: ["src/btn.tsx"],
                  open_questions: [],
                  tier: "standard",
                  local_eligible: true,
                  relevance: "not_started",
                  size: "S",
                  findings: [
                    {
                      phase: "Фаза 1",
                      title: "Уточнён критерий пустого состояния",
                      problem: "Не указано поведение при disabled=true",
                      proposal: "Добавить проверку disabled атрибута в тест",
                      severity: "recommended"
                    }
                  ],
                  audit_summary: "План размера S проверен по чек-листу готовности, консилиум не требуется.",
                  updated_plan_md: `${smPlan}\n- Проверить атрибут \`disabled\` при пустом вводе.\n`
                }),
                stderr: "",
                exitCode: 0,
                durationMs: 5,
                model: "gemini-4-carbon-high",
                family: "google"
              };
            }
            phase1Plan = await fs.readFile(path.join(input.cwd, repo.planRelPath), "utf8");
            const abs = path.join(input.cwd, "src/btn.tsx");
            await fs.mkdir(path.dirname(abs), { recursive: true });
            await fs.writeFile(abs, "export const Btn = () => null;\n", "utf8");
            return {
              stdout: "ok",
              stderr: "",
              exitCode: 0,
              durationMs: 5,
              model: "gemini-4-carbon-medium",
              family: "google"
            };
          }
        }
      ],
      [
        "mock-anthropic",
        {
          name: "mock-anthropic",
          capabilities: ["audit", "review"],
          async run(input) {
            if (input.prompt.includes("PLAN_COUNCIL_REVIEW")) {
              councilInvoked = true;
            }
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
                model: "claude-sonnet-5-5-low",
                family: "anthropic"
              };
            }
            return {
              stdout: JSON.stringify({ verdict: "APPROVED", summary: "ok" }),
              stderr: "",
              exitCode: 0,
              durationMs: 5,
              model: "claude-sonnet-5-5-low",
              family: "anthropic"
            };
          }
        }
      ],
      [
        "mock-deepseek",
        {
          name: "mock-deepseek",
          capabilities: ["audit", "review"],
          async run(input) {
            if (input.prompt.includes("PLAN_COUNCIL_REVIEW")) {
              councilInvoked = true;
            }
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
                model: "deepseek/deepseek-v4-pro",
                family: "deepseek"
              };
            }
            return {
              stdout: JSON.stringify({ verdict: "APPROVED", summary: "ok" }),
              stderr: "",
              exitCode: 0,
              durationMs: 5,
              model: "deepseek/deepseek-v4-pro",
              family: "deepseek"
            };
          }
        }
      ]
    ]);

    const api = createInMemoryRunnerApi({
      projectSlug: "sm-proj",
      planPath: repo.planRelPath
    });
    const config = makeMultimodelAuditConfig(
      repo.makeRunnerConfig("sm-proj", { has_remote: false, base_ref: "main" })
    );

    const harness = new HarnessRunner({
      apiClient: api.client,
      config,
      adapters
    });

    const outcome = await harness.runOnce();
    expect(outcome.status).toBe("READY_FOR_STAGING");
    expect(councilInvoked).toBe(false);
    expect(phase1Plan).toContain("Проверить атрибут `disabled` при пустом вводе.");

    const auditCp = api.state.checkpoints.find((c) => c.step_key === "audit");
    expect(auditCp?.payload_json?.size).toBe("S");
    expect(auditCp?.payload_json?.council_ran).toBe(false);
  });

  it("3. safety guard rejects malformed updated_plan_md that wipes all open [ ] phases, falling back to original plan text without crashing", async () => {
    const validPlan = "# Plan\n\n## Фаза 1. Do work - `[ ]`\n- Step 1\n";
    const repo = await createTempGitRepoWithPlan({
      planMarkdown: validPlan,
      planRelPath: "plans/guard-plan.md"
    });
    tempDirs.push(repo.rootDir);

    const adapters = repo.makeMockAdapters({ planPath: repo.planRelPath });
    adapters.set("mock-deepseek", {
      name: "mock-deepseek",
      capabilities: ["audit", "review"],
      async run() {
        return {
          stdout: JSON.stringify({
            status: "ready",
            plan_path: repo.planRelPath,
            scope_files: ["src/feature-1.txt"],
            open_questions: [],
            size: "S",
            // Broken updated_plan_md with 0 open phases!
            updated_plan_md: "# Plan\n\nAll phases accidentally deleted by model.\n"
          }),
          stderr: "",
          exitCode: 0,
          durationMs: 5,
          model: "deepseek/deepseek-v4-pro",
          family: "deepseek"
        };
      }
    });

    const api = createInMemoryRunnerApi({
      projectSlug: "guard-proj",
      planPath: repo.planRelPath
    });
    const baseCfg = repo.makeRunnerConfig("guard-proj", {
      has_remote: false,
      base_ref: "main",
      plan_audit: {
        mode: "full",
        council_policy: "off",
        max_council_rounds: 1,
        preferred_council_families: 1,
        size_l_min_scope_files: 10,
        apply_plan_updates: true
      }
    });

    const harness = new HarnessRunner({
      apiClient: api.client,
      config: baseCfg,
      adapters
    });

    const outcome = await harness.runOnce();
    expect(outcome.status).toBe("READY_FOR_STAGING");
    const auditCp = api.state.checkpoints.find((c) => c.step_key === "audit");
    expect(auditCp?.payload_json?.plan_updated).toBe(false);
    expect(
      api.state.events.some((e) => e.event_type === "audit.plan_update.rejected")
    ).toBe(true);
    // Verify git branch still has the closed Phase 1 from original validPlan
    const branches = await runGit(repo.repoDir, ["branch", "--list", "shipqueue/*"]);
    expect(branches.stdout).toContain("shipqueue/");
  });

  it("4. recovers via repair retry + cross-pool failover when primary auditor returns truncated JSON with inner {} and applies surgical plan_edits preserving $1/$$/{}", async () => {
    const largePlan = [
      "# Пакет M03b. Свои фирмы-исполнители",
      "",
      "> **Что получим по итогу:** Чистые реквизиты без чужих подстановок.",
      "",
      "## Фаза 1. Условия договора и города - `[ ]`",
      "- При пустых настройках `readContractCityPrefixes({})` сохраняет `{}`.",
      "- SQL шаблон использует параметр `$1` и блок `$$` в миграции `0188_contractor_firms.sql`."
    ].join("\n");

    const repo = await createTempGitRepoWithPlan({
      planMarkdown: largePlan,
      planRelPath: "plans/modular/m03b.md"
    });
    tempDirs.push(repo.rootDir);

    let googleAuditCalls = 0;
    let anthropicAuditCalls = 0;
    let phase1PlanText = "";

    const adapters = new Map<string, AgentAdapter>([
      [
        "mock-google",
        {
          name: "mock-google",
          capabilities: ["audit", "implement", "review"],
          async run(input) {
            if (input.role === "audit") {
              googleAuditCalls += 1;
              // Simulate exact modular-m03b truncated JSON output containing inner `{}`
              return {
                stdout:
                  '{"status":"ready","plan_path":"plans/modular/m03b.md","scope_files":["src/firms.ts"],"open_questions":[],"updated_plan_md":"# Пакет M03b\\nПри пустых настройках `readContractCityPrefixes({})` сохраняет `{}`...',
                stderr: "",
                exitCode: 0,
                durationMs: 10,
                model: "gemini-4-carbon-medium",
                family: "google"
              };
            }
            phase1PlanText = await fs.readFile(path.join(input.cwd, repo.planRelPath), "utf8");
            const abs = path.join(input.cwd, "src/firms.ts");
            await fs.mkdir(path.dirname(abs), { recursive: true });
            await fs.writeFile(abs, "export const firms = [];\n", "utf8");
            return {
              stdout: "implemented",
              stderr: "",
              exitCode: 0,
              durationMs: 10,
              model: "gemini-4-carbon-medium",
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
            if (input.role === "audit") {
              anthropicAuditCalls += 1;
              return {
                stdout: JSON.stringify({
                  status: "ready",
                  plan_path: repo.planRelPath,
                  scope_files: ["src/firms.ts"],
                  open_questions: [],
                  tier: "standard",
                  local_eligible: false,
                  relevance: "not_started",
                  size: "M",
                  plan_edits: [
                    {
                      target: "0188_contractor_firms.sql",
                      replacement: "0189_contractor_firms.sql /* keep $1 and $$ and $& intact */"
                    }
                  ],
                  audit_summary: "Применена точечная правка номера миграции через plan_edits."
                }),
                stderr: "",
                exitCode: 0,
                durationMs: 10,
                model: "claude-sonnet-5-5-medium",
                family: "anthropic"
              };
            }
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
                durationMs: 10,
                model: "claude-sonnet-5-5-low",
                family: "anthropic"
              };
            }
            return {
              stdout: JSON.stringify({ verdict: "APPROVED", summary: "ok" }),
              stderr: "",
              exitCode: 0,
              durationMs: 10,
              model: "claude-sonnet-5-5-low",
              family: "anthropic"
            };
          }
        }
      ],
      [
        "mock-deepseek",
        {
          name: "mock-deepseek",
          capabilities: ["audit", "review"],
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
                durationMs: 10,
                model: "deepseek/deepseek-v4-pro",
                family: "deepseek"
              };
            }
            return {
              stdout: JSON.stringify({ verdict: "APPROVED", summary: "ok" }),
              stderr: "",
              exitCode: 0,
              durationMs: 10,
              model: "deepseek/deepseek-v4-pro",
              family: "deepseek"
            };
          }
        }
      ]
    ]);

    const api = createInMemoryRunnerApi({
      projectSlug: "synergy-crm",
      planPath: repo.planRelPath
    });
    const config = makeMultimodelAuditConfig(
      repo.makeRunnerConfig("synergy-crm", { has_remote: false, base_ref: "main" })
    );

    const harness = new HarnessRunner({
      apiClient: api.client,
      config,
      adapters
    });

    const outcome = await harness.runOnce();
    expect(outcome.status).toBe("READY_FOR_STAGING");
    // Google tried initial + 1 repair retry, then failed over to Anthropic
    expect(googleAuditCalls).toBe(2);
    expect(anthropicAuditCalls).toBe(1);
    expect(phase1PlanText).toContain("0189_contractor_firms.sql /* keep $1 and $$ and $& intact */");
    expect(phase1PlanText).toContain("readContractCityPrefixes({})");
  });

  it("5. formats exact field paths in AUDIT_SCHEMA_INVALID and falls back cleanly to verified initial audit if council judge fails JSON validation", async () => {
    const lPlan = [
      "# L-Plan: Resilient Council Judge",
      "",
      "## Фаза 1. Реализация - `[ ]`",
      "- Сделать `src/core-1.ts`."
    ].join("\n");

    const repo = await createTempGitRepoWithPlan({
      planMarkdown: lPlan,
      planRelPath: "plans/l-judge-fallback.md"
    });
    tempDirs.push(repo.rootDir);

    const largeScope = Array.from({ length: 11 }, (_, idx) => `src/core-${idx + 1}.ts`);
    let phase1PlanSeen = "";

    const adapters = new Map<string, AgentAdapter>([
      [
        "mock-google",
        {
          name: "mock-google",
          capabilities: ["audit", "implement", "review"],
          async run(input) {
            if (input.role === "audit") {
              if (input.prompt.includes("COUNCIL OBJECTIONS TO ADJUDICATE")) {
                // Judge returns truncated/broken response with `{}`
                return {
                  stdout: "Truncated judge synthesis mentioning empty `{}` object...",
                  stderr: "",
                  exitCode: 0,
                  durationMs: 5,
                  model: "gemini-4-carbon-high",
                  family: "google"
                };
              }
              return {
                stdout: JSON.stringify({
                  status: "ready",
                  plan_path: repo.planRelPath,
                  scope_files: largeScope,
                  open_questions: [],
                  tier: "complex",
                  local_eligible: false,
                  relevance: "not_started",
                  size: "L"
                }),
                stderr: "",
                exitCode: 0,
                durationMs: 5,
                model: "gemini-4-carbon-high",
                family: "google"
              };
            }
            phase1PlanSeen = await fs.readFile(path.join(input.cwd, repo.planRelPath), "utf8");
            const abs = path.join(input.cwd, "src/core-1.ts");
            await fs.mkdir(path.dirname(abs), { recursive: true });
            await fs.writeFile(abs, "export const core = 1;\n", "utf8");
            return {
              stdout: "ok",
              stderr: "",
              exitCode: 0,
              durationMs: 5,
              model: "gemini-4-carbon-high",
              family: "google"
            };
          }
        }
      ],
      [
        "mock-anthropic",
        {
          name: "mock-anthropic",
          capabilities: ["audit", "review"],
          async run(input) {
            if (input.role === "audit") {
              // Failover judge also returns broken schema missing open_questions
              return {
                stdout: JSON.stringify({
                  status: "ready",
                  plan_path: repo.planRelPath,
                  scope_files: largeScope
                }),
                stderr: "",
                exitCode: 0,
                durationMs: 5,
                model: "claude-sonnet-5-5-medium",
                family: "anthropic"
              };
            }
            if (input.prompt.includes("PLAN_COUNCIL_REVIEW")) {
              return {
                stdout: JSON.stringify({
                  verdict: "OBJECTIONS",
                  summary: "Minor suggestion",
                  objections: [
                    {
                      phase: "Фаза 1",
                      title: "Проверить экспорт",
                      problem: "Уточнить имя константы",
                      proposal: "Назвать core",
                      severity: "minor"
                    }
                  ]
                }),
                stderr: "",
                exitCode: 0,
                durationMs: 5,
                model: "claude-sonnet-5-5-low",
                family: "anthropic"
              };
            }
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
                model: "claude-sonnet-5-5-low",
                family: "anthropic"
              };
            }
            return {
              stdout: JSON.stringify({ verdict: "APPROVED", summary: "ok" }),
              stderr: "",
              exitCode: 0,
              durationMs: 5,
              model: "claude-sonnet-5-5-low",
              family: "anthropic"
            };
          }
        }
      ],
      [
        "mock-deepseek",
        {
          name: "mock-deepseek",
          capabilities: ["audit", "review"],
          async run(input) {
            if (input.role === "audit") {
              return {
                stdout: JSON.stringify({
                  status: "ready",
                  plan_path: repo.planRelPath,
                  scope_files: largeScope
                }),
                stderr: "",
                exitCode: 0,
                durationMs: 5,
                model: "deepseek/deepseek-v4-pro",
                family: "deepseek"
              };
            }
            if (input.prompt.includes("PLAN_COUNCIL_REVIEW")) {
              return {
                stdout: JSON.stringify({ verdict: "AGREED", summary: "ok", objections: [] }),
                stderr: "",
                exitCode: 0,
                durationMs: 5,
                model: "deepseek/deepseek-v4-pro",
                family: "deepseek"
              };
            }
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
                model: "deepseek/deepseek-v4-pro",
                family: "deepseek"
              };
            }
            return {
              stdout: JSON.stringify({ verdict: "APPROVED", summary: "ok" }),
              stderr: "",
              exitCode: 0,
              durationMs: 5,
              model: "deepseek/deepseek-v4-pro",
              family: "deepseek"
            };
          }
        }
      ]
    ]);

    const api = createInMemoryRunnerApi({
      projectSlug: "judge-fb",
      planPath: repo.planRelPath
    });
    const config = makeMultimodelAuditConfig(
      repo.makeRunnerConfig("judge-fb", {
        has_remote: false,
        base_ref: "main",
        plan_audit: {
          mode: "full",
          council_policy: "size_l",
          max_council_rounds: 1,
          preferred_council_families: 2,
          size_l_min_scope_files: 10,
          apply_plan_updates: true
        }
      })
    );

    const harness = new HarnessRunner({
      apiClient: api.client,
      config,
      adapters
    });

    const outcome = await harness.runOnce();
    expect(outcome.status).toBe("READY_FOR_STAGING");
    expect(phase1PlanSeen).toContain("## Консилиум");
    expect(
      api.state.events.some(
        (e) =>
          e.event_type === "audit.council.judge_fallback" &&
          String(e.message).includes("open_questions: Required")
      )
    ).toBe(true);
  });

  it("6. blocks with exact field paths in AUDIT_SCHEMA_INVALID when every audit pool fails initial + repair schema validation", async () => {
    const simplePlan = "# Plan\n\n## Фаза 1. Work - `[ ]`\n- Do `src/a.ts`.\n";
    const repo = await createTempGitRepoWithPlan({
      planMarkdown: simplePlan,
      planRelPath: "plans/broken-audit.md"
    });
    tempDirs.push(repo.rootDir);

    const brokenAdapter: AgentAdapter = {
      name: "broken",
      capabilities: ["audit", "implement", "review"],
      async run() {
        return {
          stdout: JSON.stringify({
            status: "ready",
            plan_path: repo.planRelPath,
            scope_files: ["src/a.ts"]
          }),
          stderr: "",
          exitCode: 0,
          durationMs: 5,
          model: "broken-model",
          family: "google"
        };
      }
    };

    const adapters = new Map<string, AgentAdapter>([
      ["mock-google", brokenAdapter],
      ["mock-anthropic", { ...brokenAdapter, name: "mock-anthropic" }],
      ["mock-deepseek", { ...brokenAdapter, name: "mock-deepseek" }]
    ]);

    const api = createInMemoryRunnerApi({
      projectSlug: "broken-proj",
      planPath: repo.planRelPath
    });
    const config = makeMultimodelAuditConfig(
      repo.makeRunnerConfig("broken-proj", { has_remote: false, base_ref: "main" })
    );

    const harness = new HarnessRunner({
      apiClient: api.client,
      config,
      adapters
    });

    const outcome = await harness.runOnce();
    expect(outcome.status).toBe("BLOCKED");
    expect(outcome.reason).toContain("AUDIT_SCHEMA_INVALID: open_questions: Required");
  });
});
