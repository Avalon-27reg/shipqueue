import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { PremergeVerdict } from "@shipqueue/contracts";
import type { AgentAdapter } from "../adapters/index.js";
import { executeShipFlow, ShellProdAdapter } from "../deploy/prod-adapter.js";
import { BuildSemaphore } from "../engine/build-semaphore.js";
import { commitAll, getHeadSha, isAncestor, runGit } from "../engine/git.js";
import { HarnessRunner } from "../engine/harness.js";
import {
  createInMemoryRunnerApi,
  createTempGitRepoWithPlan
} from "./test-helpers.js";

const GREEN_VERDICT: PremergeVerdict = {
  regression: { status: "pass", evidence: "all tests green" },
  side_effects: { status: "pass", evidence: "contracts intact" },
  think_ahead: { status: "pass", evidence: "edge cases covered" },
  compatibility: { status: "pass", evidence: "expand-only migration" },
  floor_guard: { status: "pass", exit_code: 0 }
};

describe("Phase 2: Automatic AI merge conflict resolution, migration collision renumbering, and fail-closed guards", () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) {
        await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
      }
    }
  });

  it("1. (Example #1) trunk touching scoped file on non-overlapping lines after AUDITING auto-rebases cleanly without CONFLICT_BLOCKED or AI conflict call", async () => {
    const repo = await createTempGitRepoWithPlan({
      planMarkdown: "# Plan\n\n## Фаза 1. Add module gate - `[ ]`\n",
      extraFiles: {
        "src/scoped.ts": [
          "export function header() {",
          "  return 'v1';",
          "}",
          "",
          "export function footer() {",
          "  return 'old-footer';",
          "}",
          ""
        ].join("\n")
      }
    });
    tempDirs.push(repo.rootDir);

    const api = createInMemoryRunnerApi({
      projectSlug: "acme-app",
      planPath: repo.planRelPath,
      enforceStateMachine: true
    });

    let implementCalls = 0;
    const adapters = repo.makeMockAdapters({
      planPath: repo.planRelPath,
      onImplement: async (worktreeDir) => {
        implementCalls += 1;
        const cur = await fs.readFile(path.join(worktreeDir, "src/scoped.ts"), "utf8");
        await fs.writeFile(
          path.join(worktreeDir, "src/scoped.ts"),
          cur.replace("'old-footer'", "'gated-footer'"),
          "utf8"
        );
      }
    });

    // During AUDITING, trunk modifies top of src/scoped.ts
    adapters.set("mock-deepseek", {
      name: "mock-deepseek",
      capabilities: ["audit", "review"],
      async run() {
        const cur = await fs.readFile(path.join(repo.repoDir, "src/scoped.ts"), "utf8");
        await fs.writeFile(
          path.join(repo.repoDir, "src/scoped.ts"),
          cur.replace("'v1'", "'v2-from-main'"),
          "utf8"
        );
        await runGit(repo.repoDir, ["add", "src/scoped.ts"]);
        await runGit(repo.repoDir, ["commit", "-m", "fix: trunk updates header during audit"]);
        return {
          stdout: JSON.stringify({
            status: "ready",
            plan_path: repo.planRelPath,
            scope_files: ["src/scoped.ts"],
            open_questions: []
          }),
          stderr: "",
          exitCode: 0,
          durationMs: 5,
          model: "deepseek/deepseek-v4-pro",
          family: "deepseek"
        };
      }
    });

    const harness = new HarnessRunner({
      apiClient: api.client,
      config: repo.makeRunnerConfig("acme-app"),
      adapters
    });

    const outcome = await harness.runOnce();
    expect(outcome.status).toBe("READY_FOR_STAGING");
    expect(implementCalls).toBe(1);
    expect(api.state.transitions).not.toContain("CONFLICT_BLOCKED");

    const branchShow = await runGit(repo.repoDir, [
      "show",
      `${outcome.headCommitSha}:src/scoped.ts`
    ]);
    expect(branchShow.stdout).toContain("'v2-from-main'");
    expect(branchShow.stdout).toContain("'gated-footer'");
  });

  it("2. (Example #3 - modular-m01 scenario) auto-resolves multi-file TS/JSON conflicts, renumbers colliding 0188 SQL migration to 0189, regenerates shared_merge_files, and tracks Zarubin executor_families", async () => {
    const initialJournal = JSON.stringify(
      {
        version: "7",
        entries: [{ idx: 180, version: "7", when: 1798110500000, tag: "0187_init", breakpoints: true }]
      },
      null,
      2
    );
    const repo = await createTempGitRepoWithPlan({
      planMarkdown: [
        "# Plan M01",
        "",
        "## Фаза 1. Каталог модулей и миграция - `[ ]`",
        "## Фаза 2. Серверный гейт и тесты - `[ ]`",
        ""
      ].join("\n"),
      extraFiles: {
        "src/route.ts": "import { isUuid } from './contracts';\nexport const handler = () => isUuid;\n",
        "package.json": JSON.stringify({ name: "crm", scripts: { test: "node -e \"process.exit(0)\"" } }, null, 2) + "\n",
        "src/release-list.ts": "export const RELEASES = [\n  { version: 96, title: 'base' }\n];\n",
        "packages/db/migrations/0187_init.sql": "CREATE TABLE orgs (id text PRIMARY KEY);\n",
        "packages/db/migrations/meta/_journal.json": initialJournal + "\n"
      }
    });
    tempDirs.push(repo.rootDir);

    const api = createInMemoryRunnerApi({
      projectSlug: "synergy-like",
      planPath: repo.planRelPath,
      enforceStateMachine: true
    });

    let conflictPromptSeen = "";
    let trunkMoved = false;

    const verifyScript = [
      "node -e '",
      "const fs = require(\"fs\");",
      "const route = fs.readFileSync(\"src/route.ts\", \"utf8\");",
      "if (route.includes(\"<<<<<<<\")) process.exit(1);",
      "const j = JSON.parse(fs.readFileSync(\"packages/db/migrations/meta/_journal.json\", \"utf8\"));",
      "const idxs = j.entries.map(e => e.idx);",
      "if (new Set(idxs).size !== idxs.length) { console.error(\"duplicate idx\"); process.exit(1); }",
      "const prefixes = j.entries.map(e => e.tag.split(\"_\")[0]);",
      "if (new Set(prefixes).size !== prefixes.length) { console.error(\"duplicate migration prefix\"); process.exit(1); }",
      "JSON.parse(fs.readFileSync(\"package.json\", \"utf8\"));",
      "'"
    ].join(" ");

    const regenScript = [
      "node -e '",
      "const fs = require(\"fs\");",
      "const txt = fs.readFileSync(\"src/release-list.ts\", \"utf8\");",
      "if (!txt.includes(\"version: 98\")) {",
      "  fs.writeFileSync(\"src/release-list.ts\", \"export const RELEASES = [\\n  { version: 96, title: \\\"base\\\" },\\n  { version: 97, title: \\\"core\\\" },\\n  { version: 98, title: \\\"m01\\\" }\\n];\\n\");",
      "}",
      "'"
    ].join(" ");

    const adapters = new Map<string, AgentAdapter>([
      [
        "mock-deepseek",
        {
          name: "mock-deepseek",
          capabilities: ["audit", "review"],
          async run() {
            return {
              stdout: JSON.stringify({
                status: "ready",
                plan_path: repo.planRelPath,
                scope_files: [
                  "src/route.ts",
                  "package.json",
                  "packages/db/migrations/0188_module_entitlements.sql",
                  "packages/db/migrations/meta/_journal.json",
                  repo.planRelPath
                ],
                open_questions: []
              }),
              stderr: "",
              exitCode: 0,
              durationMs: 5,
              model: "deepseek/deepseek-v4-pro",
              family: "deepseek"
            };
          }
        }
      ],
      [
        "mock-codex",
        {
          name: "mock-codex",
          capabilities: ["implement"],
          async run(input) {
            if (input.prompt.includes('Implement phase "Фаза 1')) {
              await fs.writeFile(
                path.join(input.cwd, "packages/db/migrations/0188_module_entitlements.sql"),
                "CREATE TABLE organization_module_entitlements (id text PRIMARY KEY);\n",
                "utf8"
              );
              await fs.writeFile(
                path.join(input.cwd, "packages/db/migrations/meta/_journal.json"),
                JSON.stringify(
                  {
                    version: "7",
                    entries: [
                      { idx: 180, version: "7", when: 1798110500000, tag: "0187_init", breakpoints: true },
                      { idx: 181, version: "7", when: 1798161000000, tag: "0188_module_entitlements", breakpoints: true }
                    ]
                  },
                  null,
                  2
                ) + "\n",
                "utf8"
              );
            } else if (input.prompt.includes('Implement phase "Фаза 2')) {
              await fs.writeFile(
                path.join(input.cwd, "src/route.ts"),
                "import { isUuid } from './contracts';\nimport { requireModule } from './module-gate';\nexport const handler = () => [isUuid, requireModule];\n",
                "utf8"
              );
              await fs.writeFile(
                path.join(input.cwd, "package.json"),
                JSON.stringify(
                  { name: "crm", scripts: { test: "node -e \"process.exit(0)\" && node -e \"void 'm01'\"" } },
                  null,
                  2
                ) + "\n",
                "utf8"
              );
              await fs.writeFile(
                path.join(input.cwd, "src/release-list.ts"),
                "export const RELEASES = [\n  { version: 96, title: 'base' },\n  { version: 97, title: 'm01' }\n];\n",
                "utf8"
              );

              if (!trunkMoved) {
                trunkMoved = true;
                // Trunk concurrently lands 0188_kb_backfill.sql + conflicting src/route.ts + package.json + src/release-list.ts
                await fs.writeFile(
                  path.join(repo.repoDir, "src/route.ts"),
                  "import { isUuid, sanitizeErrorForLog } from './contracts';\nexport const handler = () => [isUuid, sanitizeErrorForLog];\n",
                  "utf8"
                );
                await fs.writeFile(
                  path.join(repo.repoDir, "package.json"),
                  JSON.stringify(
                    { name: "crm", scripts: { test: "node -e \"process.exit(0)\" && node -e \"void 'tz'\"" } },
                    null,
                    2
                  ) + "\n",
                  "utf8"
                );
                await fs.writeFile(
                  path.join(repo.repoDir, "src/release-list.ts"),
                  "export const RELEASES = [\n  { version: 96, title: 'base' },\n  { version: 97, title: 'core' }\n];\n",
                  "utf8"
                );
                await fs.writeFile(
                  path.join(repo.repoDir, "packages/db/migrations/0188_kb_backfill.sql"),
                  "INSERT INTO orgs VALUES ('backfill') ON CONFLICT DO NOTHING;\n",
                  "utf8"
                );
                await fs.writeFile(
                  path.join(repo.repoDir, "packages/db/migrations/meta/_journal.json"),
                  JSON.stringify(
                    {
                      version: "7",
                      entries: [
                        { idx: 180, version: "7", when: 1798110500000, tag: "0187_init", breakpoints: true },
                        { idx: 181, version: "7", when: 1798125500000, tag: "0188_kb_backfill", breakpoints: true }
                      ]
                    },
                    null,
                    2
                  ) + "\n",
                  "utf8"
                );
                await commitAll(repo.repoDir, "fix(core): core audit fixes and 0188 backfill");
              }
            } else if (input.prompt.includes("AUTOMATIC MERGE CONFLICT RESOLUTION")) {
              conflictPromptSeen = input.prompt;
              // Resolve src/route.ts preserving both imports
              await fs.writeFile(
                path.join(input.cwd, "src/route.ts"),
                "import { isUuid, sanitizeErrorForLog } from './contracts';\nimport { requireModule } from './module-gate';\nexport const handler = () => [isUuid, sanitizeErrorForLog, requireModule];\n",
                "utf8"
              );
              // Merge package.json scripts
              await fs.writeFile(
                path.join(input.cwd, "package.json"),
                JSON.stringify(
                  {
                    name: "crm",
                    scripts: {
                      test: "node -e \"process.exit(0)\" && node -e \"void 'tz'\" && node -e \"void 'm01'\""
                    }
                  },
                  null,
                  2
                ) + "\n",
                "utf8"
              );
              // Renumber branch migration 0188_module_entitlements.sql -> 0189_module_entitlements.sql, keeping trunk's 0188_kb_backfill.sql intact
              const branchMigSql = await fs.readFile(
                path.join(input.cwd, "packages/db/migrations/0188_module_entitlements.sql"),
                "utf8"
              );
              await fs.rm(path.join(input.cwd, "packages/db/migrations/0188_module_entitlements.sql"));
              await fs.writeFile(
                path.join(input.cwd, "packages/db/migrations/0189_module_entitlements.sql"),
                branchMigSql,
                "utf8"
              );
              await fs.writeFile(
                path.join(input.cwd, "packages/db/migrations/meta/_journal.json"),
                JSON.stringify(
                  {
                    version: "7",
                    entries: [
                      { idx: 180, version: "7", when: 1798110500000, tag: "0187_init", breakpoints: true },
                      { idx: 181, version: "7", when: 1798125500000, tag: "0188_kb_backfill", breakpoints: true },
                      { idx: 182, version: "7", when: 1798161000000, tag: "0189_module_entitlements", breakpoints: true }
                    ]
                  },
                  null,
                  2
                ) + "\n",
                "utf8"
              );
            }
            return {
              stdout: "done",
              stderr: "",
              exitCode: 0,
              durationMs: 10,
              model: "gpt-6.1-sol",
              family: "openai"
            };
          }
        }
      ],
      [
        "mock-claude",
        {
          name: "mock-claude",
          capabilities: ["review"],
          async run(input) {
            const isPremerge = input.prompt.toLowerCase().includes("premerge");
            return {
              stdout: isPremerge
                ? JSON.stringify(GREEN_VERDICT)
                : JSON.stringify({ verdict: "APPROVED", summary: "cleanly merged and verified" }),
              stderr: "",
              exitCode: 0,
              durationMs: 5,
              model: "claude-opus-5-5-high",
              family: "anthropic"
            };
          }
        }
      ]
    ]);

    const cfg = repo.makeRunnerConfig("synergy-like", {
      shared_merge_files: ["src/release-list.ts"],
      shared_merge_regenerate_cmds: [regenScript],
      phase_verify_cmds: [verifyScript],
      verify_cmds: [verifyScript]
    });

    const harness = new HarnessRunner({
      apiClient: api.client,
      config: cfg,
      adapters
    });

    const outcome = await harness.runOnce();
    expect(outcome.status).toBe("READY_FOR_STAGING");
    expect(api.state.transitions).not.toContain("CONFLICT_BLOCKED");
    expect(conflictPromptSeen).toContain("0188_kb_backfill.sql");
    expect(conflictPromptSeen).toContain("0188_module_entitlements.sql");
    expect(api.state.events.some((e) => e.event_type === "git.conflict.auto_resolved")).toBe(true);

    const latestMainSha = await getHeadSha(repo.repoDir);
    expect(await isAncestor(repo.repoDir, latestMainSha, outcome.headCommitSha!)).toBe(true);

    const mergedRoute = (
      await runGit(repo.repoDir, ["show", `${outcome.headCommitSha}:src/route.ts`])
    ).stdout;
    expect(mergedRoute).toContain("sanitizeErrorForLog");
    expect(mergedRoute).toContain("requireModule");

    const mergedReleaseList = (
      await runGit(repo.repoDir, ["show", `${outcome.headCommitSha}:src/release-list.ts`])
    ).stdout;
    expect(mergedReleaseList).toContain("version: 98");
  });

  it("3. (Example #4) executeShipFlow with conflictResolver auto-resolves SHIPPING conflict, updates Zarubin executor_families_json, and transitions to VERIFYING", async () => {
    const repo = await createTempGitRepoWithPlan({
      planMarkdown: "# Plan\n- [x] Done\n",
      extraFiles: { "src/app.ts": "export const a = 1;\n" }
    });
    tempDirs.push(repo.rootDir);

    const baseSha = await getHeadSha(repo.repoDir);
    const wtDir = path.join(repo.rootDir, "wt-ship-auto");
    await runGit(repo.repoDir, ["worktree", "add", "-b", "shipqueue/ship-auto-a1", wtDir, baseSha]);
    await fs.writeFile(path.join(wtDir, "src/app.ts"), "export const a = 1;\nexport const feat = true;\n", "utf8");
    const branchSha = await commitAll(wtDir, "feat: add feat");

    await fs.writeFile(path.join(repo.repoDir, "src/app.ts"), "export const a = 2;\n", "utf8");
    const movedMainSha = await commitAll(repo.repoDir, "fix: main updates a");

    const transitions: Array<{ to_status: string; executor_families_json?: string[]; base_trunk_sha?: string | null }> = [];
    const api = createInMemoryRunnerApi({
      projectSlug: "ship-auto",
      planPath: repo.planRelPath,
      initialStatusOverride: "SHIPPING",
      enforceStateMachine: true
    });
    const origTransition = api.client.transition.bind(api.client);
    api.client.transition = async (req) => {
      transitions.push({
        to_status: req.to_status,
        executor_families_json: req.executor_families_json,
        base_trunk_sha: req.base_trunk_sha
      });
      return origTransition(req);
    };

    const nowIso = new Date().toISOString();
    const projectCfg = repo.makeRunnerConfig("ship-auto", {
      phase_verify_cmds: ["node -e \"const s=require('fs').readFileSync('src/app.ts','utf8'); if(!s.includes('a = 2')||!s.includes('feat = true')) process.exit(1);\""]
    }).projects["ship-auto"]!;

    const res = await executeShipFlow({
      apiClient: api.client,
      prodAdapter: new ShellProdAdapter(),
      project: {
        id: api.projectId,
        slug: "ship-auto",
        name: "Ship Auto",
        stage_url_template: null,
        active_staging_run_id: api.runId,
        last_event_seq: 0,
        created_at: nowIso
      },
      pkg: {
        id: api.packageId,
        project_id: api.projectId,
        key: "SHIP-01",
        title: "Ship auto merge",
        plan_path: repo.planRelPath,
        audit_path: null,
        status: "SHIPPING",
        priority_score: 10,
        destructive_gate: false,
        created_at: nowIso,
        updated_at: nowIso
      },
      run: {
        id: api.runId,
        package_id: api.packageId,
        project_id: api.projectId,
        status: "SHIPPING",
        attempt_no: 1,
        revision_no: 0,
        runner_id: "r1",
        lease_expires_at: nowIso,
        base_trunk_sha: baseSha,
        head_commit_sha: branchSha,
        stage_verified_sha: branchSha,
        plan_sha256: null,
        stage_url: null,
        rollback_target_sha: null,
        min_compatible_rollback_sha: null,
        has_contract_migration: false,
        premerge_verdict_json: GREEN_VERDICT,
        executor_families_json: ["google"],
        created_at: nowIso,
        updated_at: nowIso
      },
      projectConfig: projectCfg,
      worktreePath: wtDir,
      buildSemaphore: new BuildSemaphore(1),
      agentHomeBaseDir: path.join(repo.rootDir, "agent-home"),
      conflictResolver: {
        maxFixAttempts: 2,
        async runImplement() {
          await fs.writeFile(
            path.join(wtDir, "src/app.ts"),
            "export const a = 2;\nexport const feat = true;\n",
            "utf8"
          );
          return {
            kind: "ran",
            exitCode: 0,
            stderr: "",
            model: "gpt-6.1-sol",
            family: "openai"
          };
        }
      }
    });

    expect(res.outcome).toBe("rebased_needs_reverify");
    expect(res.status).toBe("VERIFYING");
    if (res.outcome === "rebased_needs_reverify") {
      expect(res.newBaseTrunkSha).toBe(movedMainSha);
      expect(await isAncestor(wtDir, movedMainSha, res.newHeadCommitSha)).toBe(true);
    }
    const verifyTrans = transitions.find((t) => t.to_status === "VERIFYING");
    expect(verifyTrans?.executor_families_json).toEqual(["google", "openai"]);
  });

  it("4. (Example #5 + Observability) rolls back cleanly to pre-merge HEAD, emits git.conflict.auto_resolve_failed, and records conflict_base_sha when conflict markers remain or verify fails", async () => {
    const repo = await createTempGitRepoWithPlan({
      planMarkdown: "# Plan\n\n## Фаза 1. Conflicting edit - `[ ]`\n",
      extraFiles: { "src/core.ts": "export const val = 'base';\n" }
    });
    tempDirs.push(repo.rootDir);

    const api = createInMemoryRunnerApi({
      projectSlug: "fail-closed-proj",
      planPath: repo.planRelPath,
      enforceStateMachine: true
    });

    let recordedConflictBaseSha: string | null | undefined;
    let recordedConflictHeadSha: string | null | undefined;
    const origTrans = api.client.transition.bind(api.client);
    api.client.transition = async (req) => {
      if (req.to_status === "CONFLICT_BLOCKED") {
        recordedConflictBaseSha = req.conflict_base_sha;
        recordedConflictHeadSha = req.head_commit_sha;
      }
      return origTrans(req);
    };

    let trunkMoved = false;
    const adapters = repo.makeMockAdapters({
      planPath: repo.planRelPath,
      onImplement: async (worktreeDir) => {
        if (!trunkMoved) {
          trunkMoved = true;
          await fs.writeFile(path.join(worktreeDir, "src/core.ts"), "export const val = 'branch';\n", "utf8");
          await fs.writeFile(path.join(repo.repoDir, "src/core.ts"), "export const val = 'trunk';\n", "utf8");
          await commitAll(repo.repoDir, "fix: conflicting trunk change");
        }
        // During conflict resolution attempts, leave git conflict markers untouched on disk!
      }
    });

    const harness = new HarnessRunner({
      apiClient: api.client,
      config: repo.makeRunnerConfig("fail-closed-proj", { max_fix_attempts: 2 }),
      adapters
    });

    const outcome = await harness.runOnce();
    const latestMainSha = await getHeadSha(repo.repoDir);
    expect(outcome.status).toBe("CONFLICT_BLOCKED");
    expect(recordedConflictBaseSha).toBe(latestMainSha);
    expect(recordedConflictHeadSha).toBeTruthy();

    // Verify telemetry event was emitted with structured fields
    expect(
      api.state.events.some((e) => e.event_type === "git.conflict.auto_resolve_failed")
    ).toBe(true);

    // Branch commit MUST be rolled back cleanly with zero conflict markers committed!
    const committedFile = (
      await runGit(repo.repoDir, ["show", `${recordedConflictHeadSha}:src/core.ts`])
    ).stdout;
    expect(committedFile).toBe("export const val = 'branch';\n");
    expect(committedFile).not.toContain("<<<<<<<");
  });
});
