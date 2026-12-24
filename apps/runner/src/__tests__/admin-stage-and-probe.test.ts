import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runCli } from "../cli.js";
import { StageAdapter } from "../deploy/stage-adapter.js";
import { QuotaManager } from "../engine/quota-manager.js";
import { ShipQueueDaemon } from "../daemon.js";
import type { ProviderPoolConfig } from "../config.js";
import type { RunnerApiClient } from "../engine/api-client.js";

const TINY_VALID_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aU6sAAAAASUVORK5CYII=",
  "base64"
);

describe("Phase 2 runner integration: StageAdapter artifact upload, probe_requested_at, CLI hash-password", () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    for (const dir of tempDirs.splice(0)) {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("1. StageAdapter reads SCREENSHOT_DESKTOP_PATH / SCREENSHOT_MOBILE_PATH from SHIPQUEUE_OUTPUT and uploads PNG artifacts BEFORE AWAITING_ACCEPTANCE", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "sq-f2-stage-"));
    tempDirs.push(tmpDir);

    const desktopPng = path.join(tmpDir, "desktop.png");
    const mobilePng = path.join(tmpDir, "mobile.png");
    await fs.writeFile(desktopPng, TINY_VALID_PNG);
    await fs.writeFile(mobilePng, TINY_VALID_PNG);

    const stageScript = path.join(tmpDir, "stage.sh");
    const headSha = "1234567890abcdef1234567890abcdef12345678";
    await fs.writeFile(
      stageScript,
      [
        "#!/bin/sh",
        "set -eu",
        `printf 'STAGE_VERIFIED_SHA=%s\\n' "${headSha}" >> "$SHIPQUEUE_OUTPUT"`,
        `printf 'STAGE_URL=https://stage.example.test\\n' >> "$SHIPQUEUE_OUTPUT"`,
        `printf 'SCREENSHOT_DESKTOP_PATH=%s\\n' "${desktopPng}" >> "$SHIPQUEUE_OUTPUT"`,
        `printf 'SCREENSHOT_MOBILE_PATH=%s\\n' "${mobilePng}" >> "$SHIPQUEUE_OUTPUT"`
      ].join("\n"),
      { mode: 0o755 }
    );

    const worktreeDir = path.join(tmpDir, "wt");
    await fs.mkdir(worktreeDir, { recursive: true });

    const callOrder: string[] = [];
    const uploadedKinds: string[] = [];

    const apiClient: RunnerApiClient = {
      reconcile: async () => ({ recovered_run_ids: [], deploy_unknown_run_ids: [] }),
      claim: async () => ({ claimed: false }),
      heartbeat: async () => ({ ok: true, lease_expires_at: new Date().toISOString() }),
      appendEvent: async () => {
        callOrder.push("appendEvent");
      },
      transition: async (req) => {
        callOrder.push(`transition:${req.to_status}`);
        return {
          run: {
            id: req.run_id,
            package_id: "pkg-1",
            project_id: "proj-1",
            status: req.to_status,
            attempt_no: 1,
            revision_no: 0,
            runner_id: null,
            lease_expires_at: null,
            base_trunk_sha: null,
            head_commit_sha: headSha,
            stage_verified_sha: headSha,
            plan_sha256: null,
            stage_url: "https://stage.example.test",
            rollback_target_sha: null,
            min_compatible_rollback_sha: null,
            has_contract_migration: false,
            premerge_verdict_json: null,
            created_at: new Date().toISOString(),
            updated_at: new Date().toISOString()
          },
          staging_lock_released: false
        };
      },
      acquireStagingLock: async () => ({ acquired: true }),
      releaseStagingLock: async () => ({ released: true }),
      completeShip: async () => ({
        run_id: "run-1",
        package_id: "pkg-1",
        staging_lock_released: true
      }),
      uploadRunArtifact: async (input) => {
        callOrder.push(`upload:${input.kind}`);
        uploadedKinds.push(input.kind);
        expect(Buffer.from(input.content_base64, "base64").equals(TINY_VALID_PNG)).toBe(true);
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
      }
    };

    const adapter = new StageAdapter();
    const res = await adapter.deploy({
      apiClient,
      project: {
        id: "proj-1",
        slug: "demo",
        name: "Demo",
        stage_url_template: null,
        active_staging_run_id: null,
        last_event_seq: 0,
        created_at: new Date().toISOString()
      },
      pkg: {
        id: "pkg-1",
        project_id: "proj-1",
        key: "PKG-1",
        title: "Demo pkg",
        plan_path: "plans/1.md",
        audit_path: null,
        status: "READY_FOR_STAGING",
        priority_score: 100,
        destructive_gate: false,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString()
      },
      run: {
        id: "run-1",
        package_id: "pkg-1",
        project_id: "proj-1",
        status: "READY_FOR_STAGING",
        attempt_no: 1,
        revision_no: 0,
        runner_id: "runner-1",
        lease_expires_at: new Date(Date.now() + 60_000).toISOString(),
        base_trunk_sha: null,
        head_commit_sha: headSha,
        stage_verified_sha: null,
        plan_sha256: null,
        stage_url: null,
        rollback_target_sha: null,
        min_compatible_rollback_sha: null,
        has_contract_migration: false,
        premerge_verdict_json: null,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString()
      },
      projectConfig: {
        repo_path: tmpDir,
        base_ref: "main",
        has_remote: false,
        phase_verify_cmds: [],
        verify_cmds: [],
        worktree_setup_cmds: [],
        protected_paths: [],
        shared_merge_files: [],
        shared_merge_regenerate_cmds: [],
        trusted_scripts: {
          stage_cmd: stageScript
        }
      },
      worktreePath: worktreeDir,
      screenshotOutputDir: tmpDir,
      headCommitSha: headSha,
      premergeVerdict: {
        regression: { status: "pass", evidence: "ok" },
        side_effects: { status: "pass", evidence: "ok" },
        think_ahead: { status: "pass", evidence: "ok" },
        compatibility: { status: "pass", evidence: "ok" },
        floor_guard: { status: "pass", exit_code: 0, notes: ["ok"] }
      },
      screenshotCapturer: {
        capture: async () => ({ warnings: [] })
      }
    });

    expect(res.outcome).toBe("awaiting_acceptance");
    expect(uploadedKinds).toEqual(["screenshot_desktop", "screenshot_mobile"]);
    const uploadDesktopIdx = callOrder.indexOf("upload:screenshot_desktop");
    const uploadMobileIdx = callOrder.indexOf("upload:screenshot_mobile");
    const awaitingIdx = callOrder.indexOf("transition:AWAITING_ACCEPTANCE");
    expect(uploadDesktopIdx).toBeGreaterThan(-1);
    expect(uploadMobileIdx).toBeGreaterThan(-1);
    expect(awaitingIdx).toBeGreaterThan(uploadDesktopIdx);
    expect(awaitingIdx).toBeGreaterThan(uploadMobileIdx);
  });

  it("2. QuotaManager clears probe_requested_at for probe_kind=none and ShipQueueDaemon triggers immediate probe when server sets probe_requested_at", async () => {
    const pools: ProviderPoolConfig[] = [
      {
        id: "agy-gemini",
        adapter: "agy",
        family: "google",
        models_by_tier: { standard: "gemini-pro" },
        max_concurrency: 2,
        roles: ["implement", "audit"],
        priority: 5,
        local_fallback: false,
        probe_kind: "none",
        min_quota_pct: 15
      },
      {
        id: "deepseek-api",
        adapter: "opencode",
        family: "deepseek",
        models_by_tier: { standard: "deepseek-chat" },
        max_concurrency: 2,
        roles: ["review", "premerge"],
        priority: 10,
        local_fallback: false,
        probe_kind: "none",
        min_quota_pct: 15
      }
    ];

    let clearedProbe = false;
    let serverProbeRequestedAt: string | null = new Date().toISOString();

    const apiClient: RunnerApiClient = {
      reconcile: async () => ({ recovered_run_ids: [], deploy_unknown_run_ids: [] }),
      claim: async () => ({ claimed: false }),
      heartbeat: async () => ({ ok: true, lease_expires_at: new Date().toISOString() }),
      appendEvent: async () => undefined,
      transition: async () => {
        throw new Error("unexpected");
      },
      acquireStagingLock: async () => ({ acquired: true }),
      releaseStagingLock: async () => ({ released: true }),
      completeShip: async () => {
        throw new Error("unexpected");
      },
      listProviders: async () => ({
        providers: [
          {
            pool_id: "deepseek-api",
            adapter: "opencode",
            family: "deepseek",
            status: "healthy",
            cooldown_until: null,
            remaining_5h_pct: null,
            remaining_weekly_pct: null,
            consecutive_failures: 0,
            last_error: null,
            last_probe_at: null,
            probe_requested_at: serverProbeRequestedAt,
            updated_at: new Date().toISOString()
          }
        ]
      }),
      upsertProviderHealth: async (input) => {
        if (input.clear_probe_request) {
          clearedProbe = true;
          serverProbeRequestedAt = null;
        }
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
            probe_requested_at: input.clear_probe_request ? null : serverProbeRequestedAt,
            updated_at: new Date().toISOString()
          }
        };
      },
      wakeWaitingQuota: async () => ({ woken_run_ids: [], re_audit_run_ids: [] })
    };

    const qm = new QuotaManager({ pools, apiClient });
    const daemon = new ShipQueueDaemon({
      config: {
        runner: {
          worktree_root: os.tmpdir(),
          lease_ttl_sec: 120,
          heartbeat_sec: 30,
          max_concurrent_runs: 1,
          max_concurrent_builds: 1
        },
        api: {
          base_url: "http://127.0.0.1:3200",
          token_env: "SHIPQUEUE_RUNNER_TOKEN"
        },
        provider_pools: pools,
        projects: {}
      },
      apiClient,
      quotaManager: qm
    });

    await daemon.checkRequestedProbesNow();
    expect(clearedProbe).toBe(true);
    expect(qm.getHealth("deepseek-api")?.probe_requested_at).toBeNull();
  });

  it("3. CLI 'shipqueue admin hash-password' reads password from env without leaking password to stdout/stderr", async () => {
    const out: string[] = [];
    const err: string[] = [];
    const secretPass = "super-secret-admin-pass-987";

    const code = await runCli(["admin", "hash-password"], {
      env: { SHIPQUEUE_ADMIN_PASSWORD: secretPass },
      writeStdout: (s) => out.push(s),
      writeStderr: (s) => err.push(s)
    });

    expect(code).toBe(0);
    expect(err.join("")).toBe("");
    const printed = out.join("").trim();
    expect(printed).not.toContain(secretPass);
    const match = /^scrypt\$([0-9a-f]{32})\$([0-9a-f]{128})$/.exec(printed);
    expect(match).not.toBeNull();
    const derived = crypto.scryptSync(secretPass, Buffer.from(match![1]!, "hex"), 64, {
      N: 16384,
      r: 8,
      p: 1
    });
    expect(derived.toString("hex")).toBe(match![2]);
  });
});
