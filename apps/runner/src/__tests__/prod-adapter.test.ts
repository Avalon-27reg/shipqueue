import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { canTransition, type PremergeVerdict } from "@shipqueue/contracts";
import {
  acquireStagingLock,
  completeShipTransaction,
  createDbClient,
  getTestDatabaseUrl
} from "../../../../packages/db/dist/index.js";
import {
  ShellProdAdapter,
  StageAdapter,
  analyzePendingMigrations,
  buildAcceptanceBrief,
  executeShipFlow,
  isRollbackCompatible,
  runTrustedCommand
} from "../deploy/index.js";
import { commitAll, getHeadSha, runGit } from "../engine/git.js";
import { createInMemoryRunnerApi, createTempGitRepoWithPlan } from "./test-helpers.js";

const DATABASE_URL = getTestDatabaseUrl();

async function writeExecutableScript(dir: string, name: string, body: string): Promise<{
  scriptPath: string;
  sha256: string;
}> {
  const scriptPath = path.join(dir, name);
  await fs.writeFile(scriptPath, body, { encoding: "utf8", mode: 0o700 });
  const sha256 = crypto.createHash("sha256").update(body, "utf8").digest("hex");
  return { scriptPath, sha256 };
}

describe("ShellProdAdapter, StageAdapter, SQL migration analyzer, and rollback compatibility", () => {
  const tempDirs: string[] = [];
  const createdProjectIds: string[] = [];
  const { db, pool } = createDbClient(DATABASE_URL);

  beforeAll(async () => {
    await pool.query("SELECT 1");
  });

  afterEach(async () => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  afterAll(async () => {
    for (const id of createdProjectIds) {
      await pool.query("DELETE FROM projects WHERE id = $1", [id]);
    }
    await pool.end();
  });

  it("1. treats fake 'ok' in stdout with empty SHIPQUEUE_OUTPUT as DEPLOY_UNKNOWN (fail-closed)", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "sq-prod-fakeok-"));
    tempDirs.push(tmpDir);

    const { scriptPath, sha256 } = await writeExecutableScript(
      tmpDir,
      "fake-ok-ship.sh",
      [
        "#!/bin/sh",
        "echo 'STATUS=ok'",
        "echo 'ok'",
        "exit 0"
      ].join("\n")
    );

    const adapter = new ShellProdAdapter();
    const res = await adapter.runShip({
      scriptPath,
      expectedSha256: sha256,
      worktreePath: path.join(tmpDir, "worktree"),
      headCommitSha: "a".repeat(40),
      baseTrunkSha: "b".repeat(40),
      baseRef: "main",
      runId: crypto.randomUUID(),
      projectSlug: "demo-app"
    });

    expect(res.outcome).toBe("unknown");
    if (res.outcome === "unknown") {
      expect(res.reason).toContain("SHIPQUEUE_OUTPUT");
    }
  });

  it("2. maps exit code 4 + REASON=ship_lock_busy in SHIPQUEUE_OUTPUT to SHIP_LOCK_BUSY (not DEPLOY_UNKNOWN)", async () => {
    const fixture = await createTempGitRepoWithPlan({
      planMarkdown: "# Plan\n- [x] Done\n"
    });
    tempDirs.push(fixture.rootDir);

    const scriptsDir = await fs.mkdtemp(path.join(os.tmpdir(), "sq-scripts-busy-"));
    tempDirs.push(scriptsDir);

    const { scriptPath, sha256 } = await writeExecutableScript(
      scriptsDir,
      "busy-ship.sh",
      [
        "#!/bin/sh",
        'printf "REASON=ship_lock_busy\\n" > "$SHIPQUEUE_OUTPUT"',
        "exit 4"
      ].join("\n")
    );

    const headSha = await getHeadSha(fixture.repoDir);
    const { client, state, runId, projectId, packageId } = createInMemoryRunnerApi({
      projectSlug: "demo-busy",
      planPath: fixture.planRelPath,
      initialStatusOverride: "SHIPPING",
      enforceStateMachine: true
    });

    const config = fixture.makeRunnerConfig("demo-busy", {
      trusted_scripts: {
        ship_cmd: scriptPath,
        ship_cmd_sha256: sha256
      }
    });

    const nowIso = new Date().toISOString();
    const outcome = await executeShipFlow({
      apiClient: client,
      project: {
        id: projectId,
        slug: "demo-busy",
        name: "Demo Busy",
        stage_url_template: "https://stage.example.com",
        active_staging_run_id: runId,
        last_event_seq: 0,
        created_at: nowIso
      },
      pkg: {
        id: packageId,
        project_id: projectId,
        key: "PKG-BUSY",
        title: "Busy ship test",
        plan_path: fixture.planRelPath,
        audit_path: null,
        status: "SHIPPING",
        priority_score: 10,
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
        runner_id: "runner-1",
        lease_expires_at: new Date(Date.now() + 60_000).toISOString(),
        base_trunk_sha: headSha,
        head_commit_sha: headSha,
        stage_verified_sha: headSha,
        plan_sha256: null,
        stage_url: "https://stage.example.com",
        rollback_target_sha: null,
        min_compatible_rollback_sha: null,
        has_contract_migration: false,
        premerge_verdict_json: null,
        created_at: nowIso,
        updated_at: nowIso
      },
      projectConfig: config.projects["demo-busy"]!,
      worktreePath: fixture.repoDir
    });

    expect(outcome.outcome).toBe("ship_lock_busy");
    expect(outcome.status).toBe("SHIP_LOCK_BUSY");
    expect(state.currentStatus).toBe("SHIP_LOCK_BUSY");
    expect(state.transitions).not.toContain("DEPLOY_UNKNOWN");
  });

  it("3. expand migration (ADD COLUMN ... NULL) pauses at AWAITING_OWNER_MIGRATION, then runs migrate_cmd -> ship_cmd with SHIPQUEUE_MIGRATIONS_APPLIED=1", async () => {
    const fixture = await createTempGitRepoWithPlan({
      planMarkdown: "# Plan\n- [x] Done\n"
    });
    tempDirs.push(fixture.rootDir);

    const baseSha = await getHeadSha(fixture.repoDir);
    await runGit(fixture.repoDir, ["checkout", "-b", "feat/expand-mig"]);
    const migPath = path.join(fixture.repoDir, "migrations", "0002_add_notes.sql");
    await fs.mkdir(path.dirname(migPath), { recursive: true });
    await fs.writeFile(
      migPath,
      "ALTER TABLE orders ADD COLUMN IF NOT EXISTS internal_notes TEXT NULL;\n",
      "utf8"
    );
    const headSha = await commitAll(fixture.repoDir, "feat: add nullable column");

    const scriptsDir = await fs.mkdtemp(path.join(os.tmpdir(), "sq-scripts-expand-"));
    tempDirs.push(scriptsDir);
    const traceFile = path.join(scriptsDir, "trace.log");

    const migrateScript = await writeExecutableScript(
      scriptsDir,
      "migrate.sh",
      [
        "#!/bin/sh",
        `echo "MIGRATE:$SHIPQUEUE_MIGRATION_FILES" >> "${traceFile}"`,
        'printf "STATUS=ok\\n" > "$SHIPQUEUE_OUTPUT"',
        "exit 0"
      ].join("\n")
    );
    const shipScript = await writeExecutableScript(
      scriptsDir,
      "ship.sh",
      [
        "#!/bin/sh",
        `echo "SHIP:APPLIED=$SHIPQUEUE_MIGRATIONS_APPLIED" >> "${traceFile}"`,
        'printf "DEPLOY_START=1\\nSTATUS=ok\\nROLLBACK_TARGET=%s\\n" "$SHIPQUEUE_BASE_TRUNK_SHA" > "$SHIPQUEUE_OUTPUT"',
        "exit 0"
      ].join("\n")
    );

    const analysis = await analyzePendingMigrations({
      worktreePath: fixture.repoDir,
      baseRef: "main"
    });
    expect(analysis.hasMigrations).toBe(true);
    expect(analysis.hasContractMigration).toBe(false);
    expect(analysis.destructiveGate).toBe(false);
    expect(analysis.requiresExpandApproval).toBe(true);
    expect(analysis.files).toEqual(["migrations/0002_add_notes.sql"]);

    // Step A: without owner approval -> AWAITING_OWNER_MIGRATION
    const apiA = createInMemoryRunnerApi({
      projectSlug: "demo-expand",
      planPath: fixture.planRelPath,
      initialStatusOverride: "AWAITING_ACCEPTANCE",
      enforceStateMachine: true
    });
    const config = fixture.makeRunnerConfig("demo-expand", {
      trusted_scripts: {
        migrate_cmd: migrateScript.scriptPath,
        migrate_cmd_sha256: migrateScript.sha256,
        ship_cmd: shipScript.scriptPath,
        ship_cmd_sha256: shipScript.sha256
      }
    });
    const nowIso = new Date().toISOString();
    const baseInput = {
      project: {
        id: apiA.projectId,
        slug: "demo-expand",
        name: "Demo Expand",
        stage_url_template: "https://stage.example.com",
        active_staging_run_id: apiA.runId,
        last_event_seq: 0,
        created_at: nowIso
      },
      pkg: {
        id: apiA.packageId,
        project_id: apiA.projectId,
        key: "PKG-EXP",
        title: "Expand migration test",
        plan_path: fixture.planRelPath,
        audit_path: null,
        status: "AWAITING_ACCEPTANCE" as const,
        priority_score: 10,
        destructive_gate: false,
        created_at: nowIso,
        updated_at: nowIso
      },
      run: {
        id: apiA.runId,
        package_id: apiA.packageId,
        project_id: apiA.projectId,
        status: "AWAITING_ACCEPTANCE" as const,
        attempt_no: 1,
        revision_no: 0,
        runner_id: "runner-1",
        lease_expires_at: new Date(Date.now() + 60_000).toISOString(),
        base_trunk_sha: baseSha,
        head_commit_sha: headSha,
        stage_verified_sha: headSha,
        plan_sha256: null,
        stage_url: "https://stage.example.com",
        rollback_target_sha: null,
        min_compatible_rollback_sha: null,
        has_contract_migration: false,
        premerge_verdict_json: null,
        created_at: nowIso,
        updated_at: nowIso
      },
      projectConfig: config.projects["demo-expand"]!,
      worktreePath: fixture.repoDir
    };

    const waitRes = await executeShipFlow({
      ...baseInput,
      apiClient: apiA.client,
      ownerApprovedExpandMigrations: false
    });
    expect(waitRes.outcome).toBe("awaiting_owner_migration");
    expect(apiA.state.currentStatus).toBe("AWAITING_OWNER_MIGRATION");

    // Step B: after owner approval -> runs migrate_cmd -> ship_cmd with SHIPQUEUE_MIGRATIONS_APPLIED=1
    const apiB = createInMemoryRunnerApi({
      projectSlug: "demo-expand",
      planPath: fixture.planRelPath,
      initialStatusOverride: "SHIPPING",
      enforceStateMachine: true
    });
    const shipRes = await executeShipFlow({
      ...baseInput,
      apiClient: apiB.client,
      run: { ...baseInput.run, id: apiB.runId, status: "SHIPPING" },
      ownerApprovedExpandMigrations: true
    });
    expect(shipRes.outcome).toBe("shipped");
    const trace = await fs.readFile(traceFile, "utf8");
    const lines = trace.trim().split(/\r?\n/);
    expect(lines[0]).toContain("MIGRATE:migrations/0002_add_notes.sql");
    expect(lines[1]).toBe("SHIP:APPLIED=1");
  });

  it("4. contract DDL (SET NOT NULL / DROP) sets has_contract_migration=true, destructive_gate=true, and blocks auto migrate_cmd and simple rollback", async () => {
    const fixture = await createTempGitRepoWithPlan({
      planMarkdown: "# Plan\n- [x] Done\n"
    });
    tempDirs.push(fixture.rootDir);

    const baseSha = await getHeadSha(fixture.repoDir);
    await runGit(fixture.repoDir, ["checkout", "-b", "feat/contract-mig"]);
    const migPath = path.join(fixture.repoDir, "migrations", "0003_drop_legacy.sql");
    await fs.mkdir(path.dirname(migPath), { recursive: true });
    await fs.writeFile(
      migPath,
      "ALTER TABLE orders ALTER COLUMN legacy_code SET NOT NULL;\nALTER TABLE orders DROP COLUMN old_col;\n",
      "utf8"
    );
    const headSha = await commitAll(fixture.repoDir, "feat: contract migration");

    const analysis = await analyzePendingMigrations({
      worktreePath: fixture.repoDir,
      baseRef: "main"
    });
    expect(analysis.hasMigrations).toBe(true);
    expect(analysis.hasContractMigration).toBe(true);
    expect(analysis.destructiveGate).toBe(true);
    expect(analysis.requiresExpandApproval).toBe(false);

    const scriptsDir = await fs.mkdtemp(path.join(os.tmpdir(), "sq-scripts-contract-"));
    tempDirs.push(scriptsDir);
    const markerFile = path.join(scriptsDir, "migrate-ran.txt");
    const migrateScript = await writeExecutableScript(
      scriptsDir,
      "migrate.sh",
      `#!/bin/sh\necho ran > "${markerFile}"\nprintf "STATUS=ok\\n" > "$SHIPQUEUE_OUTPUT"\n`
    );

    const api = createInMemoryRunnerApi({
      projectSlug: "demo-contract",
      planPath: fixture.planRelPath,
      initialStatusOverride: "AWAITING_OWNER_MIGRATION",
      enforceStateMachine: true
    });
    const config = fixture.makeRunnerConfig("demo-contract", {
      trusted_scripts: {
        migrate_cmd: migrateScript.scriptPath,
        migrate_cmd_sha256: migrateScript.sha256
      }
    });
    const nowIso = new Date().toISOString();
    const res = await executeShipFlow({
      apiClient: api.client,
      project: {
        id: api.projectId,
        slug: "demo-contract",
        name: "Demo Contract",
        stage_url_template: null,
        active_staging_run_id: api.runId,
        last_event_seq: 0,
        created_at: nowIso
      },
      pkg: {
        id: api.packageId,
        project_id: api.projectId,
        key: "PKG-CONTRACT",
        title: "Contract migration",
        plan_path: fixture.planRelPath,
        audit_path: null,
        status: "AWAITING_OWNER_MIGRATION",
        priority_score: 10,
        destructive_gate: true,
        created_at: nowIso,
        updated_at: nowIso
      },
      run: {
        id: api.runId,
        package_id: api.packageId,
        project_id: api.projectId,
        status: "AWAITING_OWNER_MIGRATION",
        attempt_no: 1,
        revision_no: 0,
        runner_id: "runner-1",
        lease_expires_at: new Date(Date.now() + 60_000).toISOString(),
        base_trunk_sha: baseSha,
        head_commit_sha: headSha,
        stage_verified_sha: headSha,
        plan_sha256: null,
        stage_url: null,
        rollback_target_sha: baseSha,
        min_compatible_rollback_sha: baseSha,
        has_contract_migration: true,
        premerge_verdict_json: null,
        created_at: nowIso,
        updated_at: nowIso
      },
      projectConfig: config.projects["demo-contract"]!,
      worktreePath: fixture.repoDir,
      ownerApprovedExpandMigrations: true
    });

    expect(res.outcome).toBe("contract_migration_blocked");
    // Auto migrate_cmd MUST NOT have been executed
    await expect(fs.access(markerFile)).rejects.toThrow();

    // Simple rollback MUST be blocked whenever hasContractMigration is true
    const canRollback = await isRollbackCompatible(fixture.repoDir, baseSha, headSha, true);
    expect(canRollback).toBe(false);
  });

  it("5. rejects rollback target older than min_compatible_rollback_sha via real git merge-base --is-ancestor", async () => {
    const fixture = await createTempGitRepoWithPlan({
      planMarkdown: "# Plan\n"
    });
    tempDirs.push(fixture.rootDir);

    const commit1 = await getHeadSha(fixture.repoDir);
    await fs.writeFile(path.join(fixture.repoDir, "a.txt"), "v2\n", "utf8");
    const commit2 = await commitAll(fixture.repoDir, "commit 2 (min compatible)");
    await fs.writeFile(path.join(fixture.repoDir, "a.txt"), "v3\n", "utf8");
    const commit3 = await commitAll(fixture.repoDir, "commit 3 (newer target)");

    // Older target commit1 is NOT a descendant of min_compatible commit2 -> false
    expect(await isRollbackCompatible(fixture.repoDir, commit2, commit1, false)).toBe(false);
    // Same commit commit2 is an ancestor of commit2 -> true
    expect(await isRollbackCompatible(fixture.repoDir, commit2, commit2, false)).toBe(true);
    // Newer target commit3 has commit2 as ancestor -> true
    expect(await isRollbackCompatible(fixture.repoDir, commit2, commit3, false)).toBe(true);
    // Unknown commit SHA -> fail-closed false
    expect(await isRollbackCompatible(fixture.repoDir, commit2, "f".repeat(40), false)).toBe(false);
  });

  it("6. crash between SHIPPED transaction and post_ship_cmd does NOT leave active_staging_run_id locked (verified on real PostgreSQL)", async () => {
    const fixture = await createTempGitRepoWithPlan({
      planMarkdown: "# Plan\n- [x] Done\n"
    });
    tempDirs.push(fixture.rootDir);
    const headSha = await getHeadSha(fixture.repoDir);

    const slug = `pg-crash-postship-${Date.now()}`;
    const projRes = await pool.query<{ id: string; slug: string; name: string }>(
      "INSERT INTO projects (slug, name) VALUES ($1, $2) RETURNING id, slug, name",
      [slug, "Crash PostShip PG Test"]
    );
    const proj = projRes.rows[0];
    if (!proj) throw new Error("Failed to insert project");
    createdProjectIds.push(proj.id);

    const pkgRes = await pool.query<{ id: string; key: string; title: string; plan_path: string }>(
      "INSERT INTO packages (project_id, key, title, plan_path, status) VALUES ($1, $2, $3, $4, 'SHIPPING') RETURNING id, key, title, plan_path",
      [proj.id, "PKG-CRASH", "Crash after SHIPPED", fixture.planRelPath]
    );
    const pkg = pkgRes.rows[0];
    if (!pkg) throw new Error("Failed to insert package");

    const runRes = await pool.query<{ id: string }>(
      "INSERT INTO runs (package_id, project_id, status, base_trunk_sha, head_commit_sha, stage_verified_sha) VALUES ($1, $2, 'SHIPPING', $3, $3, $3) RETURNING id",
      [pkg.id, proj.id, headSha]
    );
    const run = runRes.rows[0];
    if (!run) throw new Error("Failed to insert run");

    const locked = await acquireStagingLock(db, proj.id, run.id);
    expect(locked.acquired).toBe(true);

    const scriptsDir = await fs.mkdtemp(path.join(os.tmpdir(), "sq-scripts-postship-"));
    tempDirs.push(scriptsDir);
    const shipScript = await writeExecutableScript(
      scriptsDir,
      "ship.sh",
      '#!/bin/sh\nprintf "DEPLOY_START=1\\nSTATUS=ok\\nROLLBACK_TARGET=%s\\n" "$SHIPQUEUE_HEAD_COMMIT_SHA" > "$SHIPQUEUE_OUTPUT"\nexit 0\n'
    );
    const failingPostShip = await writeExecutableScript(
      scriptsDir,
      "post-ship.sh",
      "#!/bin/sh\necho 'post ship boom' >&2\nexit 1\n"
    );

    const mem = createInMemoryRunnerApi({
      projectSlug: slug,
      planPath: fixture.planRelPath,
      initialStatusOverride: "SHIPPING"
    });
    const pgBackedClient = {
      ...mem.client,
      async completeShip(input: {
        run_id: string;
        project_id: string;
        package_id: string;
        rollback_target_sha?: string | null;
      }) {
        const res = await completeShipTransaction(db, {
          runId: input.run_id,
          projectId: input.project_id,
          packageId: input.package_id,
          rollbackTargetSha: input.rollback_target_sha
        });
        return {
          run_id: res.runId,
          package_id: res.packageId,
          staging_lock_released: res.stagingLockReleased
        };
      }
    };

    const config = fixture.makeRunnerConfig(slug, {
      trusted_scripts: {
        ship_cmd: shipScript.scriptPath,
        ship_cmd_sha256: shipScript.sha256,
        post_ship_cmd: failingPostShip.scriptPath,
        post_ship_cmd_sha256: failingPostShip.sha256
      }
    });

    const nowIso = new Date().toISOString();
    const res = await executeShipFlow({
      apiClient: pgBackedClient,
      project: {
        id: proj.id,
        slug: proj.slug,
        name: proj.name,
        stage_url_template: null,
        active_staging_run_id: run.id,
        last_event_seq: 0,
        created_at: nowIso
      },
      pkg: {
        id: pkg.id,
        project_id: proj.id,
        key: pkg.key,
        title: pkg.title,
        plan_path: pkg.plan_path,
        audit_path: null,
        status: "SHIPPING",
        priority_score: 0,
        destructive_gate: false,
        created_at: nowIso,
        updated_at: nowIso
      },
      run: {
        id: run.id,
        package_id: pkg.id,
        project_id: proj.id,
        status: "SHIPPING",
        attempt_no: 1,
        revision_no: 0,
        runner_id: null,
        lease_expires_at: null,
        base_trunk_sha: headSha,
        head_commit_sha: headSha,
        stage_verified_sha: headSha,
        plan_sha256: null,
        stage_url: null,
        rollback_target_sha: null,
        min_compatible_rollback_sha: null,
        has_contract_migration: false,
        premerge_verdict_json: null,
        created_at: nowIso,
        updated_at: nowIso
      },
      projectConfig: config.projects[slug]!,
      worktreePath: fixture.repoDir,
      // Simulate process crash right between committed SHIPPED transaction and post_ship_cmd
      beforePostShipHook: async () => {
        throw new Error("SIMULATED_CRASH_BEFORE_POST_SHIP");
      }
    });

    expect(res.outcome).toBe("shipped");
    if (res.outcome === "shipped") {
      expect(res.postShipWarning).toContain("SIMULATED_CRASH_BEFORE_POST_SHIP");
    }

    // Verify in real PostgreSQL: run is SHIPPED, package is SHIPPED, and active_staging_run_id IS NULL!
    const dbRun = (await pool.query<{ status: string }>("SELECT status FROM runs WHERE id = $1", [run.id])).rows[0];
    const dbPkg = (await pool.query<{ status: string }>("SELECT status FROM packages WHERE id = $1", [pkg.id])).rows[0];
    const dbProj = (
      await pool.query<{ active_staging_run_id: string | null }>(
        "SELECT active_staging_run_id FROM projects WHERE id = $1",
        [proj.id]
      )
    ).rows[0];
    expect(dbRun?.status).toBe("SHIPPED");
    expect(dbPkg?.status).toBe("SHIPPED");
    expect(dbProj?.active_staging_run_id).toBeNull();
  });

  it("StageAdapter reads STAGE_VERIFIED_SHA strictly from SHIPQUEUE_OUTPUT, rejects mismatch, and builds redacted Acceptance Brief", async () => {
    const fixture = await createTempGitRepoWithPlan({
      planMarkdown: "# Plan\n- [x] Done\n"
    });
    tempDirs.push(fixture.rootDir);
    const headSha = await getHeadSha(fixture.repoDir);

    const scriptsDir = await fs.mkdtemp(path.join(os.tmpdir(), "sq-scripts-stage-"));
    tempDirs.push(scriptsDir);

    const stageScript = await writeExecutableScript(
      scriptsDir,
      "stage.sh",
      [
        "#!/bin/sh",
        'printf "STAGE_VERIFIED_SHA=%s\\nSTAGE_URL=https://stage.example.com/pr-1\\n" "$SHIPQUEUE_HEAD_COMMIT_SHA" > "$SHIPQUEUE_OUTPUT"',
        "exit 0"
      ].join("\n")
    );

    const premerge: PremergeVerdict = {
      regression: { status: "pass", evidence: "all 42 tests passed" },
      side_effects: { status: "pass", evidence: "no breaking API changes" },
      think_ahead: { status: "pass", evidence: "edge cases verified" },
      compatibility: { status: "pass", evidence: "backward compatible" },
      floor_guard: { status: "pass", exit_code: 0 }
    };

    const api = createInMemoryRunnerApi({
      projectSlug: "demo-stage",
      planPath: fixture.planRelPath,
      initialStatusOverride: "READY_FOR_STAGING",
      enforceStateMachine: true
    });
    const config = fixture.makeRunnerConfig("demo-stage", {
      trusted_scripts: {
        stage_cmd: stageScript.scriptPath,
        stage_cmd_sha256: stageScript.sha256
      }
    });
    const nowIso = new Date().toISOString();

    const adapter = new StageAdapter();
    const res = await adapter.deploy({
      apiClient: api.client,
      project: {
        id: api.projectId,
        slug: "demo-stage",
        name: "Demo Stage",
        stage_url_template: "https://stage.example.com",
        active_staging_run_id: null,
        last_event_seq: 0,
        created_at: nowIso
      },
      pkg: {
        id: api.packageId,
        project_id: api.projectId,
        key: "PKG-STAGE",
        title: "Stage test",
        plan_path: fixture.planRelPath,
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
        runner_id: "runner-1",
        lease_expires_at: new Date(Date.now() + 60_000).toISOString(),
        base_trunk_sha: headSha,
        head_commit_sha: headSha,
        stage_verified_sha: null,
        plan_sha256: null,
        stage_url: null,
        rollback_target_sha: null,
        min_compatible_rollback_sha: null,
        has_contract_migration: false,
        premerge_verdict_json: premerge,
        created_at: nowIso,
        updated_at: nowIso
      },
      projectConfig: config.projects["demo-stage"]!,
      worktreePath: fixture.repoDir,
      headCommitSha: headSha,
      premergeVerdict: premerge,
      reviewerSummary: "Clean implementation; token Bearer secret_should_be_redacted_12345",
      screenshotCapturer: {
        async capture() {
          return {
            desktopPath: "/tmp/desktop.png",
            mobilePath: "/tmp/mobile.png",
            warnings: []
          };
        }
      }
    });

    expect(res.outcome).toBe("awaiting_acceptance");
    if (res.outcome === "awaiting_acceptance") {
      expect(res.stageVerifiedSha).toBe(headSha);
      expect(res.stageUrl).toBe("https://stage.example.com/pr-1");
      expect(res.brief.text).not.toContain("secret_should_be_redacted_12345");
      expect(res.brief.text).toContain("all 42 tests passed");
      expect(res.brief.screenshots.desktopPath).toBe("/tmp/desktop.png");
    }

    // Acceptance brief helper redacts secrets directly
    const brief = buildAcceptanceBrief({
      projectName: "Demo",
      packageKey: "PKG-1",
      packageTitle: "Title",
      summary: "Summary with Bearer canary_secret_value_9999",
      stageUrl: "https://stage.example.com",
      stageVerifiedSha: headSha,
      premergeVerdict: premerge,
      destructiveGate: true,
      hasContractMigration: false
    });
    expect(brief.text).not.toContain("canary_secret_value_9999");
    expect(brief.destructiveGate).toBe(true);

    // Negative 1: script inside untrusted agent worktree MUST be refused (fail-closed)
    const untrustedScript = await writeExecutableScript(
      fixture.repoDir,
      "untrusted-stage.sh",
      '#!/bin/sh\nprintf "STAGE_VERIFIED_SHA=%s\\n" "$SHIPQUEUE_HEAD_COMMIT_SHA" > "$SHIPQUEUE_OUTPUT"\n'
    );
    const apiUntrusted = createInMemoryRunnerApi({
      projectSlug: "demo-stage",
      planPath: fixture.planRelPath,
      initialStatusOverride: "READY_FOR_STAGING",
      enforceStateMachine: true
    });
    const untrustedRes = await adapter.deploy({
      apiClient: apiUntrusted.client,
      project: {
        id: apiUntrusted.projectId,
        slug: "demo-stage",
        name: "Demo Stage",
        stage_url_template: null,
        active_staging_run_id: null,
        last_event_seq: 0,
        created_at: nowIso
      },
      pkg: {
        id: apiUntrusted.packageId,
        project_id: apiUntrusted.projectId,
        key: "PKG-STAGE-2",
        title: "Untrusted script",
        plan_path: fixture.planRelPath,
        audit_path: null,
        status: "READY_FOR_STAGING",
        priority_score: 0,
        destructive_gate: false,
        created_at: nowIso,
        updated_at: nowIso
      },
      run: {
        id: apiUntrusted.runId,
        package_id: apiUntrusted.packageId,
        project_id: apiUntrusted.projectId,
        status: "READY_FOR_STAGING",
        attempt_no: 1,
        revision_no: 0,
        runner_id: "runner-1",
        lease_expires_at: new Date(Date.now() + 60_000).toISOString(),
        base_trunk_sha: headSha,
        head_commit_sha: headSha,
        stage_verified_sha: null,
        plan_sha256: null,
        stage_url: null,
        rollback_target_sha: null,
        min_compatible_rollback_sha: null,
        has_contract_migration: false,
        premerge_verdict_json: premerge,
        created_at: nowIso,
        updated_at: nowIso
      },
      projectConfig: {
        ...config.projects["demo-stage"]!,
        trusted_scripts: { stage_cmd: untrustedScript.scriptPath }
      },
      worktreePath: fixture.repoDir,
      headCommitSha: headSha,
      premergeVerdict: premerge
    });
    expect(untrustedRes.outcome).toBe("blocked");
    if (untrustedRes.outcome === "blocked") {
      expect(untrustedRes.reason).toContain("untrusted agent worktree");
    }

    // Negative 2: STAGE_VERIFIED_SHA printed only to stdout (empty SHIPQUEUE_OUTPUT) -> blocked fail-closed
    const fakeStageScript = await writeExecutableScript(
      scriptsDir,
      "fake-stage.sh",
      '#!/bin/sh\necho "STAGE_VERIFIED_SHA=$SHIPQUEUE_HEAD_COMMIT_SHA"\nexit 0\n'
    );
    const apiFake = createInMemoryRunnerApi({
      projectSlug: "demo-stage",
      planPath: fixture.planRelPath,
      initialStatusOverride: "READY_FOR_STAGING",
      enforceStateMachine: true
    });
    const fakeRes = await adapter.deploy({
      apiClient: apiFake.client,
      project: {
        id: apiFake.projectId,
        slug: "demo-stage",
        name: "Demo Stage",
        stage_url_template: null,
        active_staging_run_id: null,
        last_event_seq: 0,
        created_at: nowIso
      },
      pkg: {
        id: apiFake.packageId,
        project_id: apiFake.projectId,
        key: "PKG-STAGE-3",
        title: "Fake stdout sha",
        plan_path: fixture.planRelPath,
        audit_path: null,
        status: "READY_FOR_STAGING",
        priority_score: 0,
        destructive_gate: false,
        created_at: nowIso,
        updated_at: nowIso
      },
      run: {
        id: apiFake.runId,
        package_id: apiFake.packageId,
        project_id: apiFake.projectId,
        status: "READY_FOR_STAGING",
        attempt_no: 1,
        revision_no: 0,
        runner_id: "runner-1",
        lease_expires_at: new Date(Date.now() + 60_000).toISOString(),
        base_trunk_sha: headSha,
        head_commit_sha: headSha,
        stage_verified_sha: null,
        plan_sha256: null,
        stage_url: null,
        rollback_target_sha: null,
        min_compatible_rollback_sha: null,
        has_contract_migration: false,
        premerge_verdict_json: premerge,
        created_at: nowIso,
        updated_at: nowIso
      },
      projectConfig: {
        ...config.projects["demo-stage"]!,
        trusted_scripts: {
          stage_cmd: fakeStageScript.scriptPath,
          stage_cmd_sha256: fakeStageScript.sha256
        }
      },
      worktreePath: fixture.repoDir,
      headCommitSha: headSha,
      premergeVerdict: premerge
    });
    expect(fakeRes.outcome).toBe("blocked");
    if (fakeRes.outcome === "blocked") {
      expect(fakeRes.reason).toContain("STAGE_VERIFIED_SHA_MISMATCH");
    }
  });

  it("7. Defect 2: executeShipFlow transitions cleanly out of SHIPPING on clean rebase (-> VERIFYING), exit 5 (-> AWAITING_OWNER_MIGRATION), and contract migration (-> BLOCKED)", async () => {
    // Verify state machine allows pre-deploy exits from SHIPPING
    expect(canTransition("SHIPPING", "VERIFYING")).toBe(true);
    expect(canTransition("SHIPPING", "AWAITING_OWNER_MIGRATION")).toBe(true);
    expect(canTransition("SHIPPING", "BLOCKED")).toBe(true);

    // 7a. Clean rebase when base_ref moves ahead on a non-conflicting file -> transitions SHIPPING -> VERIFYING
    const fixtureRebase = await createTempGitRepoWithPlan({
      planMarkdown: "# Plan\n- [x] Done\n",
      extraFiles: { "main-only.txt": "v1\n", "branch-only.txt": "v1\n" }
    });
    tempDirs.push(fixtureRebase.rootDir);
    const baseSha = await getHeadSha(fixtureRebase.repoDir);
    const wtDir = path.join(fixtureRebase.rootDir, "wt-clean-rebase");
    await runGit(fixtureRebase.repoDir, ["worktree", "add", "-b", "feat/clean-rebase", wtDir, baseSha]);
    await fs.writeFile(path.join(wtDir, "branch-only.txt"), "v2-branch\n", "utf8");
    const branchSha = await commitAll(wtDir, "feat: branch change");
    await fs.writeFile(path.join(fixtureRebase.repoDir, "main-only.txt"), "v2-main\n", "utf8");
    const movedMainSha = await commitAll(fixtureRebase.repoDir, "chore: main moved");

    const apiRebase = createInMemoryRunnerApi({
      projectSlug: "clean-rebase",
      planPath: fixtureRebase.planRelPath,
      initialStatusOverride: "SHIPPING",
      enforceStateMachine: true
    });
    const cfgRebase = fixtureRebase.makeRunnerConfig("clean-rebase");
    const nowIso = new Date().toISOString();
    const rebaseRes = await executeShipFlow({
      apiClient: apiRebase.client,
      project: {
        id: apiRebase.projectId,
        slug: "clean-rebase",
        name: "Clean Rebase",
        stage_url_template: null,
        active_staging_run_id: apiRebase.runId,
        last_event_seq: 0,
        created_at: nowIso
      },
      pkg: {
        id: apiRebase.packageId,
        project_id: apiRebase.projectId,
        key: "PKG-REB",
        title: "Clean rebase",
        plan_path: fixtureRebase.planRelPath,
        audit_path: null,
        status: "SHIPPING",
        priority_score: 0,
        destructive_gate: false,
        created_at: nowIso,
        updated_at: nowIso
      },
      run: {
        id: apiRebase.runId,
        package_id: apiRebase.packageId,
        project_id: apiRebase.projectId,
        status: "SHIPPING",
        attempt_no: 1,
        revision_no: 0,
        runner_id: "runner-1",
        lease_expires_at: new Date(Date.now() + 60_000).toISOString(),
        base_trunk_sha: baseSha,
        head_commit_sha: branchSha,
        stage_verified_sha: branchSha,
        plan_sha256: null,
        stage_url: null,
        rollback_target_sha: null,
        min_compatible_rollback_sha: null,
        has_contract_migration: false,
        premerge_verdict_json: null,
        created_at: nowIso,
        updated_at: nowIso
      },
      projectConfig: cfgRebase.projects["clean-rebase"]!,
      worktreePath: wtDir
    });
    expect(rebaseRes.outcome).toBe("rebased_needs_reverify");
    expect(apiRebase.state.currentStatus).toBe("VERIFYING");
    expect(apiRebase.state.transitions).toContain("VERIFYING");
    if (rebaseRes.outcome === "rebased_needs_reverify") {
      expect(rebaseRes.newBaseTrunkSha).toBe(movedMainSha);
    }

    // 7b. ship_cmd exit 5 (migration_required) from SHIPPING -> transitions SHIPPING -> AWAITING_OWNER_MIGRATION
    const scriptsDir = await fs.mkdtemp(path.join(os.tmpdir(), "sq-exit5-"));
    tempDirs.push(scriptsDir);
    const exit5Script = await writeExecutableScript(
      scriptsDir,
      "exit5-ship.sh",
      '#!/bin/sh\nprintf "REASON=pending_migrations\\n" > "$SHIPQUEUE_OUTPUT"\nexit 5\n'
    );
    const fixtureExit5 = await createTempGitRepoWithPlan({ planMarkdown: "# Plan\n" });
    tempDirs.push(fixtureExit5.rootDir);
    const exit5Sha = await getHeadSha(fixtureExit5.repoDir);
    const apiExit5 = createInMemoryRunnerApi({
      projectSlug: "exit5-ship",
      planPath: fixtureExit5.planRelPath,
      initialStatusOverride: "SHIPPING",
      enforceStateMachine: true
    });
    const cfgExit5 = fixtureExit5.makeRunnerConfig("exit5-ship", {
      trusted_scripts: { ship_cmd: exit5Script.scriptPath, ship_cmd_sha256: exit5Script.sha256 }
    });
    const exit5Res = await executeShipFlow({
      apiClient: apiExit5.client,
      project: {
        id: apiExit5.projectId,
        slug: "exit5-ship",
        name: "Exit5",
        stage_url_template: null,
        active_staging_run_id: apiExit5.runId,
        last_event_seq: 0,
        created_at: nowIso
      },
      pkg: {
        id: apiExit5.packageId,
        project_id: apiExit5.projectId,
        key: "PKG-E5",
        title: "Exit 5",
        plan_path: fixtureExit5.planRelPath,
        audit_path: null,
        status: "SHIPPING",
        priority_score: 0,
        destructive_gate: false,
        created_at: nowIso,
        updated_at: nowIso
      },
      run: {
        id: apiExit5.runId,
        package_id: apiExit5.packageId,
        project_id: apiExit5.projectId,
        status: "SHIPPING",
        attempt_no: 1,
        revision_no: 0,
        runner_id: "runner-1",
        lease_expires_at: new Date(Date.now() + 60_000).toISOString(),
        base_trunk_sha: exit5Sha,
        head_commit_sha: exit5Sha,
        stage_verified_sha: exit5Sha,
        plan_sha256: null,
        stage_url: null,
        rollback_target_sha: null,
        min_compatible_rollback_sha: null,
        has_contract_migration: false,
        premerge_verdict_json: null,
        created_at: nowIso,
        updated_at: nowIso
      },
      projectConfig: cfgExit5.projects["exit5-ship"]!,
      worktreePath: fixtureExit5.repoDir
    });
    expect(exit5Res.outcome).toBe("awaiting_owner_migration");
    expect(apiExit5.state.currentStatus).toBe("AWAITING_OWNER_MIGRATION");

    // 7c. Contract migration from SHIPPING -> mandatory transition SHIPPING -> BLOCKED (no silent swallow)
    await runGit(fixtureExit5.repoDir, ["checkout", "-b", "feat/contract-from-shipping"]);
    const dropMig = path.join(fixtureExit5.repoDir, "migrations", "0005_drop.sql");
    await fs.mkdir(path.dirname(dropMig), { recursive: true });
    await fs.writeFile(dropMig, "DROP TABLE legacy_items;\n", "utf8");
    const dropSha = await commitAll(fixtureExit5.repoDir, "feat: drop table");
    const apiDrop = createInMemoryRunnerApi({
      projectSlug: "exit5-ship",
      planPath: fixtureExit5.planRelPath,
      initialStatusOverride: "SHIPPING",
      enforceStateMachine: true
    });
    const dropRes = await executeShipFlow({
      apiClient: apiDrop.client,
      project: {
        id: apiDrop.projectId,
        slug: "exit5-ship",
        name: "Exit5",
        stage_url_template: null,
        active_staging_run_id: apiDrop.runId,
        last_event_seq: 0,
        created_at: nowIso
      },
      pkg: {
        id: apiDrop.packageId,
        project_id: apiDrop.projectId,
        key: "PKG-DROP",
        title: "Drop",
        plan_path: fixtureExit5.planRelPath,
        audit_path: null,
        status: "SHIPPING",
        priority_score: 0,
        destructive_gate: false,
        created_at: nowIso,
        updated_at: nowIso
      },
      run: {
        id: apiDrop.runId,
        package_id: apiDrop.packageId,
        project_id: apiDrop.projectId,
        status: "SHIPPING",
        attempt_no: 1,
        revision_no: 0,
        runner_id: "runner-1",
        lease_expires_at: new Date(Date.now() + 60_000).toISOString(),
        base_trunk_sha: exit5Sha,
        head_commit_sha: dropSha,
        stage_verified_sha: dropSha,
        plan_sha256: null,
        stage_url: null,
        rollback_target_sha: null,
        min_compatible_rollback_sha: null,
        has_contract_migration: false,
        premerge_verdict_json: null,
        created_at: nowIso,
        updated_at: nowIso
      },
      projectConfig: cfgExit5.projects["exit5-ship"]!,
      worktreePath: fixtureExit5.repoDir
    });
    expect(dropRes.outcome).toBe("contract_migration_blocked");
    expect(apiDrop.state.currentStatus).toBe("BLOCKED");
  });

  it("8. Defect 3: analyzePendingMigrations treats modified (M) existing SQL migration as contract/destructive (fail-closed) even with additive DDL", async () => {
    const fixture = await createTempGitRepoWithPlan({
      planMarkdown: "# Plan\n",
      extraFiles: {
        "migrations/0001_init.sql": "CREATE TABLE IF NOT EXISTS items (id uuid PRIMARY KEY);\n"
      }
    });
    tempDirs.push(fixture.rootDir);

    await runGit(fixture.repoDir, ["checkout", "-b", "feat/modify-existing-mig"]);
    await fs.writeFile(
      path.join(fixture.repoDir, "migrations/0001_init.sql"),
      [
        "CREATE TABLE IF NOT EXISTS items (id uuid PRIMARY KEY);",
        "ALTER TABLE items ADD COLUMN IF NOT EXISTS note TEXT NULL;"
      ].join("\n") + "\n",
      "utf8"
    );
    await commitAll(fixture.repoDir, "chore: modify existing migration file");

    const analysis = await analyzePendingMigrations({
      worktreePath: fixture.repoDir,
      baseRef: "main"
    });
    expect(analysis.hasMigrations).toBe(true);
    expect(analysis.hasContractMigration).toBe(true);
    expect(analysis.destructiveGate).toBe(true);
    expect(analysis.requiresExpandApproval).toBe(false);
    expect(analysis.reasons.some((r) => r.includes("0001_init.sql"))).toBe(true);
  });

  it("9. Defect 8: runTrustedCommand spawns detached process group and kills grandchild processes on timeout", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "sq-pgid-kill-"));
    tempDirs.push(tmpDir);
    const pidFile = path.join(tmpDir, "grandchild.pid");

    const { scriptPath, sha256 } = await writeExecutableScript(
      tmpDir,
      "spawn-grandchild.sh",
      [
        "#!/bin/sh",
        "sleep 30 &",
        `echo $! > "${pidFile}"`,
        "wait"
      ].join("\n")
    );

    const res = await runTrustedCommand({
      scriptPath,
      expectedSha256: sha256,
      cwd: tmpDir,
      timeoutMs: 250
    });
    expect(res.timedOut).toBe(true);

    // Wait briefly and verify grandchild process was killed along with the process group
    const pidRaw = (await fs.readFile(pidFile, "utf8")).trim();
    const grandchildPid = Number(pidRaw);
    expect(Number.isInteger(grandchildPid) && grandchildPid > 0).toBe(true);

    let alive = true;
    for (let i = 0; i < 20; i += 1) {
      try {
        process.kill(grandchildPid, 0);
        await new Promise((r) => setTimeout(r, 50));
      } catch {
        alive = false;
        break;
      }
    }
    if (alive) {
      try {
        process.kill(grandchildPid, "SIGKILL");
      } catch {
        // ignore
      }
    }
    expect(alive).toBe(false);
  });

  it("10. preflight stop (DEPLOY_START=0 + STATUS=preflight_blocked) transitions SHIPPING -> BLOCKED (not DEPLOY_UNKNOWN), while DEPLOY_START=1 still fails closed to DEPLOY_UNKNOWN", async () => {
    const fixture = await createTempGitRepoWithPlan({
      planMarkdown: "# Plan\n- [x] Done\n"
    });
    tempDirs.push(fixture.rootDir);

    const scriptsDir = await fs.mkdtemp(path.join(os.tmpdir(), "sq-scripts-preflight-"));
    tempDirs.push(scriptsDir);

    const preflightStop = await writeExecutableScript(
      scriptsDir,
      "preflight-stop.sh",
      [
        "#!/bin/sh",
        'printf "DEPLOY_START=0\\nSTATUS=preflight_blocked\\nREASON=preflight_status_drift_rc_4\\n" > "$SHIPQUEUE_OUTPUT"',
        "exit 3"
      ].join("\n")
    );

    const headSha = await getHeadSha(fixture.repoDir);
    const { client, state, runId, projectId, packageId } = createInMemoryRunnerApi({
      projectSlug: "demo-preflight",
      planPath: fixture.planRelPath,
      initialStatusOverride: "SHIPPING",
      enforceStateMachine: true
    });
    const cfg = fixture.makeRunnerConfig("demo-preflight", {
      base_ref: "main",
      has_remote: false,
      trusted_scripts: {
        ship_cmd: preflightStop.scriptPath,
        ship_cmd_sha256: preflightStop.sha256
      }
    });

    const res = await executeShipFlow({
      apiClient: client,
      project: {
        id: projectId,
        slug: "demo-preflight",
        name: "Demo Preflight",
        stage_url_template: null,
        active_staging_run_id: null,
        last_event_seq: 0,
        created_at: new Date().toISOString()
      },
      pkg: {
        id: packageId,
        project_id: projectId,
        key: "PF-01",
        title: "Preflight Stop",
        plan_path: fixture.planRelPath,
        audit_path: null,
        status: "SHIPPING",
        priority_score: 100,
        destructive_gate: false,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString()
      },
      run: {
        id: runId,
        package_id: packageId,
        project_id: projectId,
        status: "SHIPPING",
        attempt_no: 1,
        revision_no: 0,
        runner_id: "runner-1",
        lease_expires_at: new Date(Date.now() + 60_000).toISOString(),
        base_trunk_sha: headSha,
        head_commit_sha: headSha,
        stage_verified_sha: headSha,
        plan_sha256: null,
        stage_url: null,
        rollback_target_sha: null,
        min_compatible_rollback_sha: null,
        has_contract_migration: false,
        premerge_verdict_json: null,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString()
      },
      projectConfig: cfg.projects["demo-preflight"]!,
      worktreePath: fixture.repoDir,
      ownerApprovedExpandMigrations: false
    });

    expect(res.status).toBe("BLOCKED");
    expect(state.currentStatus).toBe("BLOCKED");

    // If DEPLOY_START=1 was already written, STATUS=preflight_blocked must NEVER downgrade DEPLOY_UNKNOWN
    const startedStop = await writeExecutableScript(
      scriptsDir,
      "started-stop.sh",
      [
        "#!/bin/sh",
        'printf "DEPLOY_START=1\\nSTATUS=preflight_blocked\\nREASON=mid_deploy_fail\\n" > "$SHIPQUEUE_OUTPUT"',
        "exit 3"
      ].join("\n")
    );
    const api2 = createInMemoryRunnerApi({
      projectSlug: "demo-preflight",
      planPath: fixture.planRelPath,
      initialStatusOverride: "SHIPPING",
      enforceStateMachine: true
    });
    const cfg2 = fixture.makeRunnerConfig("demo-preflight", {
      base_ref: "main",
      has_remote: false,
      trusted_scripts: {
        ship_cmd: startedStop.scriptPath,
        ship_cmd_sha256: startedStop.sha256
      }
    });
    const res2 = await executeShipFlow({
      apiClient: api2.client,
      project: {
        id: api2.projectId,
        slug: "demo-preflight",
        name: "Demo Preflight",
        stage_url_template: null,
        active_staging_run_id: null,
        last_event_seq: 0,
        created_at: new Date().toISOString()
      },
      pkg: {
        id: api2.packageId,
        project_id: api2.projectId,
        key: "PF-02",
        title: "Started Stop",
        plan_path: fixture.planRelPath,
        audit_path: null,
        status: "SHIPPING",
        priority_score: 100,
        destructive_gate: false,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString()
      },
      run: {
        id: api2.runId,
        package_id: api2.packageId,
        project_id: api2.projectId,
        status: "SHIPPING",
        attempt_no: 1,
        revision_no: 0,
        runner_id: "runner-1",
        lease_expires_at: new Date(Date.now() + 60_000).toISOString(),
        base_trunk_sha: headSha,
        head_commit_sha: headSha,
        stage_verified_sha: headSha,
        plan_sha256: null,
        stage_url: null,
        rollback_target_sha: null,
        min_compatible_rollback_sha: null,
        has_contract_migration: false,
        premerge_verdict_json: null,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString()
      },
      projectConfig: cfg2.projects["demo-preflight"]!,
      worktreePath: fixture.repoDir,
      ownerApprovedExpandMigrations: false
    });
    expect(res2.status).toBe("DEPLOY_UNKNOWN");
    expect(api2.state.currentStatus).toBe("DEPLOY_UNKNOWN");

    // Per-project trusted_scripts.ship_timeout_sec overrides default 900s timeout
    const cfgWithTimeout = fixture.makeRunnerConfig("demo-preflight", {
      trusted_scripts: {
        ship_cmd: preflightStop.scriptPath,
        ship_cmd_sha256: preflightStop.sha256,
        ship_timeout_sec: 3600
      } as Record<string, unknown> as never
    });
    let capturedTimeoutMs: number | undefined;
    await executeShipFlow({
      apiClient: createInMemoryRunnerApi({
        projectSlug: "demo-preflight",
        planPath: fixture.planRelPath,
        initialStatusOverride: "SHIPPING",
        enforceStateMachine: true
      }).client,
      prodAdapter: {
        async runShip(opts) {
          capturedTimeoutMs = opts.timeoutMs;
          return {
            outcome: "preflight_blocked",
            reason: "preflight_status_drift_rc_4",
            deployStarted: false,
            output: { DEPLOY_START: "0", STATUS: "preflight_blocked" },
            stdout: "",
            stderr: "",
            exitCode: 3
          };
        },
        async runMigrate() {
          throw new Error("not used");
        }
      } as unknown as ShellProdAdapter,
      project: {
        id: projectId,
        slug: "demo-preflight",
        name: "Demo Preflight",
        stage_url_template: null,
        active_staging_run_id: null,
        last_event_seq: 0,
        created_at: new Date().toISOString()
      },
      pkg: {
        id: packageId,
        project_id: projectId,
        key: "PF-03",
        title: "Timeout Override",
        plan_path: fixture.planRelPath,
        audit_path: null,
        status: "SHIPPING",
        priority_score: 100,
        destructive_gate: false,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString()
      },
      run: {
        id: runId,
        package_id: packageId,
        project_id: projectId,
        status: "SHIPPING",
        attempt_no: 1,
        revision_no: 0,
        runner_id: "runner-1",
        lease_expires_at: new Date(Date.now() + 60_000).toISOString(),
        base_trunk_sha: headSha,
        head_commit_sha: headSha,
        stage_verified_sha: headSha,
        plan_sha256: null,
        stage_url: null,
        rollback_target_sha: null,
        min_compatible_rollback_sha: null,
        has_contract_migration: false,
        premerge_verdict_json: null,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString()
      },
      projectConfig: cfgWithTimeout.projects["demo-preflight"]!,
      worktreePath: fixture.repoDir,
      ownerApprovedExpandMigrations: false
    });
    expect(capturedTimeoutMs).toBe(3_600_000);
  });

  it("executes migrate_cmd + ship_cmd for approvedDataMigration on reviewed bounded UPDATE backfill, still blocks destructive SQL fail-closed, and preserves approved protected_paths across clean trunk rebase", async () => {
    const fixture = await createTempGitRepoWithPlan({
      planMarkdown: "# Data Backfill\n\n## Phase 1: Backfill\n- Run bounded update\n"
    });
    tempDirs.push(fixture.rootDir);

    const scriptsDir = path.join(fixture.rootDir, "trusted-data-scripts");
    await fs.mkdir(scriptsDir, { recursive: true });
    const traceFile = path.join(scriptsDir, "trace.log");
    const migOk = await writeExecutableScript(
      scriptsDir,
      "mig-ok.sh",
      [
        "#!/bin/sh",
        `echo "MIGRATE:$SHIPQUEUE_MIGRATION_FILES" >> "${traceFile}"`,
        'printf "DEPLOY_START=1\\nSTATUS=ok\\nAPPLIED=%s\\n" "$SHIPQUEUE_MIGRATION_FILES" > "$SHIPQUEUE_OUTPUT"',
        "exit 0"
      ].join("\n")
    );
    const shipOk = await writeExecutableScript(
      scriptsDir,
      "ship-ok.sh",
      [
        "#!/bin/sh",
        `echo "SHIP:APPLIED=$SHIPQUEUE_MIGRATIONS_APPLIED" >> "${traceFile}"`,
        'printf "DEPLOY_START=1\\nSTATUS=ok\\nROLLBACK_TARGET=%s\\n" "$SHIPQUEUE_BASE_TRUNK_SHA" > "$SHIPQUEUE_OUTPUT"',
        "exit 0"
      ].join("\n")
    );

    await fs.mkdir(path.join(fixture.repoDir, "infra/selfhost"), { recursive: true });
    await fs.writeFile(path.join(fixture.repoDir, "infra/selfhost/env.example"), "# base\n", "utf8");
    await commitAll(fixture.repoDir, "chore: add base env.example");
    const initialBaseSha = await getHeadSha(fixture.repoDir);

    // Create feature branch touching protected path + safe reviewed UPDATE backfill migration
    await runGit(fixture.repoDir, ["checkout", "-b", "feat/data-backfill"]);
    await fs.writeFile(
      path.join(fixture.repoDir, "infra/selfhost/env.example"),
      "# base\n# EMAIL_DB_CONFIG=true\n",
      "utf8"
    );
    await fs.mkdir(path.join(fixture.repoDir, "migrations"), { recursive: true });
    await fs.writeFile(
      path.join(fixture.repoDir, "migrations/0190_kpi_backfill.sql"),
      [
        "SET LOCAL lock_timeout = '5s';",
        "DO $$",
        "DECLARE v_org_id text; v_tz text;",
        "BEGIN",
        "  FOR v_org_id, v_tz IN SELECT id, timezone FROM public.organization LOOP",
        "    PERFORM set_config('app.current_org_id', v_org_id, true);",
        "    UPDATE public.badges SET is_active = false WHERE organization_id = v_org_id AND is_active;",
        "  END LOOP;",
        "END $$;"
      ].join("\n"),
      "utf8"
    );
    await commitAll(fixture.repoDir, "feat: add reviewed data backfill and env comment");
    const approvedProtectedSha = await getHeadSha(fixture.repoDir);

    // Advance main on an unrelated file, then rebase feature branch onto main so HEAD SHA changes while protected diff stays identical
    await runGit(fixture.repoDir, ["checkout", "main"]);
    await fs.writeFile(path.join(fixture.repoDir, "README-main.md"), "trunk advanced\n", "utf8");
    await commitAll(fixture.repoDir, "chore: advance main");
    const newMainSha = await getHeadSha(fixture.repoDir);

    await runGit(fixture.repoDir, ["checkout", "feat/data-backfill"]);
    await runGit(fixture.repoDir, ["rebase", "main"]);
    const rebasedHeadSha = await getHeadSha(fixture.repoDir);
    expect(rebasedHeadSha).not.toBe(approvedProtectedSha);
    expect(newMainSha).not.toBe(initialBaseSha);

    const api1 = createInMemoryRunnerApi({
      projectSlug: "demo-data-mig",
      planPath: fixture.planRelPath,
      initialStatusOverride: "SHIPPING",
      enforceStateMachine: true
    });
    const cfg = fixture.makeRunnerConfig("demo-data-mig", {
      base_ref: "main",
      has_remote: false,
      protected_paths: ["infra/**"],
      trusted_scripts: {
        migrate_cmd: migOk.scriptPath,
        migrate_cmd_sha256: migOk.sha256,
        ship_cmd: shipOk.scriptPath,
        ship_cmd_sha256: shipOk.sha256
      }
    });

    const resApproved = await executeShipFlow({
      apiClient: api1.client,
      project: {
        id: api1.projectId,
        slug: "demo-data-mig",
        name: "Demo Data Mig",
        stage_url_template: null,
        active_staging_run_id: null,
        last_event_seq: 0,
        created_at: new Date().toISOString()
      },
      pkg: {
        id: api1.packageId,
        project_id: api1.projectId,
        key: "DATA-01",
        title: "Reviewed Data Backfill",
        plan_path: fixture.planRelPath,
        audit_path: null,
        status: "SHIPPING",
        priority_score: 100,
        destructive_gate: false,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString()
      },
      run: {
        id: api1.runId,
        package_id: api1.packageId,
        project_id: api1.projectId,
        status: "SHIPPING",
        attempt_no: 1,
        revision_no: 0,
        runner_id: "runner-1",
        lease_expires_at: new Date(Date.now() + 60_000).toISOString(),
        base_trunk_sha: newMainSha,
        head_commit_sha: rebasedHeadSha,
        stage_verified_sha: rebasedHeadSha,
        plan_sha256: null,
        stage_url: null,
        rollback_target_sha: null,
        min_compatible_rollback_sha: null,
        has_contract_migration: true,
        premerge_verdict_json: null,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString()
      },
      projectConfig: cfg.projects["demo-data-mig"]!,
      worktreePath: fixture.repoDir,
      approvedProtectedCommitSha: approvedProtectedSha,
      approvedDataMigration: true,
      ownerApprovedExpandMigrations: true
    });

    expect(resApproved.outcome).toBe("shipped");
    expect(resApproved.status).toBe("SHIPPED");
    const traceLines = (await fs.readFile(traceFile, "utf8")).trim().split(/\r?\n/);
    expect(traceLines).toEqual([
      "MIGRATE:migrations/0190_kpi_backfill.sql",
      "SHIP:APPLIED=1"
    ]);

    // Modifying the protected file after approvedProtectedSha MUST fail-closed with preflight_blocked
    await fs.writeFile(
      path.join(fixture.repoDir, "infra/selfhost/env.example"),
      "# base\n# EMAIL_DB_CONFIG=true\nUNAPPROVED_SECRET_CHANGE=1\n",
      "utf8"
    );
    await commitAll(fixture.repoDir, "feat: unapproved protected edit");
    const unapprovedProtSha = await getHeadSha(fixture.repoDir);
    const apiUnapprovedProt = createInMemoryRunnerApi({
      projectSlug: "demo-data-mig",
      planPath: fixture.planRelPath,
      initialStatusOverride: "SHIPPING",
      enforceStateMachine: true
    });
    const resUnapprovedProt = await executeShipFlow({
      apiClient: apiUnapprovedProt.client,
      project: {
        id: apiUnapprovedProt.projectId,
        slug: "demo-data-mig",
        name: "Demo Data Mig",
        stage_url_template: null,
        active_staging_run_id: null,
        last_event_seq: 0,
        created_at: new Date().toISOString()
      },
      pkg: {
        id: apiUnapprovedProt.packageId,
        project_id: apiUnapprovedProt.projectId,
        key: "DATA-01B",
        title: "Unapproved Protected Edit",
        plan_path: fixture.planRelPath,
        audit_path: null,
        status: "SHIPPING",
        priority_score: 100,
        destructive_gate: false,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString()
      },
      run: {
        id: apiUnapprovedProt.runId,
        package_id: apiUnapprovedProt.packageId,
        project_id: apiUnapprovedProt.projectId,
        status: "SHIPPING",
        attempt_no: 1,
        revision_no: 0,
        runner_id: "runner-1",
        lease_expires_at: new Date(Date.now() + 60_000).toISOString(),
        base_trunk_sha: newMainSha,
        head_commit_sha: unapprovedProtSha,
        stage_verified_sha: unapprovedProtSha,
        plan_sha256: null,
        stage_url: null,
        rollback_target_sha: null,
        min_compatible_rollback_sha: null,
        has_contract_migration: true,
        premerge_verdict_json: null,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString()
      },
      projectConfig: cfg.projects["demo-data-mig"]!,
      worktreePath: fixture.repoDir,
      approvedProtectedCommitSha: approvedProtectedSha,
      approvedDataMigration: true,
      ownerApprovedExpandMigrations: true
    });
    expect(resUnapprovedProt.outcome).toBe("preflight_blocked");
    expect(resUnapprovedProt.status).toBe("BLOCKED");

    // Restore approved protected file and add a destructive DROP statement -> even with approvedDataMigration: true, executeShipFlow MUST block fail-closed!
    await fs.writeFile(
      path.join(fixture.repoDir, "infra/selfhost/env.example"),
      "# base\n# EMAIL_DB_CONFIG=true\n",
      "utf8"
    );
    await fs.writeFile(
      path.join(fixture.repoDir, "migrations/0191_drop_col.sql"),
      `ALTER TABLE public.badges DROP COLUMN IF EXISTS legacy_col;\n`,
      "utf8"
    );
    await commitAll(fixture.repoDir, "feat: unsafe drop");
    const unsafeHeadSha = await getHeadSha(fixture.repoDir);

    const api2 = createInMemoryRunnerApi({
      projectSlug: "demo-data-mig",
      planPath: fixture.planRelPath,
      initialStatusOverride: "SHIPPING",
      enforceStateMachine: true
    });
    const resDestructive = await executeShipFlow({
      apiClient: api2.client,
      project: {
        id: api2.projectId,
        slug: "demo-data-mig",
        name: "Demo Data Mig",
        stage_url_template: null,
        active_staging_run_id: null,
        last_event_seq: 0,
        created_at: new Date().toISOString()
      },
      pkg: {
        id: api2.packageId,
        project_id: api2.projectId,
        key: "DATA-02",
        title: "Destructive Drop",
        plan_path: fixture.planRelPath,
        audit_path: null,
        status: "SHIPPING",
        priority_score: 100,
        destructive_gate: true,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString()
      },
      run: {
        id: api2.runId,
        package_id: api2.packageId,
        project_id: api2.projectId,
        status: "SHIPPING",
        attempt_no: 1,
        revision_no: 0,
        runner_id: "runner-1",
        lease_expires_at: new Date(Date.now() + 60_000).toISOString(),
        base_trunk_sha: newMainSha,
        head_commit_sha: unsafeHeadSha,
        stage_verified_sha: unsafeHeadSha,
        plan_sha256: null,
        stage_url: null,
        rollback_target_sha: null,
        min_compatible_rollback_sha: null,
        has_contract_migration: true,
        premerge_verdict_json: null,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString()
      },
      projectConfig: cfg.projects["demo-data-mig"]!,
      worktreePath: fixture.repoDir,
      approvedProtectedCommitSha: approvedProtectedSha,
      approvedDataMigration: true,
      ownerApprovedExpandMigrations: true
    });

    expect(resDestructive.status).toBe("BLOCKED");
    expect(api2.state.currentStatus).toBe("BLOCKED");
  });

  it("applies post-deploy reviewed data migrations AFTER ship_cmd succeeds and never touches DB if ship_cmd preflight fails", async () => {
    const fixture = await createTempGitRepoWithPlan({
      planMarkdown: "# Post-Deploy Tokens\n\n## Phase 1: Tokens\n- Tokenize bodies\n"
    });
    tempDirs.push(fixture.rootDir);

    const scriptsDir = path.join(fixture.rootDir, "trusted-postdeploy-scripts");
    await fs.mkdir(scriptsDir, { recursive: true });
    const traceFile = path.join(scriptsDir, "trace.log");
    const gateFile = path.join(scriptsDir, "allow-ship.flag");

    const migScript = await writeExecutableScript(
      scriptsDir,
      "mig-post.sh",
      [
        "#!/bin/sh",
        `echo "MIGRATE:$SHIPQUEUE_MIGRATION_FILES" >> "${traceFile}"`,
        'printf "DEPLOY_START=1\\nSTATUS=ok\\nAPPLIED=%s\\n" "$SHIPQUEUE_MIGRATION_FILES" > "$SHIPQUEUE_OUTPUT"',
        "exit 0"
      ].join("\n")
    );
    const shipScript = await writeExecutableScript(
      scriptsDir,
      "ship-post.sh",
      [
        "#!/bin/sh",
        `if [ ! -f "${gateFile}" ]; then`,
        `  echo "SHIP_PREFLIGHT_FAIL:APPLIED=$SHIPQUEUE_MIGRATIONS_APPLIED" >> "${traceFile}"`,
        '  printf "DEPLOY_START=0\\nSTATUS=preflight_blocked\\nREASON=ci_blocked\\n" > "$SHIPQUEUE_OUTPUT"',
        "  exit 3",
        "fi",
        `echo "SHIP_OK:APPLIED=$SHIPQUEUE_MIGRATIONS_APPLIED" >> "${traceFile}"`,
        'printf "DEPLOY_START=1\\nTRUNK_LANDED=1\\nSTATUS=ok\\nROLLBACK_TARGET=%s\\n" "$SHIPQUEUE_BASE_TRUNK_SHA" > "$SHIPQUEUE_OUTPUT"',
        "exit 0"
      ].join("\n")
    );

    const baseSha = await getHeadSha(fixture.repoDir);
    await runGit(fixture.repoDir, ["checkout", "-b", "feat/post-deploy-mig"]);
    await fs.mkdir(path.join(fixture.repoDir, "migrations"), { recursive: true });
    await fs.writeFile(
      path.join(fixture.repoDir, "migrations/0191_post_deploy_tokens.sql"),
      [
        "-- применяется на проде ПОСЛЕ `deploy.sh` кода",
        "SET LOCAL lock_timeout = '5s';",
        "DO $$",
        "DECLARE v_org_id text; v_updated integer;",
        "BEGIN",
        "  FOR v_org_id IN SELECT id FROM public.organization LOOP",
        "    PERFORM set_config('app.current_org_id', v_org_id, true);",
        "    UPDATE public.contract_modules SET body_md = '{{token}}' WHERE organization_id = v_org_id AND deleted_at IS NULL;",
        "    GET DIAGNOSTICS v_updated = ROW_COUNT;",
        "    IF v_updated > 0 THEN",
        "      RAISE NOTICE 'updated=%', v_updated;",
        "    END IF;",
        "  END LOOP;",
        "END $$;"
      ].join("\n"),
      "utf8"
    );
    await commitAll(fixture.repoDir, "feat: add post-deploy token migration");
    const headSha = await getHeadSha(fixture.repoDir);

    const cfg = fixture.makeRunnerConfig("demo-post-mig", {
      base_ref: "main",
      has_remote: false,
      auto_heal_ship_failures: false,
      trusted_scripts: {
        migrate_cmd: migScript.scriptPath,
        migrate_cmd_sha256: migScript.sha256,
        ship_cmd: shipScript.scriptPath,
        ship_cmd_sha256: shipScript.sha256
      }
    });

    // Attempt 1: ship_cmd fails preflight -> migrate_cmd MUST NOT run!
    const apiFail = createInMemoryRunnerApi({
      projectSlug: "demo-post-mig",
      planPath: fixture.planRelPath,
      initialStatusOverride: "SHIPPING",
      enforceStateMachine: true
    });
    const resFail = await executeShipFlow({
      apiClient: apiFail.client,
      project: {
        id: apiFail.projectId,
        slug: "demo-post-mig",
        name: "Demo Post Mig",
        stage_url_template: null,
        active_staging_run_id: null,
        last_event_seq: 0,
        created_at: new Date().toISOString()
      },
      pkg: {
        id: apiFail.packageId,
        project_id: apiFail.projectId,
        key: "POST-01",
        title: "Post Deploy Tokens",
        plan_path: fixture.planRelPath,
        audit_path: null,
        status: "SHIPPING",
        priority_score: 100,
        destructive_gate: false,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString()
      },
      run: {
        id: apiFail.runId,
        package_id: apiFail.packageId,
        project_id: apiFail.projectId,
        status: "SHIPPING",
        attempt_no: 1,
        revision_no: 0,
        runner_id: "runner-1",
        lease_expires_at: new Date(Date.now() + 60_000).toISOString(),
        base_trunk_sha: baseSha,
        head_commit_sha: headSha,
        stage_verified_sha: headSha,
        plan_sha256: null,
        stage_url: null,
        rollback_target_sha: null,
        min_compatible_rollback_sha: null,
        has_contract_migration: true,
        premerge_verdict_json: null,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString()
      },
      projectConfig: cfg.projects["demo-post-mig"]!,
      worktreePath: fixture.repoDir,
      approvedDataMigration: true,
      ownerApprovedExpandMigrations: true
    });
    expect(resFail.outcome).toBe("preflight_blocked");
    const traceAfterFail = (await fs.readFile(traceFile, "utf8")).trim().split(/\r?\n/);
    expect(traceAfterFail).toEqual(["SHIP_PREFLIGHT_FAIL:APPLIED=1"]);

    // Attempt 2: ship_cmd succeeds -> ship_cmd runs FIRST, then migrate_cmd runs IMMEDIATELY AFTER deploy!
    await fs.writeFile(gateFile, "ok\n", "utf8");
    const apiOk = createInMemoryRunnerApi({
      projectSlug: "demo-post-mig",
      planPath: fixture.planRelPath,
      initialStatusOverride: "SHIPPING",
      enforceStateMachine: true
    });
    const resOk = await executeShipFlow({
      apiClient: apiOk.client,
      project: {
        id: apiOk.projectId,
        slug: "demo-post-mig",
        name: "Demo Post Mig",
        stage_url_template: null,
        active_staging_run_id: null,
        last_event_seq: 0,
        created_at: new Date().toISOString()
      },
      pkg: {
        id: apiOk.packageId,
        project_id: apiOk.projectId,
        key: "POST-01",
        title: "Post Deploy Tokens",
        plan_path: fixture.planRelPath,
        audit_path: null,
        status: "SHIPPING",
        priority_score: 100,
        destructive_gate: false,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString()
      },
      run: {
        id: apiOk.runId,
        package_id: apiOk.packageId,
        project_id: apiOk.projectId,
        status: "SHIPPING",
        attempt_no: 1,
        revision_no: 0,
        runner_id: "runner-1",
        lease_expires_at: new Date(Date.now() + 60_000).toISOString(),
        base_trunk_sha: baseSha,
        head_commit_sha: headSha,
        stage_verified_sha: headSha,
        plan_sha256: null,
        stage_url: null,
        rollback_target_sha: null,
        min_compatible_rollback_sha: null,
        has_contract_migration: true,
        premerge_verdict_json: null,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString()
      },
      projectConfig: cfg.projects["demo-post-mig"]!,
      worktreePath: fixture.repoDir,
      approvedDataMigration: true,
      ownerApprovedExpandMigrations: true
    });
    expect(resOk.outcome).toBe("shipped");
    expect(resOk.status).toBe("SHIPPED");
    const traceAfterOk = (await fs.readFile(traceFile, "utf8")).trim().split(/\r?\n/);
    expect(traceAfterOk).toEqual([
      "SHIP_PREFLIGHT_FAIL:APPLIED=1",
      "SHIP_OK:APPLIED=1",
      "MIGRATE:migrations/0191_post_deploy_tokens.sql"
    ]);
  });
});
