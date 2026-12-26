import crypto from "node:crypto";
import { constants as fsConstants } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  isPackageCoveredByFullAutoShip,
  isPremergeGreen,
  isSelfImprovePackage,
  MAX_RUN_ARTIFACT_BYTES,
  resolveEffectiveAutoShipPolicy,
  type PremergeVerdict,
  type ProjectAutoShipPolicy,
  type PublicPackageDto,
  type PublicProjectDto,
  type PublicRunDto,
  type RunArtifactKind
} from "@shipqueue/contracts";
import { DEFAULT_UI_PATH_PATTERNS, type ProjectConfig } from "../config.js";
import type { RunnerApiClient } from "../engine/api-client.js";
import type { BuildSemaphore } from "../engine/build-semaphore.js";
import { matchProtectedPaths } from "../security/protected-paths.js";
import { SecretRedactor } from "../security/redactor.js";
import {
  enqueueShipAutoHealRevision,
  type RunCheckpointItem
} from "./ship-healer.js";
import {
  createStepOutputFile,
  readShipQueueOutputFile,
  runTrustedCommand
} from "./shipqueue-output.js";

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

async function ensureSecureScreenshotDir(dirPath: string): Promise<string> {
  await fs.mkdir(dirPath, { recursive: true, mode: 0o700 });
  const st = await fs.lstat(dirPath);
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new Error(`Screenshot output directory is not a real directory: ${dirPath}`);
  }
  await fs.chmod(dirPath, 0o700);
  return fs.realpath(dirPath);
}

async function readValidatedRegularPng(filePath: string): Promise<Buffer> {
  const lstat = await fs.lstat(filePath);
  if (lstat.isSymbolicLink() || !lstat.isFile()) {
    throw new Error("Screenshot path is not a regular file");
  }
  if (typeof process.getuid === "function" && lstat.uid !== process.getuid()) {
    throw new Error("Screenshot file UID does not match runner UID");
  }
  if (lstat.size <= 0 || lstat.size > MAX_RUN_ARTIFACT_BYTES) {
    throw new Error(`Screenshot size ${lstat.size} outside 1..${MAX_RUN_ARTIFACT_BYTES} bytes`);
  }

  const fh = await fs.open(filePath, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
  let bytes: Buffer;
  try {
    const openedStat = await fh.stat();
    if (!openedStat.isFile()) {
      throw new Error("Opened screenshot handle is not a regular file");
    }
    if (typeof process.getuid === "function" && openedStat.uid !== process.getuid()) {
      throw new Error("Opened screenshot UID does not match runner UID");
    }
    if (openedStat.size <= 0 || openedStat.size > MAX_RUN_ARTIFACT_BYTES) {
      throw new Error(`Opened screenshot size ${openedStat.size} outside allowed bounds`);
    }
    bytes = await fh.readFile();
  } finally {
    await fh.close();
  }

  if (
    bytes.length < PNG_MAGIC.length ||
    bytes.length > MAX_RUN_ARTIFACT_BYTES ||
    !bytes.subarray(0, PNG_MAGIC.length).equals(PNG_MAGIC)
  ) {
    throw new Error("Screenshot does not have a valid 8-byte PNG signature");
  }
  return bytes;
}

async function ingestStageCmdScreenshot(params: {
  rawPath: string | undefined;
  rawTargetDir: string;
  realTargetDir: string;
  runId: string;
  label: "desktop" | "mobile";
}): Promise<
  | { ok: true; safePath?: string; bytes?: Buffer }
  | { ok: false; warning: string }
> {
  if (!params.rawPath) return { ok: true };
  const candidate = params.rawPath.trim();
  if (!candidate) return { ok: true };
  if (candidate.includes("\0") || !path.isAbsolute(candidate)) {
    return { ok: false, warning: `Rejected ${params.label} screenshot: non-absolute path` };
  }

  const resolvedCandidate = path.resolve(candidate);
  const resolvedTargetDir = path.resolve(params.rawTargetDir);
  const resolvedTmpDir = path.resolve(os.tmpdir());
  const realTmpDir = await fs.realpath(resolvedTmpDir).catch(() => resolvedTmpDir);

  // Case A: candidate already resides inside targetScreenshotDir (verify zero symlinks on every relative segment)
  let relInsideTarget: string | null = null;
  for (const baseCandidate of [params.realTargetDir, resolvedTargetDir]) {
    const rel = path.relative(baseCandidate, resolvedCandidate);
    if (rel && !rel.startsWith("..") && !path.isAbsolute(rel)) {
      relInsideTarget = rel;
      break;
    }
  }

  if (relInsideTarget !== null) {
    const segments = relInsideTarget.split(path.sep).filter(Boolean);
    if (segments.length === 0) {
      return { ok: false, warning: `Rejected ${params.label} screenshot: directory path` };
    }
    let cur = params.realTargetDir;
    for (let i = 0; i < segments.length; i += 1) {
      cur = path.join(cur, segments[i]!);
      const segStat = await fs.lstat(cur).catch(() => null);
      if (!segStat || segStat.isSymbolicLink()) {
        return {
          ok: false,
          warning: `Rejected ${params.label} screenshot: symlink or missing segment inside screenshot dir`
        };
      }
      const isLast = i === segments.length - 1;
      if (isLast ? !segStat.isFile() : !segStat.isDirectory()) {
        return {
          ok: false,
          warning: `Rejected ${params.label} screenshot: invalid segment type inside screenshot dir`
        };
      }
    }
    try {
      const bytes = await readValidatedRegularPng(cur);
      return { ok: true, safePath: cur, bytes };
    } catch (err) {
      return {
        ok: false,
        warning: `Rejected ${params.label} screenshot: ${err instanceof Error ? err.message : String(err)}`
      };
    }
  }

  // Case B: candidate resides directly at the top level of os.tmpdir() (e.g. mktemp /tmp/stage-XXXXXX.png)
  const parentDir = path.dirname(resolvedCandidate);
  const isTopLevelTmp = parentDir === resolvedTmpDir || parentDir === realTmpDir;
  if (!isTopLevelTmp) {
    return {
      ok: false,
      warning: `Rejected ${params.label} screenshot outside targetScreenshotDir and top-level tmpdir`
    };
  }

  const realParent = await fs.realpath(parentDir).catch(() => null);
  if (!realParent || realParent !== realTmpDir) {
    return {
      ok: false,
      warning: `Rejected ${params.label} screenshot: non-canonical tmpdir parent`
    };
  }

  const canonicalTmpFile = path.join(realTmpDir, path.basename(resolvedCandidate));
  try {
    const bytes = await readValidatedRegularPng(canonicalTmpFile);
    const destName = `${params.runId}-${params.label}-${crypto.randomBytes(6).toString("hex")}.png`;
    const destPath = path.join(params.realTargetDir, destName);
    const outFh = await fs.open(
      destPath,
      fsConstants.O_CREAT |
        fsConstants.O_EXCL |
        fsConstants.O_WRONLY |
        (fsConstants.O_NOFOLLOW ?? 0),
      0o600
    );
    try {
      await outFh.writeFile(bytes);
    } finally {
      await outFh.close();
    }
    await fs.chmod(destPath, 0o600);
    return { ok: true, safePath: destPath, bytes };
  } catch (err) {
    return {
      ok: false,
      warning: `Rejected ${params.label} screenshot: ${err instanceof Error ? err.message : String(err)}`
    };
  }
}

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
  let parsed: URL;
  try {
    parsed = new URL(base);
  } catch {
    return base;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return base;
  }
  const rel = (checkPath ?? "").trim();
  if (
    !rel ||
    !rel.startsWith("/") ||
    rel.startsWith("//") ||
    rel.includes("\\") ||
    /\s/.test(rel)
  ) {
    return base;
  }
  try {
    const joined = new URL(rel, parsed.origin);
    if (
      joined.origin !== parsed.origin ||
      (joined.protocol !== "http:" && joined.protocol !== "https:")
    ) {
      return base;
    }
    return joined.toString();
  } catch {
    return base;
  }
}

export interface AutoShipEligibilityInput {
  projectSlug: string;
  packageKey: string;
  projectConfig: Pick<
    ProjectConfig,
    | "acceptance_policy"
    | "ui_path_patterns"
    | "protected_paths"
    | "auto_ship_packages"
    | "auto_approve_expand_migrations"
  >;
  effectivePolicy?: ProjectAutoShipPolicy | null;
  premergeVerdict: PremergeVerdict;
  headCommitSha: string;
  stageVerifiedSha: string;
  approvedProtectedCommitSha?: string | null;
  approvedDataMigration?: boolean;
  isSafeReviewedDataBackfill?: boolean;
  destructiveGate: boolean;
  hasContractMigration: boolean;
  migrationFiles?: readonly string[];
  changedFiles: readonly string[];
}

export interface AutoShipEligibilityResult {
  eligible: boolean;
  reason: string;
  policyMode?: string;
  matchedPattern?: string | null;
  autoApproveExpandMigrations?: boolean;
}

/**
 * Strictly fail-closed policy deciding whether a verified package may skip
 * manual acceptance and ship automatically (auto_ship_safe, auto_ship_patterns, or auto_ship_all).
 */
export function evaluateAutoShipEligibility(
  input: AutoShipEligibilityInput
): AutoShipEligibilityResult {
  const policy = resolveEffectiveAutoShipPolicy(input.effectivePolicy ?? null, input.projectConfig);

  if (policy.mode === "manual") {
    return { eligible: false, reason: "acceptance_policy is manual", policyMode: policy.mode };
  }
  if (isSelfImprovePackage(input.projectSlug, input.packageKey)) {
    return {
      eligible: false,
      reason: "self-improve packages are governed exclusively by self_improve.auto_apply",
      policyMode: policy.mode
    };
  }
  if (input.destructiveGate) {
    return { eligible: false, reason: "destructive_gate is enabled", policyMode: policy.mode };
  }
  if (
    input.hasContractMigration &&
    !(input.approvedDataMigration === true && input.isSafeReviewedDataBackfill === true)
  ) {
    return {
      eligible: false,
      reason: "contract SQL migrations require manual owner review",
      policyMode: policy.mode
    };
  }
  if (!input.headCommitSha || input.stageVerifiedSha !== input.headCommitSha) {
    return {
      eligible: false,
      reason: "stage_verified_sha does not match head_commit_sha",
      policyMode: policy.mode
    };
  }
  if (!isPremergeGreen(input.premergeVerdict) || input.premergeVerdict.floor_guard.exit_code !== 0) {
    return {
      eligible: false,
      reason: "PREMERGE or floor_guard is not green",
      policyMode: policy.mode
    };
  }
  if (input.changedFiles.length === 0) {
    return {
      eligible: false,
      reason: "changedFiles is empty (fail-closed)",
      policyMode: policy.mode
    };
  }

  const touchedProtected = matchProtectedPaths(
    input.changedFiles,
    input.projectConfig.protected_paths
  );
  const protectedApproved =
    Boolean(input.approvedProtectedCommitSha) &&
    input.approvedProtectedCommitSha === input.headCommitSha;
  if (touchedProtected.length > 0 && !protectedApproved) {
    return {
      eligible: false,
      reason: `protected paths touched: ${touchedProtected.slice(0, 5).join(", ")}`,
      policyMode: policy.mode
    };
  }

  if (policy.mode === "auto_ship_patterns" || policy.mode === "auto_ship_all") {
    const coverage = isPackageCoveredByFullAutoShip(
      input.packageKey,
      policy,
      input.destructiveGate
    );
    if (!coverage.covered) {
      return {
        eligible: false,
        reason: `package "${input.packageKey}" does not match auto_ship_patterns`,
        policyMode: policy.mode
      };
    }
    return {
      eligible: true,
      policyMode: policy.mode,
      matchedPattern: coverage.matchedPattern,
      autoApproveExpandMigrations: policy.auto_approve_expand_migrations,
      reason: `${policy.mode}${coverage.matchedPattern ? ` (${coverage.matchedPattern})` : ""} passed (${input.changedFiles.length} files, all gates green)`
    };
  }

  // auto_ship_safe: strictly internal non-UI, non-SQL, non-protected packages
  if (touchedProtected.length > 0) {
    return {
      eligible: false,
      reason: `protected paths touched: ${touchedProtected.slice(0, 5).join(", ")}`,
      policyMode: policy.mode
    };
  }
  if (input.migrationFiles && input.migrationFiles.length > 0) {
    return {
      eligible: false,
      reason: "SQL migrations require manual owner review under auto_ship_safe",
      policyMode: policy.mode
    };
  }
  if (input.premergeVerdict.user_visible_changes !== false) {
    return {
      eligible: false,
      reason: "changes are user-visible or reviewer did not confirm internal-only scope",
      policyMode: policy.mode
    };
  }
  const touchedSql = matchProtectedPaths(input.changedFiles, SQL_MIGRATION_PATTERNS);
  if (touchedSql.length > 0) {
    return {
      eligible: false,
      reason: `SQL/migration paths touched: ${touchedSql.slice(0, 5).join(", ")}`,
      policyMode: policy.mode
    };
  }
  const touchedUi = matchProtectedPaths(
    input.changedFiles,
    input.projectConfig.ui_path_patterns ?? DEFAULT_UI_PATH_PATTERNS
  );
  if (touchedUi.length > 0) {
    return {
      eligible: false,
      reason: `UI paths touched: ${touchedUi.slice(0, 5).join(", ")}`,
      policyMode: policy.mode
    };
  }
  return {
    eligible: true,
    policyMode: policy.mode,
    matchedPattern: null,
    autoApproveExpandMigrations: false,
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
  checkpoints?: readonly RunCheckpointItem[];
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
      outcome: "auto_heal_revision_queued";
      status: "REVISION_QUEUED";
      round: number;
      reason: string;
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
      // B stays in READY_FOR_STAGING while releasing active worker lease so slots & staging queue remain unblocked
      await input.beforeLeaseRelease?.();
      if (input.run.status === "READY_FOR_STAGING") {
        await input.apiClient
          .transition({
            run_id: input.run.id,
            to_status: "READY_FOR_STAGING",
            head_commit_sha: input.headCommitSha,
            premerge_verdict_json: input.premergeVerdict,
            release_lease: true
          })
          .catch(() => undefined);
      }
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

    const healOrBlockStage = async (
      summary: string,
      details: string
    ): Promise<StageDeployResult> => {
      const healRes = await enqueueShipAutoHealRevision({
        apiClient: input.apiClient,
        project: input.project,
        pkg: input.pkg,
        run: input.run,
        projectConfig: input.projectConfig,
        headCommitSha: input.headCommitSha,
        stage: "staging",
        summary,
        details,
        checkpoints: input.checkpoints,
        redactor,
        beforeLeaseRelease: input.beforeLeaseRelease
      });
      if (healRes.queued) {
        return {
          outcome: "auto_heal_revision_queued",
          status: "REVISION_QUEUED",
          round: healRes.round,
          reason: healRes.safeSummary
        };
      }
      if (healRes.autoHealEnabled && healRes.roundsUsed >= healRes.maxRounds) {
        await input.apiClient
          .appendEvent({
            run_id: input.run.id,
            project_id: input.project.id,
            event_type: "ship.auto_heal.exhausted",
            level: "error",
            message: `Staging auto-heal exhausted (${healRes.roundsUsed}/${healRes.maxRounds}): ${healRes.safeSummary}`,
            payload_json: {
              stage: "staging",
              rounds_used: healRes.roundsUsed,
              max_rounds: healRes.maxRounds,
              head_commit_sha: input.headCommitSha
            }
          })
          .catch(() => undefined);
      }
      return blockStage(summary);
    };
    // 2. Enter STAGING state if currently READY_FOR_STAGING, or sync updated branch HEAD when resuming directly in STAGING
    if (
      input.run.status === "READY_FOR_STAGING" ||
      (input.run.status === "STAGING" &&
        input.run.head_commit_sha !== null &&
        input.headCommitSha !== input.run.head_commit_sha)
    ) {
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
        const summary = `STAGE_CMD_FAILED: exit=${String(cmdRes.exitCode)} ${cmdRes.stderr.slice(0, 400)}`;
        const details = [
          cmdRes.stderr ? `stderr:\n${cmdRes.stderr.slice(-3000)}` : "",
          cmdRes.stdout ? `stdout:\n${cmdRes.stdout.slice(-2000)}` : ""
        ]
          .filter(Boolean)
          .join("\n\n");
        return healOrBlockStage(summary, details);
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
      const summary = `STAGE_VERIFIED_SHA_MISMATCH: expected ${input.headCommitSha}, got "${stageVerifiedSha || "<empty>"}" in SHIPQUEUE_OUTPUT`;
      return healOrBlockStage(summary, JSON.stringify(stageOutput, null, 2));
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
    //    there are no user-visible UI changes; otherwise validate/confine stage_cmd outputs into 0700 targetScreenshotDir or capture via Playwright
    const skipScreenshots = input.premergeVerdict.user_visible_changes === false;
    const targetScreenshotDir =
      input.screenshotOutputDir ?? path.join(os.tmpdir(), "shipqueue-screenshots");
    let realTargetScreenshotDir: string | null = null;

    const rawDesktopFromCmd = skipScreenshots
      ? undefined
      : (stageOutput.SCREENSHOT_DESKTOP_PATH ?? "").trim() || undefined;
    const rawMobileFromCmd = skipScreenshots
      ? undefined
      : (stageOutput.SCREENSHOT_MOBILE_PATH ?? "").trim() || undefined;

    const preloadedBytesByKind = new Map<RunArtifactKind, Buffer>();
    let screenshots: CapturedScreenshots = {
      desktopPath: undefined,
      mobilePath: undefined,
      warnings: []
    };

    if (!skipScreenshots) {
      try {
        realTargetScreenshotDir = await ensureSecureScreenshotDir(targetScreenshotDir);
      } catch (err) {
        screenshots.warnings.push(
          `Failed to initialize 0700 screenshot dir: ${err instanceof Error ? err.message : String(err)}`
        );
      }

      if (realTargetScreenshotDir) {
        const desktopIngest = await ingestStageCmdScreenshot({
          rawPath: rawDesktopFromCmd,
          rawTargetDir: targetScreenshotDir,
          realTargetDir: realTargetScreenshotDir,
          runId: input.run.id,
          label: "desktop"
        });
        if (!desktopIngest.ok) {
          screenshots.warnings.push(desktopIngest.warning);
        } else if (desktopIngest.safePath) {
          screenshots.desktopPath = desktopIngest.safePath;
          if (desktopIngest.bytes) {
            preloadedBytesByKind.set("screenshot_desktop", desktopIngest.bytes);
          }
        }

        const mobileIngest = await ingestStageCmdScreenshot({
          rawPath: rawMobileFromCmd,
          rawTargetDir: targetScreenshotDir,
          realTargetDir: realTargetScreenshotDir,
          runId: input.run.id,
          label: "mobile"
        });
        if (!mobileIngest.ok) {
          screenshots.warnings.push(mobileIngest.warning);
        } else if (mobileIngest.safePath) {
          screenshots.mobilePath = mobileIngest.safePath;
          if (mobileIngest.bytes) {
            preloadedBytesByKind.set("screenshot_mobile", mobileIngest.bytes);
          }
        }
      }
    }

    if (
      !skipScreenshots &&
      (!screenshots.desktopPath || !screenshots.mobilePath) &&
      effectiveCheckUrl
    ) {
      const capturer = input.screenshotCapturer ?? new PlaywrightScreenshotCapturer();
      const screenshotDir = realTargetScreenshotDir ?? targetScreenshotDir;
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
          const bytes =
            preloadedBytesByKind.get(candidate.kind) ??
            (await readValidatedRegularPng(candidate.filePath));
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
