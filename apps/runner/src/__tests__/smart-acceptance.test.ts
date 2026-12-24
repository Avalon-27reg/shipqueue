import { describe, expect, it, vi } from "vitest";
import {
  isPremergeGreen,
  premergeVerdictSchema,
  type PremergeVerdict
} from "@shipqueue/contracts";
import { projectConfigSchema, runnerConfigSchema } from "../config.js";
import { mergePremergeVerdicts } from "../engine/model-router.js";
import {
  buildAcceptanceBrief,
  evaluateAutoShipEligibility,
  resolveStageCheckUrl
} from "../deploy/stage-adapter.js";
import { buildAttentionCard, decodeCallbackData } from "../telegram/cards.js";

function makeGreenVerdict(overrides: Partial<PremergeVerdict> = {}): PremergeVerdict {
  return {
    regression: { status: "pass", evidence: "All 233 unit tests passed without regressions" },
    side_effects: { status: "pass", evidence: "No external contract or API changes" },
    think_ahead: { status: "pass", evidence: "Edge cases and invalid input handled fail-closed" },
    compatibility: { status: "pass", evidence: "Pure additive module, no migrations" },
    floor_guard: { status: "pass", exit_code: 0, notes: [] },
    ...overrides
  };
}

describe("Smart acceptance & human-friendly Telegram cards", () => {
  it("accepts optional human_summary, user_visible_changes, and check_path in premergeVerdictSchema", () => {
    const parsed = premergeVerdictSchema.parse(
      makeGreenVerdict({
        human_summary: "Добавлена пагинация списка звонков. Открой раздел Отчёты и проверь переключение страниц.",
        user_visible_changes: true,
        check_path: "/cold-calls/reports",
        check_steps: [
          {
            title: "Переданные лиды",
            path: "/cold-calls/handed-over",
            instruction: "Переключи размер 20/50/100 и перейди на 2-ю страницу.",
            expected: "Отображается счётчик Показано X из Y, фильтр сбрасывает на 1-ю."
          }
        ]
      })
    );
    expect(isPremergeGreen(parsed)).toBe(true);
    expect(parsed.human_summary).toContain("пагинация");
    expect(parsed.user_visible_changes).toBe(true);
    expect(parsed.check_path).toBe("/cold-calls/reports");
    expect(parsed.check_steps).toHaveLength(1);
    expect(parsed.check_steps?.[0]?.path).toBe("/cold-calls/handed-over");

    // Rejects invalid check_path and unsafe check_steps.path
    const badPath = premergeVerdictSchema.safeParse(
      makeGreenVerdict({ check_path: "https://evil.example/phish" as string })
    );
    expect(badPath.success).toBe(false);
    const badStepPath = premergeVerdictSchema.safeParse(
      makeGreenVerdict({
        check_steps: [
          {
            title: "Плохой путь",
            path: "javascript:alert(1)",
            instruction: "test",
            expected: "test"
          }
        ]
      })
    );
    expect(badStepPath.success).toBe(false);
  });

  it("merges user_visible_changes conservatively in mergePremergeVerdicts", () => {
    const fg = { status: "pass" as const, exit_code: 0, notes: [] };

    const bothFalse = mergePremergeVerdicts(
      [
        {
          model: "m1",
          verdict: makeGreenVerdict({
            human_summary: "Внутренний парсер, UI не меняется.",
            user_visible_changes: false,
            check_path: null
          })
        },
        {
          model: "m2",
          verdict: makeGreenVerdict({
            human_summary: "Только библиотечный код и тесты.",
            user_visible_changes: false,
            check_path: null
          })
        }
      ],
      fg
    );
    expect(bothFalse.user_visible_changes).toBe(false);
    expect(bothFalse.human_summary).toContain("Внутренний парсер");

    // Any reviewer saying true forces true
    const mixedTrue = mergePremergeVerdicts(
      [
        { model: "m1", verdict: makeGreenVerdict({ user_visible_changes: false }) },
        {
          model: "m2",
          verdict: makeGreenVerdict({
            user_visible_changes: true,
            check_path: "/reports"
          })
        }
      ],
      fg
    );
    expect(mixedTrue.user_visible_changes).toBe(true);
    expect(mixedTrue.check_path).toBe("/reports");

    // Missing flag on one reviewer leaves undefined (fail-closed -> manual)
    const mixedMissing = mergePremergeVerdicts(
      [
        { model: "m1", verdict: makeGreenVerdict({ user_visible_changes: false }) },
        { model: "m2", verdict: makeGreenVerdict() }
      ],
      fg
    );
    expect(mixedMissing.user_visible_changes).toBeUndefined();
  });

  it("renders human-first Russian Telegram brief without English wall-of-text or /tmp paths", () => {
    const sha = "69bba6c91c90e774ca6ccc89bfd897077dab081a";
    const brief = buildAcceptanceBrief({
      projectName: "DemoApp",
      packageKey: "pagination-04",
      packageTitle: "Постраничные списки",
      summary: "Постраничные списки",
      stageUrl: "https://stage.example.com/",
      adminPublicUrl: "https://queue.example.com",
      stageVerifiedSha: sha,
      premergeVerdict: makeGreenVerdict({
        human_summary:
          "Добавлена постраничная навигация в отчётах. Открой страницу отчётов и проверь переход на 2-ю страницу.",
        user_visible_changes: true,
        check_path: "/reports"
      }),
      destructiveGate: false,
      hasContractMigration: false,
      screenshots: {
        desktopPath: "/tmp/demo-stage-desktop-abc123.png",
        mobilePath: undefined,
        warnings: []
      }
    });

    expect(brief.text).toContain("Что изменилось и как проверить:");
    expect(brief.text).toContain("Добавлена постраничная навигация");
    expect(brief.text).toContain("https://stage.example.com/reports");
    expect(brief.text).toContain("https://queue.example.com/admin");
    expect(brief.text).toContain("Регрессия OK");
    expect(brief.text).toContain("Планка PASS");
    // Must NOT dump raw English technical evidence wall in Telegram when human_summary exists
    expect(brief.text).not.toContain("All 233 unit tests passed without regressions");
    // Must NEVER leak local server /tmp screenshot paths into Telegram text
    expect(brief.text).not.toContain("/tmp/demo-stage-desktop-abc123.png");
    expect(brief.stageUrl).toBe("https://stage.example.com/reports");
  });

  it("never leaks /tmp screenshot paths even in legacy briefs without human_summary", () => {
    const sha = "69bba6c91c90e774ca6ccc89bfd897077dab081a";
    const brief = buildAcceptanceBrief({
      projectName: "DemoApp",
      packageKey: "legacy-1",
      packageTitle: "Legacy",
      summary: "Legacy summary",
      stageUrl: "https://stage.example.com",
      stageVerifiedSha: sha,
      premergeVerdict: makeGreenVerdict(),
      destructiveGate: false,
      hasContractMigration: false,
      screenshots: {
        desktopPath: "/tmp/secret-internal-path.png",
        warnings: []
      }
    });
    expect(brief.text).not.toContain("/tmp/secret-internal-path.png");
    expect(brief.text).toContain("All 233 unit tests passed without regressions");
  });

  it("resolves stage check URL safely", () => {
    expect(resolveStageCheckUrl("https://stage.example.com/", "/reports?page=2")).toBe(
      "https://stage.example.com/reports?page=2"
    );
    expect(resolveStageCheckUrl("https://stage.example.com/app", null)).toBe(
      "https://stage.example.com/app"
    );
    expect(resolveStageCheckUrl(null, "/reports")).toBeNull();
  });

  it("enforces fail-closed evaluateAutoShipEligibility rules", () => {
    const sha = "69bba6c91c90e774ca6ccc89bfd897077dab081a";
    const projectCfg = projectConfigSchema.parse({
      repo_path: "/tmp/repo",
      acceptance_policy: "auto_ship_safe",
      protected_paths: ["infra/**"]
    });
    const baseInput = {
      projectSlug: "demo-app",
      packageKey: "internal-parser",
      projectConfig: projectCfg,
      premergeVerdict: makeGreenVerdict({
        human_summary: "Чисто внутренний парсер и тесты.",
        user_visible_changes: false
      }),
      headCommitSha: sha,
      stageVerifiedSha: sha,
      destructiveGate: false,
      hasContractMigration: false,
      migrationFiles: [] as string[],
      changedFiles: ["src/release-meta.ts", "tests/release-meta.test.mjs"]
    };

    expect(evaluateAutoShipEligibility(baseInput).eligible).toBe(true);

    // 1. Default policy is manual -> false
    expect(
      evaluateAutoShipEligibility({
        ...baseInput,
        projectConfig: projectConfigSchema.parse({ repo_path: "/tmp/repo" })
      }).eligible
    ).toBe(false);

    // 2. user_visible_changes true or undefined -> false
    expect(
      evaluateAutoShipEligibility({
        ...baseInput,
        premergeVerdict: makeGreenVerdict({ user_visible_changes: true })
      }).eligible
    ).toBe(false);
    expect(
      evaluateAutoShipEligibility({
        ...baseInput,
        premergeVerdict: makeGreenVerdict()
      }).eligible
    ).toBe(false);

    // 3. UI files touched -> false even if reviewer claimed user_visible_changes: false
    expect(
      evaluateAutoShipEligibility({
        ...baseInput,
        changedFiles: ["src/release-meta.ts", "apps/web/components/Banner.tsx"]
      }).eligible
    ).toBe(false);
    expect(
      evaluateAutoShipEligibility({
        ...baseInput,
        changedFiles: ["src/styles.css"]
      }).eligible
    ).toBe(false);

    // 4. Protected paths touched -> false
    expect(
      evaluateAutoShipEligibility({
        ...baseInput,
        changedFiles: ["infra/deploy.sh"]
      }).eligible
    ).toBe(false);

    // 5. SQL / migration files touched -> false
    expect(
      evaluateAutoShipEligibility({
        ...baseInput,
        changedFiles: ["packages/db/migrations/0010_add_col.sql"]
      }).eligible
    ).toBe(false);

    // 6. Destructive gate or contract migration -> false
    expect(evaluateAutoShipEligibility({ ...baseInput, destructiveGate: true }).eligible).toBe(false);
    expect(
      evaluateAutoShipEligibility({ ...baseInput, hasContractMigration: true }).eligible
    ).toBe(false);
    expect(
      evaluateAutoShipEligibility({ ...baseInput, migrationFiles: ["001.sql"] }).eligible
    ).toBe(false);

    // 7. Self-improve package -> NEVER auto-shipped via acceptance_policy
    expect(
      evaluateAutoShipEligibility({
        ...baseInput,
        projectSlug: "shipqueue",
        packageKey: "auto-incident-adapter-parse-123"
      }).eligible
    ).toBe(false);

    // 8. Empty changedFiles or SHA mismatch -> false
    expect(evaluateAutoShipEligibility({ ...baseInput, changedFiles: [] }).eligible).toBe(false);
    expect(
      evaluateAutoShipEligibility({ ...baseInput, stageVerifiedSha: "0000000" }).eligible
    ).toBe(false);
  });

  it("parses acceptance_policy and telegram.admin_public_url in runnerConfigSchema", () => {
    const parsed = runnerConfigSchema.parse({
      api: { base_url: "http://127.0.0.1:3200", runner_name: "r1" },
      runner: { worktree_root: "/tmp/wt", agent_home: "/tmp/ah" },
      telegram: {
        allowed_chat_ids: [123],
        admin_public_url: "https://queue.example.com"
      },
      models: {
        executor: { adapter: "agy", model: "gemini-4-neon-high" },
        reviewer: { adapter: "opencode", model: "deepseek/deepseek-v4-pro" }
      },
      projects: {
        demo: {
          repo_path: "/tmp/repo",
          acceptance_policy: "auto_ship_safe"
        }
      }
    });
    expect(parsed.telegram?.admin_public_url).toBe("https://queue.example.com");
    expect(parsed.projects.demo?.acceptance_policy).toBe("auto_ship_safe");
    expect(parsed.projects.demo?.ui_path_patterns.length).toBeGreaterThan(0);
  });

  it("renders plain Russian 'Что случилось' + 'Что от тебя нужно' in buildAttentionCard for all statuses", () => {
    const nowIso = new Date().toISOString();
    const baseBundle = {
      project: {
        id: "11111111-1111-4111-8111-111111111111",
        slug: "demo-crm",
        name: "Demo CRM",
        stage_url_template: "https://stage.example.com",
        active_staging_run_id: null,
        last_event_seq: 1,
        created_at: nowIso
      },
      package: {
        id: "22222222-2222-4222-8222-222222222222",
        project_id: "11111111-1111-4111-8111-111111111111",
        key: "pkg-04",
        title: "Постраничные списки",
        plan_path: "plans/04.md",
        audit_path: null,
        status: "PAUSED_RECOVERY" as const,
        priority_score: 0,
        destructive_gate: false,
        created_at: nowIso,
        updated_at: nowIso
      },
      run: {
        id: "33333333-3333-4333-8333-333333333333",
        package_id: "22222222-2222-4222-8222-222222222222",
        project_id: "11111111-1111-4111-8111-111111111111",
        status: "PAUSED_RECOVERY" as const,
        attempt_no: 1,
        revision_no: 0,
        runner_id: null,
        lease_expires_at: null,
        base_trunk_sha: "aaaaaaa1111111",
        head_commit_sha: "bbbbbbb2222222",
        stage_verified_sha: null,
        plan_sha256: null,
        stage_url: null,
        rollback_target_sha: null,
        min_compatible_rollback_sha: null,
        has_contract_migration: false,
        premerge_verdict_json: null,
        created_at: nowIso,
        updated_at: nowIso
      }
    };

    const recoveryCard = buildAttentionCard({
      ...baseBundle,
      reason: "Runner startup reconcile moved interrupted EXECUTING run to PAUSED_RECOVERY",
      adminPublicUrl: "https://queue.example.com"
    });
    expect(recoveryCard.text).toContain("Что случилось:");
    expect(recoveryCard.text).toContain("Что от тебя нужно:");
    expect(recoveryCard.text).toContain("перезапуск");
    expect(recoveryCard.text).toContain("Возобновить с места остановки");
    expect(recoveryCard.text).toContain("https://queue.example.com/admin");
    const recBtns = recoveryCard.replyMarkup.inline_keyboard.flat();
    expect(recBtns.some((b) => b.text === "Возобновить с места остановки")).toBe(true);
    expect(recBtns.map((b) => decodeCallbackData(b.callback_data)?.op)).toContain("rm");

    const budgetCard = buildAttentionCard({
      ...baseBundle,
      run: { ...baseBundle.run, status: "PAUSED_BUDGET" },
      reason: "BUDGET_EXCEEDED: max_tokens"
    });
    expect(budgetCard.text).toContain("лимит");
    expect(budgetCard.text).toContain("Что от тебя нужно:");

    const conflictCard = buildAttentionCard({
      ...baseBundle,
      run: { ...baseBundle.run, status: "CONFLICT_BLOCKED" },
      reason: "REBASE_CONFLICT"
    });
    expect(conflictCard.text).toContain("конфликт");
    expect(conflictCard.text).toContain("Что от тебя нужно:");

    const protectedCard = buildAttentionCard({
      ...baseBundle,
      run: { ...baseBundle.run, status: "BLOCKED" },
      reason: "PROTECTED_PATHS_MODIFIED: infra/deploy.sh",
      protectedPaths: ["infra/deploy.sh"]
    });
    expect(protectedCard.text).toContain("защищённые файлы");
    expect(protectedCard.text).toContain("infra/deploy.sh");
    expect(
      protectedCard.replyMarkup.inline_keyboard
        .flat()
        .map((b) => decodeCallbackData(b.callback_data)?.op)
    ).toContain("ap");
  });
});

