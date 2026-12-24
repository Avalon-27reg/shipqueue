import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  isPremergeGreen,
  isSelfImprovePackage,
  MAX_RUN_ARTIFACT_BYTES,
  type PremergeVerdict,
  type PublicPackageDto,
  type PublicProjectDto,
  type PublicRunDto,
  type RunArtifactKind
} from "@shipqueue/contracts";
import type { ProjectConfig } from "../config.js";
import type { RunnerApiClient } from "../engine/api-client.js";
import type { BuildSemaphore } from "../engine/build-semaphore.js";
import { matchProtectedPaths } from "../security/protected-paths.js";
import { SecretRedactor } from "../security/redactor.js";
import {
  createStepOutputFile,
  readShipQueueOutputFile,
  runTrustedCommand
} from "./shipqueue-output.js";

export interface CapturedScreenshots {
  desktopPath?: string;
  mobilePath?: string;
  warnings: string[];
}

export interface ScreenshotCaptureOptions {
  stageUrl: string;
  outputDir: string;
  runId: string;
  signal?: AbortSignal;
}

export interface ScreenshotCapturer {
  capture(options: ScreenshotCaptureOptions): Promise<CapturedScreenshots>;
}

interface DynamicPlaywrightBrowser {
  newContext(options: { viewport: { width: number; height: number } }): Promise<{
    newPage(): Promise<{
      goto(url: string, opts: { waitUntil: string; timeout: number }): Promise<unknown>;
      screenshot(opts: { path: string; fullPage: boolean }): Promise<unknown>;
    }>;
    close(): Promise<void>;
  }>;
  close(): Promise<void>;
}

interface DynamicPlaywrightModule {
  chromium?: {
    launch(options?: { headless?: boolean }): Promise<DynamicPlaywrightBrowser>;
  };
}

/**
 * Optional Playwright screenshot capturer (desktop 1440x900 + mobile 390x844).
 * Safely degrades with a warning when Playwright or Chromium is unavailable.
 */
export class PlaywrightScreenshotCapturer implements ScreenshotCapturer {
  private readonly timeoutMs: number;

  constructor(options?: { timeoutMs?: number }) {
    this.timeoutMs = options?.timeoutMs ?? 20_000;
  }

  async capture(options: ScreenshotCaptureOptions): Promise<CapturedScreenshots> {
    if (!options.stageUrl || !/^https?:\/\//i.test(options.stageUrl)) {
      return { warnings: ["Stage URL is not an HTTP(S) URL; skipped screenshots"] };
    }

    let pw: DynamicPlaywrightModule | null = null;
    for (const modName of ["playwright", "playwright-core"]) {
      try {
        pw = (await import(modName)) as DynamicPlaywrightModule;
        if (pw?.chromium) break;
      } catch {
        continue;
      }
    }

    if (!pw?.chromium) {
      return {
        warnings: ["Optional Playwright runtime is not installed; skipped staging screenshots"]
      };
    }

    await fs.mkdir(options.outputDir, { recursive: true, mode: 0o700 });
    const desktopPath = path.join(options.outputDir, `${options.runId}-desktop.png`);
    const mobilePath = path.join(options.outputDir, `${options.runId}-mobile.png`);

    let browser: DynamicPlaywrightBrowser | null = null;
    try {
      browser = await pw.chromium.launch({ headless: true });

      const desktopCtx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
      try {
        const page = await desktopCtx.newPage();
        await page.goto(options.stageUrl, { waitUntil: "networkidle", timeout: this.timeoutMs });
        await page.screenshot({ path: desktopPath, fullPage: true });
      } finally {
        await desktopCtx.close();
      }

      const mobileCtx = await browser.newContext({ viewport: { width: 390, height: 844 } });
      try {
        const page = await mobileCtx.newPage();
        await page.goto(options.stageUrl, { waitUntil: "networkidle", timeout: this.timeoutMs });
        await page.screenshot({ path: mobilePath, fullPage: true });
      } finally {
        await mobileCtx.close();
      }

      return { desktopPath, mobilePath, warnings: [] };
    } catch (err) {
      return {
        warnings: [
          `Screenshot capture degraded safely: ${err instanceof Error ? err.message : String(err)}`
        ]
      };
    } finally {
      if (browser) {
        await browser.close().catch(() => undefined);
      }
    }
  }
}

export interface AcceptanceBriefInput {
  projectName: string;
  packageKey: string;
  packageTitle: string;
  summary: string;
  stageUrl: string | null;
  adminPublicUrl?: string | null;
  stageVerifiedSha: string;
  premergeVerdict: PremergeVerdict;
  destructiveGate: boolean;
  hasContractMigration: boolean;
  migrationFiles?: readonly string[];
  reviewerSummary?: string | null;
  screenshots?: CapturedScreenshots;
}

export interface AcceptanceBrief {
  text: string;
  stageUrl: string | null;
  stageVerifiedSha: string;
  premergeVerdict: PremergeVerdict;
  destructiveGate: boolean;
  hasContractMigration: boolean;
  migrationFiles: string[];
  reviewerSummary: string | null;
  userVisibleChanges?: boolean;
  screenshots: CapturedScreenshots;
}

const SQL_MIGRATION_PATTERNS = [
  "**/*.sql",
  "**/migrations/**",
  "**/drizzle/**"
] as const;

export function resolveStageCheckUrl(
  stageUrl: string | null | undefined,
  checkPath: string | null | undefined
): string | null {
  const base = (stageUrl ?? "").trim();
  if (!base) return null;
  const rel = (checkPath ?? "").trim();
  if (!rel || !rel.startsWith("/")) return base;
  try {
    const parsed = new URL(base);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return base;
    return new URL(rel, parsed.origin).toString();
  } catch {
    return base;
  }
}

export interface AutoShipEligibilityInput {
  projectSlug: string;
  packageKey: string;
  projectConfig: Pick<ProjectConfig, "acceptance_policy" | "ui_path_patterns" | "protected_paths">;
  premergeVerdict: PremergeVerdict;
  headCommitSha: string;
  stageVerifiedSha: string;
  destructiveGate: boolean;
  hasContractMigration: boolean;
  migrationFiles?: readonly string[];
  changedFiles: readonly string[];
}

export interface AutoShipEligibilityResult {
  eligible: boolean;
  reason: string;
}

/**
 * Strictly fail-closed policy deciding whether a verified package may skip
 * manual acceptance and ship automatically (acceptance_policy: "auto_ship_safe").
 */
export function evaluateAutoShipEligibility(
  input: AutoShipEligibilityInput
): AutoShipEligibilityResult {
  if (input.projectConfig.acceptance_policy !== "auto_ship_safe") {
    return { eligible: false, reason: "acceptance_policy is manual" };
  }
  if (isSelfImprovePackage(input.projectSlug, input.packageKey)) {
    return {
      eligible: false,
      reason: "self-improve packages are governed exclusively by self_improve.auto_apply"
    };
  }
  if (input.destructiveGate) {
    return { eligible: false, reason: "destructive_gate is enabled" };
  }
  if (input.hasContractMigration || (input.migrationFiles && input.migrationFiles.length > 0)) {
    return { eligible: false, reason: "SQL migrations require manual owner review" };
  }
  if (!input.headCommitSha || input.stageVerifiedSha !== input.headCommitSha) {
    return { eligible: false, reason: "stage_verified_sha does not match head_commit_sha" };
  }
  if (!isPremergeGreen(input.premergeVerdict) || input.premergeVerdict.floor_guard.exit_code !== 0) {
    return { eligible: false, reason: "PREMERGE or floor_guard is not green" };
  }
  if (input.premergeVerdict.user_visible_changes !== false) {
    return {
      eligible: false,
      reason: "changes are user-visible or reviewer did not confirm internal-only scope"
    };
  }
  if (input.changedFiles.length === 0) {
    return { eligible: false, reason: "changedFiles is empty (fail-closed)" };
  }
  const touchedProtected = matchProtectedPaths(
    input.changedFiles,
    input.projectConfig.protected_paths
  );
  if (touchedProtected.length > 0) {
    return {
      eligible: false,
      reason: `protected paths touched: ${touchedProtected.slice(0, 5).join(", ")}`
    };
  }
  const touchedSql = matchProtectedPaths(input.changedFiles, SQL_MIGRATION_PATTERNS);
  if (touchedSql.length > 0) {
    return {
      eligible: false,
      reason: `SQL/migration paths touched: ${touchedSql.slice(0, 5).join(", ")}`
    };
  }
  const touchedUi = matchProtectedPaths(
    input.changedFiles,
    input.projectConfig.ui_path_patterns
  );
  if (touchedUi.length > 0) {
    return {
      eligible: false,
      reason: `UI paths touched: ${touchedUi.slice(0, 5).join(", ")}`
    };
  }
  return {
    eligible: true,
    reason: `auto_ship_safe passed (${input.changedFiles.length} internal files, all gates green)`
  };
}

function formatPremergeLine(label: string, status: string, evidence: string): string {
  const mark = status === "pass" ? "OK" : status.toUpperCase();
  return `- ${label}: ${mark} (${evidence})`;
}

function shortGateMark(status: string): string {
  return status === "pass" ? "OK" : status.toUpperCase();
}

export function buildAcceptanceBrief(
  input: AcceptanceBriefInput,
  redactor: SecretRedactor = new SecretRedactor()
): AcceptanceBrief {
  const screenshots: CapturedScreenshots = input.screenshots ?? { warnings: [] };
  const migrationFiles = [...(input.migrationFiles ?? [])];
  const shortSha = input.stageVerifiedSha.slice(0, 12);
  const effectiveStageUrl = resolveStageCheckUrl(
    input.stageUrl,
    input.premergeVerdict.check_path ?? null
  );
  const adminUrl = input.adminPublicUrl
    ? `${input.adminPublicUrl.trim().replace(/\/+$/, "")}/admin`
    : null;
  const humanSummary = input.premergeVerdict.human_summary?.trim() || null;

  const risks: string[] = [];
  if (input.destructiveGate) {
    risks.push("destructive_gate=true (требуется 2-шаговое подтверждение)");
  }
  if (input.hasContractMigration) {
    risks.push("has_contract_migration=true (только ручной runbook, простой откат отключён)");
  }
  if (migrationFiles.length > 0) {
    risks.push(`SQL-миграции: ${migrationFiles.join(", ")}`);
  }

  let lines: string[];
  if (humanSummary) {
    const fgMark = input.premergeVerdict.floor_guard.status.toUpperCase();
    lines = [
      `[${input.projectName}] Приёмка: ${input.packageKey} - ${input.packageTitle}`,
      "",
      "Что изменилось и как проверить:",
      humanSummary,
      "",
      `Стенд: ${effectiveStageUrl ?? "не задан"}`,
      `Коммит: ${shortSha}`,
      `Гейты: Регрессия ${shortGateMark(input.premergeVerdict.regression.status)} · Побочки ${shortGateMark(input.premergeVerdict.side_effects.status)} · Риски ${shortGateMark(input.premergeVerdict.think_ahead.status)} · Совместимость ${shortGateMark(input.premergeVerdict.compatibility.status)} · Планка ${fgMark}`,
      `Риски: ${risks.length > 0 ? risks.join("; ") : "нет особых рисков"}`
    ];
    const checkSteps = input.premergeVerdict.check_steps ?? [];
    if (checkSteps.length > 0) {
      lines.push("", "Чек-лист проверки:");
      checkSteps.slice(0, 5).forEach((step, idx) => {
        const suffix = step.path ? ` (${step.path})` : "";
        lines.push(`${idx + 1}. ${step.title}${suffix} - ${step.expected}`);
      });
    }
    if (adminUrl) {
      lines.push(`Интерактивный чек-лист и детали: ${adminUrl}`);
    }
  } else {
    lines = [
      `[${input.projectName}] Приёмка пакета ${input.packageKey}: ${input.packageTitle}`,
      "",
      `Что сделано: ${input.summary}`,
      `Staging URL: ${effectiveStageUrl ?? "не задан"}`,
      `Проверенный коммит (stage_verified_sha): ${shortSha} (${input.stageVerifiedSha})`,
      "",
      "PREMERGE (4 пункта + планка):",
      formatPremergeLine(
        "Регрессия",
        input.premergeVerdict.regression.status,
        input.premergeVerdict.regression.evidence
      ),
      formatPremergeLine(
        "Побочные эффекты",
        input.premergeVerdict.side_effects.status,
        input.premergeVerdict.side_effects.evidence
      ),
      formatPremergeLine(
        "На шаг вперёд",
        input.premergeVerdict.think_ahead.status,
        input.premergeVerdict.think_ahead.evidence
      ),
      formatPremergeLine(
        "Совместимость",
        input.premergeVerdict.compatibility.status,
        input.premergeVerdict.compatibility.evidence
      ),
      `- Планка (floor_guard): ${input.premergeVerdict.floor_guard.status.toUpperCase()} (exit=${input.premergeVerdict.floor_guard.exit_code})`,
      "",
      `Риски: ${risks.length > 0 ? risks.join("; ") : "нет особых рисков"}`
    ];
    if (input.reviewerSummary) {
      lines.push(`Резюме ревьюера: ${input.reviewerSummary}`);
    }
    if (adminUrl) {
      lines.push(`Подробности в панели: ${adminUrl}`);
    }
  }

  if (screenshots.warnings.length > 0 && !screenshots.desktopPath && !screenshots.mobilePath) {
    lines.push(`Скриншоты: ${screenshots.warnings.join("; ")}`);
  }

  const sanitizedText = redactor.redactString(lines.join("\n"));
  const sanitizedReviewerSummary = input.reviewerSummary
    ? redactor.redactString(input.reviewerSummary)
    : null;
  const sanitizedVerdict = redactor.redactValue(input.premergeVerdict);

  return {
    text: sanitizedText,
    stageUrl: effectiveStageUrl ? redactor.redactString(effectiveStageUrl) : null,
    stageVerifiedSha: input.stageVerifiedSha,
    premergeVerdict: sanitizedVerdict,
    destructiveGate: input.destructiveGate,
    hasContractMigration: input.hasContractMigration,
    migrationFiles,
    reviewerSummary: sanitizedReviewerSummary,
    userVisibleChanges: input.premergeVerdict.user_visible_changes,
    screenshots: {
      desktopPath: screenshots.desktopPath,
      mobilePath: screenshots.mobilePath,
      warnings: screenshots.warnings.map((w) => redactor.redactString(w))
    }
  };
}

export interface StageDeployInput {
  apiClient: RunnerApiClient;
  project: PublicProjectDto;
  pkg: PublicPackageDto;
  run: PublicRunDto;
  projectConfig: ProjectConfig;
  worktreePath: string;
  headCommitSha: string;
  premergeVerdict: PremergeVerdict;
  summary?: string;
  reviewerSummary?: string | null;
  adminPublicUrl?: string | null;
  hasContractMigration?: boolean;
  migrationFiles?: readonly string[];
  screenshotCapturer?: ScreenshotCapturer;
  screenshotOutputDir?: string;
  buildSemaphore?: BuildSemaphore;
  redactor?: SecretRedactor;
  timeoutMs?: number;
  signal?: AbortSignal;
  onSpawn?: (pgid: number) => void;
  beforeDeploy?: () => Promise<{ ok: true } | { ok: false; reason: string } | void>;
  beforeLeaseRelease?: () => Promise<void>;
}

export type StageDeployResult =
  | {
      outcome: "awaiting_acceptance";
      status: "AWAITING_ACCEPTANCE";
      stageVerifiedSha: string;
      stageUrl: string | null;
      brief: AcceptanceBrief;
    }
  | {
      outcome: "lock_busy";
      status: "READY_FOR_STAGING";
    }
  | {
      outcome: "blocked";
      status: "BLOCKED";
      reason: string;
    };

export class StageAdapter {
  async deploy(input: StageDeployInput): Promise<StageDeployResult> {
    const redactor = input.redactor ?? new SecretRedactor();

    // 1. Atomic staging lock acquisition (re-entrant for owner A, returns acquired:false for B)
    const lock = await input.apiClient.acquireStagingLock(input.project.id, input.run.id);
    if (!lock.acquired) {
      // B stays in READY_FOR_STAGING without transitioning
      return { outcome: "lock_busy", status: "READY_FOR_STAGING" };
    }

    const blockStage = async (reason: string): Promise<StageDeployResult> => {
      const safeReason = redactor.redactString(reason);
      await input.apiClient.appendEvent({
        run_id: input.run.id,
        project_id: input.project.id,
        event_type: "stage.deploy.blocked",
        level: "error",
        message: safeReason
      });
      await input.beforeLeaseRelease?.();
      await input.apiClient.transition({
        run_id: input.run.id,
        to_status: "BLOCKED",
        head_commit_sha: input.headCommitSha,
        reason: safeReason
      });
      return { outcome: "blocked", status: "BLOCKED", reason: safeReason };
    };

    // 2. Enter STAGING state if currently READY_FOR_STAGING
    if (input.run.status === "READY_FOR_STAGING") {
      await input.apiClient.transition({
        run_id: input.run.id,
        to_status: "STAGING",
        head_commit_sha: input.headCommitSha,
        premerge_verdict_json: input.premergeVerdict
      });
    }

    // 2.5 Run optional pre-deploy hook (e.g. heartbeat start + worktree_setup_cmds) strictly in STAGING
    if (input.beforeDeploy) {
      try {
        const prepRes = await input.beforeDeploy();
        if (prepRes && prepRes.ok === false) {
          return blockStage(prepRes.reason);
        }
      } catch (err) {
        if (input.signal?.aborted) throw err;
        return blockStage(
          `STAGE_BEFORE_DEPLOY_ERROR: ${err instanceof Error ? err.message : String(err)}`
        );
      }
    }

    const stageCmd = input.projectConfig.trusted_scripts?.stage_cmd;
    if (!stageCmd) {
      return blockStage("STAGE_CMD_NOT_CONFIGURED: trusted_scripts.stage_cmd is required");
    }

    // 3. Execute trusted stage_cmd strictly from pinned trusted path with dedicated SHIPQUEUE_OUTPUT file
    const outputHandle = await createStepOutputFile("sq-stage-out-");
    let stageOutput: Record<string, string> = {};
    try {
      const execStageCmd = () =>
        runTrustedCommand({
          scriptPath: stageCmd,
          args: [input.worktreePath, input.headCommitSha],
          cwd: input.projectConfig.repo_path,
          expectedSha256: input.projectConfig.trusted_scripts?.stage_cmd_sha256,
          worktreePathToExclude: input.worktreePath,
          timeoutMs: input.timeoutMs ?? 600_000,
          signal: input.signal,
          onSpawn: input.onSpawn,
          env: {
            SHIPQUEUE_OUTPUT: outputHandle.filePath,
            SHIPQUEUE_WORKTREE_PATH: input.worktreePath,
            SHIPQUEUE_HEAD_COMMIT_SHA: input.headCommitSha,
            SHIPQUEUE_RUN_ID: input.run.id,
            SHIPQUEUE_PROJECT_SLUG: input.project.slug
          }
        });
      const cmdRes = input.buildSemaphore
        ? await input.buildSemaphore.withPermit(execStageCmd, input.signal)
        : await execStageCmd();

      // Strictly read from SHIPQUEUE_OUTPUT file, NEVER from stdout
      stageOutput = await readShipQueueOutputFile(outputHandle.filePath);

      if (cmdRes.exitCode !== 0) {
        return blockStage(
          `STAGE_CMD_FAILED: exit=${String(cmdRes.exitCode)} ${cmdRes.stderr.slice(0, 400)}`
        );
      }
    } catch (err) {
      if (input.signal?.aborted) throw err;
      return blockStage(
        `STAGE_CMD_ERROR: ${err instanceof Error ? err.message : String(err)}`
      );
    } finally {
      await outputHandle.cleanup();
    }

    // 4. Fail-closed verification: STAGE_VERIFIED_SHA in SHIPQUEUE_OUTPUT MUST strictly equal headCommitSha
    const stageVerifiedSha = (stageOutput.STAGE_VERIFIED_SHA ?? "").trim();
    if (!stageVerifiedSha || stageVerifiedSha !== input.headCommitSha) {
      return blockStage(
        `STAGE_VERIFIED_SHA_MISMATCH: expected ${input.headCommitSha}, got "${stageVerifiedSha || "<empty>"}" in SHIPQUEUE_OUTPUT`
      );
    }

    const stageUrl =
      (stageOutput.STAGE_URL ?? "").trim() ||
      input.projectConfig.stage_url_template ||
      input.project.stage_url_template ||
      null;
    const effectiveCheckUrl = resolveStageCheckUrl(
      stageUrl,
      input.premergeVerdict.check_path ?? null
    );

    // 5. Resolve screenshots: skip irrelevant homepage screenshots when reviewer confirmed
    //    there are no user-visible UI changes; otherwise prefer stage_cmd outputs or Playwright
    const skipScreenshots = input.premergeVerdict.user_visible_changes === false;
    const outputDesktopPath = skipScreenshots
      ? undefined
      : (stageOutput.SCREENSHOT_DESKTOP_PATH ?? "").trim() || undefined;
    const outputMobilePath = skipScreenshots
      ? undefined
      : (stageOutput.SCREENSHOT_MOBILE_PATH ?? "").trim() || undefined;

    let screenshots: CapturedScreenshots = {
      desktopPath: outputDesktopPath,
      mobilePath: outputMobilePath,
      warnings: []
    };

    if (!skipScreenshots && (!screenshots.desktopPath || !screenshots.mobilePath) && effectiveCheckUrl) {
      const capturer = input.screenshotCapturer ?? new PlaywrightScreenshotCapturer();
      const screenshotDir =
        input.screenshotOutputDir ?? path.join(os.tmpdir(), "shipqueue-screenshots");
      try {
        const captured = await capturer.capture({
          stageUrl: effectiveCheckUrl,
          outputDir: screenshotDir,
          runId: input.run.id,
          signal: input.signal
        });
        screenshots = {
          desktopPath: screenshots.desktopPath ?? captured.desktopPath,
          mobilePath: screenshots.mobilePath ?? captured.mobilePath,
          warnings: [...screenshots.warnings, ...captured.warnings]
        };
      } catch (err) {
        screenshots.warnings.push(
          `Screenshot capturer error: ${err instanceof Error ? err.message : String(err)}`
        );
      }
    }

    // 5.5 Upload PNG screenshot artifacts to control plane BEFORE transitioning to AWAITING_ACCEPTANCE
    if (input.apiClient.uploadRunArtifact) {
      const candidates: Array<{ kind: RunArtifactKind; filePath?: string }> = [
        { kind: "screenshot_desktop", filePath: screenshots.desktopPath },
        { kind: "screenshot_mobile", filePath: screenshots.mobilePath }
      ];
      for (const candidate of candidates) {
        if (!candidate.filePath) continue;
        try {
          const stat = await fs.stat(candidate.filePath);
          if (!stat.isFile() || stat.size <= 0) {
            screenshots.warnings.push(`Skipped empty artifact ${candidate.kind}`);
            continue;
          }
          if (stat.size > MAX_RUN_ARTIFACT_BYTES) {
            screenshots.warnings.push(
              `Skipped ${candidate.kind}: size ${stat.size} exceeds ${MAX_RUN_ARTIFACT_BYTES} bytes`
            );
            continue;
          }
          const bytes = await fs.readFile(candidate.filePath);
          await input.apiClient.uploadRunArtifact({
            run_id: input.run.id,
            kind: candidate.kind,
            content_base64: bytes.toString("base64")
          });
        } catch (err) {
          screenshots.warnings.push(
            `Artifact upload degraded safely (${candidate.kind}): ${
              err instanceof Error ? err.message : String(err)
            }`
          );
        }
      }
    }

    // 6. Build redacted Acceptance Brief and transition STAGING -> AWAITING_ACCEPTANCE
    const hasContractMigration = Boolean(
      input.hasContractMigration ?? input.run.has_contract_migration
    );
    const brief = buildAcceptanceBrief(
      {
        projectName: input.project.name,
        packageKey: input.pkg.key,
        packageTitle: input.pkg.title,
        summary: input.summary ?? input.pkg.title,
        stageUrl,
        adminPublicUrl: input.adminPublicUrl ?? null,
        stageVerifiedSha,
        premergeVerdict: input.premergeVerdict,
        destructiveGate: input.pkg.destructive_gate || hasContractMigration,
        hasContractMigration,
        migrationFiles: input.migrationFiles,
        reviewerSummary: input.reviewerSummary,
        screenshots
      },
      redactor
    );

    await input.apiClient.appendEvent({
      run_id: input.run.id,
      project_id: input.project.id,
      event_type: "stage.deploy.ready",
      level: "info",
      message: `Stage verified at ${stageVerifiedSha.slice(0, 12)} (${stageUrl ?? "no-url"})`,
      payload_json: {
        stage_verified_sha: stageVerifiedSha,
        stage_url: stageUrl
      }
    });

    await input.beforeLeaseRelease?.();
    await input.apiClient.transition({
      run_id: input.run.id,
      to_status: "AWAITING_ACCEPTANCE",
      head_commit_sha: input.headCommitSha,
      stage_verified_sha: stageVerifiedSha,
      stage_url: stageUrl,
      has_contract_migration: hasContractMigration,
      checkpoint: {
        step_key: "staging",
        commit_sha: stageVerifiedSha,
        payload_json: {
          stage_url: stageUrl,
          stage_verified_sha: stageVerifiedSha,
          screenshots_desktop: brief.screenshots.desktopPath ?? null,
          screenshots_mobile: brief.screenshots.mobilePath ?? null
        }
      }
    });

    return {
      outcome: "awaiting_acceptance",
      status: "AWAITING_ACCEPTANCE",
      stageVerifiedSha,
      stageUrl,
      brief
    };
  }
}
