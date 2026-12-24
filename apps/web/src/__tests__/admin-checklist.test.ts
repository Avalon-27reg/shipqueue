import { describe, expect, it } from "vitest";
import type { PremergeVerdict } from "@shipqueue/contracts";
import {
  buildChecklistRevisionComment,
  collectOwnerActionItems,
  deriveChecklistSteps,
  resolveAdminStageUrl,
  selectDefaultPackageForOwner
} from "../app/admin/admin-format";
import type { AdminProjectOverviewDto } from "../lib/admin-service";

function makeVerdict(overrides: Partial<PremergeVerdict> = {}): PremergeVerdict {
  return {
    regression: { status: "pass", evidence: "All tests passed" },
    side_effects: { status: "pass", evidence: "No broken consumers" },
    think_ahead: { status: "pass", evidence: "Edge cases verified" },
    compatibility: { status: "pass", evidence: "Backward compatible" },
    floor_guard: { status: "pass", exit_code: 0, notes: [] },
    ...overrides
  };
}

describe("Admin owner-first checklist helpers", () => {
  it("resolves stage URLs safely and blocks non-http protocols", () => {
    expect(resolveAdminStageUrl("https://stage.example.com/", "/reports?page=2")).toBe(
      "https://stage.example.com/reports?page=2"
    );
    expect(resolveAdminStageUrl("https://stage.example.com/base", null)).toBe(
      "https://stage.example.com/base"
    );
    expect(resolveAdminStageUrl("javascript:alert(1)", "/x")).toBeNull();
    expect(resolveAdminStageUrl("https://stage.example.com", "https://evil.example/steal")).toBe(
      "https://stage.example.com"
    );
  });

  it("derives checklist steps from premerge check_steps or falls back to human_summary", () => {
    const withSteps = makeVerdict({
      human_summary: "Короткое резюме.",
      check_steps: [
        {
          title: "Переданные лиды",
          path: "/cold-calls/handed-over",
          instruction: "Открой страницу и переключи 20/50/100.",
          expected: "Показывается счётчик и страницы."
        }
      ]
    });
    expect(deriveChecklistSteps(withSteps, "Пакет 1")).toEqual(withSteps.check_steps);

    const summaryOnly = makeVerdict({
      human_summary: "Добавлена пагинация на экране отчётов.",
      check_path: "/reports"
    });
    const fallbackSteps = deriveChecklistSteps(summaryOnly, "Отчёты");
    expect(fallbackSteps).toHaveLength(1);
    expect(fallbackSteps[0]?.path).toBe("/reports");
    expect(fallbackSteps[0]?.instruction).toContain("Добавлена пагинация");

    expect(deriveChecklistSteps(null, "Пустой")).toEqual([]);
  });

  it("compiles structured Russian revision feedback from checklist issues and general note", () => {
    const comment = buildChecklistRevisionComment(
      [
        {
          title: "Переданные лиды",
          path: "/cold-calls/handed-over",
          state: "ok",
          note: ""
        },
        {
          title: "Поиск лидов",
          path: "/cold-calls/search",
          state: "issue",
          note: "После закрытия карточки сбросило на 1-ю страницу"
        },
        {
          title: "Отчёты",
          path: null,
          state: "issue",
          note: ""
        }
      ],
      "Проверить также узкий экран"
    );

    expect(comment).toContain("Замечания приёмки по чек-листу:");
    expect(comment).toContain("[Поиск лидов] (/cold-calls/search): После закрытия карточки сбросило на 1-ю страницу");
    expect(comment).toContain("[Отчёты]: Требуется доработка (отмечено как проблема на приёмке)");
    expect(comment).not.toContain("Переданные лиды");
    expect(comment).toContain("Общий комментарий: Проверить также узкий экран");

    // Empty when all items are ok/pending and no general note
    expect(
      buildChecklistRevisionComment(
        [{ title: "A", path: null, state: "ok", note: "" }],
        "   "
      )
    ).toBe("");
  });

  it("prioritizes owner action items and selects the waiting package by default", () => {
    const now = new Date().toISOString();
    const projects: AdminProjectOverviewDto[] = [
      {
        id: "p1",
        slug: "proj-done",
        name: "Done App",
        stage_url_template: null,
        active_staging_run_id: null,
        last_event_seq: 1,
        created_at: now,
        open_gates: [],
        packages: [
          {
            id: "pkg-1",
            project_id: "p1",
            key: "done-1",
            title: "Already shipped",
            plan_path: "plans/1.md",
            audit_path: null,
            status: "SHIPPED",
            priority_score: 0,
            destructive_gate: false,
            created_at: now,
            updated_at: now,
            external_gates: [],
            latest_run: null
          }
        ]
      },
      {
        id: "p2",
        slug: "proj-waiting",
        name: "CRM App",
        stage_url_template: "https://stage.example.com",
        active_staging_run_id: "r2",
        last_event_seq: 2,
        created_at: now,
        open_gates: [],
        packages: [
          {
            id: "pkg-2",
            project_id: "p2",
            key: "feat-04",
            title: "Pagination",
            plan_path: "plans/04.md",
            audit_path: null,
            status: "AWAITING_ACCEPTANCE",
            priority_score: 0,
            destructive_gate: false,
            created_at: now,
            updated_at: now,
            external_gates: [],
            latest_run: {
              id: "r2",
              package_id: "pkg-2",
              project_id: "p2",
              status: "AWAITING_ACCEPTANCE",
              attempt_no: 1,
              revision_no: 0,
              runner_id: null,
              lease_expires_at: null,
              base_trunk_sha: "aaaaaaa",
              head_commit_sha: "bbbbbbb",
              stage_verified_sha: "bbbbbbb",
              plan_sha256: null,
              stage_url: "https://stage.example.com",
              rollback_target_sha: null,
              min_compatible_rollback_sha: null,
              has_contract_migration: false,
              premerge_verdict_json: makeVerdict({ human_summary: "Готово к проверке." }),
              created_at: now,
              updated_at: now,
              phases: [],
              artifacts: [],
              checkpoints: []
            }
          }
        ]
      }
    ];

    const items = collectOwnerActionItems(projects);
    expect(items).toHaveLength(1);
    expect(items[0]?.project.id).toBe("p2");
    expect(items[0]?.pkg.id).toBe("pkg-2");

    const def = selectDefaultPackageForOwner(projects);
    expect(def).toEqual({ projectId: "p2", packageId: "pkg-2" });
  });
});
