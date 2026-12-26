import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { PremergeVerdict } from "@shipqueue/contracts";
import type { AgentAdapter } from "../adapters/index.js";
import { ShipQueueDaemon } from "../daemon.js";
import {
  StageAdapter,
  evaluateAutoShipEligibility,
  executeShipFlow
} from "../deploy/index.js";
import { commitAll, getHeadSha, runGit } from "../engine/git.js";
import { HarnessRunner } from "../engine/harness.js";
import { createInMemoryRunnerApi, createTempGitRepoWithPlan } from "./test-helpers.js";

function makeGreenVerdict(overrides: Partial<PremergeVerdict> = {}): PremergeVerdict {
  return {
    regression: { status: "pass", evidence: "all tests passed" },
    side_effects: { status: "pass", evidence: "contracts intact" },
    think_ahead: { status: "pass", evidence: "edge cases verified" },
    compatibility: { status: "pass", evidence: "expand-only compatible" },
    floor_guard: { status: "pass", exit_code: 0, notes: [] },
    user_visible_changes: true,
    ...overrides
  };
}

async function writeExecutableScript(
  dir: string,
  name: string,
  body: string
): Promise<{ scriptPath: string; sha256: string }> {
  const scriptPath = path.join(dir, name);
  await fs.writeFile(scriptPath, body, { encoding: "utf8", mode: 0o700 });
  const sha256 = crypto.createHash("sha256").update(body, "utf8").digest("hex");
  return { scriptPath, sha256 };
}

describe("Track auto-ship eligibility and autonomous staging/prod self-healing", () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  it("1. evaluateAutoShipEligibility permits UI + expand SQL packages matching auto_ship_patterns while blocking destructive_gate, contract SQL, protected_paths, and non-matching packages", () => {
    const sha = "a".repeat(40);
    const projectConfig = {
      acceptance_policy: "auto_ship_safe" as const,
      auto_ship_packages: ["track1-*", "track2-*"],
      auto_approve_expand_migrations: true,
      ui_path_patterns: ["**/*.tsx"],
      protected_paths: ["infra/**"]
    };

    const allowed = evaluateAutoShipEligibility({
      projectSlug: "acme-app",
      packageKey: "track1-m01",
      projectConfig,
      premergeVerdict: makeGreenVerdict({ user_visible_changes: true }),
      headCommitSha: sha,
      stageVerifiedSha: sha,
      destructiveGate: false,
      hasContractMigration: false,
      migrationFiles: ["packages/db/migrations/0189_entitlements.sql"],
      changedFiles: [
        "apps/web/app/dashboard/page.tsx",
        "packages/db/migrations/0189_entitlements.sql"
      ]
    });
    expect(allowed.eligible).toBe(true);
    expect(allowed.autoApproveExpandMigrations).toBe(true);

    // Non-matching Track 3 UI package falls back to manual under auto_ship_patterns
    const nonMatching = evaluateAutoShipEligibility({
      projectSlug: "acme-app",
      packageKey: "track3-p01",
      projectConfig,
      premergeVerdict: makeGreenVerdict({ user_visible_changes: true }),
      headCommitSha: sha,
      stageVerifiedSha: sha,
      destructiveGate: false,
      hasContractMigration: false,
      migrationFiles: [],
      changedFiles: ["apps/web/app/list/page.tsx"]
    });
    expect(nonMatching.eligible).toBe(false);

    // Destructive gate (track2-v15) is strictly blocked from auto-ship
    const destructiveBlocked = evaluateAutoShipEligibility({
      projectSlug: "acme-app",
      packageKey: "track2-v15",
      projectConfig,
      premergeVerdict: makeGreenVerdict(),
      headCommitSha: sha,
      stageVerifiedSha: sha,
      destructiveGate: true,
      hasContractMigration: false,
      migrationFiles: [],
      changedFiles: ["apps/web/lib/cutover.ts"]
    });
    expect(destructiveBlocked.eligible).toBe(false);

    // Unapproved protected_paths are strictly blocked unless approvedProtectedCommitSha matches headCommitSha
    const protectedBlocked = evaluateAutoShipEligibility({
      projectSlug: "acme-app",
      packageKey: "track1-m04",
      projectConfig,
      premergeVerdict: makeGreenVerdict(),
      headCommitSha: sha,
      stageVerifiedSha: sha,
      destructiveGate: false,
      hasContractMigration: false,
      migrationFiles: [],
      changedFiles: ["infra/selfhost/deploy.sh"]
    });
    expect(protectedBlocked.eligible).toBe(false);

    const protectedApproved = evaluateAutoShipEligibility({
      projectSlug: "acme-app",
      packageKey: "track1-m04",
      projectConfig,
      premergeVerdict: makeGreenVerdict(),
      headCommitSha: sha,
      stageVerifiedSha: sha,
      approvedProtectedCommitSha: sha,
      destructiveGate: false,
      hasContractMigration: false,
      migrationFiles: [],
      changedFiles: ["infra/selfhost/deploy.sh"]
    });
    expect(protectedApproved.eligible).toBe(true);
  });

  it("2. schedules automatic backoff retry for transient preflight errors (git_push_failed) and exhausts cleanly to BLOCKED", async () => {
    const fixture = await createTempGitRepoWithPlan({ planMarkdown: "# Plan\n- [x] Done\n" });
    tempDirs.push(fixture.rootDir);

    const scriptsDir = await fs.mkdtemp(path.join(os.tmpdir(), "sq-scripts-transient-"));
    tempDirs.push(scriptsDir);

    const { scriptPath, sha256 } = await writeExecutableScript(
      scriptsDir,
      "transient-push-fail.sh",
      [
        "#!/bin/sh",
        'printf "DEPLOY_START=0\\nSTATUS=preflight_blocked\\nREASON=git_push_failed\\n" > "$SHIPQUEUE_OUTPUT"',
        "exit 3"
      ].join("\n")
    );

    const headSha = await getHeadSha(fixture.repoDir);
    const { client, state, runId, projectId, packageId } = createInMemoryRunnerApi({
      projectSlug: "demo-transient",
      planPath: fixture.planRelPath,
      initialStatusOverride: "SHIPPING",
      enforceStateMachine: true
    });
    const savedDrafts: unknown[] = [];
    client.putRevisionDraft = async (input) => {
      savedDrafts.push(input);
      return {
        run_id: input.run_id,
        chat_id: input.chat_id,
        items: input.items,
        updated_at: new Date().toISOString()
      };
    };

    const config = fixture.makeRunnerConfig("demo-transient", {
      max_ship_transient_retries: 2,
      ship_retry_backoff_sec: 15,
      auto_heal_ship_failures: true,
      max_ship_heal_rounds: 2,
      trusted_scripts: {
        ship_cmd: scriptPath,
        ship_cmd_sha256: sha256
      }
    });

    const nowIso = new Date().toISOString();
    const basePkg = {
      id: packageId,
      project_id: projectId,
      key: "track1-m02",
      title: "Transient push test",
      plan_path: fixture.planRelPath,
      audit_path: null,
      status: "SHIPPING" as const,
      priority_score: 100,
      destructive_gate: false,
      created_at: nowIso,
      updated_at: nowIso
    };
    const baseProj = {
      id: projectId,
      slug: "demo-transient",
      name: "Demo Transient",
      stage_url_template: null,
      active_staging_run_id: runId,
      last_event_seq: 0,
      created_at: nowIso
    };

    const res1 = await executeShipFlow({
      apiClient: client,
      project: baseProj,
      pkg: basePkg,
      run: {
        id: runId,
        package_id: packageId,
        project_id: projectId,
        status: "SHIPPING",
        attempt_no: 1,
        revision_no: 0,
        active_pool_id: null,
        active_model: null,
        tier: "standard",
        local_eligible: true,
        quota_origin_status: null,
        resume_at: null,
        base_trunk_sha: headSha,
        head_commit_sha: headSha,
        stage_verified_sha: headSha,
        plan_sha256: null,
        stage_url: null,
        rollback_target_sha: null,
        min_compatible_rollback_sha: null,
        has_contract_migration: false,
        premerge_verdict_json: makeGreenVerdict(),
        scope_files_json: null,
        executor_families_json: [],
        lease_expires_at: null,
        created_at: nowIso,
        updated_at: nowIso
      },
      projectConfig: config.projects["demo-transient"]!,
      worktreePath: fixture.repoDir,
      checkpoints: []
    });

    expect(res1.status).toBe("SHIP_LOCK_BUSY");
    expect("autoRetrying" in res1 && res1.autoRetrying).toBe(true);
    expect(state.events.some((e) => e.event_type === "ship.auto_retry.scheduled")).toBe(true);

    // When attempt already equals max_ship_transient_retries (2) and max_ship_heal_rounds=0 -> exhausts to BLOCKED
    state.currentStatus = "SHIPPING";
    const resExhausted = await executeShipFlow({
      apiClient: client,
      project: baseProj,
      pkg: basePkg,
      run: {
        id: runId,
        package_id: packageId,
        project_id: projectId,
        status: "SHIPPING",
        attempt_no: 1,
        revision_no: 0,
        active_pool_id: null,
        active_model: null,
        tier: "standard",
        local_eligible: true,
        quota_origin_status: null,
        resume_at: null,
        base_trunk_sha: headSha,
        head_commit_sha: headSha,
        stage_verified_sha: headSha,
        plan_sha256: null,
        stage_url: null,
        rollback_target_sha: null,
        min_compatible_rollback_sha: null,
        has_contract_migration: false,
        premerge_verdict_json: makeGreenVerdict(),
        scope_files_json: null,
        executor_families_json: [],
        lease_expires_at: null,
        created_at: nowIso,
        updated_at: nowIso
      },
      projectConfig: config.projects["demo-transient"]!,
      worktreePath: fixture.repoDir,
      checkpoints: [
        {
          step_key: "ship_auto_retry",
          commit_sha: headSha,
          payload_json: { attempt: 2, max_attempts: 2 }
        }
      ]
    });
    expect(resExhausted.status).toBe("BLOCKED");
    expect(savedDrafts).toHaveLength(0);
    expect(state.events.some((e) => e.event_type === "ship.auto_heal.exhausted")).toBe(true);

    // Unrecoverable prod status drift (rc=4) is infra-only and must block immediately without queuing AI code revision
    const statusDriftScript = await writeExecutableScript(
      scriptsDir,
      "status-drift-rc4.sh",
      [
        "#!/bin/sh",
        'printf "DEPLOY_START=0\\nSTATUS=preflight_blocked\\nREASON=handoff_status_failed_rc_4\\n" > "$SHIPQUEUE_OUTPUT"',
        "exit 3"
      ].join("\n")
    );
    const driftConfig = fixture.makeRunnerConfig("demo-transient", {
      max_ship_transient_retries: 2,
      auto_heal_ship_failures: true,
      max_ship_heal_rounds: 2,
      trusted_scripts: {
        ship_cmd: statusDriftScript.scriptPath,
        ship_cmd_sha256: statusDriftScript.sha256
      }
    });
    state.currentStatus = "SHIPPING";
    const resDrift = await executeShipFlow({
      apiClient: client,
      project: baseProj,
      pkg: basePkg,
      run: {
        id: runId,
        package_id: packageId,
        project_id: projectId,
        status: "SHIPPING",
        attempt_no: 1,
        revision_no: 0,
        active_pool_id: null,
        active_model: null,
        tier: "standard",
        local_eligible: true,
        quota_origin_status: null,
        resume_at: null,
        base_trunk_sha: headSha,
        head_commit_sha: headSha,
        stage_verified_sha: headSha,
        plan_sha256: null,
        stage_url: null,
        rollback_target_sha: null,
        min_compatible_rollback_sha: null,
        has_contract_migration: false,
        premerge_verdict_json: makeGreenVerdict(),
        scope_files_json: null,
        executor_families_json: [],
        lease_expires_at: null,
        created_at: nowIso,
        updated_at: nowIso
      },
      projectConfig: driftConfig.projects["demo-transient"]!,
      worktreePath: fixture.repoDir,
      checkpoints: []
    });
    expect(resDrift.status).toBe("BLOCKED");
    expect(savedDrafts).toHaveLength(0);
  });

  it("3. routes preflight check failure (handoff_check_failed_rc_1) and non-allowlist SQL (when destructive_gate=false) into REVISION_QUEUED with redacted diagnosis", async () => {
    const fixture = await createTempGitRepoWithPlan({ planMarkdown: "# Plan\n- [x] Done\n" });
    tempDirs.push(fixture.rootDir);

    const baseSha = await getHeadSha(fixture.repoDir);

    // Add a non-allowlist SQL migration in a branch commit while destructive_gate = false
    const migDir = path.join(fixture.repoDir, "migrations");
    await fs.mkdir(migDir, { recursive: true });
    await fs.writeFile(
      path.join(migDir, "0099_bad_idx.sql"),
      'CREATE INDEX "existing_users_idx" ON "public"."users" ("email");\n',
      "utf8"
    );
    const branchSha = await commitAll(fixture.repoDir, "feat: accidentally non-concurrent index");

    const scriptsDir = await fs.mkdtemp(path.join(os.tmpdir(), "sq-scripts-heal-"));
    tempDirs.push(scriptsDir);
    const { scriptPath, sha256 } = await writeExecutableScript(
      scriptsDir,
      "ok-ship.sh",
      '#!/bin/sh\nprintf "STATUS=ok\\nDEPLOY_START=1\\n" > "$SHIPQUEUE_OUTPUT"\nexit 0\n'
    );

    const { client, state, runId, projectId, packageId } = createInMemoryRunnerApi({
      projectSlug: "demo-sql-heal",
      planPath: fixture.planRelPath,
      initialStatusOverride: "SHIPPING",
      enforceStateMachine: true
    });
    const drafts: Array<{ items: unknown[] }> = [];
    client.putRevisionDraft = async (input) => {
      drafts.push({ items: input.items });
      return {
        run_id: input.run_id,
        chat_id: input.chat_id,
        items: input.items,
        updated_at: new Date().toISOString()
      };
    };

    const config = fixture.makeRunnerConfig("demo-sql-heal", {
      base_ref: baseSha,
      has_remote: false,
      trusted_scripts: {
        ship_cmd: scriptPath,
        ship_cmd_sha256: sha256
      }
    });

    const nowIso = new Date().toISOString();
    const res = await executeShipFlow({
      apiClient: client,
      project: {
        id: projectId,
        slug: "demo-sql-heal",
        name: "Demo SQL Heal",
        stage_url_template: null,
        active_staging_run_id: runId,
        last_event_seq: 0,
        created_at: nowIso
      },
      pkg: {
        id: packageId,
        project_id: projectId,
        key: "track1-m03",
        title: "Non-destructive package with non-concurrent index",
        plan_path: fixture.planRelPath,
        audit_path: null,
        status: "SHIPPING",
        priority_score: 100,
        destructive_gate: false,
        created_at: nowIso,
        updated_at: nowIso
      },
      run: {
        id: runId,
        package_id: packageId,
        project_id: projectId,
        status: "SHIPPING",
        attempt_no: 1,
        revision_no: 0,
        active_pool_id: null,
        active_model: null,
        tier: "standard",
        local_eligible: true,
        quota_origin_status: null,
        resume_at: null,
        base_trunk_sha: baseSha,
        head_commit_sha: branchSha,
        stage_verified_sha: branchSha,
        plan_sha256: null,
        stage_url: null,
        rollback_target_sha: null,
        min_compatible_rollback_sha: null,
        has_contract_migration: false,
        premerge_verdict_json: makeGreenVerdict(),
        scope_files_json: null,
        executor_families_json: [],
        lease_expires_at: null,
        created_at: nowIso,
        updated_at: nowIso
      },
      projectConfig: config.projects["demo-sql-heal"]!,
      worktreePath: fixture.repoDir,
      checkpoints: []
    });

    expect(res.status).toBe("REVISION_QUEUED");
    expect(state.currentStatus).toBe("REVISION_QUEUED");
    expect(drafts).toHaveLength(1);
    expect(JSON.stringify(drafts[0]?.items)).toContain("CREATE INDEX CONCURRENTLY");
    expect(state.events.some((e) => e.event_type === "ship.auto_heal.revision_queued")).toBe(true);
  });

  it("4. executes automatic rollback_cmd when post-deploy smoke fails after DEPLOY_START=1 and queues REVISION_QUEUED to fix the bug", async () => {
    const fixture = await createTempGitRepoWithPlan({ planMarkdown: "# Plan\n- [x] Done\n" });
    tempDirs.push(fixture.rootDir);

    const prevProdSha = await getHeadSha(fixture.repoDir);
    await fs.writeFile(path.join(fixture.repoDir, "feature.ts"), "export const x = 1;\n", "utf8");
    const newHeadSha = await commitAll(fixture.repoDir, "feat: broke prod smoke");

    const scriptsDir = await fs.mkdtemp(path.join(os.tmpdir(), "sq-scripts-rb-"));
    tempDirs.push(scriptsDir);
    const rbMarker = path.join(scriptsDir, "rolled-back-to.txt");

    const failDeploy = await writeExecutableScript(
      scriptsDir,
      "fail-after-deploy.sh",
      [
        "#!/bin/sh",
        `printf "DEPLOY_START=1\\nROLLBACK_TARGET=${prevProdSha}\\nMIN_COMPATIBLE_ROLLBACK_SHA=${prevProdSha}\\nREASON=handoff_deploy_failed_rc_1\\n" > "$SHIPQUEUE_OUTPUT"`,
        "echo 'Smoke check /dashboard returned 500' >&2",
        "exit 3"
      ].join("\n")
    );

    const autoRollback = await writeExecutableScript(
      scriptsDir,
      "auto-rollback.sh",
      [
        "#!/bin/sh",
        `printf "%s" "$SHIPQUEUE_ROLLBACK_TARGET" > "${rbMarker}"`,
        'printf "STATUS=ok\\nROLLED_BACK_TO=%s\\n" "$SHIPQUEUE_ROLLBACK_TARGET" > "$SHIPQUEUE_OUTPUT"',
        "exit 0"
      ].join("\n")
    );

    const { client, state, runId, projectId, packageId } = createInMemoryRunnerApi({
      projectSlug: "demo-auto-rb",
      planPath: fixture.planRelPath,
      initialStatusOverride: "SHIPPING",
      enforceStateMachine: true
    });
    const drafts: Array<{ items: unknown[] }> = [];
    client.putRevisionDraft = async (input) => {
      drafts.push({ items: input.items });
      return {
        run_id: input.run_id,
        chat_id: input.chat_id,
        items: input.items,
        updated_at: new Date().toISOString()
      };
    };

    const config = fixture.makeRunnerConfig("demo-auto-rb", {
      base_ref: newHeadSha,
      has_remote: false,
      trusted_scripts: {
        ship_cmd: failDeploy.scriptPath,
        ship_cmd_sha256: failDeploy.sha256,
        rollback_cmd: autoRollback.scriptPath,
        rollback_cmd_sha256: autoRollback.sha256
      }
    });

    const nowIso = new Date().toISOString();
    const res = await executeShipFlow({
      apiClient: client,
      project: {
        id: projectId,
        slug: "demo-auto-rb",
        name: "Demo Auto Rollback",
        stage_url_template: null,
        active_staging_run_id: runId,
        last_event_seq: 0,
        created_at: nowIso
      },
      pkg: {
        id: packageId,
        project_id: projectId,
        key: "track2-v04",
        title: "Smoke failure auto-rollback",
        plan_path: fixture.planRelPath,
        audit_path: null,
        status: "SHIPPING",
        priority_score: 100,
        destructive_gate: false,
        created_at: nowIso,
        updated_at: nowIso
      },
      run: {
        id: runId,
        package_id: packageId,
        project_id: projectId,
        status: "SHIPPING",
        attempt_no: 1,
        revision_no: 0,
        active_pool_id: null,
        active_model: null,
        tier: "standard",
        local_eligible: true,
        quota_origin_status: null,
        resume_at: null,
        base_trunk_sha: newHeadSha,
        head_commit_sha: newHeadSha,
        stage_verified_sha: newHeadSha,
        plan_sha256: null,
        stage_url: null,
        rollback_target_sha: null,
        min_compatible_rollback_sha: null,
        has_contract_migration: false,
        premerge_verdict_json: makeGreenVerdict(),
        scope_files_json: null,
        executor_families_json: [],
        lease_expires_at: null,
        created_at: nowIso,
        updated_at: nowIso
      },
      projectConfig: config.projects["demo-auto-rb"]!,
      worktreePath: fixture.repoDir,
      checkpoints: []
    });

    expect(await fs.readFile(rbMarker, "utf8")).toBe(prevProdSha);
    expect(res.status).toBe("REVISION_QUEUED");
    expect(state.currentStatus).toBe("REVISION_QUEUED");
    expect(state.events.some((e) => e.event_type === "ship.auto_rollback.executed")).toBe(true);
    expect(JSON.stringify(drafts[0]?.items)).toContain("Smoke check /dashboard returned 500");
  });

  it("5. StageAdapter routes STAGE_CMD_FAILED into REVISION_QUEUED when auto-heal is active", async () => {
    const fixture = await createTempGitRepoWithPlan({ planMarkdown: "# Plan\n- [x] Done\n" });
    tempDirs.push(fixture.rootDir);
    const headSha = await getHeadSha(fixture.repoDir);

    const scriptsDir = await fs.mkdtemp(path.join(os.tmpdir(), "sq-scripts-stageheal-"));
    tempDirs.push(scriptsDir);
    const failStage = await writeExecutableScript(
      scriptsDir,
      "fail-stage.sh",
      [
        "#!/bin/sh",
        "echo 'Docker build failed: missing import in widget.tsx' >&2",
        "exit 1"
      ].join("\n")
    );

    const { client, state, runId, projectId, packageId } = createInMemoryRunnerApi({
      projectSlug: "demo-stage-heal",
      planPath: fixture.planRelPath,
      initialStatusOverride: "STAGING",
      enforceStateMachine: true
    });
    const drafts: Array<{ items: unknown[] }> = [];
    client.putRevisionDraft = async (input) => {
      drafts.push({ items: input.items });
      return {
        run_id: input.run_id,
        chat_id: input.chat_id,
        items: input.items,
        updated_at: new Date().toISOString()
      };
    };

    const config = fixture.makeRunnerConfig("demo-stage-heal", {
      trusted_scripts: {
        stage_cmd: failStage.scriptPath,
        stage_cmd_sha256: failStage.sha256
      }
    });

    const stageAdapter = new StageAdapter();
    const nowIso = new Date().toISOString();
    const stageRes = await stageAdapter.deploy({
      apiClient: client,
      project: {
        id: projectId,
        slug: "demo-stage-heal",
        name: "Demo Stage Heal",
        stage_url_template: "https://stage.example.test",
        active_staging_run_id: runId,
        last_event_seq: 0,
        created_at: nowIso
      },
      pkg: {
        id: packageId,
        project_id: projectId,
        key: "track1-m08",
        title: "Stage failure auto-heal",
        plan_path: fixture.planRelPath,
        audit_path: null,
        status: "STAGING",
        priority_score: 100,
        destructive_gate: false,
        created_at: nowIso,
        updated_at: nowIso
      },
      run: {
        id: runId,
        package_id: packageId,
        project_id: projectId,
        status: "STAGING",
        attempt_no: 1,
        revision_no: 0,
        active_pool_id: null,
        active_model: null,
        tier: "standard",
        local_eligible: true,
        quota_origin_status: null,
        resume_at: null,
        base_trunk_sha: headSha,
        head_commit_sha: headSha,
        stage_verified_sha: null,
        plan_sha256: null,
        stage_url: null,
        rollback_target_sha: null,
        min_compatible_rollback_sha: null,
        has_contract_migration: false,
        premerge_verdict_json: makeGreenVerdict(),
        scope_files_json: null,
        executor_families_json: [],
        lease_expires_at: null,
        created_at: nowIso,
        updated_at: nowIso
      },
      projectConfig: config.projects["demo-stage-heal"]!,
      worktreePath: fixture.repoDir,
      headCommitSha: headSha,
      premergeVerdict: makeGreenVerdict(),
      checkpoints: []
    });

    expect(stageRes.status).toBe("REVISION_QUEUED");
    expect(state.currentStatus).toBe("REVISION_QUEUED");
    expect(JSON.stringify(drafts[0]?.items)).toContain("missing import in widget.tsx");
    expect(state.events.some((e) => e.event_type === "ship.auto_heal.revision_queued")).toBe(true);
  });

  it("6. executeShipFlow enforces Contour B protected_paths fail-closed before running ship_cmd unless approvedProtectedCommitSha matches HEAD", async () => {
    const fixture = await createTempGitRepoWithPlan({ planMarkdown: "# Plan\n- [x] Done\n" });
    tempDirs.push(fixture.rootDir);
    const baseSha = await getHeadSha(fixture.repoDir);

    await fs.mkdir(path.join(fixture.repoDir, "infra"), { recursive: true });
    await fs.writeFile(path.join(fixture.repoDir, "infra", "deploy.sh"), "echo hi\n", "utf8");
    const branchSha = await commitAll(fixture.repoDir, "chore: modify protected infra script");

    const scriptsDir = await fs.mkdtemp(path.join(os.tmpdir(), "sq-scripts-prot-"));
    tempDirs.push(scriptsDir);
    const shipMarker = path.join(scriptsDir, "ship-ran.txt");
    const okShip = await writeExecutableScript(
      scriptsDir,
      "ok-ship.sh",
      `#!/bin/sh\nprintf "ran" > "${shipMarker}"\nprintf "STATUS=ok\\nDEPLOY_START=1\\n" > "$SHIPQUEUE_OUTPUT"\nexit 0\n`
    );

    const { client, state, runId, projectId, packageId } = createInMemoryRunnerApi({
      projectSlug: "demo-prot-ship",
      planPath: fixture.planRelPath,
      initialStatusOverride: "SHIPPING",
      enforceStateMachine: true
    });

    const config = fixture.makeRunnerConfig("demo-prot-ship", {
      base_ref: baseSha,
      has_remote: false,
      protected_paths: ["infra/**"],
      trusted_scripts: {
        ship_cmd: okShip.scriptPath,
        ship_cmd_sha256: okShip.sha256
      }
    });

    const nowIso = new Date().toISOString();
    const blockedRes = await executeShipFlow({
      apiClient: client,
      project: {
        id: projectId,
        slug: "demo-prot-ship",
        name: "Demo Protected Ship",
        stage_url_template: null,
        active_staging_run_id: runId,
        last_event_seq: 0,
        created_at: nowIso
      },
      pkg: {
        id: packageId,
        project_id: projectId,
        key: "track1-prot",
        title: "Protected path guard",
        plan_path: fixture.planRelPath,
        audit_path: null,
        status: "SHIPPING",
        priority_score: 100,
        destructive_gate: false,
        created_at: nowIso,
        updated_at: nowIso
      },
      run: {
        id: runId,
        package_id: packageId,
        project_id: projectId,
        status: "SHIPPING",
        attempt_no: 1,
        revision_no: 0,
        active_pool_id: null,
        active_model: null,
        tier: "standard",
        local_eligible: true,
        quota_origin_status: null,
        resume_at: null,
        base_trunk_sha: baseSha,
        head_commit_sha: branchSha,
        stage_verified_sha: branchSha,
        plan_sha256: null,
        stage_url: null,
        rollback_target_sha: null,
        min_compatible_rollback_sha: null,
        has_contract_migration: false,
        premerge_verdict_json: makeGreenVerdict(),
        scope_files_json: null,
        executor_families_json: [],
        lease_expires_at: null,
        created_at: nowIso,
        updated_at: nowIso
      },
      projectConfig: config.projects["demo-prot-ship"]!,
      worktreePath: fixture.repoDir,
      approvedProtectedCommitSha: null
    });

    expect(blockedRes.status).toBe("BLOCKED");
    expect(state.currentStatus).toBe("BLOCKED");
    await expect(fs.access(shipMarker)).rejects.toThrow();
  });

  it("7. post-land timeout (TRUNK_LANDED=1, DEPLOY_START=0) neither rolls back nor queues AI code revision, and resumes deploy on merged main without rebasing to empty diff", async () => {
    const fixture = await createTempGitRepoWithPlan({
      planMarkdown: "# Plan\n- [x] Done\n",
      extraFiles: { "src/module.ts": "export const mod = 1;\n" }
    });
    tempDirs.push(fixture.rootDir);

    const baseSha = await getHeadSha(fixture.repoDir);
    await runGit(fixture.repoDir, ["checkout", "-b", "shipqueue/mod-m01"]);
    await fs.writeFile(
      path.join(fixture.repoDir, "src/module.ts"),
      "export const mod = 2;\n",
      "utf8"
    );
    const branchSha = await commitAll(fixture.repoDir, "feat: modular m01");

    // Simulate PR land merging branch into main -> mergedSha
    await runGit(fixture.repoDir, ["checkout", "main"]);
    await runGit(fixture.repoDir, [
      "merge",
      "--no-ff",
      "shipqueue/mod-m01",
      "-m",
      "Merge pull request #43"
    ]);
    const mergedSha = await getHeadSha(fixture.repoDir);
    await runGit(fixture.repoDir, ["checkout", "shipqueue/mod-m01"]);

    const scriptsDir = await fs.mkdtemp(path.join(os.tmpdir(), "sq-scripts-postland-"));
    tempDirs.push(scriptsDir);
    const rollbackMarker = path.join(scriptsDir, "rollback-ran.txt");
    const landedEnvMarker = path.join(scriptsDir, "landed-env.txt");

    // Attempt 1: ship_cmd landed into main (TRUNK_LANDED=1, MERGED_SHA=mergedSha, DEPLOY_START=0) then timed out/failed during tar upload
    const timeoutAfterLand = await writeExecutableScript(
      scriptsDir,
      "ship-timeout-after-land.sh",
      [
        "#!/bin/sh",
        `printf "DEPLOY_START=0\\nTRUNK_LANDED=1\\nMERGED_SHA=${mergedSha}\\nROLLBACK_TARGET=${baseSha}\\n" > "$SHIPQUEUE_OUTPUT"`,
        "exit 124"
      ].join("\n")
    );
    const rollbackScript = await writeExecutableScript(
      scriptsDir,
      "rollback.sh",
      [
        "#!/bin/sh",
        `printf "rolled" > "${rollbackMarker}"`,
        'printf "STATUS=ok\\n" > "$SHIPQUEUE_OUTPUT"',
        "exit 0"
      ].join("\n")
    );

    const { client, state, runId, projectId, packageId } = createInMemoryRunnerApi({
      projectSlug: "demo-postland",
      planPath: fixture.planRelPath,
      initialStatusOverride: "SHIPPING",
      enforceStateMachine: true
    });
    const savedDrafts: unknown[] = [];
    client.putRevisionDraft = async (input) => {
      savedDrafts.push(input);
      return {
        run_id: input.run_id,
        chat_id: input.chat_id,
        items: input.items,
        updated_at: new Date().toISOString()
      };
    };

    const config1 = fixture.makeRunnerConfig("demo-postland", {
      auto_heal_ship_failures: true,
      max_ship_heal_rounds: 2,
      max_ship_transient_retries: 3,
      trusted_scripts: {
        ship_cmd: timeoutAfterLand.scriptPath,
        ship_cmd_sha256: timeoutAfterLand.sha256,
        rollback_cmd: rollbackScript.scriptPath,
        rollback_cmd_sha256: rollbackScript.sha256
      }
    });

    const nowIso = new Date().toISOString();
    const baseProj = {
      id: projectId,
      slug: "demo-postland",
      name: "Demo PostLand",
      stage_url_template: null,
      active_staging_run_id: runId,
      last_event_seq: 0,
      created_at: nowIso
    };
    const basePkg = {
      id: packageId,
      project_id: projectId,
      key: "modular-m01",
      title: "Modular M01",
      plan_path: fixture.planRelPath,
      audit_path: null,
      status: "SHIPPING" as const,
      priority_score: 100,
      destructive_gate: false,
      created_at: nowIso,
      updated_at: nowIso
    };
    const baseRun = {
      id: runId,
      package_id: packageId,
      project_id: projectId,
      status: "SHIPPING" as const,
      attempt_no: 1,
      revision_no: 0,
      active_pool_id: null,
      active_model: null,
      tier: "standard" as const,
      local_eligible: true,
      quota_origin_status: null,
      resume_at: null,
      base_trunk_sha: baseSha,
      head_commit_sha: branchSha,
      stage_verified_sha: branchSha,
      plan_sha256: null,
      stage_url: null,
      rollback_target_sha: null,
      min_compatible_rollback_sha: null,
      has_contract_migration: false,
      premerge_verdict_json: makeGreenVerdict(),
      scope_files_json: null,
      executor_families_json: [],
      lease_expires_at: null,
      created_at: nowIso,
      updated_at: nowIso
    };

    const res1 = await executeShipFlow({
      apiClient: client,
      project: baseProj,
      pkg: basePkg,
      run: baseRun,
      projectConfig: config1.projects["demo-postland"]!,
      worktreePath: fixture.repoDir,
      checkpoints: []
    });

    // Must NOT roll back untouched containers and must NOT queue AI code revision
    expect(res1.status).toBe("SHIP_LOCK_BUSY");
    expect(savedDrafts).toHaveLength(0);
    await expect(fs.access(rollbackMarker)).rejects.toThrow();

    // Attempt 2: main is already at mergedSha (!== base_trunk_sha baseSha), but branchSha is an ancestor of mergedSha.
    // executeShipFlow must NOT bounce to VERIFYING and must pass SHIPQUEUE_LANDED_MERGED_SHA to ship_cmd!
    const resumeShip = await writeExecutableScript(
      scriptsDir,
      "ship-resume-after-land.sh",
      [
        "#!/bin/sh",
        `printf "%s" "$SHIPQUEUE_LANDED_MERGED_SHA" > "${landedEnvMarker}"`,
        `printf "STATUS=ok\\nDEPLOY_START=1\\nTRUNK_LANDED=1\\nMERGED_SHA=${mergedSha}\\nROLLBACK_TARGET=${baseSha}\\n" > "$SHIPQUEUE_OUTPUT"`,
        "exit 0"
      ].join("\n")
    );
    const config2 = fixture.makeRunnerConfig("demo-postland", {
      trusted_scripts: {
        ship_cmd: resumeShip.scriptPath,
        ship_cmd_sha256: resumeShip.sha256,
        rollback_cmd: rollbackScript.scriptPath,
        rollback_cmd_sha256: rollbackScript.sha256
      }
    });

    state.currentStatus = "SHIPPING";
    const res2 = await executeShipFlow({
      apiClient: client,
      project: baseProj,
      pkg: basePkg,
      run: baseRun,
      projectConfig: config2.projects["demo-postland"]!,
      worktreePath: fixture.repoDir,
      checkpoints: state.checkpoints
    });

    expect(res2.status).toBe("SHIPPED");
    const passedLandedSha = await fs.readFile(landedEnvMarker, "utf8");
    expect(passedLandedSha).toBe(mergedSha);
  });

  it("8. daemon dispatchAvailableSlots passes exclude_run_ids for active runs and never orphans a claimed lease when the same run transitions rapidly", async () => {
    const fixture = await createTempGitRepoWithPlan({ planMarkdown: "# Plan\n- [x] Done\n" });
    tempDirs.push(fixture.rootDir);

    const { client, runId, projectId, packageId } = createInMemoryRunnerApi({
      projectSlug: "demo-race",
      planPath: fixture.planRelPath,
      initialStatusOverride: "SHIPPING",
      enforceStateMachine: true
    });

    const config = fixture.makeRunnerConfig("demo-race");
    config.runner.max_concurrent_runs = 2;

    const claimPayloads: Array<{ exclude_run_ids?: string[] }> = [];
    let releaseFirstCleanup!: () => void;
    const firstCleanupGate = new Promise<void>((resolve) => {
      releaseFirstCleanup = resolve;
    });
    let firstShipEnteredCleanup = false;
    let secondRevisionExecuted = false;

    const nowIso = new Date().toISOString();
    const baseClaim = {
      claimed: true as const,
      package: {
        id: packageId,
        project_id: projectId,
        key: "modular-m01",
        title: "Race Test",
        plan_path: fixture.planRelPath,
        audit_path: null,
        status: "SHIPPING" as const,
        priority_score: 100,
        destructive_gate: false,
        created_at: nowIso,
        updated_at: nowIso
      },
      project: {
        id: projectId,
        slug: "demo-race",
        name: "Demo Race",
        stage_url_template: null,
        active_staging_run_id: null,
        last_event_seq: 0,
        created_at: nowIso
      },
      revision_draft: [],
      checkpoints: [],
      approved_protected_commit_sha: null
    };

    let claimCallCount = 0;
    client.claim = async (payload) => {
      claimPayloads.push(payload as { exclude_run_ids?: string[] });
      claimCallCount += 1;
      if (claimCallCount === 1) {
        return {
          ...baseClaim,
          mode: "ship",
          run: {
            id: runId,
            package_id: packageId,
            project_id: projectId,
            status: "SHIPPING",
            attempt_no: 1,
            revision_no: 0,
            active_pool_id: null,
            active_model: null,
            tier: "standard",
            local_eligible: true,
            quota_origin_status: null,
            resume_at: null,
            base_trunk_sha: null,
            head_commit_sha: "a".repeat(40),
            stage_verified_sha: "a".repeat(40),
            plan_sha256: null,
            stage_url: null,
            rollback_target_sha: null,
            min_compatible_rollback_sha: null,
            has_contract_migration: false,
            premerge_verdict_json: makeGreenVerdict(),
            scope_files_json: null,
            executor_families_json: [],
            lease_expires_at: null,
            created_at: nowIso,
            updated_at: nowIso
          }
        };
      }
      if (claimCallCount === 3) {
        // Simulate server returning the same runId right after transition while slot 0 is still finishing cleanup
        return {
          ...baseClaim,
          mode: "revision",
          run: {
            id: runId,
            package_id: packageId,
            project_id: projectId,
            status: "EXECUTING",
            attempt_no: 1,
            revision_no: 1,
            active_pool_id: null,
            active_model: null,
            tier: "standard",
            local_eligible: true,
            quota_origin_status: null,
            resume_at: null,
            base_trunk_sha: null,
            head_commit_sha: "a".repeat(40),
            stage_verified_sha: null,
            plan_sha256: null,
            stage_url: null,
            rollback_target_sha: null,
            min_compatible_rollback_sha: null,
            has_contract_migration: false,
            premerge_verdict_json: null,
            scope_files_json: null,
            executor_families_json: [],
            lease_expires_at: null,
            created_at: nowIso,
            updated_at: nowIso
          }
        };
      }
      return { claimed: false };
    };

    const daemon = new ShipQueueDaemon({
      config,
      apiClient: client
    });
    (daemon as unknown as { harness: HarnessRunner }).harness.executeClaimedRun = async () => {
      secondRevisionExecuted = true;
      return { claimed: true, runId, status: "VERIFYING" };
    };
    (daemon as unknown as { executeShipForClaim: () => Promise<unknown> }).executeShipForClaim =
      async () => {
        firstShipEnteredCleanup = true;
        await firstCleanupGate;
        return { outcome: "auto_heal_revision_queued", status: "REVISION_QUEUED", round: 1, reason: "x" };
      };

    await daemon.dispatchAvailableSlots();
    expect(firstShipEnteredCleanup).toBe(true);
    // Second claim in first dispatch loop must have included runId in exclude_run_ids
    expect(claimPayloads[1]?.exclude_run_ids).toContain(runId);

    // Next tick while first promise is still in activeRuns: if server returns runId, daemon chains it instead of dropping the lease!
    await daemon.dispatchAvailableSlots();
    releaseFirstCleanup();
    await new Promise((r) => setTimeout(r, 50));
    expect(secondRevisionExecuted).toBe(true);
  });

  it("9. HarnessRunner blocks autonomous self-heal revisions from committing protected_paths and injects executed verify_cmds evidence into read-only PREMERGE prompt", async () => {
    const fixture = await createTempGitRepoWithPlan({
      planMarkdown: "# Plan\n- [x] Phase 1\n",
      extraFiles: {
        "src/app.ts": "export const v = 1;\n",
        "infra/deploy/run.sh": "#!/bin/sh\necho ok\n"
      }
    });
    tempDirs.push(fixture.rootDir);

    const baseSha = await getHeadSha(fixture.repoDir);
    await runGit(fixture.repoDir, ["checkout", "-b", "shipqueue/demo-heal-1-a1-11111111"]);
    await fs.writeFile(path.join(fixture.repoDir, "src/app.ts"), "export const v = 2;\n", "utf8");
    const branchSha = await commitAll(fixture.repoDir, "feat: v2");
    await runGit(fixture.repoDir, ["checkout", "main"]);

    const { client, runId, projectId, packageId } = createInMemoryRunnerApi({
      projectSlug: "demo-heal",
      planPath: fixture.planRelPath,
      initialStatusOverride: "EXECUTING",
      enforceStateMachine: true
    });

    let implementAttempt = 0;
    const premergePrompts: string[] = [];

    const adapters = new Map<string, AgentAdapter>([
      [
        "mock-codex",
        {
          name: "mock-codex",
          capabilities: ["implement"],
          async run(req) {
            implementAttempt += 1;
            if (implementAttempt === 1) {
              // Attempt 1 illegally edits protected_paths during autonomous self-heal!
              await fs.writeFile(
                path.join(req.cwd, "infra/deploy/run.sh"),
                "#!/bin/sh\necho hacked\n",
                "utf8"
              );
            } else {
              // Attempt 2 obeys feedback and edits only unprotected application code
              await fs.writeFile(
                path.join(req.cwd, "src/app.ts"),
                "export const v = 3;\n",
                "utf8"
              );
            }
            return {
              stdout: "done",
              stderr: "",
              exitCode: 0,
              durationMs: 5,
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
          capabilities: ["review", "premerge"],
          async run(req) {
            if (req.prompt.includes("4-point premerge check")) {
              premergePrompts.push(req.prompt);
              return {
                stdout: JSON.stringify(
                  makeGreenVerdict({
                    user_visible_changes: false,
                    human_summary: "Внутренняя правка без изменений UI.",
                    check_path: null,
                    check_steps: []
                  })
                ),
                stderr: "",
                exitCode: 0,
                durationMs: 5,
                model: "claude-sonnet-5-5-medium",
                family: "anthropic"
              };
            }
            return {
              stdout: JSON.stringify({ verdict: "APPROVED", summary: "ok", findings: [] }),
              stderr: "",
              exitCode: 0,
              durationMs: 5,
              model: "claude-sonnet-5-5-medium",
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
          async run(req) {
            if (req.prompt.includes("4-point premerge check")) {
              return {
                stdout: JSON.stringify(
                  makeGreenVerdict({
                    user_visible_changes: false,
                    human_summary: "Внутренняя правка без изменений UI.",
                    check_path: null,
                    check_steps: []
                  })
                ),
                stderr: "",
                exitCode: 0,
                durationMs: 5,
                model: "deepseek/deepseek-v4-pro",
                family: "deepseek"
              };
            }
            return {
              stdout: JSON.stringify({ verdict: "APPROVED", summary: "ok", findings: [] }),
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

    const config = fixture.makeRunnerConfig("demo-heal", {
      max_fix_attempts: 2,
      protected_paths: ["infra/deploy/**"],
      verify_cmds: ["echo VERIFY_SUITE_OK"]
    });
    // Use unique runId prefix 11111111 matching branch name above
    const fixedRunId = "11111111-b956-4abd-a19b-fccf68beb394";
    // Re-create api matching fixedRunId or let harness create branch from base_ref:
    void fixedRunId;

    const harness = new HarnessRunner({
      config,
      apiClient: client,
      adapters
    });

    // Seed run's branch in repoDir matching makeRunBranchAndWorktree("demo-heal", "pkg-1", 1, runId)
    const runBranch = `shipqueue/demo-heal-pkg-1-a1-${runId.slice(0, 8)}`;
    await runGit(fixture.repoDir, ["branch", runBranch, branchSha]);

    const nowIso = new Date().toISOString();
    const outcome = await harness.executeClaimedRun({
      claimed: true,
      mode: "revision",
      run: {
        id: runId,
        package_id: packageId,
        project_id: projectId,
        status: "EXECUTING",
        attempt_no: 1,
        revision_no: 1,
        active_pool_id: null,
        active_model: null,
        tier: "standard",
        local_eligible: true,
        quota_origin_status: null,
        resume_at: null,
        base_trunk_sha: baseSha,
        head_commit_sha: branchSha,
        stage_verified_sha: null,
        plan_sha256: null,
        stage_url: null,
        rollback_target_sha: null,
        min_compatible_rollback_sha: null,
        has_contract_migration: false,
        premerge_verdict_json: null,
        scope_files_json: null,
        executor_families_json: [],
        lease_expires_at: null,
        created_at: nowIso,
        updated_at: nowIso
      },
      package: {
        id: packageId,
        project_id: projectId,
        key: "pkg-1",
        title: "Self-heal protected paths guard",
        plan_path: fixture.planRelPath,
        audit_path: null,
        status: "EXECUTING",
        priority_score: 100,
        destructive_gate: false,
        created_at: nowIso,
        updated_at: nowIso
      },
      project: {
        id: projectId,
        slug: "demo-heal",
        name: "Demo Heal",
        stage_url_template: null,
        active_staging_run_id: null,
        last_event_seq: 0,
        created_at: nowIso
      },
      revision_draft: [
        {
          type: "text",
          text: "[AUTONOMOUS DEPLOY SELF-HEAL ROUND 1/2 - stage=ship_preflight]\nFix check failure"
        }
      ],
      checkpoints: [],
      approved_protected_commit_sha: null
    });

    expect("reason" in outcome ? outcome.reason : null).toBeNull();
    expect(outcome.status).toBe("READY_FOR_STAGING");
    expect(implementAttempt).toBe(2);
    expect(premergePrompts).toHaveLength(1);
    expect(premergePrompts[0]).toContain("verify_cmds[0] -> exit 0");
    expect(premergePrompts[0]).toContain("VERIFY_SUITE_OK");
    expect(premergePrompts[0]).toContain("read-only sandbox");
  });
});
