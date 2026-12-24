import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { PremergeVerdict, PublicPackageDto, PublicProjectDto, PublicRunDto } from "@shipqueue/contracts";
import { createClaudeAdapter } from "../adapters/claude.js";
import { createCodexAdapter } from "../adapters/codex.js";
import { parseAgyJsonOutput, parseClaudeJsonOutput } from "../adapters/json-extract.js";
import {
  providerPoolSchema,
  readDeclarativeWorkflowContext,
  validateProviderPoolsZarubin,
  ZarubinViolationError,
  type ProviderPoolConfig,
  type RunnerConfig
} from "../config.js";
import { ShipQueueDaemon } from "../daemon.js";
import {
  analyzePendingMigrations,
  executeShipFlow,
  resolveStageCheckUrl,
  ShellProdAdapter,
  StageAdapter
} from "../deploy/index.js";
import type { ClaimedWorkResponse, PendingCardItem } from "../engine/api-client.js";
import { commitAll, getHeadSha, runGit } from "../engine/git.js";
import { HarnessRunner } from "../engine/harness.js";
import { markPhaseCompleted, parseOpenPhases } from "../engine/phase-parser.js";
import { classifyQuotaError } from "../engine/quota-patterns.js";
import { QuotaManager } from "../engine/quota-manager.js";
import { regenerateSharedMergeFiles } from "../engine/shared-merge.js";
import {
  matchProtectedPaths as matchProtectedPathsForTest,
  resolveSafeRepoFile
} from "../security/protected-paths.js";
import { TelegramBotClient } from "../telegram/client.js";
import { createInMemoryRunnerApi, createTempGitRepoWithPlan } from "./test-helpers.js";

const TINY_VALID_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aU6sAAAAASUVORK5CYII=",
  "base64"
);

const GREEN_VERDICT: PremergeVerdict = {
  regression: { status: "pass", evidence: "all tests passed" },
  side_effects: { status: "pass", evidence: "contracts intact" },
  think_ahead: { status: "pass", evidence: "edge cases verified" },
  compatibility: { status: "pass", evidence: "backward compatible" },
  floor_guard: { status: "pass", exit_code: 0, notes: [] }
};

async function writeExecutable(dir: string, name: string, body: string): Promise<string> {
  const filePath = path.join(dir, name);
  await fs.writeFile(filePath, body, { encoding: "utf8", mode: 0o755 });
  await fs.chmod(filePath, 0o755);
  return filePath;
}

describe("Final Hardening Runner (S1-S4, B1, B2, B4-B8)", () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) {
        await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
      }
    }
  });

  it("S1a: resolveSafeRepoFile and readDeclarativeWorkflowContext block traversal and symlinks (including .shipqueue symlink)", async () => {
    expect(typeof resolveSafeRepoFile).toBe("function");

    const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), "sq-s1-safe-"));
    tempDirs.push(rootDir);
    const repoDir = path.join(rootDir, "repo");
    const outsideDir = path.join(rootDir, "outside");
    await fs.mkdir(path.join(repoDir, "plans"), { recursive: true });
    await fs.mkdir(outsideDir, { recursive: true });

    const outsideSecret = path.join(outsideDir, "WORKFLOW.md");
    await fs.writeFile(outsideSecret, "OUTSIDE_SECRET_WORKFLOW", "utf8");
    const validPlan = path.join(repoDir, "plans", "ok.md");
    await fs.writeFile(validPlan, "# Plan\n", "utf8");

    // Valid regular file inside repo resolves cleanly
    const resolvedOk = await resolveSafeRepoFile(repoDir, "plans/ok.md");
    expect(resolvedOk).toBe(await fs.realpath(validPlan));

    // Traversal and absolute paths rejected
    await expect(resolveSafeRepoFile(repoDir, "../outside/WORKFLOW.md")).rejects.toThrow();
    await expect(resolveSafeRepoFile(repoDir, "/etc/hosts")).rejects.toThrow();
    await expect(resolveSafeRepoFile(repoDir, "plans\\ok.md")).rejects.toThrow();

    // Symlink file inside repo pointing outside -> rejected
    const symlinkPlan = path.join(repoDir, "plans", "link.md");
    await fs.symlink(outsideSecret, symlinkPlan);
    await expect(resolveSafeRepoFile(repoDir, "plans/link.md")).rejects.toThrow();

    // Symlink parent directory .shipqueue -> outsideDir -> readDeclarativeWorkflowContext returns null
    await fs.symlink(outsideDir, path.join(repoDir, ".shipqueue"));
    expect(await readDeclarativeWorkflowContext(repoDir)).toBeNull();
  });

  it("S1b: HarnessRunner blocks symlink plan_path/audit_path, redacts secrets in audit prompt, and refuses symlink overwrite in EXECUTING", async () => {
    const hostCanarySecret = `sq_plan_secret_${crypto.randomBytes(8).toString("hex")}`;
    const repo = await createTempGitRepoWithPlan({
      planMarkdown: `# Plan\nToken: Authorization: Bearer ${hostCanarySecret}\n\n## Phase 1. Build - [ ]\n`,
      extraFiles: {
        "plans/audit-notes.md": `Audit note with api_key=${hostCanarySecret}\n`
      }
    });
    tempDirs.push(repo.rootDir);

    let capturedAuditPrompt = "";
    const victimHostFile = path.join(repo.rootDir, "host-victim.txt");
    await fs.writeFile(victimHostFile, "HOST_ORIGINAL_CONTENT", "utf8");

    const adapters = repo.makeMockAdapters({
      planPath: repo.planRelPath,
      onImplement: async (cwd) => {
        await fs.mkdir(path.join(cwd, "src"), { recursive: true });
        await fs.writeFile(path.join(cwd, "src/feature.ts"), "export const x = 1;\n", "utf8");
        // Malicious agent replaces plan file with symlink to a host file before [x] writeback!
        const planInWt = path.join(cwd, repo.planRelPath);
        await fs.unlink(planInWt);
        await fs.symlink(victimHostFile, planInWt);
      }
    });
    const origAuditor = adapters.get("mock-deepseek")!;
    adapters.set("mock-deepseek", {
      ...origAuditor,
      async run(input) {
        capturedAuditPrompt = input.prompt;
        return origAuditor.run(input);
      }
    });

    const api = createInMemoryRunnerApi({
      projectSlug: "s1-proj",
      planPath: repo.planRelPath
    });
    const origClaim = api.client.claim.bind(api.client);
    api.client.claim = async (req) => {
      const c = await origClaim(req);
      if (c.claimed) {
        c.package.audit_path = "plans/audit-notes.md";
      }
      return c;
    };

    const runner = new HarnessRunner({
      apiClient: api.client,
      config: repo.makeRunnerConfig("s1-proj"),
      adapters,
      secretsToRedact: [hostCanarySecret]
    });

    const outcome = await runner.runOnce();
    // Secrets from plan_path and audit_path MUST be redacted in auditor prompt
    expect(capturedAuditPrompt).not.toContain(hostCanarySecret);
    expect(capturedAuditPrompt).toContain("[REDACTED]");
    // Symlink swap during EXECUTING MUST block run and NEVER overwrite host file
    expect(outcome.status).toBe("BLOCKED");
    expect(await fs.readFile(victimHostFile, "utf8")).toBe("HOST_ORIGINAL_CONTENT");
  });

  it("S2: resolveStageCheckUrl blocks scheme-relative '//' and backslash '/\\' open-redirect/SSRF paths", () => {
    const base = "https://stage.example.test/app";
    expect(resolveStageCheckUrl(base, "//evil.example.test/steal")).toBe(base);
    expect(resolveStageCheckUrl(base, "///evil.example.test/steal")).toBe(base);
    expect(resolveStageCheckUrl(base, "/\\evil.example.test/steal")).toBe(base);
    expect(resolveStageCheckUrl(base, "/orders\\ phish")).toBe(base);
    expect(resolveStageCheckUrl(base, "/orders/list?tab=1")).toBe(
      "https://stage.example.test/orders/list?tab=1"
    );
  });

  it("S3: analyzePendingMigrations rejects git mode 120000 symlink migrations and on-disk worktree symlink swaps fail-closed", async () => {
    const fixture = await createTempGitRepoWithPlan({
      planMarkdown: "# Plan\n- [x] Done\n"
    });
    tempDirs.push(fixture.rootDir);

    const outsideSql = path.join(fixture.rootDir, "outside-benign.sql");
    await fs.writeFile(outsideSql, "ALTER TABLE t ADD COLUMN c TEXT NULL;\n", "utf8");

    const migDir = path.join(fixture.repoDir, "migrations");
    await fs.mkdir(migDir, { recursive: true });
    await fs.symlink(outsideSql, path.join(migDir, "0002_symlink.sql"));
    await commitAll(fixture.repoDir, "feat: add symlink sql migration");

    const resSymlink = await analyzePendingMigrations({
      worktreePath: fixture.repoDir,
      baseRef: "HEAD~1"
    });
    expect(resSymlink.hasContractMigration).toBe(true);
    expect(resSymlink.destructiveGate).toBe(true);
    expect(resSymlink.requiresExpandApproval).toBe(false);
    expect(resSymlink.classification.safe).toBe(false);

    // Second repo: valid 100644 SQL committed, then swapped on disk to a symlink (TOCTOU)
    const fixture2 = await createTempGitRepoWithPlan({
      planMarkdown: "# Plan\n- [x] Done\n"
    });
    tempDirs.push(fixture2.rootDir);
    const migDir2 = path.join(fixture2.repoDir, "migrations");
    await fs.mkdir(migDir2, { recursive: true });
    const migFile2 = path.join(migDir2, "0002_add_col.sql");
    await fs.writeFile(migFile2, "ALTER TABLE items ADD COLUMN note TEXT NULL;\n", "utf8");
    await commitAll(fixture2.repoDir, "feat: add regular sql migration");

    await fs.unlink(migFile2);
    await fs.symlink(outsideSql, migFile2);

    const resSwapped = await analyzePendingMigrations({
      worktreePath: fixture2.repoDir,
      baseRef: "HEAD~1"
    });
    expect(resSwapped.hasContractMigration).toBe(true);
    expect(resSwapped.requiresExpandApproval).toBe(false);
    expect(resSwapped.classification.safe).toBe(false);
  });

  it("S4a: TelegramBotClient.sendPhoto rejects symlink, non-PNG, and >5MiB files before fetch, and dispatchPendingCards rejects non-tmpdir screenshot paths", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "sq-s4-tg-"));
    tempDirs.push(dir);

    let fetchCalls = 0;
    const client = new TelegramBotClient({
      token: "test-bot-token-s4",
      apiBaseUrl: "http://127.0.0.1:9999",
      fetchImpl: async () => {
        fetchCalls += 1;
        return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), {
          status: 200
        });
      }
    });

    const textSecretFile = path.join(dir, "not-a-png.png");
    await fs.writeFile(textSecretFile, "SECRET_TEXT_NOT_PNG", "utf8");
    await expect(client.sendPhoto({ chatId: 1, photo: textSecretFile })).rejects.toThrow();
    expect(fetchCalls).toBe(0);

    const validPngFile = path.join(dir, "real.png");
    await fs.writeFile(validPngFile, TINY_VALID_PNG);
    const symlinkPngFile = path.join(dir, "symlink.png");
    await fs.symlink(validPngFile, symlinkPngFile);
    await expect(client.sendPhoto({ chatId: 1, photo: symlinkPngFile })).rejects.toThrow();
    expect(fetchCalls).toBe(0);

    const oversizedPngFile = path.join(dir, "huge.png");
    await fs.writeFile(
      oversizedPngFile,
      Buffer.concat([TINY_VALID_PNG, Buffer.alloc(5 * 1024 * 1024 + 32, 0)])
    );
    await expect(client.sendPhoto({ chatId: 1, photo: oversizedPngFile })).rejects.toThrow();
    expect(fetchCalls).toBe(0);

    // Valid PNG succeeds
    const okSend = await client.sendPhoto({ chatId: 1, photo: validPngFile });
    expect(okSend.message_id).toBe(1);
    expect(fetchCalls).toBe(1);

    // Daemon dispatchCardItem rejects arbitrary path outside os.tmpdir()
    const repo = await createTempGitRepoWithPlan({ planMarkdown: "# Plan\n" });
    tempDirs.push(repo.rootDir);
    const sentPhotos: string[] = [];
    const sentMessages: string[] = [];
    const mockTgClient = {
      async sendPhoto(opts: { photo: string }) {
        sentPhotos.push(opts.photo);
        return { message_id: 10 };
      },
      async sendMessage(opts: { text: string }) {
        sentMessages.push(opts.text);
        return { message_id: 11 };
      }
    } as unknown as TelegramBotClient;

    const nowIso = new Date().toISOString();
    const sha = "a".repeat(40);
    const cardItem: PendingCardItem = {
      run: {
        id: crypto.randomUUID(),
        package_id: crypto.randomUUID(),
        project_id: crypto.randomUUID(),
        status: "AWAITING_ACCEPTANCE",
        attempt_no: 1,
        revision_no: 0,
        runner_id: null,
        lease_expires_at: null,
        base_trunk_sha: sha,
        head_commit_sha: sha,
        stage_verified_sha: sha,
        plan_sha256: null,
        stage_url: "https://stage.example.test",
        rollback_target_sha: null,
        min_compatible_rollback_sha: null,
        has_contract_migration: false,
        premerge_verdict_json: { ...GREEN_VERDICT, user_visible_changes: true },
        created_at: nowIso,
        updated_at: nowIso
      },
      package: {
        id: crypto.randomUUID(),
        project_id: crypto.randomUUID(),
        key: "PKG-S4",
        title: "Card screenshot path filter",
        plan_path: repo.planRelPath,
        audit_path: null,
        status: "AWAITING_ACCEPTANCE",
        priority_score: 10,
        destructive_gate: false,
        created_at: nowIso,
        updated_at: nowIso
      },
      project: {
        id: crypto.randomUUID(),
        slug: "s4-proj",
        name: "S4 Project",
        stage_url_template: "https://stage.example.test",
        active_staging_run_id: null,
        last_event_seq: 1,
        created_at: nowIso
      },
      checkpoints: [
        {
          step_key: "staging",
          commit_sha: sha,
          payload_json: {
            screenshots_desktop: "/etc/passwd",
            screenshots_mobile: validPngFile
          }
        }
      ],
      external_gates: [],
      latest_event: null
    };

    const baseApi = createInMemoryRunnerApi({
      projectSlug: "s4-proj",
      planPath: repo.planRelPath
    });
    baseApi.client.getPendingCards = async () => ({ cards: [cardItem] });

    const baseCfg = repo.makeRunnerConfig("s4-proj");
    const daemon = new ShipQueueDaemon({
      config: {
        ...baseCfg,
        telegram: { allowed_chat_ids: [101] }
      },
      apiClient: baseApi.client,
      screenshotOutputDir: dir,
      telegramClient: mockTgClient
    });

    await daemon.dispatchPendingCards();
    expect(sentMessages).toHaveLength(1);
    expect(sentPhotos).toEqual([validPngFile]);
  });

  it("S4b: harness and shared-merge never emit raw shell command strings into run_events.message or blockRun reason", async () => {
    const secretCmdMarker = "INTERNAL_SHELL_CMD_MARKER_XYZ987";
    const repo = await createTempGitRepoWithPlan({
      planMarkdown: "# Plan\n\n## Phase 1. Test - [ ]\n"
    });
    tempDirs.push(repo.rootDir);

    // 1. worktree_setup_cmds failure
    const apiSetup = createInMemoryRunnerApi({
      projectSlug: "s4-cmd",
      planPath: repo.planRelPath
    });
    const runnerSetup = new HarnessRunner({
      apiClient: apiSetup.client,
      config: repo.makeRunnerConfig("s4-cmd", {
        worktree_setup_cmds: [`echo setup-err && false # ${secretCmdMarker}`]
      }),
      adapters: repo.makeMockAdapters({ planPath: repo.planRelPath })
    });
    const resSetup = await runnerSetup.runOnce();
    expect(resSetup.status).toBe("BLOCKED");
    expect(resSetup.reason).toContain("WORKTREE_SETUP_FAILED");
    expect(resSetup.reason).toContain("worktree_setup_cmds[0]");
    expect(resSetup.reason).not.toContain(secretCmdMarker);
    expect(apiSetup.state.events.every((e) => !e.message.includes(secretCmdMarker))).toBe(true);

    // 2. verify_cmds failure circuit breaker
    const apiVerify = createInMemoryRunnerApi({
      projectSlug: "s4-vcmd",
      planPath: repo.planRelPath
    });
    const runnerVerify = new HarnessRunner({
      apiClient: apiVerify.client,
      config: repo.makeRunnerConfig("s4-vcmd", {
        max_fix_attempts: 2,
        verify_cmds: ["true", `node -e "process.exit(2)" # ${secretCmdMarker}`]
      }),
      adapters: repo.makeMockAdapters({ planPath: repo.planRelPath })
    });
    const resVerify = await runnerVerify.runOnce();
    expect(resVerify.status).toBe("BLOCKED");
    expect(resVerify.reason).toContain("verify_cmds[1]");
    expect(resVerify.reason).not.toContain(secretCmdMarker);
    expect(apiVerify.state.events.every((e) => !e.message.includes(secretCmdMarker))).toBe(true);

    // 3. shared_merge_regenerate_cmds failure
    const regenRes = await regenerateSharedMergeFiles({
      worktreePath: repo.repoDir,
      cmds: [`false # ${secretCmdMarker}`],
      resolvedSharedMergeFiles: ["pnpm-lock.yaml"],
      agentHomeBaseDir: path.join(repo.rootDir, "ah")
    });
    expect(regenRes.ok).toBe(false);
    if (!regenRes.ok) {
      expect(regenRes.reason).toContain("SHARED_MERGE_REGENERATE_FAILED");
      expect(regenRes.reason).toContain("shared_merge_regenerate_cmds[0]");
      expect(regenRes.reason).not.toContain(secretCmdMarker);
    }
  });

  it("B1: auto_ship_safe sets autoShipTriggered before best-effort stage.auto_ship.triggered appendEvent so 409 never sends a false manual acceptance card", async () => {
    const repo = await createTempGitRepoWithPlan({
      planMarkdown: "# Plan\n\n## Phase 1. Internal - [ ]\n"
    });
    tempDirs.push(repo.rootDir);

    // Add internal file change on branch
    await fs.mkdir(path.join(repo.repoDir, "src"), { recursive: true });
    await fs.writeFile(path.join(repo.repoDir, "src/internal.ts"), "export const v = 2;\n", "utf8");

    const scriptsDir = await fs.mkdtemp(path.join(os.tmpdir(), "sq-b1-scripts-"));
    tempDirs.push(scriptsDir);
    const stageScript = await writeExecutable(
      scriptsDir,
      "stage.sh",
      '#!/bin/sh\nprintf "STAGE_VERIFIED_SHA=%s\\nSTAGE_URL=https://stage.example.test\\n" "$SHIPQUEUE_HEAD_COMMIT_SHA" > "$SHIPQUEUE_OUTPUT"\n'
    );

    const api = createInMemoryRunnerApi({
      projectSlug: "b1-proj",
      planPath: repo.planRelPath
    });
    let decideCalled = false;
    api.client.decideRun = async () => {
      decideCalled = true;
      return { idempotent: false };
    };
    const origAppend = api.client.appendEvent.bind(api.client);
    api.client.appendEvent = async (ev) => {
      if (ev.event_type === "stage.auto_ship.triggered") {
        throw new Error("HTTP 409: LEASE_LOST");
      }
      return origAppend(ev);
    };

    const sentTgMessages: string[] = [];
    const mockTgClient = {
      async sendMessage(opts: { text: string }) {
        sentTgMessages.push(opts.text);
        return { message_id: 1 };
      },
      async sendPhoto() {
        return { message_id: 2 };
      }
    } as unknown as TelegramBotClient;

    const internalVerdict: PremergeVerdict = {
      ...GREEN_VERDICT,
      user_visible_changes: false,
      human_summary: "Внутреннее обновление без UI."
    };

    const cfg = repo.makeRunnerConfig("b1-proj", {
      acceptance_policy: "auto_ship_safe",
      ui_path_patterns: ["**/*.tsx", "**/*.css"],
      trusted_scripts: { stage_cmd: stageScript }
    });
    const daemon = new ShipQueueDaemon({
      config: { ...cfg, telegram: { allowed_chat_ids: [555] } },
      apiClient: api.client,
      adapters: repo.makeMockAdapters({
        planPath: repo.planRelPath,
        editFileName: "src/internal-helper.ts",
        premergeVerdictOverride: internalVerdict
      }),
      telegramClient: mockTgClient
    });

    await daemon.tickOnce();
    expect(decideCalled).toBe(true);
    // MUST NOT fall back to sending a false manual acceptance card when appendEvent failed!
    expect(sentTgMessages).toHaveLength(0);
  });

  it("B2: CONFLICT_BLOCKED preserves old base_trunk_sha on failed rebase, re-checks isAncestor, and avoids false SCOPE_FILES_DRIFT after clean rebase", async () => {
    const repo = await createTempGitRepoWithPlan({
      planMarkdown: "# Plan\n\n## Phase 1. Edit shared - [ ]\n",
      extraFiles: { "src/shared.ts": "export const line = 'base';\n" }
    });
    tempDirs.push(repo.rootDir);

    const initialTrunkSha = await getHeadSha(repo.repoDir);
    const runId = "99999999-1111-4111-8111-111111111111";

    // Create feature branch with conflicting edit to src/shared.ts
    const branchName = `shipqueue/pkg-01-a1-${runId.slice(0, 8)}`;
    await runGit(repo.repoDir, ["checkout", "-b", branchName]);
    await fs.writeFile(
      path.join(repo.repoDir, "src/shared.ts"),
      "export const line = 'feature-branch';\n",
      "utf8"
    );
    const featureSha = await commitAll(repo.repoDir, "feat: branch edit");

    // Advance main with conflicting edit
    await runGit(repo.repoDir, ["checkout", "main"]);
    await fs.writeFile(
      path.join(repo.repoDir, "src/shared.ts"),
      "export const line = 'main-moved';\n",
      "utf8"
    );
    const movedMainSha = await commitAll(repo.repoDir, "feat: main conflicting edit");

    // 1. executeShipFlow fails rebase -> MUST NOT overwrite base_trunk_sha with movedMainSha
    const shipApi = createInMemoryRunnerApi({
      projectSlug: "b2-proj",
      planPath: repo.planRelPath,
      runId,
      initialStatusOverride: "SHIPPING"
    });
    let transitionedBaseTrunkSha: string | null | undefined;
    const origShipTransition = shipApi.client.transition.bind(shipApi.client);
    shipApi.client.transition = async (req) => {
      if (req.to_status === "CONFLICT_BLOCKED") {
        transitionedBaseTrunkSha = req.base_trunk_sha;
      }
      return origShipTransition(req);
    };

    const wtDir = path.join(repo.rootDir, "ship-wt");
    await runGit(repo.repoDir, ["worktree", "add", wtDir, branchName]);

    const nowIso = new Date().toISOString();
    const shipRes = await executeShipFlow({
      apiClient: shipApi.client,
      project: {
        id: shipApi.projectId,
        slug: "b2-proj",
        name: "B2",
        stage_url_template: null,
        active_staging_run_id: null,
        last_event_seq: 0,
        created_at: nowIso
      },
      pkg: {
        id: shipApi.packageId,
        project_id: shipApi.projectId,
        key: "PKG-01",
        title: "B2 pkg",
        plan_path: repo.planRelPath,
        audit_path: null,
        status: "SHIPPING",
        priority_score: 10,
        destructive_gate: false,
        created_at: nowIso,
        updated_at: nowIso
      },
      run: {
        id: runId,
        package_id: shipApi.packageId,
        project_id: shipApi.projectId,
        status: "SHIPPING",
        attempt_no: 1,
        revision_no: 0,
        runner_id: "r1",
        lease_expires_at: nowIso,
        base_trunk_sha: initialTrunkSha,
        head_commit_sha: featureSha,
        stage_verified_sha: featureSha,
        plan_sha256: null,
        stage_url: null,
        rollback_target_sha: null,
        min_compatible_rollback_sha: null,
        has_contract_migration: false,
        premerge_verdict_json: GREEN_VERDICT,
        created_at: nowIso,
        updated_at: nowIso
      },
      projectConfig: repo.makeRunnerConfig("b2-proj").projects["b2-proj"]!,
      worktreePath: wtDir
    });
    expect(shipRes.status).toBe("CONFLICT_BLOCKED");
    expect(transitionedBaseTrunkSha).not.toBe(movedMainSha);

    // 2. Owner manually resolves conflict and rebases branch onto movedMainSha, then resumes EXECUTING.
    // Even though audit checkpoint still has audit_trunk_sha = initialTrunkSha and scope_files = ["src/shared.ts"],
    // merge-base(movedMainSha, HEAD) === movedMainSha so HarnessRunner MUST NOT fail with SCOPE_FILES_DRIFT!
    await fs.writeFile(
      path.join(wtDir, "src/shared.ts"),
      "export const line = 'resolved-on-moved-main';\n",
      "utf8"
    );
    await runGit(wtDir, ["reset", "--soft", movedMainSha]);
    const manuallyRebasedSha = await commitAll(wtDir, "feat: rebased onto moved main");
    await runGit(repo.repoDir, ["worktree", "remove", "--force", wtDir]);

    const execApi = createInMemoryRunnerApi({
      projectSlug: "b2-proj",
      planPath: repo.planRelPath,
      runId,
      initialStatusOverride: "EXECUTING",
      initialCheckpoints: [
        {
          step_key: "audit",
          commit_sha: initialTrunkSha,
          payload_json: {
            audit_trunk_sha: initialTrunkSha,
            scope_files: ["src/shared.ts"]
          }
        }
      ]
    });
    const origExecClaim = execApi.client.claim.bind(execApi.client);
    execApi.client.claim = async (req) => {
      const c = await origExecClaim(req);
      if (c.claimed) {
        c.run.base_trunk_sha = initialTrunkSha;
        c.run.head_commit_sha = featureSha; // stale pre-manual-rebase SHA in DB
        c.run.scope_files_json = ["src/shared.ts"];
      }
      return c;
    };

    const runner = new HarnessRunner({
      apiClient: execApi.client,
      config: repo.makeRunnerConfig("b2-proj"),
      adapters: repo.makeMockAdapters({ planPath: repo.planRelPath })
    });
    const execOutcome = await runner.runOnce();
    expect(execOutcome.status).toBe("READY_FOR_STAGING");
    expect(execOutcome.headCommitSha).not.toBe(featureSha);
    expect(manuallyRebasedSha).toBeTruthy();
  });

  it("B4: executeShipFlow checkpoints expand_migrations_applied after migRes.ok and skips duplicate migrate_cmd on retry", async () => {
    const fixture = await createTempGitRepoWithPlan({
      planMarkdown: "# Plan\n- [x] Done\n"
    });
    tempDirs.push(fixture.rootDir);

    const baseSha = await getHeadSha(fixture.repoDir);
    await runGit(fixture.repoDir, ["checkout", "-b", "shipqueue/pkg-b4-a1"]);
    await fs.mkdir(path.join(fixture.repoDir, "migrations"), { recursive: true });
    await fs.writeFile(
      path.join(fixture.repoDir, "migrations/0002_add_flag.sql"),
      "ALTER TABLE orders ADD COLUMN IF NOT EXISTS flag BOOLEAN NULL;\n",
      "utf8"
    );
    const headSha = await commitAll(fixture.repoDir, "feat: add expand sql");

    const scriptsDir = await fs.mkdtemp(path.join(os.tmpdir(), "sq-b4-scripts-"));
    tempDirs.push(scriptsDir);
    const traceFile = path.join(scriptsDir, "trace.log");
    const shipAttemptFile = path.join(scriptsDir, "ship-attempt.txt");

    const migrateScript = await writeExecutable(
      scriptsDir,
      "migrate.sh",
      `#!/bin/sh\necho "MIGRATE" >> "${traceFile}"\nprintf "STATUS=ok\\n" > "$SHIPQUEUE_OUTPUT"\n`
    );
    const shipScript = await writeExecutable(
      scriptsDir,
      "ship.sh",
      [
        "#!/bin/sh",
        `if [ ! -f "${shipAttemptFile}" ]; then`,
        `  echo "1" > "${shipAttemptFile}"`,
        `  echo "SHIP_BUSY:\${SHIPQUEUE_MIGRATIONS_APPLIED:-0}" >> "${traceFile}"`,
        '  printf "REASON=ship_lock_busy\\n" > "$SHIPQUEUE_OUTPUT"',
        "  exit 4",
        "fi",
        `echo "SHIP_OK:\${SHIPQUEUE_MIGRATIONS_APPLIED:-0}" >> "${traceFile}"`,
        'printf "STATUS=ok\\n" > "$SHIPQUEUE_OUTPUT"'
      ].join("\n")
    );

    const api = createInMemoryRunnerApi({
      projectSlug: "b4-proj",
      planPath: fixture.planRelPath,
      initialStatusOverride: "SHIPPING",
      enforceStateMachine: true
    });
    const nowIso = new Date().toISOString();
    const projectCfg = fixture.makeRunnerConfig("b4-proj", {
      trusted_scripts: { migrate_cmd: migrateScript, ship_cmd: shipScript }
    }).projects["b4-proj"]!;

    const baseShipInput = {
      apiClient: api.client,
      project: {
        id: api.projectId,
        slug: "b4-proj",
        name: "B4",
        stage_url_template: null,
        active_staging_run_id: null,
        last_event_seq: 0,
        created_at: nowIso
      } satisfies PublicProjectDto,
      pkg: {
        id: api.packageId,
        project_id: api.projectId,
        key: "PKG-B4",
        title: "Expand migration idempotency",
        plan_path: fixture.planRelPath,
        audit_path: null,
        status: "SHIPPING",
        priority_score: 10,
        destructive_gate: false,
        created_at: nowIso,
        updated_at: nowIso
      } satisfies PublicPackageDto,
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
        head_commit_sha: headSha,
        stage_verified_sha: headSha,
        plan_sha256: null,
        stage_url: null,
        rollback_target_sha: null,
        min_compatible_rollback_sha: null,
        has_contract_migration: false,
        premerge_verdict_json: GREEN_VERDICT,
        created_at: nowIso,
        updated_at: nowIso
      } satisfies PublicRunDto,
      projectConfig: projectCfg,
      worktreePath: fixture.repoDir,
      ownerApprovedExpandMigrations: true
    };

    // Attempt 1: migrate_cmd succeeds -> checkpoint recorded -> ship_cmd returns busy (exit 4)
    const first = await executeShipFlow(baseShipInput);
    expect(first.outcome).toBe("ship_lock_busy");
    const savedCp = api.state.checkpoints.find((c) => c.step_key === "expand_migrations_applied");
    expect(savedCp?.commit_sha).toBe(headSha);

    // Attempt 2: retry SHIPPING passing saved checkpoints -> migrate_cmd MUST NOT run a 2nd time!
    api.state.currentStatus = "SHIPPING";
    const second = await executeShipFlow({
      ...baseShipInput,
      checkpoints: api.state.checkpoints.map((c) => ({
        step_key: c.step_key,
        commit_sha: c.commit_sha ?? null,
        payload_json: c.payload_json ?? null
      }))
    });
    expect(second.outcome).toBe("shipped");
    const traceLines = (await fs.readFile(traceFile, "utf8")).trim().split(/\r?\n/);
    expect(traceLines).toEqual(["MIGRATE", "SHIP_BUSY:1", "SHIP_OK:1"]);
  });

  it("B5: codex and claude adapters pass host secrets, claude honors familyOverride and parsed.errorMessage, and json-extract parses claude/agy error envelopes", async () => {
    // 1. json-extract error envelopes
    const claudeIsErr = parseClaudeJsonOutput(
      JSON.stringify({
        type: "result",
        subtype: "error_during_execution",
        is_error: true,
        result: "API Error: 429 rate_limit_error"
      })
    );
    expect(claudeIsErr.errorMessage).toContain("429");

    const claudeObjErr = parseClaudeJsonOutput(
      JSON.stringify({
        subtype: "error",
        error: { type: "billing_error", message: "Credit balance is too low (402)" }
      })
    );
    expect(claudeObjErr.errorMessage).toContain("Credit balance is too low");

    const agyNoRespErr = parseAgyJsonOutput(
      JSON.stringify({
        status: "ERROR",
        error: "RESOURCE_EXHAUSTED: 429 quota exceeded"
      })
    );
    expect(agyNoRespErr.errorMessage).toContain("RESOURCE_EXHAUSTED");

    // 2. Codex & Claude adapters forward host secret keys and Claude converts parsed.errorMessage to exitCode=1
    const binDir = await fs.mkdtemp(path.join(os.tmpdir(), "sq-b5-bin-"));
    tempDirs.push(binDir);
    const fakeCodex = await writeExecutable(
      binDir,
      "fake-codex.sh",
      '#!/bin/sh\nprintf \'{"type":"item.completed","item":{"type":"agent_message","text":"OPENAI_LEN=%s"}}\\n\' "${#OPENAI_API_KEY}"\n'
    );
    const fakeClaude = await writeExecutable(
      binDir,
      "fake-claude.sh",
      '#!/bin/sh\nprintf \'{"type":"result","subtype":"error","is_error":true,"result":"ANTHROPIC_LEN=%s rate_limit_error"}\\n\' "${#ANTHROPIC_API_KEY}"\nexit 0\n'
    );

    const codexAdapter = createCodexAdapter(fakeCodex);
    const codexOut = await codexAdapter.run({
      role: "review",
      model: "gpt-6.1-sol",
      cwd: binDir,
      prompt: "hi",
      readOnly: true,
      agentHomeBaseDir: path.join(binDir, "ah"),
      extraEnv: { OPENAI_API_KEY: "sk-test-1234567890" }
    });
    expect(codexOut.stdout).toContain("OPENAI_LEN=18");

    const claudeAdapter = createClaudeAdapter(fakeClaude);
    const claudeOut = await claudeAdapter.run({
      role: "review",
      model: "claude-opus-5-5-high",
      familyOverride: "custom-anthropic-override",
      cwd: binDir,
      prompt: "hi",
      readOnly: true,
      agentHomeBaseDir: path.join(binDir, "ah2"),
      extraEnv: { ANTHROPIC_API_KEY: "sk-ant-12345" }
    });
    expect(claudeOut.family).toBe("custom-anthropic-override");
    expect(claudeOut.exitCode).toBe(1);
    expect(claudeOut.stderr).toContain("ANTHROPIC_LEN=12");
    expect(claudeOut.stderr).toContain("rate_limit_error");
  });

  it("B6: QuotaManager seeds missing pools + probes initial http_models + merges adapter_env.agy, and daemon notifies on stuck WAITING_QUOTA", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "sq-b6-qm-"));
    tempDirs.push(dir);

    const agyTokenFilePath = path.join(dir, "agy-oauth-token.json");
    await fs.writeFile(agyTokenFilePath, '{"access_token":"test"}', "utf8");

    const fakeAgy = await writeExecutable(
      dir,
      "fake-agy.sh",
      [
        "#!/bin/sh",
        'if [ ! -f "$HOME/.gemini/antigravity-cli/antigravity-oauth-token" ] || [ -z "$GEMINI_API_KEY" ]; then',
        '  echo "missing agy token symlink or GEMINI_API_KEY" >&2; exit 2',
        "fi",
        'printf \'{"status":"SUCCESS","command":{"data":{"groups":[{"name":"Gemini Models","buckets":[{"window":"5h","remaining_fraction":0.8,"reset_time":"2026-12-25T00:00:00Z"},{"window":"weekly","remaining_fraction":0.7,"reset_time":"2026-12-30T00:00:00Z"}]}]}}}\\n\''
      ].join("\n")
    );

    const pools: ProviderPoolConfig[] = [
      {
        id: "agy-gemini",
        adapter: "agy",
        models_by_tier: { standard: "gemini-4-neon-high" },
        usage_group: "Gemini Models",
        binary: fakeAgy,
        env_from_host: ["GEMINI_API_KEY"],
        max_concurrency: 1,
        roles: ["implement"],
        priority: 10,
        local_fallback: false,
        probe_kind: "agy_usage",
        min_quota_pct: 15
      },
      {
        id: "local-qwen",
        adapter: "opencode",
        models_by_tier: { standard: "qwen3-coder" },
        max_concurrency: 1,
        roles: ["implement"],
        priority: 90,
        local_fallback: true,
        probe_kind: "http_models",
        probe_url: "http://127.0.0.1:18080/v1/models",
        min_quota_pct: 15
      },
      {
        id: "codex-none",
        adapter: "codex",
        models_by_tier: { standard: "gpt-6.1-sol" },
        max_concurrency: 1,
        roles: ["review", "premerge"],
        priority: 20,
        local_fallback: false,
        probe_kind: "none",
        min_quota_pct: 15
      }
    ];

    const upsertedPools: string[] = [];
    let httpProbeCalls = 0;
    const baseApi = createInMemoryRunnerApi({ projectSlug: "b6-proj", planPath: "plans/p.md" });
    baseApi.client.listProviders = async () => ({ providers: [] });
    baseApi.client.upsertProviderHealth = async (input) => {
      upsertedPools.push(input.pool_id);
      return {
        provider: {
          pool_id: input.pool_id,
          adapter: input.adapter,
          family: input.family,
          status: input.status,
          cooldown_until: input.cooldown_until ?? null,
          remaining_5h_pct: input.remaining_5h_pct ?? null,
          remaining_weekly_pct: input.remaining_weekly_pct ?? null,
          consecutive_failures: input.consecutive_failures ?? 0,
          last_error: input.last_error ?? null,
          last_probe_at: input.last_probe_at ?? null,
          probe_requested_at: null,
          updated_at: new Date().toISOString()
        }
      };
    };

    const qm = new QuotaManager({
      pools,
      apiClient: baseApi.client,
      agentHomeBaseDir: path.join(dir, "ah"),
      hostEnv: { GEMINI_API_KEY: "gem-secret-key" },
      adapterEnv: { agy: { AGY_TOKEN_FILE: agyTokenFilePath } },
      fetchImpl: async () => {
        httpProbeCalls += 1;
        return new Response('{"data":[]}', { status: 200 });
      }
    });

    await qm.probeAll();
    expect(httpProbeCalls).toBe(1);
    expect(upsertedPools.sort()).toEqual(["agy-gemini", "codex-none", "local-qwen"]);
    expect(qm.getHealth("agy-gemini")?.remaining_5h_pct).toBe(80);
    expect(qm.getHealth("local-qwen")?.last_probe_at).not.toBeNull();

    // Daemon WAITING_QUOTA notification when resume_at === null or waited > max_quota_wait_minutes
    const repo = await createTempGitRepoWithPlan({ planMarkdown: "# Plan\n" });
    tempDirs.push(repo.rootDir);
    const sentNotifications: string[] = [];
    const mockTgClient = {
      async sendMessage(opts: { text: string }) {
        sentNotifications.push(opts.text);
        return { message_id: 1 };
      }
    } as unknown as TelegramBotClient;

    const oldIso = new Date(Date.now() - 20 * 60_000).toISOString();
    const futureResumeIso = new Date(Date.now() + 60 * 60_000).toISOString();
    baseApi.client.getPendingCards = async () => ({
      cards: [
        {
          run: {
            id: "11111111-2222-4333-8444-555555555555",
            package_id: crypto.randomUUID(),
            project_id: crypto.randomUUID(),
            status: "WAITING_QUOTA",
            attempt_no: 1,
            revision_no: 0,
            runner_id: null,
            lease_expires_at: null,
            base_trunk_sha: null,
            head_commit_sha: null,
            stage_verified_sha: null,
            plan_sha256: null,
            stage_url: null,
            rollback_target_sha: null,
            min_compatible_rollback_sha: null,
            has_contract_migration: false,
            premerge_verdict_json: null,
            resume_at: null,
            created_at: oldIso,
            updated_at: new Date().toISOString()
          },
          package: {
            id: crypto.randomUUID(),
            project_id: crypto.randomUUID(),
            key: "PKG-WQ-NULL",
            title: "No resume_at quota wait",
            plan_path: repo.planRelPath,
            audit_path: null,
            status: "WAITING_QUOTA",
            priority_score: 10,
            destructive_gate: false,
            created_at: oldIso,
            updated_at: oldIso
          },
          project: {
            id: crypto.randomUUID(),
            slug: "b6-proj",
            name: "B6 Project",
            stage_url_template: null,
            active_staging_run_id: null,
            last_event_seq: 1,
            created_at: oldIso
          },
          checkpoints: [],
          external_gates: [],
          latest_event: null
        },
        {
          run: {
            id: "66666666-2222-4333-8444-555555555555",
            package_id: crypto.randomUUID(),
            project_id: crypto.randomUUID(),
            status: "WAITING_QUOTA",
            attempt_no: 1,
            revision_no: 0,
            runner_id: null,
            lease_expires_at: null,
            base_trunk_sha: null,
            head_commit_sha: null,
            stage_verified_sha: null,
            plan_sha256: null,
            stage_url: null,
            rollback_target_sha: null,
            min_compatible_rollback_sha: null,
            has_contract_migration: false,
            premerge_verdict_json: null,
            resume_at: futureResumeIso,
            created_at: oldIso,
            updated_at: oldIso
          },
          package: {
            id: crypto.randomUUID(),
            project_id: crypto.randomUUID(),
            key: "PKG-WQ-LONG",
            title: "Exceeded max_quota_wait_minutes",
            plan_path: repo.planRelPath,
            audit_path: null,
            status: "WAITING_QUOTA",
            priority_score: 10,
            destructive_gate: false,
            created_at: oldIso,
            updated_at: oldIso
          },
          project: {
            id: crypto.randomUUID(),
            slug: "b6-proj",
            name: "B6 Project",
            stage_url_template: null,
            active_staging_run_id: null,
            last_event_seq: 1,
            created_at: oldIso
          },
          checkpoints: [],
          external_gates: [],
          latest_event: null
        }
      ]
    });

    const baseCfg = repo.makeRunnerConfig("b6-proj");
    const daemon = new ShipQueueDaemon({
      config: {
        ...baseCfg,
        routing: {
          preferred_review_families: 2,
          min_independent_review_families: 1,
          max_quota_wait_minutes: 5,
          escalation_after_failures: 2
        },
        telegram: { allowed_chat_ids: [777] }
      },
      apiClient: baseApi.client,
      quotaManager: qm,
      telegramClient: mockTgClient
    });

    const notified1 = await daemon.checkQuotaAttentionAndNotify();
    expect(notified1).toBe(true);
    expect(sentNotifications.some((t) => t.includes("PKG-WQ-NULL"))).toBe(true);
    expect(sentNotifications.some((t) => t.includes("PKG-WQ-LONG"))).toBe(true);

    // Deduplicated on repeated call
    const countAfter1 = sentNotifications.length;
    const notified2 = await daemon.checkQuotaAttentionAndNotify();
    expect(notified2).toBe(false);
    expect(sentNotifications).toHaveLength(countAfter1);
  });

  it("B7 (runner): StageAdapter releases lease on lock_busy, daemon supports self_improve.auto_apply, and passes SHIPQUEUE_DRAIN_TIMEOUT_MIN to ship_cmd/post_ship_cmd", async () => {
    const repo = await createTempGitRepoWithPlan({
      planMarkdown: "# Self Improve\n\n### [ ] Фаза 1 - Fix parser\n"
    });
    tempDirs.push(repo.rootDir);
    const headSha = await getHeadSha(repo.repoDir);
    const nowIso = new Date().toISOString();

    // 1. StageAdapter lock_busy calls transition with release_lease: true
    const busyApi = createInMemoryRunnerApi({
      projectSlug: "shipqueue",
      planPath: repo.planRelPath,
      initialStatusOverride: "READY_FOR_STAGING"
    });
    let releaseLeaseSent = false;
    busyApi.client.acquireStagingLock = async () => ({ acquired: false });
    const origBusyTrans = busyApi.client.transition.bind(busyApi.client);
    busyApi.client.transition = async (req) => {
      if (req.release_lease === true) {
        releaseLeaseSent = true;
      }
      return origBusyTrans(req);
    };

    const stageAdapter = new StageAdapter();
    const busyRes = await stageAdapter.deploy({
      apiClient: busyApi.client,
      project: {
        id: busyApi.projectId,
        slug: "shipqueue",
        name: "ShipQueue",
        stage_url_template: null,
        active_staging_run_id: crypto.randomUUID(),
        last_event_seq: 0,
        created_at: nowIso
      },
      pkg: {
        id: busyApi.packageId,
        project_id: busyApi.projectId,
        key: "auto-incident-test-12345678",
        title: "Auto incident fix",
        plan_path: "inline://auto-incident-test-12345678.md",
        audit_path: null,
        status: "READY_FOR_STAGING",
        priority_score: 50,
        destructive_gate: false,
        created_at: nowIso,
        updated_at: nowIso
      },
      run: {
        id: busyApi.runId,
        package_id: busyApi.packageId,
        project_id: busyApi.projectId,
        status: "READY_FOR_STAGING",
        attempt_no: 1,
        revision_no: 0,
        runner_id: "r1",
        lease_expires_at: nowIso,
        base_trunk_sha: headSha,
        head_commit_sha: headSha,
        stage_verified_sha: null,
        plan_sha256: null,
        stage_url: null,
        rollback_target_sha: null,
        min_compatible_rollback_sha: null,
        has_contract_migration: false,
        premerge_verdict_json: GREEN_VERDICT,
        created_at: nowIso,
        updated_at: nowIso
      },
      projectConfig: repo.makeRunnerConfig("shipqueue").projects.shipqueue!,
      worktreePath: repo.repoDir,
      headCommitSha: headSha,
      premergeVerdict: GREEN_VERDICT
    });
    expect(busyRes.outcome).toBe("lock_busy");
    expect(releaseLeaseSent).toBe(true);

    // 2. ShipQueueDaemon auto-applies self-improve package when self_improve.auto_apply === true and forwards SHIPQUEUE_DRAIN_TIMEOUT_MIN
    const scriptsDir = await fs.mkdtemp(path.join(os.tmpdir(), "sq-b7-scripts-"));
    tempDirs.push(scriptsDir);
    const envDumpFile = path.join(scriptsDir, "drain-env.log");
    const stageScript = await writeExecutable(
      scriptsDir,
      "stage.sh",
      '#!/bin/sh\nprintf "STAGE_VERIFIED_SHA=%s\\nSTAGE_URL=https://stage.example.test\\n" "$SHIPQUEUE_HEAD_COMMIT_SHA" > "$SHIPQUEUE_OUTPUT"\n'
    );
    const shipScript = await writeExecutable(
      scriptsDir,
      "ship.sh",
      `#!/bin/sh\nprintf "SHIP_DRAIN=%s\\n" "$SHIPQUEUE_DRAIN_TIMEOUT_MIN" >> "${envDumpFile}"\nprintf "STATUS=ok\\n" > "$SHIPQUEUE_OUTPUT"\n`
    );
    const postShipScript = await writeExecutable(
      scriptsDir,
      "post-ship.sh",
      `#!/bin/sh\nprintf "POST_DRAIN=%s\\n" "$SHIPQUEUE_DRAIN_TIMEOUT_MIN" >> "${envDumpFile}"\n`
    );

    const siApi = createInMemoryRunnerApi({
      projectSlug: "shipqueue",
      planPath: repo.planRelPath,
      initialStatusOverride: "READY_FOR_STAGING"
    });
    let autoApplyDecisions = 0;
    siApi.client.decideRun = async (payload) => {
      if (payload.action === "ship") {
        autoApplyDecisions += 1;
      }
      return { idempotent: false };
    };

    let claimStep = 0;
    siApi.client.claim = async (): Promise<ClaimedWorkResponse | { claimed: false }> => {
      claimStep += 1;
      const mode = claimStep === 1 ? "stage" : claimStep === 2 ? "ship" : null;
      if (!mode) return { claimed: false };
      return {
        claimed: true,
        mode,
        run: {
          id: siApi.runId,
          package_id: siApi.packageId,
          project_id: siApi.projectId,
          status: mode === "stage" ? "READY_FOR_STAGING" : "SHIPPING",
          attempt_no: 1,
          revision_no: 0,
          runner_id: "r1",
          lease_expires_at: new Date(Date.now() + 60_000).toISOString(),
          base_trunk_sha: headSha,
          head_commit_sha: headSha,
          stage_verified_sha: mode === "ship" ? headSha : null,
          plan_sha256: null,
          stage_url: null,
          rollback_target_sha: null,
          min_compatible_rollback_sha: null,
          has_contract_migration: false,
          premerge_verdict_json: GREEN_VERDICT,
          created_at: nowIso,
          updated_at: nowIso
        },
        package: {
          id: siApi.packageId,
          project_id: siApi.projectId,
          key: "auto-incident-json-12345678",
          title: "Self-improve auto_apply test",
          plan_path: repo.planRelPath,
          audit_path: null,
          status: mode === "stage" ? "READY_FOR_STAGING" : "SHIPPING",
          priority_score: 50,
          destructive_gate: false,
          created_at: nowIso,
          updated_at: nowIso
        },
        project: {
          id: siApi.projectId,
          slug: "shipqueue",
          name: "ShipQueue",
          stage_url_template: "https://stage.example.test",
          active_staging_run_id: null,
          last_event_seq: 0,
          created_at: nowIso
        },
        revision_draft: [],
        checkpoints: [],
        approved_protected_commit_sha: null
      };
    };

    const baseRunnerCfg: RunnerConfig = {
      ...repo.makeRunnerConfig("shipqueue", {
        trusted_scripts: {
          stage_cmd: stageScript,
          ship_cmd: shipScript,
          post_ship_cmd: postShipScript
        }
      }),
      self_improve: {
        enabled: true,
        auto_apply: true,
        incident_threshold: 2,
        draining_timeout_min: 22
      }
    };

    const daemon = new ShipQueueDaemon({
      config: baseRunnerCfg,
      apiClient: siApi.client,
      prodAdapter: new ShellProdAdapter()
    });

    await daemon.tickOnce(); // stage -> auto_apply decideRun("ship")
    expect(autoApplyDecisions).toBe(1);

    await daemon.tickOnce(); // ship -> ship_cmd + post_ship_cmd with SHIPQUEUE_DRAIN_TIMEOUT_MIN=22
    const envDump = await fs.readFile(envDumpFile, "utf8");
    expect(envDump).toContain("SHIP_DRAIN=22");
    expect(envDump).toContain("POST_DRAIN=22");
  });

  it("B8: markPhaseCompleted marks [ ] -> [x] on both prefix ('### [ ] Фаза 1 ...') and suffix ('## Фаза 2 - [ ]') headings", () => {
    const md = [
      "# Technical Plan",
      "",
      "### [ ] Фаза 1 - Fix prefix parser",
      "- Step A",
      "",
      "## `[ ]` Phase 2: Backticked prefix",
      "- Step B",
      "",
      "## Фаза 3. Suffix heading - [ ]",
      "- Step C"
    ].join("\n");

    const open1 = parseOpenPhases(md);
    expect(open1).toHaveLength(3);

    const after1 = markPhaseCompleted(md, open1[0]!);
    expect(after1).toContain("### [x] Фаза 1 - Fix prefix parser");

    const open2 = parseOpenPhases(after1);
    expect(open2).toHaveLength(2);
    const after2 = markPhaseCompleted(after1, open2[0]!);
    expect(after2).toContain("## `[x]` Phase 2: Backticked prefix");

    const open3 = parseOpenPhases(after2);
    expect(open3).toHaveLength(1);
    const after3 = markPhaseCompleted(after2, open3[0]!);
    expect(after3).toContain("## Фаза 3. Suffix heading - [x]");
    expect(parseOpenPhases(after3)).toHaveLength(0);
  });

  it("Round1-S1c: HarnessRunner redacts secrets in EXECUTING/REVIEW/PREMERGE prompts, omits raw cmd in retry feedback, and keeps disk plan uncorrupted", async () => {
    const promptSecret = `sq_prompt_canary_${crypto.randomBytes(8).toString("hex")}`;
    const rawCmdMarker = "RAW_SHELL_SECRET_CMD_TOKEN_777";
    const repo = await createTempGitRepoWithPlan({
      planMarkdown: [
        "# Feature Plan",
        `Context note: Authorization: Bearer ${promptSecret}`,
        "",
        "## Phase 1. Add module - [ ]",
        "- Create src/mod.ts"
      ].join("\n")
    });
    tempDirs.push(repo.rootDir);

    const capturedPrompts: Array<{ stage: string; prompt: string }> = [];
    let phaseVerifyCount = 0;
    let verifyCount = 0;
    const phaseGateFile = path.join(repo.rootDir, "phase-verify-once.flag");
    const verifyGateFile = path.join(repo.rootDir, "verify-once.flag");

    const baseAdapters = repo.makeMockAdapters({ planPath: repo.planRelPath });
    const origAuditor = baseAdapters.get("mock-deepseek")!;
    baseAdapters.set("mock-deepseek", {
      ...origAuditor,
      async run(input) {
        capturedPrompts.push({ stage: "audit", prompt: input.prompt });
        return origAuditor.run(input);
      }
    });
    baseAdapters.set("mock-codex", {
      name: "mock-codex",
      capabilities: ["audit", "implement", "review"],
      async run(input) {
        capturedPrompts.push({ stage: "implement", prompt: input.prompt });
        await fs.mkdir(path.join(input.cwd, "src"), { recursive: true });
        // Commit/write a line that contains a Bearer token pattern so diffText has it too
        await fs.writeFile(
          path.join(input.cwd, "src/feature.ts"),
          `export const headerSample = "Authorization: Bearer ${promptSecret}";\n`,
          "utf8"
        );
        return {
          stdout: "implemented",
          stderr: "",
          exitCode: 0,
          durationMs: 5,
          model: "gpt-6.1-sol",
          family: "openai"
        };
      }
    });
    const origReviewer = baseAdapters.get("mock-claude")!;
    baseAdapters.set("mock-claude", {
      ...origReviewer,
      async run(input) {
        const isPremerge = input.prompt.toLowerCase().includes("premerge");
        capturedPrompts.push({
          stage: isPremerge ? "premerge" : "review",
          prompt: input.prompt
        });
        return origReviewer.run(input);
      }
    });

    const api = createInMemoryRunnerApi({
      projectSlug: "r1-s1-proj",
      planPath: repo.planRelPath
    });
    const runner = new HarnessRunner({
      apiClient: api.client,
      config: repo.makeRunnerConfig("r1-s1-proj", {
        max_fix_attempts: 2,
        phase_verify_cmds: [
          `if [ ! -f "${phaseGateFile}" ]; then touch "${phaseGateFile}"; echo "pverify fail"; exit 1; fi # ${rawCmdMarker}`
        ],
        verify_cmds: [
          `if [ ! -f "${verifyGateFile}" ]; then touch "${verifyGateFile}"; echo "verify fail"; exit 1; fi # ${rawCmdMarker}`
        ]
      }),
      adapters: baseAdapters,
      secretsToRedact: [promptSecret],
      onVerifyCommandStart: () => {
        verifyCount += 1;
      }
    });

    const outcome = await runner.runOnce();
    phaseVerifyCount = capturedPrompts.filter((p) => p.stage === "implement").length;
    expect(outcome.status).toBe("READY_FOR_STAGING");
    expect(phaseVerifyCount).toBeGreaterThanOrEqual(3);
    expect(verifyCount).toBe(2);

    // Every single LLM prompt (audit, implement, review, premerge) MUST have redacted promptSecret AND omitted rawCmdMarker
    expect(capturedPrompts.some((p) => p.stage === "audit")).toBe(true);
    expect(capturedPrompts.some((p) => p.stage === "implement")).toBe(true);
    expect(capturedPrompts.some((p) => p.stage === "review")).toBe(true);
    expect(capturedPrompts.some((p) => p.stage === "premerge")).toBe(true);
    for (const entry of capturedPrompts) {
      expect(entry.prompt).not.toContain(promptSecret);
      expect(entry.prompt).not.toContain(rawCmdMarker);
    }

    // Verify committed plan file on feature branch marked [x] without overwriting file contents with [REDACTED]
    const showPlan = await runGit(repo.repoDir, [
      "show",
      `${outcome.headCommitSha}:${repo.planRelPath}`
    ]);
    expect(showPlan.stdout).toContain("## Phase 1. Add module - [x]");
    expect(showPlan.stdout).not.toContain("[REDACTED]");
  });

  it("Round1-S3b: analyzePendingMigrations and git diff helpers (-z) catch filenames containing double quotes without C-quoting bypass", async () => {
    const fixture = await createTempGitRepoWithPlan({
      planMarkdown: "# Plan\n- [x] Done\n"
    });
    tempDirs.push(fixture.rootDir);

    await runGit(fixture.repoDir, ["checkout", "-b", "feat-quoted-mig"]);
    const migDir = path.join(fixture.repoDir, "migrations");
    await fs.mkdir(migDir, { recursive: true });

    // 1. Destructive DROP migration with quotes in filename (previously C-quoted by git diff as "\"migrations/0002_\\\"drop\\\".sql\"")
    const quotedDropPath = path.join(migDir, '0002_"drop".sql');
    await fs.writeFile(quotedDropPath, "DROP TABLE legacy_accounts;\n", "utf8");
    await commitAll(fixture.repoDir, "feat: add quoted drop sql migration");

    const dropAnalysis = await analyzePendingMigrations({
      worktreePath: fixture.repoDir,
      baseRef: "main"
    });
    expect(dropAnalysis.hasMigrations).toBe(true);
    expect(dropAnalysis.hasContractMigration).toBe(true);
    expect(dropAnalysis.destructiveGate).toBe(true);
    expect(dropAnalysis.classification.safe).toBe(false);

    // 2. Symlink migration with quotes in filename
    const fixtureLink = await createTempGitRepoWithPlan({
      planMarkdown: "# Plan\n- [x] Done\n"
    });
    tempDirs.push(fixtureLink.rootDir);
    const outsideSql = path.join(fixtureLink.rootDir, "outside.sql");
    await fs.writeFile(outsideSql, "ALTER TABLE items ADD COLUMN c TEXT NULL;\n", "utf8");

    await runGit(fixtureLink.repoDir, ["checkout", "-b", "feat-quoted-link"]);
    const migDir2 = path.join(fixtureLink.repoDir, "migrations");
    await fs.mkdir(migDir2, { recursive: true });
    await fs.symlink(outsideSql, path.join(migDir2, '0002_"link".sql'));
    await fs.mkdir(path.join(fixtureLink.repoDir, "infra/deploy"), { recursive: true });
    await fs.writeFile(
      path.join(fixtureLink.repoDir, 'infra/deploy/"prod".sh'),
      "#!/bin/sh\n",
      "utf8"
    );
    await commitAll(fixtureLink.repoDir, "feat: add quoted symlink migration and protected file");

    const linkAnalysis = await analyzePendingMigrations({
      worktreePath: fixtureLink.repoDir,
      baseRef: "main"
    });
    expect(linkAnalysis.hasMigrations).toBe(true);
    expect(linkAnalysis.hasContractMigration).toBe(true);
    expect(linkAnalysis.requiresExpandApproval).toBe(false);

    const { getDiffFiles, getDiffEntries } = await import("../engine/git.js");
    const diffFiles = await getDiffFiles(fixtureLink.repoDir, "main");
    expect(diffFiles).toContain('infra/deploy/"prod".sh');
    expect(
      protectedPathsModuleCheck(diffFiles, ["infra/deploy/**"])
    ).toContain('infra/deploy/"prod".sh');

    const diffEntries = await getDiffEntries(fixtureLink.repoDir, "main");
    const symEntry = diffEntries.find((e) => e.path === 'migrations/0002_"link".sql');
    expect(symEntry?.isSymlink).toBe(true);
  });

  it("Round1-S4c: StageAdapter copies valid top-level tmpdir PNGs into 0700 screenshot dir, rejects foreign subdirs/symlinks, and sendPhoto blocks symlinked parent dirs", async () => {
    const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), "sq-r1-s4-"));
    tempDirs.push(rootDir);

    // 1. TelegramBotClient.sendPhoto blocks a regular PNG accessed via a symlinked parent directory
    const realParent = path.join(rootDir, "real-parent");
    await fs.mkdir(realParent, { recursive: true });
    const realPng = path.join(realParent, "shot.png");
    await fs.writeFile(realPng, TINY_VALID_PNG);
    const symParent = path.join(rootDir, "sym-parent");
    await fs.symlink(realParent, symParent);

    let fetchCount = 0;
    const tgClient = new TelegramBotClient({
      token: "test-token-r1-s4",
      apiBaseUrl: "http://127.0.0.1:9999",
      fetchImpl: async () => {
        fetchCount += 1;
        return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), { status: 200 });
      }
    });
    await expect(
      tgClient.sendPhoto({ chatId: 1, photo: path.join(symParent, "shot.png") })
    ).rejects.toThrow();
    expect(fetchCount).toBe(0);

    // 2. StageAdapter.deploy: accepts top-level os.tmpdir() PNG -> copies to 0700 targetScreenshotDir (0600),
    //    and rejects foreign subdir /tmp/sq-r1-s4-.../foreign/mobile.png!
    const topLevelTmpPng = path.join(
      os.tmpdir(),
      `sq-top-desktop-${crypto.randomUUID()}.png`
    );
    await fs.writeFile(topLevelTmpPng, TINY_VALID_PNG);
    const foreignSubdir = path.join(rootDir, "foreign-app");
    await fs.mkdir(foreignSubdir, { recursive: true });
    const foreignMobilePng = path.join(foreignSubdir, "mobile.png");
    await fs.writeFile(foreignMobilePng, TINY_VALID_PNG);

    try {
      const targetShotDir = path.join(rootDir, "shipqueue-screenshots");
      const headSha = "abcdef1234567890abcdef1234567890abcdef12";
      const stageScript = await writeExecutable(
        rootDir,
        "stage.sh",
        [
          "#!/bin/sh",
          `printf 'STAGE_VERIFIED_SHA=%s\\n' "${headSha}" >> "$SHIPQUEUE_OUTPUT"`,
          `printf 'STAGE_URL=https://stage.example.test\\n' >> "$SHIPQUEUE_OUTPUT"`,
          `printf 'SCREENSHOT_DESKTOP_PATH=%s\\n' "${topLevelTmpPng}" >> "$SHIPQUEUE_OUTPUT"`,
          `printf 'SCREENSHOT_MOBILE_PATH=%s\\n' "${foreignMobilePng}" >> "$SHIPQUEUE_OUTPUT"`
        ].join("\n")
      );
      const wtDir = path.join(rootDir, "wt");
      await fs.mkdir(wtDir, { recursive: true });

      const uploadedKinds: string[] = [];
      let savedStagingPayload: Record<string, unknown> | null = null;
      const api = createInMemoryRunnerApi({
        projectSlug: "r1-s4-stage",
        planPath: "plans/1.md",
        initialStatusOverride: "READY_FOR_STAGING"
      });
      const origTrans = api.client.transition.bind(api.client);
      api.client.transition = async (req) => {
        if (req.checkpoint?.step_key === "staging") {
          savedStagingPayload = req.checkpoint.payload_json ?? null;
        }
        return origTrans(req);
      };
      api.client.uploadRunArtifact = async (input) => {
        uploadedKinds.push(input.kind);
        return {
          artifact: {
            id: `art-${input.kind}`,
            run_id: input.run_id,
            kind: input.kind,
            mime_type: "image/png",
            size_bytes: TINY_VALID_PNG.length,
            created_at: new Date().toISOString()
          }
        };
      };

      const nowIso = new Date().toISOString();
      const repoHelper = await createTempGitRepoWithPlan({ planMarkdown: "# Plan\n" });
      tempDirs.push(repoHelper.rootDir);

      const stageAdapter = new StageAdapter();
      const res = await stageAdapter.deploy({
        apiClient: api.client,
        project: {
          id: api.projectId,
          slug: "r1-s4-stage",
          name: "R1 S4",
          stage_url_template: null,
          active_staging_run_id: null,
          last_event_seq: 0,
          created_at: nowIso
        },
        pkg: {
          id: api.packageId,
          project_id: api.projectId,
          key: "PKG-R1-S4",
          title: "Stage screenshot confinement",
          plan_path: "plans/1.md",
          audit_path: null,
          status: "READY_FOR_STAGING",
          priority_score: 10,
          destructive_gate: false,
          created_at: nowIso,
          updated_at: nowIso
        },
        run: {
          id: api.runId,
          package_id: api.packageId,
          project_id: api.projectId,
          status: "READY_FOR_STAGING",
          attempt_no: 1,
          revision_no: 0,
          runner_id: "r1",
          lease_expires_at: nowIso,
          base_trunk_sha: headSha,
          head_commit_sha: headSha,
          stage_verified_sha: null,
          plan_sha256: null,
          stage_url: null,
          rollback_target_sha: null,
          min_compatible_rollback_sha: null,
          has_contract_migration: false,
          premerge_verdict_json: { ...GREEN_VERDICT, user_visible_changes: true },
          created_at: nowIso,
          updated_at: nowIso
        },
        projectConfig: repoHelper.makeRunnerConfig("r1-s4-stage", {
          trusted_scripts: { stage_cmd: stageScript }
        }).projects["r1-s4-stage"]!,
        worktreePath: wtDir,
        headCommitSha: headSha,
        premergeVerdict: { ...GREEN_VERDICT, user_visible_changes: true },
        screenshotOutputDir: targetShotDir,
        screenshotCapturer: { async capture() { return { warnings: [] }; } }
      });

      expect(res.outcome).toBe("awaiting_acceptance");
      // Foreign subdir mobile screenshot MUST be rejected, only top-level desktop copied into targetShotDir
      expect(uploadedKinds).toEqual(["screenshot_desktop"]);
      if (res.outcome === "awaiting_acceptance") {
        expect(res.brief.screenshots.mobilePath).toBeUndefined();
        expect(res.brief.screenshots.desktopPath).toBeDefined();
        const realTargetDir = await fs.realpath(targetShotDir);
        expect(res.brief.screenshots.desktopPath!.startsWith(`${realTargetDir}${path.sep}`)).toBe(
          true
        );
        const dirStat = await fs.lstat(targetShotDir);
        expect(dirStat.mode & 0o077).toBe(0);
        const copiedStat = await fs.lstat(res.brief.screenshots.desktopPath!);
        expect(copiedStat.mode & 0o077).toBe(0);
      }
      expect(savedStagingPayload?.screenshots_mobile).toBeNull();

      // 3. ShipQueueDaemon rejects foreign /tmp/ subdir screenshots (os.tmpdir() wide allowlist removed!)
      const sentPhotos: string[] = [];
      const daemon = new ShipQueueDaemon({
        config: {
          ...repoHelper.makeRunnerConfig("r1-s4-stage"),
          telegram: { allowed_chat_ids: [202] }
        },
        apiClient: {
          ...api.client,
          getPendingCards: async () => ({
            cards: [
              {
                run: {
                  id: crypto.randomUUID(),
                  package_id: api.packageId,
                  project_id: api.projectId,
                  status: "AWAITING_ACCEPTANCE",
                  attempt_no: 1,
                  revision_no: 0,
                  runner_id: null,
                  lease_expires_at: null,
                  base_trunk_sha: headSha,
                  head_commit_sha: headSha,
                  stage_verified_sha: headSha,
                  plan_sha256: null,
                  stage_url: "https://stage.example.test",
                  rollback_target_sha: null,
                  min_compatible_rollback_sha: null,
                  has_contract_migration: false,
                  premerge_verdict_json: { ...GREEN_VERDICT, user_visible_changes: true },
                  created_at: nowIso,
                  updated_at: nowIso
                },
                package: {
                  id: api.packageId,
                  project_id: api.projectId,
                  key: "PKG-R1-S4",
                  title: "Daemon confinement",
                  plan_path: "plans/1.md",
                  audit_path: null,
                  status: "AWAITING_ACCEPTANCE",
                  priority_score: 10,
                  destructive_gate: false,
                  created_at: nowIso,
                  updated_at: nowIso
                },
                project: {
                  id: api.projectId,
                  slug: "r1-s4-stage",
                  name: "R1 S4",
                  stage_url_template: null,
                  active_staging_run_id: null,
                  last_event_seq: 1,
                  created_at: nowIso
                },
                checkpoints: [
                  {
                    step_key: "staging",
                    commit_sha: headSha,
                    payload_json: {
                      screenshots_desktop: foreignMobilePng,
                      screenshots_mobile:
                        res.outcome === "awaiting_acceptance"
                          ? res.brief.screenshots.desktopPath
                          : null
                    }
                  }
                ],
                external_gates: [],
                latest_event: null
              }
            ]
          })
        },
        screenshotOutputDir: targetShotDir,
        telegramClient: {
          async sendPhoto(opts: { photo: string }) {
            sentPhotos.push(opts.photo);
            return { message_id: 1 };
          },
          async sendMessage() {
            return { message_id: 2 };
          }
        } as unknown as TelegramBotClient
      });

      await daemon.dispatchPendingCards();
      expect(sentPhotos).not.toContain(foreignMobilePng);
      expect(sentPhotos).toHaveLength(1);
    } finally {
      await fs.rm(topLevelTmpPng, { force: true }).catch(() => undefined);
    }
  });

  it("Round1-B2b: executeStageForRun syncs actual git branch HEAD when run.head_commit_sha is stale after manual rebase", async () => {
    const repo = await createTempGitRepoWithPlan({
      planMarkdown: "# Plan\n- [x] Done\n"
    });
    tempDirs.push(repo.rootDir);

    const baseSha = await getHeadSha(repo.repoDir);
    const runId = "77777777-2222-4333-8444-555555555555";
    const branchName = `shipqueue/pkg-01-a1-${runId.slice(0, 8)}`;

    await runGit(repo.repoDir, ["checkout", "-b", branchName]);
    await fs.mkdir(path.join(repo.repoDir, "src"), { recursive: true });
    await fs.writeFile(path.join(repo.repoDir, "src/a.ts"), "export const a = 1;\n", "utf8");
    const staleShaBeforeManualRebase = await commitAll(repo.repoDir, "feat: initial branch commit");

    // Owner manually adds/rebases commit on branchName before resuming into STAGING
    await fs.writeFile(path.join(repo.repoDir, "src/a.ts"), "export const a = 2;\n", "utf8");
    const actualBranchHeadSha = await commitAll(repo.repoDir, "feat: manual conflict resolution");
    await runGit(repo.repoDir, ["checkout", "main"]);

    const scriptsDir = await fs.mkdtemp(path.join(os.tmpdir(), "sq-r1-b2-stage-"));
    tempDirs.push(scriptsDir);
    const stageScript = await writeExecutable(
      scriptsDir,
      "stage.sh",
      [
        "#!/bin/sh",
        'ACTUAL_SHA="$(git -C "$SHIPQUEUE_WORKTREE_PATH" rev-parse HEAD)"',
        'printf "STAGE_VERIFIED_SHA=%s\\nSTAGE_URL=https://stage.example.test\\n" "$ACTUAL_SHA" > "$SHIPQUEUE_OUTPUT"'
      ].join("\n")
    );

    const api = createInMemoryRunnerApi({
      projectSlug: "r1-b2-stage",
      planPath: repo.planRelPath,
      runId,
      initialStatusOverride: "STAGING"
    });
    const recordedTransitions: Array<{ to_status: string; head_commit_sha?: string | null }> = [];
    const origTrans = api.client.transition.bind(api.client);
    api.client.transition = async (req) => {
      recordedTransitions.push({
        to_status: req.to_status,
        head_commit_sha: req.head_commit_sha
      });
      return origTrans(req);
    };

    const nowIso = new Date().toISOString();
    api.client.claim = async () => {
      if (api.state.claimedOnce) return { claimed: false };
      api.state.claimedOnce = true;
      return {
        claimed: true,
        mode: "stage",
        run: {
          id: runId,
          package_id: api.packageId,
          project_id: api.projectId,
          status: "STAGING",
          attempt_no: 1,
          revision_no: 0,
          runner_id: "r1",
          lease_expires_at: new Date(Date.now() + 60_000).toISOString(),
          base_trunk_sha: baseSha,
          head_commit_sha: staleShaBeforeManualRebase,
          stage_verified_sha: null,
          plan_sha256: null,
          stage_url: null,
          rollback_target_sha: null,
          min_compatible_rollback_sha: null,
          has_contract_migration: false,
          premerge_verdict_json: GREEN_VERDICT,
          created_at: nowIso,
          updated_at: nowIso
        },
        package: {
          id: api.packageId,
          project_id: api.projectId,
          key: "PKG-01",
          title: "Manual rebase before stage",
          plan_path: repo.planRelPath,
          audit_path: null,
          status: "STAGING",
          priority_score: 10,
          destructive_gate: false,
          created_at: nowIso,
          updated_at: nowIso
        },
        project: {
          id: api.projectId,
          slug: "r1-b2-stage",
          name: "R1 B2 Stage",
          stage_url_template: "https://stage.example.test",
          active_staging_run_id: runId,
          last_event_seq: 0,
          created_at: nowIso
        },
        revision_draft: [],
        checkpoints: [],
        approved_protected_commit_sha: null
      };
    };

    const daemon = new ShipQueueDaemon({
      config: repo.makeRunnerConfig("r1-b2-stage", {
        trusted_scripts: { stage_cmd: stageScript }
      }),
      apiClient: api.client,
      screenshotCapturer: { async capture() { return { warnings: [] }; } }
    });

    const tick = await daemon.tickOnce();
    expect(tick.finalStatus).toBe("AWAITING_ACCEPTANCE");
    expect(
      recordedTransitions.some(
        (t) => t.to_status === "STAGING" && t.head_commit_sha === actualBranchHeadSha
      )
    ).toBe(true);
    expect(
      recordedTransitions.some(
        (t) => t.to_status === "AWAITING_ACCEPTANCE" && t.head_commit_sha === actualBranchHeadSha
      )
    ).toBe(true);
  });

  it("Round2-DS2: classifyQuotaError classifies OpenAI/Codex 'You exceeded your current quota' and 'reached your quota limit' as rate_limit", () => {
    const res1 = classifyQuotaError(
      "Error: You exceeded your current quota, please check your plan and billing details.",
      1
    );
    expect(res1.kind).toBe("rate_limit");

    const res2 = classifyQuotaError(
      "OpenAI API error: You have reached your quota limit for this window. Retry after 120s",
      1
    );
    expect(res2.kind).toBe("rate_limit");
    expect(res2.retryAfterSec).toBe(120);
  });

  it("Round2-DS3: HarnessRunner expands and persists scope_files_json via same-state transition when out-of-scope file has conflict=false", async () => {
    const repo = await createTempGitRepoWithPlan({
      planMarkdown: [
        "# Scope Expansion Plan",
        "",
        "## Phase 1. Edit planned and extra helper - [ ]",
        "- Update planned.ts and extra-helper.ts"
      ].join("\n")
    });
    tempDirs.push(repo.rootDir);

    const adapters = repo.makeMockAdapters({
      planPath: repo.planRelPath,
      onImplement: async (cwd) => {
        await fs.mkdir(path.join(cwd, "src"), { recursive: true });
        await fs.writeFile(path.join(cwd, "src/planned.ts"), "export const p = 1;\n", "utf8");
        await fs.writeFile(
          path.join(cwd, "src/extra-helper.ts"),
          "export const extra = 2;\n",
          "utf8"
        );
      }
    });
    adapters.set("mock-deepseek", {
      name: "mock-deepseek",
      capabilities: ["audit", "review"],
      async run() {
        return {
          stdout: JSON.stringify({
            status: "ready",
            plan_path: repo.planRelPath,
            scope_files: ["src/planned.ts"],
            tier: "standard",
            local_eligible: false,
            open_questions: []
          }),
          stderr: "",
          exitCode: 0,
          durationMs: 5,
          model: "deepseek-reasoner",
          family: "deepseek"
        };
      }
    });

    const api = createInMemoryRunnerApi({
      projectSlug: "r2-scope-expand",
      planPath: repo.planRelPath
    });
    let checkScopeCalls = 0;
    api.client.checkScope = async (input) => {
      checkScopeCalls += 1;
      return {
        conflict: false,
        out_of_scope_files: input.changed_files.filter((f) => f !== "src/planned.ts"),
        conflicting_files: [],
        conflicting_run_ids: [],
        merged_scope_files: []
      };
    };

    const scopeUpdatesDuringExecuting: string[][] = [];
    const origTransition = api.client.transition.bind(api.client);
    api.client.transition = async (req) => {
      if (req.to_status === "EXECUTING" && req.scope_files_json && !req.checkpoint) {
        scopeUpdatesDuringExecuting.push([...req.scope_files_json]);
      }
      return origTransition(req);
    };

    const runner = new HarnessRunner({
      apiClient: api.client,
      config: repo.makeRunnerConfig("r2-scope-expand"),
      adapters
    });

    const outcome = await runner.runOnce();
    expect(outcome.status).toBe("READY_FOR_STAGING");
    // Once expanded on the post-exec check, pre-commit check sees updated auditScopeFiles and does not re-call checkScope
    expect(checkScopeCalls).toBe(1);
    expect(scopeUpdatesDuringExecuting).toEqual([["src/extra-helper.ts", "src/planned.ts"]]);
  });

  it("Round2-DS5: providerPoolSchema supports explicit reserve flag and validateProviderPoolsZarubin honors reserve override", () => {
    const openaiPrimary = providerPoolSchema.parse({
      id: "codex-main",
      adapter: "codex",
      family: "openai",
      models_by_tier: { standard: "gpt-example" },
      roles: ["implement", "review", "premerge"],
      priority: 10
    });
    const anthropicExplicitReserve = providerPoolSchema.parse({
      id: "claude-reserve-low-prio-num",
      adapter: "claude",
      family: "anthropic",
      models_by_tier: { standard: "claude-example" },
      roles: ["implement", "review", "premerge"],
      priority: 40,
      reserve: true
    });

    expect(anthropicExplicitReserve.reserve).toBe(true);
    // With reserve: true on anthropic (despite priority 40 < 80), primary failover chain is [openai], leaving anthropic for independent cloud review/premerge
    expect(() =>
      validateProviderPoolsZarubin([openaiPrimary, anthropicExplicitReserve])
    ).not.toThrow();

    // Conversely, reserve: false on priority 85 forces pool into primary implement failover chain -> leaves 0 independent cloud review families
    const anthropicExplicitPrimaryHighNum = providerPoolSchema.parse({
      ...anthropicExplicitReserve,
      priority: 85,
      reserve: false
    });
    expect(() =>
      validateProviderPoolsZarubin([openaiPrimary, anthropicExplicitPrimaryHighNum])
    ).toThrow(ZarubinViolationError);
  });
});

function protectedPathsModuleCheck(files: readonly string[], patterns: readonly string[]): string[] {
  return matchProtectedPathsForTest(files, patterns);
}

