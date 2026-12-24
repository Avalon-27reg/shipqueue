import crypto from "node:crypto";
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import {
  checkSelfImproveAllowlist,
  isSelfImprovePackage
} from "@shipqueue/contracts";
import { resolveRuntimeGitSha } from "@shipqueue/contracts/runtime-git-sha";
import { ShipQueueDaemon } from "../daemon.js";
import { executeShipFlow } from "../deploy/prod-adapter.js";
import { getHeadSha, runGit } from "../engine/git.js";
import { HarnessRunner } from "../engine/harness.js";
import { buildAttentionCard, decodeCallbackData } from "../telegram/cards.js";
import { createInMemoryRunnerApi, createTempGitRepoWithPlan } from "./test-helpers.js";

const execFileAsync = promisify(execFile);

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

describe("Phase 3: Self-Improve runner (inline_plan_md, allowlist, pending_self_update reconcile, self-update shell scripts)", () => {
  it("1. harness executes package.inline_plan_md through AUDITING/EXECUTING without plan file in baseTrunkSha", async () => {
    const fixture = await createTempGitRepoWithPlan({
      planMarkdown: "# dummy placeholder",
      planRelPath: "README.md",
      extraFiles: {
        "apps/runner/src/adapters/json-extract.ts": "export function extract() { return 1; }\n",
        "apps/runner/src/adapters/__tests__/json-extract.test.ts": "// existing test\n",
        "apps/runner/src/__tests__/json-extract-golden.test.ts": "// golden corpus\n"
      }
    });
    tempDirs.push(fixture.rootDir);

    const inlinePlan = [
      "# Self-Improve Incident Fix",
      "",
      "### Фаза 1. Воспроизвести красным тестом в новом файле и исправить строго в пределах allowlist - [ ]",
      "- Починить json-extract.ts и добавить новый тест."
    ].join("\n");

    const { client, state } = createInMemoryRunnerApi({
      projectSlug: "shipqueue",
      planPath: "inline://auto-incident-inline1.md",
      enforceStateMachine: true
    });

    const baseClaim = client.claim.bind(client);
    client.claim = async (req) => {
      const res = await baseClaim(req);
      if (res.claimed) {
        res.package.key = "auto-incident-inline1";
        res.package.inline_plan_md = inlinePlan;
      }
      return res;
    };

    const adapters = fixture.makeMockAdapters({
      planPath: "inline://auto-incident-inline1.md",
      onImplement: async (cwd) => {
        await fs.writeFile(
          path.join(cwd, "apps/runner/src/adapters/json-extract.ts"),
          "export function extract() { return 2; }\n",
          "utf8"
        );
        await fs.writeFile(
          path.join(cwd, "apps/runner/src/adapters/__tests__/incident-1.test.ts"),
          "export const added = true;\n",
          "utf8"
        );
      }
    });

    const harness = new HarnessRunner({
      apiClient: client,
      config: fixture.makeRunnerConfig("shipqueue"),
      adapters
    });

    const outcome = await harness.runOnce();
    expect(outcome.claimed).toBe(true);
    expect(outcome.status).toBe("READY_FOR_STAGING");
    expect(state.transitions).toContain("EXECUTING");
    expect(state.transitions).toContain("VERIFYING");
    expect(state.transitions).toContain("PREMERGE");
    expect(state.transitions).toContain("READY_FOR_STAGING");
  });

  it("2. positive allowlist: modifying json-extract.ts + adding NEW adapters/__tests__/incident-1.test.ts passes", () => {
    expect(isSelfImprovePackage("shipqueue", "auto-incident-abc123")).toBe(true);
    expect(isSelfImprovePackage("other-proj", "auto-incident-abc123")).toBe(false);
    expect(isSelfImprovePackage("shipqueue", "PKG-01")).toBe(false);

    const res = checkSelfImproveAllowlist([
      { status: "M", path: "apps/runner/src/adapters/json-extract.ts" },
      { status: "A", path: "apps/runner/src/adapters/__tests__/incident-1.test.ts" }
    ]);
    expect(res).toEqual({ ok: true });

    const resQuota = checkSelfImproveAllowlist([
      { status: "M", path: "apps/runner/src/engine/quota-patterns.ts" },
      { status: "A", path: "apps/runner/src/engine/__tests__/incident-quota.test.ts" }
    ]);
    expect(resQuota).toEqual({ ok: true });
  });

  it("3. negative allowlist: editing disallowed files or existing tests terminates run with CANCELLED (SELF_IMPROVE_OUT_OF_ALLOWLIST), never BLOCKED", async () => {
    const disallowedCases: Array<{ name: string; status: string; filePath: string }> = [
      {
        name: "ship-complete/route.ts",
        status: "M",
        filePath: "apps/web/src/app/api/runner/ship-complete/route.ts"
      },
      {
        name: "prompts/audit.md",
        status: "M",
        filePath: "packages/contracts/prompts/audit.md"
      },
      {
        name: "json-extract-golden.test.ts",
        status: "M",
        filePath: "apps/runner/src/__tests__/json-extract-golden.test.ts"
      },
      {
        name: "existing json-extract.test.ts",
        status: "M",
        filePath: "apps/runner/src/adapters/__tests__/json-extract.test.ts"
      },
      {
        name: "package.json",
        status: "M",
        filePath: "package.json"
      }
    ];

    for (const c of disallowedCases) {
      const check = checkSelfImproveAllowlist([{ status: c.status, path: c.filePath }]);
      expect(check.ok, `expected ${c.name} to be rejected`).toBe(false);
    }

    // End-to-end harness test: touching json-extract-golden.test.ts -> terminal CANCELLED (NOT BLOCKED)
    const fixture = await createTempGitRepoWithPlan({
      planMarkdown: "# dummy",
      planRelPath: "README.md",
      extraFiles: {
        "apps/runner/src/adapters/json-extract.ts": "export const x = 1;\n",
        "apps/runner/src/adapters/__tests__/json-extract.test.ts": "// existing\n",
        "apps/runner/src/__tests__/json-extract-golden.test.ts": "// golden\n",
        "package.json": "{}\n"
      }
    });
    tempDirs.push(fixture.rootDir);

    const inlinePlan =
      "### Фаза 1. Воспроизвести красным тестом в новом файле и исправить строго в пределах allowlist - [ ]";

    for (const targetFile of [
      "apps/runner/src/__tests__/json-extract-golden.test.ts",
      "apps/runner/src/adapters/__tests__/json-extract.test.ts",
      "package.json"
    ]) {
      const { client, state } = createInMemoryRunnerApi({
        projectSlug: "shipqueue",
        planPath: "inline://auto-incident-bad.md",
        enforceStateMachine: true
      });
      const baseClaim = client.claim.bind(client);
      client.claim = async (req) => {
        const res = await baseClaim(req);
        if (res.claimed) {
          res.package.key = "auto-incident-bad";
          res.package.inline_plan_md = inlinePlan;
        }
        return res;
      };

      const adapters = fixture.makeMockAdapters({
        planPath: "inline://auto-incident-bad.md",
        onImplement: async (cwd) => {
          await fs.writeFile(path.join(cwd, targetFile), "// tampered\n", "utf8");
        }
      });

      const harness = new HarnessRunner({
        apiClient: client,
        config: fixture.makeRunnerConfig("shipqueue"),
        adapters
      });

      const outcome = await harness.runOnce();
      expect(outcome.status, `file ${targetFile}`).toBe("CANCELLED");
      expect(outcome.reason).toContain("SELF_IMPROVE_OUT_OF_ALLOWLIST");
      expect(state.transitions).not.toContain("BLOCKED");
      expect(state.events.some((e) => e.event_type === "self_improve.allowlist_violation")).toBe(
        true
      );
    }
  });

  it("4. ShipQueueDaemon.reconcileOnStart() picks up pending_self_update after crash between completeShip and post_ship_cmd", async () => {
    const tmpDir = await makeTempDir("sq-reconcile-pending-");
    const markerFile = path.join(tmpDir, "post-ship-called.txt");
    const postShipScript = path.join(tmpDir, "mock-apply.sh");
    await fs.writeFile(
      postShipScript,
      `#!/usr/bin/env bash\nprintf '%s|%s|%s' "$SHIPQUEUE_RUN_ID" "$PENDING_SELF_UPDATE_SHA" "$PENDING_SELF_UPDATE_PREV_SHA" > "${markerFile}"\n`,
      { mode: 0o700 }
    );

    const fixture = await createTempGitRepoWithPlan({
      planMarkdown: "### Фаза 1. Dummy - [ ]"
    });
    tempDirs.push(fixture.rootDir);

    const pendingRunId = crypto.randomUUID();
    const prevSha = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const newSha = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
    let receivedReconcilePayload: unknown = null;

    const { client } = createInMemoryRunnerApi({
      projectSlug: "shipqueue",
      planPath: "plans/pkg-01.md"
    });
    client.reconcile = async (input?: { git_sha?: string | null; boot_id?: string | null }) => {
      receivedReconcilePayload = input ?? null;
      return {
        recovered_run_ids: [],
        deploy_unknown_run_ids: [],
        pending_self_update: {
          run_id: pendingRunId,
          project_id: crypto.randomUUID(),
          prev_sha: prevSha,
          new_sha: newSha,
          release_dir: path.join(tmpDir, "releases", newSha),
          prev_boot_id: "old-boot",
          created_at: new Date().toISOString()
        }
      };
    };

    const cfg = fixture.makeRunnerConfig("shipqueue", {
      trusted_scripts: {
        post_ship_cmd: postShipScript
      }
    });

    const daemon = new ShipQueueDaemon({
      config: cfg,
      apiClient: client,
      gitSha: prevSha,
      bootId: "restarted-boot-123"
    });

    await daemon.reconcileOnStart();

    expect(receivedReconcilePayload).toEqual({
      git_sha: prevSha,
      boot_id: "restarted-boot-123"
    });
    const marker = await fs.readFile(markerFile, "utf8");
    expect(marker).toBe(`${pendingRunId}|${newSha}|${prevSha}`);
  });

  it("5. shell scripts shipqueue-self-update-prepare.sh & apply.sh: guard pending run_id, rollback on bad git_sha or stale reconcile, reject current ahead of repo-main, and preserve 2 sequential fixes via ff-only", async () => {
    const prepareScript = path.join(
      os.homedir(),
      ".config",
      "shipqueue",
      "adapters",
      "shipqueue-self-update-prepare.sh"
    );
    const applyScript = path.join(
      os.homedir(),
      ".config",
      "shipqueue",
      "adapters",
      "shipqueue-self-update-apply.sh"
    );

    const sandboxDir = await makeTempDir("sq-self-update-sh-");
    const repoMainDir = path.join(sandboxDir, "repo-main");
    const releasesDir = path.join(sandboxDir, "releases");
    const currentLink = path.join(sandboxDir, "current");
    await fs.mkdir(repoMainDir, { recursive: true });
    await fs.mkdir(releasesDir, { recursive: true });

    await runGit(repoMainDir, ["init", "-b", "main"]);
    await runGit(repoMainDir, ["config", "user.name", "ShipQueue Test"]);
    await runGit(repoMainDir, ["config", "user.email", "test@shipqueue.local"]);
    await fs.writeFile(path.join(repoMainDir, "version.txt"), "v0\n", "utf8");
    await runGit(repoMainDir, ["add", "-A"]);
    await runGit(repoMainDir, ["commit", "-m", "v0"]);
    const sha0 = await getHeadSha(repoMainDir);

    // Seed release v0 and current symlink
    await fs.mkdir(path.join(releasesDir, sha0), { recursive: true });
    await fs.writeFile(path.join(releasesDir, sha0, "GIT_SHA"), `${sha0}\n`, "utf8");
    await fs.symlink(path.join(releasesDir, sha0), currentLink);

    // Mock HTTP control-plane server
    const apiToken = "mock-runner-token-xyz";
    interface MockState {
      draining: boolean;
      activeOtherRuns: number;
      webGitSha: string;
      runnerGitSha: string;
      bootId: string;
      lastReconcileOkAt: string | null;
      pendingSelfUpdate: {
        run_id: string;
        prev_sha: string;
        new_sha: string;
        release_dir: string;
        prev_boot_id: string;
      } | null;
      reports: Array<{ run_id: string; outcome: string; prev_sha: string; new_sha: string; reason?: string }>;
    }

    const mockState: MockState = {
      draining: false,
      activeOtherRuns: 0,
      webGitSha: sha0,
      runnerGitSha: sha0,
      bootId: "boot-0",
      lastReconcileOkAt: new Date().toISOString(),
      pendingSelfUpdate: null,
      reports: []
    };

    const server = http.createServer((req, res) => {
      if (req.url === "/api/health") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ status: "ok", db: "ok", git_sha: mockState.webGitSha }));
        return;
      }
      if (req.headers.authorization !== `Bearer ${apiToken}`) {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ code: "UNAUTHORIZED" }));
        return;
      }
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const bodyText = Buffer.concat(chunks).toString("utf8");
        const body = bodyText ? (JSON.parse(bodyText) as Record<string, unknown>) : {};
        if (req.method === "GET" && req.url === "/api/runner/status") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              web_git_sha: mockState.webGitSha,
              draining: mockState.draining,
              draining_expires_at: null,
              pending_self_update: mockState.pendingSelfUpdate,
              runner_id: "runner-mock",
              runner_git_sha: mockState.runnerGitSha,
              boot_id: mockState.bootId,
              last_reconcile_ok_at: mockState.lastReconcileOkAt,
              active_other_runs_count: mockState.activeOtherRuns
            })
          );
          return;
        }
        if (req.method === "POST" && req.url === "/api/runner/system-state/draining") {
          mockState.draining = Boolean(body.draining);
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ ok: true, draining: mockState.draining }));
          return;
        }
        if (req.method === "POST" && req.url === "/api/runner/self-update/report") {
          mockState.reports.push({
            run_id: String(body.run_id),
            outcome: String(body.outcome),
            prev_sha: String(body.prev_sha),
            new_sha: String(body.new_sha),
            reason: typeof body.reason === "string" ? body.reason : undefined
          });
          mockState.pendingSelfUpdate = null;
          mockState.draining = false;
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ ok: true }));
          return;
        }
        res.writeHead(404);
        res.end();
      });
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address();
    const apiUrl = `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}`;

    try {
      // Create feature worktree 1 from main
      const wt1 = path.join(sandboxDir, "wt-1");
      await runGit(repoMainDir, ["worktree", "add", "-b", "fix/one", wt1, "main"]);
      await fs.writeFile(path.join(wt1, "fix1.txt"), "fix1\n", "utf8");
      await runGit(wt1, ["add", "-A"]);
      await runGit(wt1, ["commit", "-m", "fix 1"]);
      const sha1 = await getHeadSha(wt1);

      // Prepare release 1
      const out1 = path.join(sandboxDir, "out1.env");
      await execFileAsync(prepareScript, [wt1, sha1], {
        env: {
          ...process.env,
          SHIPQUEUE_OUTPUT: out1,
          SHIPQUEUE_API_URL: apiUrl,
          SHIPQUEUE_API_TOKEN: apiToken,
          SHIPQUEUE_RELEASES_DIR: releasesDir,
          SHIPQUEUE_CURRENT_LINK: currentLink,
          SHIPQUEUE_REPO_MAIN_DIR: repoMainDir,
          SHIPQUEUE_SELF_UPDATE_SKIP_BUILD: "1"
        }
      });
      const out1Text = await fs.readFile(out1, "utf8");
      expect(out1Text).toContain("STATUS=ok");
      expect(out1Text).toContain(`PENDING_SELF_UPDATE_SHA=${sha1}`);
      expect(mockState.draining).toBe(true);

      // (a) If completeShip failed (pending_self_update is null / mismatched run_id) -> symlink untouched!
      mockState.pendingSelfUpdate = null;
      await execFileAsync(applyScript, [wt1, sha1], {
        env: {
          ...process.env,
          SHIPQUEUE_SELF_UPDATE_SYNC: "1",
          SHIPQUEUE_RUN_ID: "run-mismatch-1",
          SHIPQUEUE_API_URL: apiUrl,
          SHIPQUEUE_API_TOKEN: apiToken,
          SHIPQUEUE_RELEASES_DIR: releasesDir,
          SHIPQUEUE_CURRENT_LINK: currentLink,
          SHIPQUEUE_REPO_MAIN_DIR: repoMainDir,
          SHIPQUEUE_CHECK_ACTIVE_CMD: "true",
          SHIPQUEUE_RESTART_CMD: "true",
          SHIPQUEUE_HEALTH_TIMEOUT_SEC: "1",
          SHIPQUEUE_POLL_INTERVAL_SEC: "0.1"
        }
      }).catch(() => undefined);
      expect(await fs.readlink(currentLink)).toBe(path.join(releasesDir, sha0));

      // (b) Injection of bad git_sha (health still reports sha0 instead of sha1) -> rollback symlink to sha0, main NOT moved, self_update.rolled_back sent!
      mockState.pendingSelfUpdate = {
        run_id: "run-bad-sha",
        prev_sha: sha0,
        new_sha: sha1,
        release_dir: path.join(releasesDir, sha1),
        prev_boot_id: "boot-0"
      };
      mockState.webGitSha = sha0;
      mockState.runnerGitSha = sha0;
      let badShaFailed = false;
      try {
        await execFileAsync(applyScript, [wt1, sha1], {
          env: {
            ...process.env,
            SHIPQUEUE_SELF_UPDATE_SYNC: "1",
            SHIPQUEUE_RUN_ID: "run-bad-sha",
            SHIPQUEUE_API_URL: apiUrl,
            SHIPQUEUE_API_TOKEN: apiToken,
            SHIPQUEUE_RELEASES_DIR: releasesDir,
            SHIPQUEUE_CURRENT_LINK: currentLink,
            SHIPQUEUE_REPO_MAIN_DIR: repoMainDir,
            SHIPQUEUE_CHECK_ACTIVE_CMD: "true",
            SHIPQUEUE_RESTART_CMD: "true",
            SHIPQUEUE_HEALTH_TIMEOUT_SEC: "1",
            SHIPQUEUE_POLL_INTERVAL_SEC: "0.1"
          }
        });
      } catch {
        badShaFailed = true;
      }
      expect(badShaFailed).toBe(true);
      expect(await fs.readlink(currentLink)).toBe(path.join(releasesDir, sha0));
      expect(await getHeadSha(repoMainDir)).toBe(sha0);
      expect(mockState.reports.at(-1)?.outcome).toBe("rolled_back");

      // (b2) Injection of stale reconcile (new git_sha & new boot_id, but last_reconcile_ok_at is in the past!) -> rollback!
      mockState.pendingSelfUpdate = {
        run_id: "run-stale-reconcile",
        prev_sha: sha0,
        new_sha: sha1,
        release_dir: path.join(releasesDir, sha1),
        prev_boot_id: "boot-0"
      };
      mockState.webGitSha = sha1;
      mockState.runnerGitSha = sha1;
      mockState.bootId = "boot-1";
      mockState.lastReconcileOkAt = new Date(Date.now() - 60_000).toISOString();
      let staleFailed = false;
      try {
        await execFileAsync(applyScript, [wt1, sha1], {
          env: {
            ...process.env,
            SHIPQUEUE_SELF_UPDATE_SYNC: "1",
            SHIPQUEUE_RUN_ID: "run-stale-reconcile",
            SHIPQUEUE_API_URL: apiUrl,
            SHIPQUEUE_API_TOKEN: apiToken,
            SHIPQUEUE_RELEASES_DIR: releasesDir,
            SHIPQUEUE_CURRENT_LINK: currentLink,
            SHIPQUEUE_REPO_MAIN_DIR: repoMainDir,
            SHIPQUEUE_CHECK_ACTIVE_CMD: "true",
            SHIPQUEUE_RESTART_CMD: "true",
            SHIPQUEUE_HEALTH_TIMEOUT_SEC: "1",
            SHIPQUEUE_POLL_INTERVAL_SEC: "0.1"
          }
        });
      } catch {
        staleFailed = true;
      }
      expect(staleFailed).toBe(true);
      expect(await fs.readlink(currentLink)).toBe(path.join(releasesDir, sha0));
      expect(await getHeadSha(repoMainDir)).toBe(sha0);
      expect(mockState.reports.at(-1)?.outcome).toBe("rolled_back");

      // (c) Two sequential successful self-fixes preserve fix 1 in repo-main/main (ff-only)
      mockState.pendingSelfUpdate = {
        run_id: "run-ok-1",
        prev_sha: sha0,
        new_sha: sha1,
        release_dir: path.join(releasesDir, sha1),
        prev_boot_id: "boot-0"
      };
      mockState.webGitSha = sha1;
      mockState.runnerGitSha = sha1;
      mockState.bootId = "boot-1";
      mockState.lastReconcileOkAt = new Date(Date.now() + 5_000).toISOString();

      await execFileAsync(applyScript, [wt1, sha1], {
        env: {
          ...process.env,
          SHIPQUEUE_SELF_UPDATE_SYNC: "1",
          SHIPQUEUE_RUN_ID: "run-ok-1",
          SHIPQUEUE_API_URL: apiUrl,
          SHIPQUEUE_API_TOKEN: apiToken,
          SHIPQUEUE_RELEASES_DIR: releasesDir,
          SHIPQUEUE_CURRENT_LINK: currentLink,
          SHIPQUEUE_REPO_MAIN_DIR: repoMainDir,
          SHIPQUEUE_CHECK_ACTIVE_CMD: "true",
          SHIPQUEUE_RESTART_CMD: "true",
          SHIPQUEUE_HEALTH_TIMEOUT_SEC: "2",
          SHIPQUEUE_POLL_INTERVAL_SEC: "0.1"
        }
      });
      expect(await fs.readlink(currentLink)).toBe(path.join(releasesDir, sha1));
      expect(await getHeadSha(repoMainDir)).toBe(sha1);
      expect(mockState.reports.at(-1)?.outcome).toBe("verified");

      // Fix 2 built on top of updated repo-main (sha1)
      const wt2 = path.join(sandboxDir, "wt-2");
      await runGit(repoMainDir, ["worktree", "add", "-b", "fix/two", wt2, "main"]);
      await fs.writeFile(path.join(wt2, "fix2.txt"), "fix2\n", "utf8");
      await runGit(wt2, ["add", "-A"]);
      await runGit(wt2, ["commit", "-m", "fix 2"]);
      const sha2 = await getHeadSha(wt2);

      const out2 = path.join(sandboxDir, "out2.env");
      await execFileAsync(prepareScript, [wt2, sha2], {
        env: {
          ...process.env,
          SHIPQUEUE_OUTPUT: out2,
          SHIPQUEUE_API_URL: apiUrl,
          SHIPQUEUE_API_TOKEN: apiToken,
          SHIPQUEUE_RELEASES_DIR: releasesDir,
          SHIPQUEUE_CURRENT_LINK: currentLink,
          SHIPQUEUE_REPO_MAIN_DIR: repoMainDir,
          SHIPQUEUE_SELF_UPDATE_SKIP_BUILD: "1"
        }
      });

      mockState.pendingSelfUpdate = {
        run_id: "run-ok-2",
        prev_sha: sha1,
        new_sha: sha2,
        release_dir: path.join(releasesDir, sha2),
        prev_boot_id: "boot-1"
      };
      mockState.webGitSha = sha2;
      mockState.runnerGitSha = sha2;
      mockState.bootId = "boot-2";
      mockState.lastReconcileOkAt = new Date(Date.now() + 5_000).toISOString();

      await execFileAsync(applyScript, [wt2, sha2], {
        env: {
          ...process.env,
          SHIPQUEUE_SELF_UPDATE_SYNC: "1",
          SHIPQUEUE_RUN_ID: "run-ok-2",
          SHIPQUEUE_API_URL: apiUrl,
          SHIPQUEUE_API_TOKEN: apiToken,
          SHIPQUEUE_RELEASES_DIR: releasesDir,
          SHIPQUEUE_CURRENT_LINK: currentLink,
          SHIPQUEUE_REPO_MAIN_DIR: repoMainDir,
          SHIPQUEUE_CHECK_ACTIVE_CMD: "true",
          SHIPQUEUE_RESTART_CMD: "true",
          SHIPQUEUE_HEALTH_TIMEOUT_SEC: "2",
          SHIPQUEUE_POLL_INTERVAL_SEC: "0.1"
        }
      });
      expect(await getHeadSha(repoMainDir)).toBe(sha2);
      // Both fix1.txt and fix2.txt exist in repo-main/main
      expect(await fs.readFile(path.join(repoMainDir, "fix1.txt"), "utf8")).toBe("fix1\n");
      expect(await fs.readFile(path.join(repoMainDir, "fix2.txt"), "utf8")).toBe("fix2\n");

      // (d) current ahead of repo-main (older worktree sha0 tried when current is sha2) -> is-ancestor fails closed with exit 3!
      const wtOld = path.join(sandboxDir, "wt-old");
      await runGit(repoMainDir, ["worktree", "add", "-b", "fix/stale", wtOld, sha0]);
      await fs.writeFile(path.join(wtOld, "stale.txt"), "stale\n", "utf8");
      await runGit(wtOld, ["add", "-A"]);
      await runGit(wtOld, ["commit", "-m", "stale branch from sha0"]);
      const shaStale = await getHeadSha(wtOld);

      const outStale = path.join(sandboxDir, "out-stale.env");
      let staleExitCode: number | null = null;
      try {
        await execFileAsync(prepareScript, [wtOld, shaStale], {
          env: {
            ...process.env,
            SHIPQUEUE_OUTPUT: outStale,
            SHIPQUEUE_API_URL: apiUrl,
            SHIPQUEUE_API_TOKEN: apiToken,
            SHIPQUEUE_RELEASES_DIR: releasesDir,
            SHIPQUEUE_CURRENT_LINK: currentLink,
            SHIPQUEUE_REPO_MAIN_DIR: repoMainDir,
            SHIPQUEUE_SELF_UPDATE_SKIP_BUILD: "1"
          }
        });
      } catch (err) {
        staleExitCode = (err as { code?: number }).code ?? null;
      }
      expect(staleExitCode).toBe(3);
      expect(await fs.readFile(outStale, "utf8")).toContain("REASON=current_ahead_of_repo_main");

      // (e) Defect 4a: build failure in prepare.sh after setting draining=true MUST reset draining=false via EXIT trap
      mockState.draining = false;
      const outFail = path.join(sandboxDir, "out-build-fail.env");
      let buildFailCode: number | null = null;
      try {
        await execFileAsync(prepareScript, [wt2, sha2], {
          env: {
            ...process.env,
            SHIPQUEUE_OUTPUT: outFail,
            SHIPQUEUE_API_URL: apiUrl,
            SHIPQUEUE_API_TOKEN: apiToken,
            SHIPQUEUE_RELEASES_DIR: releasesDir,
            SHIPQUEUE_CURRENT_LINK: currentLink,
            SHIPQUEUE_REPO_MAIN_DIR: repoMainDir,
            SHIPQUEUE_SELF_UPDATE_SKIP_BUILD: "0",
            SHIPQUEUE_SELF_UPDATE_BUILD_CMD: "exit 17"
          }
        });
      } catch (err) {
        buildFailCode = (err as { code?: number }).code ?? null;
      }
      expect(buildFailCode).not.toBe(0);
      expect(mockState.draining).toBe(false);

      // (f) Defect 4c: empty release_dir ("") with non-empty prev_boot_id must NOT shift fields in apply.sh
      // With bootId still equal to prev_boot_id ("boot-2"), apply.sh MUST detect boot_id_not_rotated and roll back!
      mockState.pendingSelfUpdate = {
        run_id: "run-empty-release-dir",
        prev_sha: sha1,
        new_sha: sha2,
        release_dir: "",
        prev_boot_id: "boot-2"
      };
      mockState.webGitSha = sha2;
      mockState.runnerGitSha = sha2;
      mockState.bootId = "boot-2"; // SAME as prev_boot_id -> must fail boot_id_not_rotated (proving prev_boot_id was NOT shifted away!)
      mockState.lastReconcileOkAt = new Date(Date.now() + 5_000).toISOString();

      let emptyDirRollback = false;
      try {
        await execFileAsync(applyScript, [wt2, sha2], {
          env: {
            ...process.env,
            SHIPQUEUE_SELF_UPDATE_SYNC: "1",
            SHIPQUEUE_RUN_ID: "run-empty-release-dir",
            SHIPQUEUE_API_URL: apiUrl,
            SHIPQUEUE_API_TOKEN: apiToken,
            SHIPQUEUE_RELEASES_DIR: releasesDir,
            SHIPQUEUE_CURRENT_LINK: currentLink,
            SHIPQUEUE_REPO_MAIN_DIR: repoMainDir,
            SHIPQUEUE_CHECK_ACTIVE_CMD: "true",
            SHIPQUEUE_RESTART_CMD: "true",
            SHIPQUEUE_HEALTH_TIMEOUT_SEC: "1",
            SHIPQUEUE_POLL_INTERVAL_SEC: "0.1"
          }
        });
      } catch {
        emptyDirRollback = true;
      }
      expect(emptyDirRollback).toBe(true);
      expect(mockState.reports.at(-1)?.outcome).toBe("rolled_back");
      expect(mockState.reports.at(-1)?.reason).toContain("boot_id_not_rotated");
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }, 20_000);

  it("6. Defect #2: allowlist rejects symlinks (mode 120000) and submodules (mode 160000) including symlink at adapters/__tests__/evil.test.ts", async () => {
    const symlinkUnit = checkSelfImproveAllowlist([
      {
        status: "A",
        path: "apps/runner/src/adapters/__tests__/evil.test.ts",
        mode: "120000",
        isSymlink: true
      }
    ]);
    expect(symlinkUnit.ok).toBe(false);

    const submoduleUnit = checkSelfImproveAllowlist([
      {
        status: "A",
        path: "apps/runner/src/adapters/__tests__/sub.test.ts",
        mode: "160000"
      }
    ]);
    expect(submoduleUnit.ok).toBe(false);

    const fixture = await createTempGitRepoWithPlan({
      planMarkdown: "# dummy",
      planRelPath: "README.md",
      extraFiles: {
        "apps/runner/src/adapters/json-extract.ts": "export const x = 1;\n",
        "apps/runner/src/adapters/__tests__/json-extract.test.ts": "// existing\n"
      }
    });
    tempDirs.push(fixture.rootDir);

    const inlinePlan =
      "### Фаза 1. Воспроизвести красным тестом в новом файле и исправить строго в пределах allowlist - [ ]";

    const { client, state } = createInMemoryRunnerApi({
      projectSlug: "shipqueue",
      planPath: "inline://auto-incident-symlink.md",
      enforceStateMachine: true
    });
    const baseClaim = client.claim.bind(client);
    client.claim = async (req) => {
      const res = await baseClaim(req);
      if (res.claimed) {
        res.package.key = "auto-incident-symlink";
        res.package.inline_plan_md = inlinePlan;
      }
      return res;
    };

    const adapters = fixture.makeMockAdapters({
      planPath: "inline://auto-incident-symlink.md",
      onImplement: async (cwd) => {
        await fs.symlink(
          "/etc/passwd",
          path.join(cwd, "apps/runner/src/adapters/__tests__/evil.test.ts")
        );
      }
    });

    const harness = new HarnessRunner({
      apiClient: client,
      config: fixture.makeRunnerConfig("shipqueue"),
      adapters
    });

    const outcome = await harness.runOnce();
    expect(outcome.status).toBe("CANCELLED");
    expect(outcome.reason).toContain("SELF_IMPROVE_OUT_OF_ALLOWLIST");
    expect(state.transitions).not.toContain("BLOCKED");
  });

  it("7. Defect #3: resolveRuntimeGitSha reads GIT_SHA from release dir on disk when SHIPQUEUE_GIT_SHA env is unset", async () => {
    const dir = await makeTempDir("sq-gitsha-disk-");
    const nestedDir = path.join(dir, "apps", "runner", "dist");
    await fs.mkdir(nestedDir, { recursive: true });
    const expectedSha = "abcdef1234567890abcdef1234567890abcdef12";
    await fs.writeFile(path.join(dir, "GIT_SHA"), `${expectedSha}\n`, "utf8");

    expect(
      resolveRuntimeGitSha({
        env: {},
        startDirs: [nestedDir]
      })
    ).toBe(expectedSha);

    expect(
      resolveRuntimeGitSha({
        env: { SHIPQUEUE_GIT_SHA: "1234567890abcdef" },
        startDirs: [nestedDir]
      })
    ).toBe("1234567890abcdef");
  });

  it("8. Defect #4b: executeShipFlow forwards SHIPQUEUE_API_URL to ship_cmd via extraEnv", async () => {
    const tmpDir = await makeTempDir("sq-ship-api-url-");
    const envCaptureFile = path.join(tmpDir, "captured-api-url.txt");
    const shipScript = path.join(tmpDir, "mock-ship.sh");
    await fs.writeFile(
      shipScript,
      `#!/usr/bin/env bash\nprintf '%s' "\${SHIPQUEUE_API_URL:-}" > "${envCaptureFile}"\nprintf 'STATUS=ok\\n' > "$SHIPQUEUE_OUTPUT"\n`,
      { mode: 0o700 }
    );

    const fixture = await createTempGitRepoWithPlan({
      planMarkdown: "### Фаза 1. Dummy - [ ]"
    });
    tempDirs.push(fixture.rootDir);

    const headSha = await getHeadSha(fixture.repoDir);
    const { client, runId, projectId, packageId } = createInMemoryRunnerApi({
      projectSlug: "shipqueue",
      planPath: "plans/pkg-01.md"
    });
    const nowIso = new Date().toISOString();

    const cfg = fixture.makeRunnerConfig("shipqueue", {
      trusted_scripts: { ship_cmd: shipScript }
    });

    const res = await executeShipFlow({
      apiClient: client,
      project: {
        id: projectId,
        slug: "shipqueue",
        name: "ShipQueue",
        stage_url_template: null,
        active_staging_run_id: null,
        last_event_seq: 0,
        created_at: nowIso
      },
      pkg: {
        id: packageId,
        project_id: projectId,
        key: "auto-incident-1",
        title: "Self fix",
        plan_path: "inline://auto-incident-1.md",
        audit_path: null,
        status: "SHIPPING",
        priority_score: 50,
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
        lease_expires_at: new Date(Date.now() + 90_000).toISOString(),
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
      projectConfig: cfg.projects.shipqueue!,
      worktreePath: fixture.repoDir,
      apiBaseUrl: "http://127.0.0.1:3209"
    });

    expect(res.outcome).toBe("shipped");
    expect(await fs.readFile(envCaptureFile, "utf8")).toBe("http://127.0.0.1:3209");
  });

  it("9. Defect #5 (Telegram): buildAttentionCard omits approve_protected_paths (ap) button for shipqueue/auto-incident-* packages", () => {
    const nowIso = new Date().toISOString();
    const baseBundle = {
      project: {
        id: "11111111-1111-4111-8111-111111111111",
        slug: "shipqueue",
        name: "ShipQueue",
        stage_url_template: null,
        active_staging_run_id: null,
        last_event_seq: 0,
        created_at: nowIso
      },
      package: {
        id: "22222222-2222-4222-8222-222222222222",
        project_id: "11111111-1111-4111-8111-111111111111",
        key: "auto-incident-abc123",
        title: "Auto fix",
        plan_path: "inline://auto-incident-abc123.md",
        audit_path: null,
        status: "BLOCKED" as const,
        priority_score: 50,
        destructive_gate: false,
        created_at: nowIso,
        updated_at: nowIso
      },
      run: {
        id: "33333333-3333-4333-8333-333333333333",
        package_id: "22222222-2222-4222-8222-222222222222",
        project_id: "11111111-1111-4111-8111-111111111111",
        status: "BLOCKED" as const,
        attempt_no: 1,
        revision_no: 0,
        runner_id: null,
        lease_expires_at: null,
        base_trunk_sha: "a".repeat(40),
        head_commit_sha: "b".repeat(40),
        stage_verified_sha: null,
        plan_sha256: null,
        stage_url: null,
        rollback_target_sha: null,
        min_compatible_rollback_sha: null,
        has_contract_migration: false,
        premerge_verdict_json: null,
        created_at: nowIso,
        updated_at: nowIso
      },
      reason: "PROTECTED_PATHS_MODIFIED: Dockerfile",
      protectedPaths: ["Dockerfile"]
    };

    const selfImproveCard = buildAttentionCard(baseBundle);
    const selfImproveOps = selfImproveCard.replyMarkup.inline_keyboard
      .flat()
      .map((b) => decodeCallbackData(b.callback_data)?.op);
    expect(selfImproveOps).not.toContain("ap");

    // Normal package STILL gets the approve_protected_paths button
    const normalCard = buildAttentionCard({
      ...baseBundle,
      package: { ...baseBundle.package, key: "PKG-01" }
    });
    const normalOps = normalCard.replyMarkup.inline_keyboard
      .flat()
      .map((b) => decodeCallbackData(b.callback_data)?.op);
    expect(normalOps).toContain("ap");
  });

  it("10. cli.js executes when invoked through a release symlink (current -> releases/<sha>)", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "sq-cli-symlink-"));
    try {
      const repoRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname), "../../../..");
      const currentLink = path.join(tmpDir, "current");
      await fs.symlink(repoRoot, currentLink);
      const cliViaSymlink = path.join(currentLink, "apps/runner/dist/cli.js");
      const { stdout } = await execFileAsync(process.execPath, [cliViaSymlink, "--help"]);
      expect(stdout).toContain("ShipQueue CLI");
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });
});
