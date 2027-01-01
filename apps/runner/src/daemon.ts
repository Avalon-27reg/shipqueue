import crypto from "node:crypto";
import fsSync from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  isPremergeGreen,
  isSelfImprovePackage,
  resolveEffectiveAutoShipPolicy,
  SELF_IMPROVE_PROJECT_SLUG,
  type PackageRunStatus,
  type PremergeVerdict,
  type ProjectAutoShipPolicy,
  type PublicPackageDto,
  type PublicProjectDto,
  type PublicRunDto
} from "@shipqueue/contracts";
import { resolveRuntimeGitSha } from "@shipqueue/contracts/runtime-git-sha";
import type { AgentAdapter } from "./adapters/index.js";
import {
  normalizeProviderPools,
  resolvePoolFamily,
  type ProjectConfig,
  type RunnerConfig
} from "./config.js";
import {
  analyzePendingMigrations,
  executeShipFlow,
  isRollbackCompatible,
  ShellProdAdapter,
  type ExecuteShipFlowResult
} from "./deploy/prod-adapter.js";
import {
  scheduleTransientShipRetry,
  SHIP_AUTO_RETRY_STEP_KEY,
  type RunCheckpointItem
} from "./deploy/ship-healer.js";
import {
  buildAcceptanceBrief,
  evaluateAutoShipEligibility,
  StageAdapter,
  type ScreenshotCapturer,
  type StageDeployResult
} from "./deploy/stage-adapter.js";
import {
  HttpApiError,
  type BridgeApiClient,
  type ClaimedWorkResponse,
  type ClaimMode,
  type ClaimRequest,
  type PendingCardItem,
  type ReconcileResponse,
  type RunnerApiClient
} from "./engine/api-client.js";
import { BuildSemaphore } from "./engine/build-semaphore.js";
import { areProtectedPathsApproved, matchProtectedPaths } from "./security/protected-paths.js";
import {
  cleanupWorktree,
  createCleanWorktree,
  getDiffFiles,
  getHeadSha,
  getRefSha,
  makeRunBranchAndWorktree,
  runGit
} from "./engine/git.js";
import { HarnessRunner, type HarnessRunOutcome } from "./engine/harness.js";
import { HeartbeatController } from "./engine/heartbeat.js";
import { PoolSemaphore } from "./engine/pool-semaphore.js";
import { QuotaManager } from "./engine/quota-manager.js";
import { SecretRedactor } from "./security/redactor.js";
import { runInSandbox } from "./security/sandbox.js";
import {
  TelegramAcceptanceBridge,
  type DecideRunRequest,
  type DecideRunResult,
  type MobileOpenGate,
  type MobilePendingCard,
  type MobileStatusSummary,
  type RevisionDraftItem,
  type RevisionDraftRecord,
  type TelegramBridgeApi,
  type TelegramRunContext
} from "./telegram/bridge.js";
import { TelegramApiError, TelegramBotClient } from "./telegram/client.js";
import type { SubscriberCommandsApi } from "./telegram/subscriber-commands.js";

export interface DaemonLogger {
  info(message: string): void;
  warn(message: string): void;
  error(message: string): void;
}

const defaultLogger: DaemonLogger = {
  info: (msg) => process.stdout.write(`[shipqueue-daemon] ${msg}\n`),
  warn: (msg) => process.stderr.write(`[shipqueue-daemon][warn] ${msg}\n`),
  error: (msg) => process.stderr.write(`[shipqueue-daemon][error] ${msg}\n`)
};

export interface ShipQueueDaemonOptions {
  config: RunnerConfig;
  apiClient: RunnerApiClient;
  bridgeApiClient?: BridgeApiClient;
  adapters?: Map<string, AgentAdapter>;
  quotaManager?: QuotaManager;
  buildSemaphore?: BuildSemaphore;
  poolSemaphore?: PoolSemaphore;
  stageAdapter?: StageAdapter;
  prodAdapter?: ShellProdAdapter;
  screenshotCapturer?: ScreenshotCapturer;
  screenshotOutputDir?: string;
  telegramToken?: string;
  telegramClient?: TelegramBotClient;
  forbiddenTelegramTokens?: readonly string[];
  fetchImpl?: typeof fetch;
  pollIntervalMs?: number;
  maxSentCardKeys?: number;
  sentCardsPersistencePath?: string | null;
  secretsToRedact?: readonly string[];
  logger?: DaemonLogger;
  bootId?: string;
  gitSha?: string | null;
}

export interface DaemonTickResult {
  claimed: boolean;
  mode?: ClaimMode;
  runId?: string;
  finalStatus?: PackageRunStatus;
  cardsDispatched: number;
  harnessOutcome?: HarnessRunOutcome;
  stageOutcome?: StageDeployResult;
  shipOutcome?: ExecuteShipFlowResult;
}

const DEFAULT_MAX_SENT_CARD_KEYS = 1000;
const PORTAL_VERSION_CACHE_TTL_MS = 5 * 60_000;
const HEX_GIT_SHA_RE = /^[0-9a-f]{7,40}$/i;
const SAFE_PORTAL_VERSION_CHARS_RE = /^[A-Za-z0-9._+-]+$/;

function normalizeFeedbackGitVersion(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (trimmed.length < 7) return null;
  if (HEX_GIT_SHA_RE.test(trimmed)) {
    return trimmed.slice(0, 7);
  }
  if (!SAFE_PORTAL_VERSION_CHARS_RE.test(trimmed)) {
    return null;
  }
  return trimmed.slice(0, 12);
}

function makeCardDedupKey(
  runId: string,
  status: PackageRunStatus,
  headCommitSha: string | null,
  eventVersion?: string | number | null
): string {
  return `${runId}:${status}:${headCommitSha ?? ""}:${eventVersion ?? ""}`;
}

function makeDirectAckKey(
  runId: string,
  status: PackageRunStatus,
  headCommitSha: string | null
): string {
  return `${runId}:${status}:${headCommitSha ?? ""}`;
}

function extractStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === "string" && item.trim().length > 0);
}

function extractProtectedPathsFromReason(message?: string | null): string[] | undefined {
  if (!message) return undefined;
  const match = /PROTECTED_PATHS_MODIFIED:\s*([^(]+)/i.exec(message);
  if (!match?.[1]) return undefined;
  const paths = match[1]
    .split(",")
    .map((p) => p.trim())
    .filter(Boolean);
  return paths.length > 0 ? paths : undefined;
}

function extractMigrationFilesFromCheckpoints(
  checkpoints: ReadonlyArray<{ step_key: string; payload_json: Record<string, unknown> | null }>,
  latestEventPayload?: Record<string, unknown> | null
): string[] {
  const cp = checkpoints.find((c) => c.step_key === "expand_migrations");
  const fromCp = extractStringArray(cp?.payload_json?.files);
  if (fromCp.length > 0) return fromCp;
  return extractStringArray(latestEventPayload?.files);
}

function normalizeDraftItems(rawItems: unknown[]): RevisionDraftItem[] {
  const out: RevisionDraftItem[] = [];
  for (const item of rawItems) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    if (rec.type !== "text" && rec.type !== "photo") continue;
    out.push({
      type: rec.type,
      text: typeof rec.text === "string" ? rec.text : undefined,
      file_id: typeof rec.file_id === "string" ? rec.file_id : undefined,
      caption: typeof rec.caption === "string" ? rec.caption : undefined,
      at: typeof rec.at === "string" ? rec.at : new Date().toISOString()
    });
  }
  return out;
}

function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const timer = setTimeout(() => {
      if (signal) signal.removeEventListener("abort", onAbort);
      resolve();
    }, Math.max(10, ms));
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function linkSignals(a?: AbortSignal, b?: AbortSignal): AbortSignal | undefined {
  if (a && b) return AbortSignal.any([a, b]);
  return a ?? b;
}

export class ShipQueueDaemon {
  private readonly config: RunnerConfig;
  private readonly apiClient: RunnerApiClient;
  private readonly bridgeApiClient: BridgeApiClient | null;
  private readonly harness: HarnessRunner;
  private readonly quotaManager: QuotaManager;
  private readonly buildSemaphore: BuildSemaphore;
  private readonly poolSemaphore: PoolSemaphore;
  private readonly stageAdapter: StageAdapter;
  private readonly prodAdapter: ShellProdAdapter;
  private readonly screenshotCapturer?: ScreenshotCapturer;
  private readonly screenshotOutputDir?: string;
  private readonly redactor: SecretRedactor;
  private readonly pollIntervalMs: number;
  private readonly quotaProbeIntervalMs: number;
  private lastQuotaProbeAtMs = 0;
  private readonly logger: DaemonLogger;
  private readonly telegramClient: TelegramBotClient | null;
  private readonly telegramBridge: TelegramAcceptanceBridge | null;
  private readonly sentCardKeys = new Map<string, number>();
  private readonly sentCardsPersistencePath: string | null;
  private readonly pendingDirectAck = new Set<string>();
  private readonly activeRuns = new Map<string, Promise<void>>();
  private readonly maxSentCardKeys: number;
  private readonly bootId: string;
  private readonly gitSha: string | null;
  private readonly fetchImpl: typeof fetch;
  private readonly portalBaseUrl: string | null;
  private cachedPortalFeedbackVersion: { value: string; expiresAtMs: number } | null = null;
  private abortController: AbortController | null = null;

  constructor(options: ShipQueueDaemonOptions) {
    this.config = options.config;
    this.apiClient = options.apiClient;
    this.bridgeApiClient = options.bridgeApiClient ?? null;
    this.pollIntervalMs = options.pollIntervalMs ?? 5_000;
    this.quotaProbeIntervalMs = 60_000;
    this.maxSentCardKeys = Math.max(1, options.maxSentCardKeys ?? DEFAULT_MAX_SENT_CARD_KEYS);
    this.sentCardsPersistencePath =
      options.sentCardsPersistencePath !== undefined
        ? options.sentCardsPersistencePath
        : options.config.runner.agent_home
          ? path.join(options.config.runner.agent_home, "telegram-sent-cards.json")
          : null;
    this.loadPersistedSentCardKeys();
    this.bootId = options.bootId ?? crypto.randomUUID();
    let moduleDir = process.cwd();
    try {
      moduleDir = path.dirname(fileURLToPath(import.meta.url));
    } catch {
      moduleDir = process.cwd();
    }
    this.gitSha =
      options.gitSha !== undefined
        ? options.gitSha
        : resolveRuntimeGitSha({ startDirs: [process.cwd(), moduleDir] });
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.logger = options.logger ?? defaultLogger;
    this.screenshotCapturer = options.screenshotCapturer;
    this.screenshotOutputDir = options.screenshotOutputDir;
    this.stageAdapter = options.stageAdapter ?? new StageAdapter();
    this.prodAdapter = options.prodAdapter ?? new ShellProdAdapter();

    const secrets = [...(options.secretsToRedact ?? [])];
    if (options.telegramToken) {
      secrets.push(options.telegramToken);
    }
    this.redactor = new SecretRedactor(secrets);

    const normalizedPools = normalizeProviderPools(options.config);
    this.buildSemaphore =
      options.buildSemaphore ??
      new BuildSemaphore(options.config.runner.max_concurrent_builds ?? 1);
    this.poolSemaphore = options.poolSemaphore ?? new PoolSemaphore(normalizedPools);
    this.quotaManager =
      options.quotaManager ??
      new QuotaManager({
        pools: normalizedPools,
        apiClient: options.apiClient,
        agentHomeBaseDir: options.config.runner.agent_home,
        sandboxUser: options.config.runner.sandbox_user,
        adapterEnv: options.config.runner.adapter_env,
        redactor: this.redactor,
        fetchImpl: options.fetchImpl
      });

    this.harness = new HarnessRunner({
      apiClient: options.apiClient,
      config: options.config,
      adapters: options.adapters,
      quotaManager: this.quotaManager,
      buildSemaphore: this.buildSemaphore,
      poolSemaphore: this.poolSemaphore,
      secretsToRedact: secrets
    });

    const tgConfig = options.config.telegram;
    if (options.telegramClient) {
      this.telegramClient = options.telegramClient;
    } else if (tgConfig && options.telegramToken && options.telegramToken.trim().length > 0) {
      this.telegramClient = new TelegramBotClient({
        token: options.telegramToken.trim(),
        apiBaseUrl: tgConfig.api_base_url,
        fetchImpl: options.fetchImpl,
        forbiddenTokens: options.forbiddenTelegramTokens,
        redactor: this.redactor
      });
    } else {
      this.telegramClient = null;
    }

    const portalBaseUrl = tgConfig?.admin_public_url
      ? tgConfig.admin_public_url.trim().replace(/\/+$/, "").replace(/\/admin$/i, "")
      : null;
    this.portalBaseUrl = portalBaseUrl && portalBaseUrl.length > 0 ? portalBaseUrl : null;

    if (this.telegramClient && tgConfig) {
      this.telegramBridge = new TelegramAcceptanceBridge({
        telegramClient: this.telegramClient,
        authConfig: {
          allowedChatIds: tgConfig.allowed_chat_ids,
          allowedUserIds: tgConfig.allowed_user_ids
        },
        api: this.createTelegramBridgeApi(),
        subscriberApi: this.createSubscriberCommandsApi(),
        portalBaseUrl: this.portalBaseUrl,
        maxRevisionRounds: options.config.runner.max_revision_rounds,
        adminPublicUrl: tgConfig.admin_public_url ?? null,
        redactor: this.redactor
      });
    } else {
      this.telegramBridge = null;
    }
  }

  getTelegramBridge(): TelegramAcceptanceBridge | null {
    return this.telegramBridge;
  }

  getTelegramClient(): TelegramBotClient | null {
    return this.telegramClient;
  }

  getQuotaManager(): QuotaManager {
    return this.quotaManager;
  }

  getBuildSemaphore(): BuildSemaphore {
    return this.buildSemaphore;
  }

  getPoolSemaphore(): PoolSemaphore {
    return this.poolSemaphore;
  }

  getActiveRunCount(): number {
    return this.activeRuns.size;
  }

  async waitForActiveRuns(): Promise<void> {
    while (this.activeRuns.size > 0) {
      const batch = Array.from(this.activeRuns.values());
      await Promise.allSettled(batch);
    }
  }

  private async notifyWaitingQuotaCards(
    cards: readonly PendingCardItem[],
    now: Date = new Date()
  ): Promise<boolean> {
    if (!this.telegramClient || this.getAllowedChatIds().length === 0) {
      return false;
    }
    const maxWaitMinutes = this.config.routing?.max_quota_wait_minutes ?? 480;
    const maxWaitMs = maxWaitMinutes * 60_000;
    let notified = false;

    for (const item of cards) {
      if (item.run.status !== "WAITING_QUOTA") continue;
      const noResumeAt = item.run.resume_at == null;
      const sinceIso =
        item.latest_event?.event_type === "quota.wait"
          ? item.latest_event.created_at
          : item.run.updated_at;
      const sinceMs = Date.parse(sinceIso);
      const waitedMs = Number.isFinite(sinceMs) ? Math.max(0, now.getTime() - sinceMs) : 0;
      const exceededMaxWait = waitedMs > maxWaitMs;
      if (!noResumeAt && !exceededMaxWait) continue;

      const reasonKind = noResumeAt ? "no_resume_at" : "max_wait_exceeded";
      const waitDedupKey = `quota:waiting_attention:${item.run.id}:${reasonKind}`;
      if (this.sentCardKeys.has(waitDedupKey)) continue;

      const detail = noResumeAt
        ? "время автовозобновления не задано (исчерпана квота провайдера)"
        : `ожидание квоты превысило ${Math.round(waitedMs / 60_000)} мин (лимит ${maxWaitMinutes} мин)`;
      const text = [
        `[${item.project.name}] Требуется внимание по квоте: ${item.package.key} - ${item.package.title}`,
        "",
        `Запуск ${item.run.id.slice(0, 8)} находится в WAITING_QUOTA: ${detail}.`,
        "Проверьте состояние пулов моделей в панели /admin."
      ].join("\n");
      await this.notifyChatsText(text);
      this.rememberSentCardKey(waitDedupKey);
      notified = true;
    }

    return notified;
  }

  async checkQuotaAttentionAndNotify(
    now: Date = new Date(),
    options?: { skipPendingCardsFetch?: boolean }
  ): Promise<boolean> {
    if (!this.telegramClient) return false;
    const chatIds = this.getAllowedChatIds();
    if (chatIds.length === 0) return false;

    let notified = false;
    const exhaustedDedupKey = "quota:all_cloud_exhausted";
    if (this.quotaManager.areAllCloudPoolsExhausted()) {
      if (!this.sentCardKeys.has(exhaustedDedupKey)) {
        const exhaustedPools = Array.from(this.quotaManager.getHealthMap().values())
          .filter((h) => h.status === "exhausted")
          .map((h) => `- ${h.pool_id} (${h.family}): ${h.last_error ?? "exhausted (402)"}`);
        const text = [
          "[ShipQueue] Требуется внимание: все облачные пулы исчерпаны (exhausted / 402)",
          "",
          ...exhaustedPools,
          "",
          "Пополните баланс/квоты и включите пулы заново."
        ].join("\n");
        await this.notifyChatsText(text);
        this.rememberSentCardKey(exhaustedDedupKey);
        notified = true;
      }
    } else {
      this.sentCardKeys.delete(exhaustedDedupKey);
    }

    if (!options?.skipPendingCardsFetch && this.apiClient.getPendingCards) {
      const { cards } = await this.apiClient.getPendingCards({
        project_slugs: Object.keys(this.config.projects)
      });
      const cardNotified = await this.notifyWaitingQuotaCards(cards, now);
      if (cardNotified) {
        notified = true;
      }
    }

    return notified;
  }

  async probeQuotasAndWake(
    now: Date = new Date(),
    options?: { skipPendingCardsFetch?: boolean }
  ): Promise<{
    recoveredPoolIds: string[];
    wokenRunIds: string[];
  }> {
    const probe = await this.quotaManager.probeAll(now);
    let wokenRunIds: string[] = [];

    const healthMap = this.quotaManager.getHealthMap();
    const hasHealthyPool = Array.from(healthMap.values()).some(
      (h) => h.status === "healthy"
    );

    if (this.apiClient.wakeWaitingQuota && (probe.recoveredPoolIds.length > 0 || hasHealthyPool)) {
      const baseRefShaByProject: Record<string, string> = {};
      for (const [slug, projCfg] of Object.entries(this.config.projects)) {
        const sha = await getRefSha(projCfg.repo_path, projCfg.base_ref).catch(() => null);
        if (sha) baseRefShaByProject[slug] = sha;
      }

      const normalizedPools = normalizeProviderPools(this.config);
      const getStatus = (poolId: string) => healthMap.get(poolId)?.status ?? "healthy";
      const nonDisabledCloudReviewFamilies = Array.from(
        new Set(
          normalizedPools
            .filter(
              (p) =>
                p.roles.includes("review") &&
                getStatus(p.id) !== "disabled"
            )
            .map((p) => resolvePoolFamily(p))
        )
      );
      const nonDisabledCloudPremergeFamilies = Array.from(
        new Set(
          normalizedPools
            .filter(
              (p) =>
                p.roles.includes("premerge") &&
                getStatus(p.id) !== "disabled"
            )
            .map((p) => resolvePoolFamily(p))
        )
      );
      const healthyPools = normalizedPools
        .filter((p) => getStatus(p.id) === "healthy")
        .map((p) => ({
          id: p.id,
          family: resolvePoolFamily(p),
          roles: [...p.roles],
          local_fallback: Boolean(p.local_fallback)
        }));

      const wakeRes = await this.apiClient
        .wakeWaitingQuota({
          project_slugs: Object.keys(this.config.projects),
          recovered_pool_ids: probe.recoveredPoolIds,
          base_ref_sha_by_project: baseRefShaByProject,
          ...(normalizedPools.length > 0
            ? {
                routing_snapshot: {
                  min_independent_review_families:
                    this.config.routing?.min_independent_review_families ?? 1,
                  non_disabled_cloud_review_families: nonDisabledCloudReviewFamilies,
                  non_disabled_cloud_premerge_families: nonDisabledCloudPremergeFamilies,
                  healthy_pools: healthyPools
                }
              }
            : {})
        })
        .catch(() => ({ woken_run_ids: [], re_audit_run_ids: [] }));
      wokenRunIds = wakeRes.woken_run_ids;
    }

    await this.checkQuotaAttentionAndNotify(now, options).catch(() => undefined);
    return { recoveredPoolIds: probe.recoveredPoolIds, wokenRunIds };
  }

  /**
   * Syncs provider_health from the server and immediately probes any pool
   * where /admin requested a manual probe (probe_requested_at != null).
   */
  async checkRequestedProbesNow(now: Date = new Date()): Promise<boolean> {
    await this.quotaManager.syncFromServer().catch(() => undefined);
    if (!this.quotaManager.hasPendingProbeRequests()) {
      return false;
    }
    await this.probeQuotasAndWake(now);
    return true;
  }

  private getAllowedChatIds(): Array<string | number> {
    return this.config.telegram?.allowed_chat_ids ?? [];
  }

  private loadPersistedSentCardKeys(): void {
    if (!this.sentCardsPersistencePath) return;
    if (!fsSync.existsSync(this.sentCardsPersistencePath)) return;
    try {
      const raw = fsSync.readFileSync(this.sentCardsPersistencePath, "utf8");
      const parsed = JSON.parse(raw) as unknown;
      if (!Array.isArray(parsed)) return;
      for (const entry of parsed) {
        if (
          Array.isArray(entry) &&
          typeof entry[0] === "string" &&
          entry[0].length > 0 &&
          typeof entry[1] === "number" &&
          Number.isFinite(entry[1])
        ) {
          this.sentCardKeys.set(entry[0], entry[1]);
        }
      }
      while (this.sentCardKeys.size > this.maxSentCardKeys) {
        const oldestKey = this.sentCardKeys.keys().next().value;
        if (oldestKey === undefined) break;
        this.sentCardKeys.delete(oldestKey);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.logger.warn(`Failed to load persisted Telegram dedup state: ${msg}`);
    }
  }

  private persistSentCardKeys(): void {
    if (!this.sentCardsPersistencePath) return;
    try {
      const dir = path.dirname(this.sentCardsPersistencePath);
      fsSync.mkdirSync(dir, { recursive: true });
      const tmpPath = `${this.sentCardsPersistencePath}.tmp-${process.pid}`;
      const entries = Array.from(this.sentCardKeys.entries());
      fsSync.writeFileSync(tmpPath, JSON.stringify(entries), "utf8");
      fsSync.renameSync(tmpPath, this.sentCardsPersistencePath);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.logger.warn(`Failed to persist Telegram dedup state: ${msg}`);
    }
  }

  private rememberSentCardKey(key: string): void {
    if (this.sentCardKeys.has(key)) {
      this.sentCardKeys.delete(key);
    }
    this.sentCardKeys.set(key, Date.now());
    while (this.sentCardKeys.size > this.maxSentCardKeys) {
      const oldestKey = this.sentCardKeys.keys().next().value;
      if (oldestKey === undefined) break;
      this.sentCardKeys.delete(oldestKey);
    }
    this.persistSentCardKeys();
  }

  private async sanitizeAllowedScreenshotPath(rawPath: unknown): Promise<string | undefined> {
    if (typeof rawPath !== "string") return undefined;
    const candidate = rawPath.trim();
    if (!candidate || candidate.includes("\0") || !path.isAbsolute(candidate)) {
      return undefined;
    }
    const resolvedCandidate = path.resolve(candidate);
    const allowedDirs = [
      path.join(os.tmpdir(), "shipqueue-screenshots"),
      ...(this.screenshotOutputDir ? [this.screenshotOutputDir] : [])
    ];
    for (const dir of allowedDirs) {
      try {
        const dirLstat = await fs.lstat(dir).catch(() => null);
        if (!dirLstat || dirLstat.isSymbolicLink() || !dirLstat.isDirectory()) {
          continue;
        }
        const realDir = await fs.realpath(dir);
        let rel: string | null = null;
        for (const base of [realDir, path.resolve(dir)]) {
          const r = path.relative(base, resolvedCandidate);
          if (r && !r.startsWith("..") && !path.isAbsolute(r)) {
            rel = r;
            break;
          }
        }
        if (!rel) continue;

        const segments = rel.split(path.sep).filter(Boolean);
        if (segments.length === 0) continue;

        let cur = realDir;
        let segmentsOk = true;
        for (let i = 0; i < segments.length; i += 1) {
          cur = path.join(cur, segments[i]!);
          const segStat = await fs.lstat(cur).catch(() => null);
          if (!segStat || segStat.isSymbolicLink()) {
            segmentsOk = false;
            break;
          }
          const isLast = i === segments.length - 1;
          if (isLast ? !segStat.isFile() : !segStat.isDirectory()) {
            segmentsOk = false;
            break;
          }
        }
        if (!segmentsOk) continue;

        const realCandidate = await fs.realpath(cur);
        const prefix = realDir.endsWith(path.sep) ? realDir : `${realDir}${path.sep}`;
        if (realCandidate === cur && realCandidate.startsWith(prefix)) {
          return realCandidate;
        }
      } catch {
        continue;
      }
    }
    return undefined;
  }

  private async runWorktreeSetupCmds(
    projectCfg: ProjectConfig,
    worktreePath: string,
    heartbeat: HeartbeatController,
    signal?: AbortSignal
  ): Promise<{ ok: true } | { ok: false; reason: string }> {
    const cmds = projectCfg.worktree_setup_cmds ?? [];
    if (cmds.length === 0) return { ok: true };
    const combinedSignal = linkSignals(signal, heartbeat.signal);
    return this.buildSemaphore.withPermit(async () => {
      for (let idx = 0; idx < cmds.length; idx += 1) {
        const setupCmd = cmds[idx]!;
        const setupRes = await runInSandbox({
          command: "/bin/sh",
          args: ["-c", setupCmd],
          cwd: worktreePath,
          agentHomeBaseDir: this.config.runner.agent_home,
          sandboxUser: this.config.runner.sandbox_user,
          signal: combinedSignal,
          onSpawn: (pgid) => heartbeat.setActivePgid(pgid)
        });
        heartbeat.setActivePgid(null);
        if (setupRes.exitCode !== 0) {
          const output = this.redactor
            .redactString(`${setupRes.stdout}\n${setupRes.stderr}`)
            .trim()
            .slice(0, 800);
          return {
            ok: false as const,
            reason: `WORKTREE_SETUP_FAILED: worktree_setup_cmds[${idx}] exited ${String(setupRes.exitCode)}: ${output}`
          };
        }
      }
      return { ok: true as const };
    }, combinedSignal);
  }

  private async buildMobilePendingCard(item: PendingCardItem): Promise<MobilePendingCard> {
    const reason = item.latest_event?.message ?? `Статус запуска: ${item.run.status}`;
    const ctx: TelegramRunContext = {
      run: item.run,
      package: item.package,
      project: item.project,
      openQuestions: extractStringArray(item.latest_event?.payload_json?.open_questions),
      migrationFiles: extractMigrationFilesFromCheckpoints(
        item.checkpoints,
        item.latest_event?.payload_json
      ),
      protectedPaths: extractProtectedPathsFromReason(item.latest_event?.message)
    };

    if (
      item.run.status === "AWAITING_ACCEPTANCE" &&
      item.run.premerge_verdict_json &&
      (item.run.stage_verified_sha || item.run.head_commit_sha)
    ) {
      const stageCp = item.checkpoints.find((c) => c.step_key === "staging");
      const [desktopPath, mobilePath] = await Promise.all([
        this.sanitizeAllowedScreenshotPath(stageCp?.payload_json?.screenshots_desktop),
        this.sanitizeAllowedScreenshotPath(stageCp?.payload_json?.screenshots_mobile)
      ]);
      const brief = buildAcceptanceBrief(
        {
          projectName: item.project.name,
          packageKey: item.package.key,
          packageTitle: item.package.title,
          summary: item.package.title,
          stageUrl: item.run.stage_url,
          adminPublicUrl: this.config.telegram?.admin_public_url ?? null,
          stageVerifiedSha: item.run.stage_verified_sha ?? item.run.head_commit_sha!,
          premergeVerdict: item.run.premerge_verdict_json,
          destructiveGate: item.package.destructive_gate || item.run.has_contract_migration,
          hasContractMigration: item.run.has_contract_migration,
          migrationFiles: ctx.migrationFiles,
          screenshots: {
            desktopPath,
            mobilePath,
            warnings: []
          }
        },
        this.redactor
      );
      return { ctx, reason, brief };
    }

    return { ctx, reason };
  }

  private createTelegramBridgeApi(): TelegramBridgeApi {
    const projectSlugs = Object.keys(this.config.projects);

    const loadPendingCardsAndGates = async (options?: {
      includeFutureGates?: boolean;
    }): Promise<{
      cards: MobilePendingCard[];
      openGates: MobileOpenGate[];
      futureGatesCount?: number;
    }> => {
      if (!this.apiClient.getPendingCards) {
        return { cards: [], openGates: [], futureGatesCount: 0 };
      }
      const {
        cards: rawCards,
        pending_gates: pendingGates = [],
        future_gates_count: futureGatesCount
      } = await this.apiClient.getPendingCards({
        project_slugs: projectSlugs,
        ...(options?.includeFutureGates ? { include_future_gates: true } : {})
      });
      const cards = await Promise.all(rawCards.map((item) => this.buildMobilePendingCard(item)));
      const seenGateIds = new Set<string>();
      const openGates: MobileOpenGate[] = [];

      for (const item of rawCards) {
        for (const gate of item.external_gates ?? []) {
          if (gate.status !== "pending" || seenGateIds.has(gate.id)) continue;
          if (!options?.includeFutureGates && gate.is_blocking_now === false) continue;
          seenGateIds.add(gate.id);
          openGates.push({
            gateId: gate.id,
            projectName: item.project.name,
            packageKey: item.package.key,
            label: gate.label,
            description: gate.description ?? null,
            defaultDecision: gate.default_decision ?? null,
            options: gate.options ?? [],
            waitingOnKeys: gate.waiting_on_keys ?? [],
            isBlockingNow: gate.is_blocking_now ?? ((gate.waiting_on_keys?.length ?? 0) === 0)
          });
        }
      }
      for (const gateItem of pendingGates) {
        if (gateItem.gate.status !== "pending" || seenGateIds.has(gateItem.gate.id)) continue;
        const waitingOnKeys = gateItem.waiting_on_keys ?? gateItem.gate.waiting_on_keys ?? [];
        const isBlockingNow =
          gateItem.is_blocking_now ??
          gateItem.gate.is_blocking_now ??
          (waitingOnKeys.length === 0);
        if (!options?.includeFutureGates && !isBlockingNow) continue;
        seenGateIds.add(gateItem.gate.id);
        openGates.push({
          gateId: gateItem.gate.id,
          projectName: gateItem.project.name,
          packageKey: gateItem.package.key,
          label: gateItem.gate.label,
          description: gateItem.gate.description ?? null,
          defaultDecision: gateItem.gate.default_decision ?? null,
          options: gateItem.gate.options ?? [],
          waitingOnKeys,
          isBlockingNow
        });
      }

      return { cards, openGates, futureGatesCount };
    };

    return {
      getRunContext: async (runId: string): Promise<TelegramRunContext | null> => {
        if (!this.apiClient.getRunContext) return null;
        try {
          const ctx = await this.apiClient.getRunContext(runId);
          return {
            run: ctx.run,
            package: ctx.package,
            project: ctx.project,
            migrationFiles: extractMigrationFilesFromCheckpoints(ctx.checkpoints)
          };
        } catch (err) {
          if (err instanceof HttpApiError && err.status === 404) return null;
          throw err;
        }
      },

      findAwaitingOwnerInputRun: async (): Promise<TelegramRunContext | null> => {
        if (!this.apiClient.getPendingCards) return null;
        const { cards } = await this.apiClient.getPendingCards({ project_slugs: projectSlugs });
        const found = cards.find((c) => c.run.status === "AWAITING_OWNER_INPUT");
        if (!found) return null;
        return {
          run: found.run,
          package: found.package,
          project: found.project,
          openQuestions: extractStringArray(found.latest_event?.payload_json?.open_questions)
        };
      },

      decideRun: async (input: DecideRunRequest): Promise<DecideRunResult> => {
        const decideFn = this.bridgeApiClient
          ? (payload: Record<string, unknown>) => this.bridgeApiClient!.decideRun(payload)
          : this.apiClient.decideRun
            ? (payload: Record<string, unknown>) => this.apiClient.decideRun!(payload)
            : null;
        if (!decideFn) {
          return {
            ok: false,
            status: 501,
            code: "DECIDE_NOT_SUPPORTED",
            error: "BridgeApiClient/RunnerApiClient.decideRun is not available"
          };
        }
        try {
          const raw = (await decideFn(input as unknown as Record<string, unknown>)) as {
            idempotent: boolean;
            run: PublicRunDto;
            new_run?: PublicRunDto;
            staging_lock_released?: boolean;
          };
          return { ok: true, data: raw };
        } catch (err) {
          if (err instanceof HttpApiError) {
            const body =
              err.body && typeof err.body === "object"
                ? (err.body as Record<string, unknown>)
                : {};
            return {
              ok: false,
              status: err.status,
              code: typeof body.code === "string" ? body.code : `HTTP_${err.status}`,
              error: typeof body.error === "string" ? body.error : err.message,
              confirm_nonce:
                typeof body.confirm_nonce === "string" ? body.confirm_nonce : undefined,
              expires_at: typeof body.expires_at === "string" ? body.expires_at : undefined
            };
          }
          return {
            ok: false,
            status: 500,
            code: "INTERNAL_ERROR",
            error: err instanceof Error ? err.message : String(err)
          };
        }
      },

      satisfyGate: async (input: {
        gate_id: string;
        satisfied_by: string;
        resolution_note?: string | null;
      }): Promise<{ ok: boolean; error?: string }> => {
        const satisfyFn = this.bridgeApiClient
          ? (payload: {
              gate_id: string;
              satisfied_by?: string;
              resolution_note?: string | null;
            }) => this.bridgeApiClient!.satisfyGate(payload)
          : this.apiClient.satisfyGate
            ? (payload: {
                gate_id: string;
                satisfied_by?: string;
                resolution_note?: string | null;
              }) => this.apiClient.satisfyGate!(payload)
            : null;
        if (!satisfyFn) {
          return { ok: false, error: "BridgeApiClient/RunnerApiClient.satisfyGate is not available" };
        }
        try {
          await satisfyFn(input);
          return { ok: true };
        } catch (err) {
          if (err instanceof HttpApiError) {
            const body =
              err.body && typeof err.body === "object"
                ? (err.body as Record<string, unknown>)
                : {};
            return {
              ok: false,
              error: typeof body.error === "string" ? body.error : err.message
            };
          }
          return { ok: false, error: err instanceof Error ? err.message : String(err) };
        }
      },

      listPendingCardsAndGates: loadPendingCardsAndGates,

      getMobileStatusSummary: async (): Promise<MobileStatusSummary> => {
        const [runnerStatus, pending, providersRes] = await Promise.all([
          this.apiClient.getRunnerStatus
            ? this.apiClient.getRunnerStatus().catch(() => null)
            : Promise.resolve(null),
          loadPendingCardsAndGates(),
          this.apiClient.listProviders
            ? this.apiClient.listProviders().catch(() => null)
            : Promise.resolve(null)
        ]);

        const queuePaused = runnerStatus?.queue_paused ?? {
          paused: false,
          paused_by: null,
          paused_at: null,
          reason: null
        };
        const providers =
          providersRes?.providers ?? Array.from(this.quotaManager.getHealthMap().values());

        return {
          queuePaused,
          draining: Boolean(runnerStatus?.draining),
          activeRunsCount: runnerStatus?.active_other_runs_count ?? this.activeRuns.size,
          pendingDecisionRunsCount: pending.cards.filter(
            (c) => c.ctx.run.status !== "WAITING_QUOTA"
          ).length,
          openGatesCount: pending.openGates.length,
          providers
        };
      },

      setQueuePaused: async (input: {
        paused: boolean;
        actor: string;
        reason?: string | null;
      }) => {
        const pauseFn = this.bridgeApiClient
          ? (payload: { paused: boolean; actor?: string; reason?: string | null }) =>
              this.bridgeApiClient!.setQueuePaused(payload)
          : this.apiClient.setQueuePaused
            ? (payload: { paused: boolean; actor?: string; reason?: string | null }) =>
                this.apiClient.setQueuePaused!(payload)
            : null;
        if (!pauseFn) {
          return {
            ok: false as const,
            error: "BridgeApiClient/RunnerApiClient.setQueuePaused is not available"
          };
        }
        try {
          const res = await pauseFn(input);
          return { ok: true as const, queue_paused: res.queue_paused };
        } catch (err) {
          if (err instanceof HttpApiError) {
            const body =
              err.body && typeof err.body === "object"
                ? (err.body as Record<string, unknown>)
                : {};
            return {
              ok: false as const,
              error: typeof body.error === "string" ? body.error : err.message
            };
          }
          return {
            ok: false as const,
            error: err instanceof Error ? err.message : String(err)
          };
        }
      },

      getRevisionDraft: async (runId: string): Promise<RevisionDraftRecord | null> => {
        if (!this.apiClient.getRevisionDraft) return null;
        try {
          const res = await this.apiClient.getRevisionDraft({ run_id: runId });
          if (!res.chat_id && res.items.length === 0) return null;
          return {
            run_id: res.run_id,
            chat_id: res.chat_id ?? "",
            items: normalizeDraftItems(res.items),
            updated_at: res.updated_at ?? new Date().toISOString()
          };
        } catch (err) {
          if (err instanceof HttpApiError && err.status === 404) return null;
          throw err;
        }
      },

      findActiveRevisionDraftByChat: async (chatId: string): Promise<RevisionDraftRecord | null> => {
        if (!this.apiClient.getRevisionDraft) return null;
        try {
          const res = await this.apiClient.getRevisionDraft({ chat_id: chatId });
          if (!res.chat_id) return null;
          return {
            run_id: res.run_id,
            chat_id: res.chat_id,
            items: normalizeDraftItems(res.items),
            updated_at: res.updated_at ?? new Date().toISOString()
          };
        } catch (err) {
          if (err instanceof HttpApiError && err.status === 404) return null;
          throw err;
        }
      },

      saveRevisionDraft: async (input: {
        run_id: string;
        chat_id: string;
        items: RevisionDraftItem[];
        append?: boolean;
      }): Promise<RevisionDraftRecord> => {
        if (!this.apiClient.putRevisionDraft) {
          throw new Error("RunnerApiClient.putRevisionDraft is not available");
        }
        const res = await this.apiClient.putRevisionDraft(input);
        return {
          run_id: res.run_id,
          chat_id: res.chat_id ?? input.chat_id,
          items: normalizeDraftItems(res.items),
          updated_at: res.updated_at ?? new Date().toISOString()
        };
      },

      deleteRevisionDraft: async (runId: string): Promise<void> => {
        if (!this.apiClient.deleteRevisionDraft) return;
        await this.apiClient.deleteRevisionDraft(runId);
      },

      verifyRollbackCompatible: async (runId: string): Promise<boolean> => {
        if (!this.apiClient.getRunContext) return false;
        try {
          const ctx = await this.apiClient.getRunContext(runId);
          const projCfg = this.config.projects[ctx.project.slug];
          if (!projCfg) return false;
          return isRollbackCompatible(
            projCfg.repo_path,
            ctx.run.min_compatible_rollback_sha,
            ctx.run.rollback_target_sha,
            ctx.run.has_contract_migration
          );
        } catch {
          return false;
        }
      }
    };
  }

  async reconcileOnStart(): Promise<ReconcileResponse> {
    const res = await this.apiClient.reconcile({
      git_sha: this.gitSha,
      boot_id: this.bootId
    });
    if (res.recovered_run_ids.length > 0 || res.deploy_unknown_run_ids.length > 0) {
      this.logger.warn(
        `Startup reconcile: recovered=${res.recovered_run_ids.length}, deploy_unknown=${res.deploy_unknown_run_ids.length}`
      );
    }

    const pending = res.pending_self_update;
    if (pending && pending.new_sha !== this.gitSha) {
      const sqProjectCfg = this.config.projects[SELF_IMPROVE_PROJECT_SLUG];
      const postShipCmd = sqProjectCfg?.trusted_scripts?.post_ship_cmd;
      if (sqProjectCfg && postShipCmd) {
        this.logger.info(
          `Resuming pending self-update for run ${pending.run_id} (${pending.prev_sha.slice(0, 10)} -> ${pending.new_sha.slice(0, 10)})`
        );
        const postRes = await this.prodAdapter.runPostShip({
          scriptPath: postShipCmd,
          expectedSha256: sqProjectCfg.trusted_scripts?.post_ship_cmd_sha256,
          worktreePath: sqProjectCfg.repo_path,
          headCommitSha: pending.new_sha,
          runId: pending.run_id,
          projectSlug: SELF_IMPROVE_PROJECT_SLUG,
          rollbackTargetSha: pending.prev_sha,
          extraEnv: {
            SHIPQUEUE_API_URL: this.config.api.base_url,
            PENDING_SELF_UPDATE_SHA: pending.new_sha,
            PENDING_SELF_UPDATE_PREV_SHA: pending.prev_sha,
            PENDING_SELF_UPDATE_DIR: pending.release_dir,
            SHIPQUEUE_PREV_BOOT_ID: pending.prev_boot_id ?? this.bootId,
            ...(this.config.self_improve?.draining_timeout_min !== undefined
              ? {
                  SHIPQUEUE_DRAIN_TIMEOUT_MIN: String(
                    this.config.self_improve.draining_timeout_min
                  )
                }
              : {})
          }
        });
        if (!postRes.ok) {
          this.logger.warn(
            `Pending self-update post_ship_cmd warning: ${this.redactor.redactString(postRes.warning)}`
          );
        }
      }
    }

    return res;
  }

  async reconcile(): Promise<ReconcileResponse> {
    return this.reconcileOnStart();
  }

  private async notifyChatsText(text: string): Promise<void> {
    if (!this.telegramClient) return;
    const chatIds = this.getAllowedChatIds();
    const safeText = this.redactor.redactString(text);
    for (const chatId of chatIds) {
      await this.telegramClient.sendMessage({ chatId, text: safeText });
    }
  }

  private async executeStageForRun(
    params: {
      project: PublicProjectDto;
      pkg: PublicPackageDto;
      run: PublicRunDto;
      premergeVerdict: PremergeVerdict | null;
      checkpoints?: readonly RunCheckpointItem[];
      approvedProtectedCommitSha?: string | null;
      approvedDataMigration?: boolean;
      projectAutoShipPolicy?: ProjectAutoShipPolicy | null;
    },
    signal?: AbortSignal
  ): Promise<StageDeployResult> {
    const projectCfg = this.config.projects[params.project.slug];
    if (!projectCfg) {
      const reason = `PROJECT_NOT_CONFIGURED: ${params.project.slug}`;
      await this.apiClient.transition({
        run_id: params.run.id,
        to_status: "BLOCKED",
        reason
      });
      return { outcome: "blocked", status: "BLOCKED", reason };
    }

    if (!params.premergeVerdict) {
      const reason = "PREMERGE_VERDICT_MISSING: cannot deploy to staging without green premerge";
      await this.apiClient.transition({
        run_id: params.run.id,
        to_status: "BLOCKED",
        reason
      });
      return { outcome: "blocked", status: "BLOCKED", reason };
    }

    const { branchName, worktreePath } = makeRunBranchAndWorktree(
      this.config.runner.worktree_root,
      params.project.slug,
      params.pkg.key,
      params.run.attempt_no,
      params.run.id,
      "stage"
    );

    const heartbeat = new HeartbeatController({
      intervalMs: Math.max(25, Math.round(this.config.runner.heartbeat_interval_sec * 1000)),
      maxConsecutiveFailures: 3,
      sandboxUser: this.config.runner.sandbox_user,
      sendHeartbeat: async (pgid) => {
        await this.apiClient.heartbeat({
          run_id: params.run.id,
          active_pgid: pgid,
          lease_ttl_sec: this.config.runner.lease_ttl_sec
        });
      }
    });

    try {
      heartbeat.start();

      const existingBranchCheck = await runGit(
        projectCfg.repo_path,
        ["show-ref", "--verify", "--quiet", `refs/heads/${branchName}`],
        { allowFailure: true }
      );
      await createCleanWorktree({
        repoPath: projectCfg.repo_path,
        worktreePath,
        baseRef: projectCfg.base_ref,
        branchName,
        hasRemote: projectCfg.has_remote
      });

      const actualHeadSha = await getHeadSha(worktreePath);
      const headCommitSha =
        existingBranchCheck.exitCode === 0
          ? actualHeadSha
          : params.run.head_commit_sha ?? actualHeadSha;

      const stageMigAnalysis = await analyzePendingMigrations({
        worktreePath,
        baseRef: projectCfg.base_ref
      }).catch(() => ({
        files: [] as string[],
        isSafeReviewedDataBackfill: false,
        hasContractMigration: Boolean(params.run.has_contract_migration)
      }));

      const stageRes = await this.stageAdapter.deploy({
        apiClient: this.apiClient,
        project: params.project,
        pkg: params.pkg,
        run: params.run,
        projectConfig: projectCfg,
        worktreePath,
        headCommitSha,
        premergeVerdict: params.premergeVerdict,
        hasContractMigration:
          stageMigAnalysis.hasContractMigration || Boolean(params.run.has_contract_migration),
        migrationFiles: stageMigAnalysis.files,
        checkpoints: params.checkpoints,
        adminPublicUrl: this.config.telegram?.admin_public_url ?? null,
        screenshotCapturer: this.screenshotCapturer,
        screenshotOutputDir: this.screenshotOutputDir,
        buildSemaphore: this.buildSemaphore,
        redactor: this.redactor,
        signal: linkSignals(signal, heartbeat.signal),
        onSpawn: (pgid) => heartbeat.setActivePgid(pgid),
        beforeDeploy: async () => {
          return this.runWorktreeSetupCmds(projectCfg, worktreePath, heartbeat, signal);
        },
        beforeLeaseRelease: () => heartbeat.stopAndWait()
      });

      if (stageRes.outcome === "awaiting_acceptance") {
        const directKey = makeDirectAckKey(
          params.run.id,
          "AWAITING_ACCEPTANCE",
          stageRes.stageVerifiedSha
        );

        let autoShipTriggered = false;
        const decideFn = this.bridgeApiClient
          ? (payload: Record<string, unknown>) => this.bridgeApiClient!.decideRun(payload)
          : this.apiClient.decideRun
            ? (payload: Record<string, unknown>) => this.apiClient.decideRun!(payload)
            : null;

        const isSelfImprove = isSelfImprovePackage(params.project.slug, params.pkg.key);
        if (isSelfImprove && this.config.self_improve?.auto_apply === true && decideFn) {
          const canAutoApplySelfImprove =
            Boolean(headCommitSha) &&
            stageRes.stageVerifiedSha === headCommitSha &&
            isPremergeGreen(params.premergeVerdict) &&
            params.premergeVerdict.floor_guard.exit_code === 0 &&
            !params.pkg.destructive_gate &&
            !stageRes.brief.hasContractMigration &&
            stageRes.brief.migrationFiles.length === 0;

          if (canAutoApplySelfImprove) {
            try {
              await decideFn({
                run_id: params.run.id,
                action: "ship",
                expected_commit_sha: headCommitSha,
                idempotency_key: `self-improve-auto-apply:${params.run.id}:${headCommitSha}`,
                actor: "policy:self_improve.auto_apply",
                source: "runner",
                comment: "self_improve.auto_apply passed (PREMERGE green & stage_verified_sha matched)"
              });
              this.pendingDirectAck.add(directKey);
              this.pendingDirectAck.add(
                makeDirectAckKey(params.run.id, "AWAITING_ACCEPTANCE", headCommitSha)
              );
              autoShipTriggered = true;
              try {
                await this.apiClient.appendEvent({
                  run_id: params.run.id,
                  project_id: params.project.id,
                  event_type: "stage.auto_ship.triggered",
                  level: "info",
                  message: `Автовыкат (self_improve.auto_apply): коммит ${headCommitSha.slice(0, 12)} прошёл PREMERGE и стенд`,
                  payload_json: {
                    head_commit_sha: headCommitSha,
                    policy: "self_improve.auto_apply"
                  }
                });
              } catch (evErr) {
                this.logger.warn(
                  `Best-effort stage.auto_ship.triggered event failed for ${params.run.id}: ${
                    evErr instanceof Error ? evErr.message : String(evErr)
                  }`
                );
              }
            } catch (err) {
              this.logger.warn(
                `self_improve.auto_apply decideRun failed for ${params.run.id}; falling back to manual acceptance: ${
                  err instanceof Error ? err.message : String(err)
                }`
              );
            }
          }
        } else if (!isSelfImprove && decideFn) {
          const effectiveAutoShipPolicy = resolveEffectiveAutoShipPolicy(
            params.projectAutoShipPolicy ?? null,
            projectCfg
          );
          if (effectiveAutoShipPolicy.mode !== "manual") {
            const changedFiles = await getDiffFiles(worktreePath, projectCfg.base_ref).catch(
              () => []
            );
            const touchedProtectedForAutoShip = matchProtectedPaths(
              changedFiles,
              projectCfg.protected_paths
            );
            const effectiveApprovedProtectedSha =
              touchedProtectedForAutoShip.length > 0 &&
              (await areProtectedPathsApproved({
                worktreePath,
                baseRef: projectCfg.base_ref,
                protectedPatterns: projectCfg.protected_paths,
                touchedProtected: touchedProtectedForAutoShip,
                approvedProtectedCommitSha: params.approvedProtectedCommitSha,
                targetHeadSha: headCommitSha
              }))
                ? headCommitSha
                : params.approvedProtectedCommitSha;

            const eligibility = evaluateAutoShipEligibility({
              projectSlug: params.project.slug,
              packageKey: params.pkg.key,
              projectConfig: projectCfg,
              effectivePolicy: effectiveAutoShipPolicy,
              premergeVerdict: params.premergeVerdict,
              headCommitSha,
              stageVerifiedSha: stageRes.stageVerifiedSha,
              approvedProtectedCommitSha: effectiveApprovedProtectedSha,
              approvedDataMigration: Boolean(params.approvedDataMigration),
              isSafeReviewedDataBackfill: Boolean(stageMigAnalysis.isSafeReviewedDataBackfill),
              destructiveGate: params.pkg.destructive_gate,
              hasContractMigration: stageRes.brief.hasContractMigration,
              migrationFiles: stageRes.brief.migrationFiles,
              changedFiles
            });

            if (eligibility.eligible) {
              const policyActor = `policy:${eligibility.policyMode ?? effectiveAutoShipPolicy.mode}`;
              try {
                await decideFn({
                  run_id: params.run.id,
                  action: "ship",
                  expected_commit_sha: headCommitSha,
                  idempotency_key: `auto-ship:${params.run.id}:${headCommitSha}`,
                  actor: policyActor,
                  source: "runner",
                  comment: eligibility.reason
                });
                this.pendingDirectAck.add(directKey);
                this.pendingDirectAck.add(
                  makeDirectAckKey(params.run.id, "AWAITING_ACCEPTANCE", headCommitSha)
                );
                autoShipTriggered = true;
                try {
                  await this.apiClient.appendEvent({
                    run_id: params.run.id,
                    project_id: params.project.id,
                    event_type: "stage.auto_ship.triggered",
                    level: "info",
                    message: `Автовыкат (${eligibility.policyMode ?? effectiveAutoShipPolicy.mode}): ${eligibility.reason}`,
                    payload_json: {
                      head_commit_sha: headCommitSha,
                      policy_mode: eligibility.policyMode ?? effectiveAutoShipPolicy.mode,
                      matched_pattern: eligibility.matchedPattern ?? null,
                      changed_files_count: changedFiles.length
                    }
                  });
                } catch (evErr) {
                  this.logger.warn(
                    `Best-effort stage.auto_ship.triggered event failed for ${params.run.id}: ${
                      evErr instanceof Error ? evErr.message : String(evErr)
                    }`
                  );
                }
              } catch (err) {
                this.logger.warn(
                  `auto_ship decideRun failed for ${params.run.id}; falling back to manual acceptance: ${
                    err instanceof Error ? err.message : String(err)
                  }`
                );
              }
            }
          }
        }

        if (!autoShipTriggered && this.telegramBridge && !this.pendingDirectAck.has(directKey)) {
          const [safeDesktopPath, safeMobilePath] = await Promise.all([
            this.sanitizeAllowedScreenshotPath(stageRes.brief.screenshots.desktopPath),
            this.sanitizeAllowedScreenshotPath(stageRes.brief.screenshots.mobilePath)
          ]);
          const sanitizedBrief = {
            ...stageRes.brief,
            screenshots: {
              ...stageRes.brief.screenshots,
              desktopPath: safeDesktopPath,
              mobilePath: safeMobilePath
            }
          };
          const updatedRun: PublicRunDto = {
            ...params.run,
            status: "AWAITING_ACCEPTANCE",
            head_commit_sha: headCommitSha,
            stage_verified_sha: stageRes.stageVerifiedSha,
            stage_url: stageRes.stageUrl
          };
          for (const chatId of this.getAllowedChatIds()) {
            await this.telegramBridge.sendAcceptanceCard(
              chatId,
              { run: updatedRun, package: params.pkg, project: params.project },
              sanitizedBrief
            );
          }
          this.pendingDirectAck.add(directKey);
          this.pendingDirectAck.add(
            makeDirectAckKey(params.run.id, "AWAITING_ACCEPTANCE", headCommitSha)
          );
        }
      }

      return stageRes;
    } finally {
      await heartbeat.stopAndWait();
      await cleanupWorktree(projectCfg.repo_path, worktreePath).catch(() => undefined);
    }
  }

  private async executeShipForClaim(
    claimed: ClaimedWorkResponse,
    signal?: AbortSignal
  ): Promise<ExecuteShipFlowResult> {
    const projectCfg = this.config.projects[claimed.project.slug];
    if (!projectCfg) {
      const reason = `PROJECT_NOT_CONFIGURED: ${claimed.project.slug}`;
      await this.apiClient.transition({
        run_id: claimed.run.id,
        to_status: "DEPLOY_UNKNOWN",
        reason
      });
      return {
        outcome: "deploy_unknown",
        status: "DEPLOY_UNKNOWN",
        deployStarted: false,
        reason
      };
    }

    const { branchName, worktreePath } = makeRunBranchAndWorktree(
      this.config.runner.worktree_root,
      claimed.project.slug,
      claimed.package.key,
      claimed.run.attempt_no,
      claimed.run.id,
      "ship"
    );

    const heartbeat = new HeartbeatController({
      intervalMs: Math.max(25, Math.round(this.config.runner.heartbeat_interval_sec * 1000)),
      maxConsecutiveFailures: 3,
      sandboxUser: this.config.runner.sandbox_user,
      sendHeartbeat: async (pgid) => {
        await this.apiClient.heartbeat({
          run_id: claimed.run.id,
          active_pgid: pgid,
          lease_ttl_sec: this.config.runner.lease_ttl_sec
        });
      }
    });

    try {
      heartbeat.start();

      await createCleanWorktree({
        repoPath: projectCfg.repo_path,
        worktreePath,
        baseRef: projectCfg.base_ref,
        branchName,
        hasRemote: projectCfg.has_remote
      });

      const setupRes = await this.runWorktreeSetupCmds(projectCfg, worktreePath, heartbeat, signal);
      if (!setupRes.ok) {
        await this.apiClient.appendEvent({
          run_id: claimed.run.id,
          project_id: claimed.project.id,
          event_type: "ship.worktree_setup.failed",
          level: "error",
          message: setupRes.reason
        });

        const retrySetup = await scheduleTransientShipRetry({
          apiClient: this.apiClient,
          project: claimed.project,
          run: claimed.run,
          projectConfig: projectCfg,
          headCommitSha: claimed.run.head_commit_sha,
          reason: `worktree_setup:${setupRes.reason}`,
          checkpoints: claimed.checkpoints,
          redactor: this.redactor,
          beforeLeaseRelease: () => heartbeat.stopAndWait()
        });
        if (retrySetup.scheduled) {
          return {
            outcome: "ship_lock_busy",
            status: "SHIP_LOCK_BUSY",
            reason: retrySetup.safeReason,
            autoRetrying: true
          };
        }

        await heartbeat.stopAndWait();
        await this.apiClient.transition({
          run_id: claimed.run.id,
          to_status: "DEPLOY_UNKNOWN",
          reason: setupRes.reason
        });
        const setupFailedOutcome: ExecuteShipFlowResult = {
          outcome: "deploy_unknown",
          status: "DEPLOY_UNKNOWN",
          deployStarted: false,
          reason: setupRes.reason
        };
        await this.notifyShipOutcome(claimed, setupFailedOutcome);
        return setupFailedOutcome;
      }

      const shipSignal = linkSignals(signal, heartbeat.signal);
      const shipRes = await executeShipFlow({
        apiClient: this.apiClient,
        prodAdapter: this.prodAdapter,
        project: claimed.project,
        pkg: claimed.package,
        run: claimed.run,
        projectConfig: projectCfg,
        worktreePath,
        checkpoints: claimed.checkpoints,
        approvedProtectedCommitSha: claimed.approved_protected_commit_sha,
        approvedDataMigration: Boolean(claimed.approved_data_migration),
        ownerApprovedExpandMigrations: Boolean(claimed.owner_approved_expand_migrations),
        buildSemaphore: this.buildSemaphore,
        agentHomeBaseDir: this.config.runner.agent_home,
        sandboxUser: this.config.runner.sandbox_user,
        redactor: this.redactor,
        drainingTimeoutMin: this.config.self_improve?.draining_timeout_min,
        signal: shipSignal,
        postShipSignal: signal,
        onSpawn: (pgid) => heartbeat.setActivePgid(pgid),
        beforeLeaseRelease: () => heartbeat.stopAndWait(),
        runnerBootId: this.bootId,
        apiBaseUrl: this.config.api.base_url,
        conflictResolver: this.harness.createShipConflictResolver({
          worktreePath,
          signal: shipSignal,
          onSpawn: (pgid) => heartbeat.setActivePgid(pgid),
          onClearSpawn: () => heartbeat.setActivePgid(null)
        })
      });

      await this.notifyShipOutcome(claimed, shipRes);
      return shipRes;
    } finally {
      await heartbeat.stopAndWait();
      await cleanupWorktree(projectCfg.repo_path, worktreePath).catch(() => undefined);
    }
  }

  private async notifyShipOutcome(
    claimed: ClaimedWorkResponse,
    shipRes: ExecuteShipFlowResult
  ): Promise<void> {
    const chatIds = this.getAllowedChatIds();
    if (chatIds.length === 0) return;

    const headSha = claimed.run.head_commit_sha;

    if (shipRes.outcome === "shipped") {
      const dedupKey = makeCardDedupKey(claimed.run.id, "SHIPPED", headSha, "shipped");
      if (this.sentCardKeys.has(dedupKey)) return;
      const humanSummary = claimed.run.premerge_verdict_json?.human_summary?.trim();
      const adminUrl = this.config.telegram?.admin_public_url
        ? `${this.config.telegram.admin_public_url.trim().replace(/\/+$/, "")}/admin`
        : null;
      const lines = [
        `[${claimed.project.name}] Пакет ${claimed.package.key} выкачен в прод - ${claimed.package.title}`
      ];
      if (humanSummary) {
        lines.push("", humanSummary);
      }
      if (headSha) {
        lines.push(`Коммит: ${headSha.slice(0, 12)}`);
      }
      if (shipRes.rollbackTargetSha) {
        lines.push(`Точка отката: ${shipRes.rollbackTargetSha.slice(0, 12)}`);
      }
      if (shipRes.postShipWarning) {
        lines.push(`Предупреждение post_ship: ${shipRes.postShipWarning}`);
      }
      if (adminUrl) {
        lines.push(`Панель: ${adminUrl}`);
      }
      await this.notifyChatsText(lines.join("\n"));
      this.rememberSentCardKey(dedupKey);
      return;
    }

    if (!this.telegramBridge) return;

    if (shipRes.outcome === "awaiting_owner_migration") {
      const directKey = makeDirectAckKey(claimed.run.id, "AWAITING_OWNER_MIGRATION", headSha);
      const ctx: TelegramRunContext = {
        run: {
          ...claimed.run,
          status: "AWAITING_OWNER_MIGRATION",
          has_contract_migration: false
        },
        package: claimed.package,
        project: claimed.project,
        migrationFiles: shipRes.migrationFiles
      };
      for (const chatId of chatIds) {
        await this.telegramBridge.sendOwnerMigrationCard(chatId, ctx);
      }
      this.pendingDirectAck.add(directKey);
      return;
    }

    if (shipRes.outcome === "contract_migration_blocked") {
      const directKey = makeDirectAckKey(claimed.run.id, "BLOCKED", headSha);
      const ctx: TelegramRunContext = {
        run: {
          ...claimed.run,
          status: "BLOCKED",
          has_contract_migration: true
        },
        package: claimed.package,
        project: claimed.project,
        migrationFiles: shipRes.migrationFiles
      };
      for (const chatId of chatIds) {
        await this.telegramBridge.sendOwnerMigrationCard(chatId, ctx, shipRes.reasons);
      }
      this.pendingDirectAck.add(directKey);
      return;
    }

    if (shipRes.outcome === "conflict_blocked") {
      const effectiveHeadSha = shipRes.headCommitSha ?? headSha;
      const directKey = makeDirectAckKey(claimed.run.id, "CONFLICT_BLOCKED", effectiveHeadSha);
      const ctx: TelegramRunContext = {
        run: {
          ...claimed.run,
          status: "CONFLICT_BLOCKED",
          head_commit_sha: effectiveHeadSha
        },
        package: claimed.package,
        project: claimed.project
      };
      for (const chatId of chatIds) {
        await this.telegramBridge.sendAttentionCard(
          chatId,
          ctx,
          shipRes.stderr || "REBASE_CONFLICT_ON_SHIP"
        );
      }
      this.pendingDirectAck.add(directKey);
      this.pendingDirectAck.add(makeDirectAckKey(claimed.run.id, "CONFLICT_BLOCKED", headSha));
      return;
    }

    if (shipRes.outcome === "auto_heal_revision_queued") {
      return;
    }

    if (shipRes.outcome === "ship_lock_busy") {
      if (shipRes.autoRetrying) {
        return;
      }
      const directKey = makeDirectAckKey(claimed.run.id, "SHIP_LOCK_BUSY", headSha);
      const ctx: TelegramRunContext = {
        run: { ...claimed.run, status: "SHIP_LOCK_BUSY" },
        package: claimed.package,
        project: claimed.project
      };
      for (const chatId of chatIds) {
        await this.telegramBridge.sendAttentionCard(chatId, ctx, shipRes.reason);
      }
      this.pendingDirectAck.add(directKey);
      return;
    }

    if (shipRes.outcome === "preflight_blocked") {
      const directKey = makeDirectAckKey(claimed.run.id, "BLOCKED", headSha);
      const ctx: TelegramRunContext = {
        run: { ...claimed.run, status: "BLOCKED" },
        package: claimed.package,
        project: claimed.project
      };
      for (const chatId of chatIds) {
        await this.telegramBridge.sendAttentionCard(chatId, ctx, shipRes.reason);
      }
      this.pendingDirectAck.add(directKey);
      return;
    }

    if (shipRes.outcome === "deploy_unknown") {
      const directKey = makeDirectAckKey(claimed.run.id, "DEPLOY_UNKNOWN", headSha);
      const ctx: TelegramRunContext = {
        run: {
          ...claimed.run,
          status: "DEPLOY_UNKNOWN",
          rollback_target_sha: shipRes.rollbackTargetSha ?? claimed.run.rollback_target_sha,
          min_compatible_rollback_sha:
            shipRes.minCompatibleRollbackSha ?? claimed.run.min_compatible_rollback_sha
        },
        package: claimed.package,
        project: claimed.project
      };
      for (const chatId of chatIds) {
        await this.telegramBridge.sendDeployUnknownCard(chatId, ctx, shipRes.reason);
      }
      this.pendingDirectAck.add(directKey);
    }
  }

  private async dispatchCardItem(item: PendingCardItem): Promise<boolean> {
    if (!this.telegramBridge) return false;
    const chatIds = this.getAllowedChatIds();
    if (chatIds.length === 0) return false;

    if (
      item.run.status === "WAITING_QUOTA" ||
      item.run.status === "PAUSED" ||
      item.package.status === "PAUSED"
    ) {
      return false;
    }

    if (item.run.status === "SHIP_LOCK_BUSY") {
      const retryCp = item.checkpoints.find((c) => c.step_key === SHIP_AUTO_RETRY_STEP_KEY);
      const attempt = Number(retryCp?.payload_json?.attempt ?? 0);
      const maxAttempts = Number(retryCp?.payload_json?.max_attempts ?? 0);
      if (attempt > 0 && maxAttempts > 0 && attempt <= maxAttempts) {
        return false;
      }
    }

    const eventVersion =
      item.latest_event?.id != null
        ? `ev:${item.latest_event.id}`
        : `upd:${item.run.updated_at}`;
    const dedupKey = makeCardDedupKey(
      item.run.id,
      item.run.status,
      item.run.head_commit_sha,
      eventVersion
    );
    if (this.sentCardKeys.has(dedupKey)) {
      return false;
    }

    const directKey = makeDirectAckKey(
      item.run.id,
      item.run.status,
      item.run.head_commit_sha
    );
    if (this.pendingDirectAck.delete(directKey)) {
      this.rememberSentCardKey(dedupKey);
      return false;
    }

    const reason = item.latest_event?.message ?? `Статус запуска: ${item.run.status}`;
    const ctx: TelegramRunContext = {
      run: item.run,
      package: item.package,
      project: item.project,
      openQuestions: extractStringArray(item.latest_event?.payload_json?.open_questions),
      migrationFiles: extractMigrationFilesFromCheckpoints(
        item.checkpoints,
        item.latest_event?.payload_json
      ),
      protectedPaths: extractProtectedPathsFromReason(item.latest_event?.message)
    };

    for (const chatId of chatIds) {
      switch (item.run.status) {
        case "AWAITING_OWNER_INPUT":
          await this.telegramBridge.sendOwnerInputCard(chatId, ctx);
          break;

        case "AWAITING_ACCEPTANCE": {
          if (item.run.premerge_verdict_json && (item.run.stage_verified_sha || item.run.head_commit_sha)) {
            const stageCp = item.checkpoints.find((c) => c.step_key === "staging");
            const [desktopPath, mobilePath] = await Promise.all([
              this.sanitizeAllowedScreenshotPath(stageCp?.payload_json?.screenshots_desktop),
              this.sanitizeAllowedScreenshotPath(stageCp?.payload_json?.screenshots_mobile)
            ]);
            const brief = buildAcceptanceBrief(
              {
                projectName: item.project.name,
                packageKey: item.package.key,
                packageTitle: item.package.title,
                summary: item.package.title,
                stageUrl: item.run.stage_url,
                adminPublicUrl: this.config.telegram?.admin_public_url ?? null,
                stageVerifiedSha: item.run.stage_verified_sha ?? item.run.head_commit_sha!,
                premergeVerdict: item.run.premerge_verdict_json,
                destructiveGate: item.package.destructive_gate || item.run.has_contract_migration,
                hasContractMigration: item.run.has_contract_migration,
                migrationFiles: ctx.migrationFiles,
                screenshots: {
                  desktopPath,
                  mobilePath,
                  warnings: []
                }
              },
              this.redactor
            );
            await this.telegramBridge.sendAcceptanceCard(chatId, ctx, brief);
          } else {
            await this.telegramBridge.sendAttentionCard(chatId, ctx, reason);
          }
          break;
        }

        case "AWAITING_OWNER_MIGRATION":
          await this.telegramBridge.sendOwnerMigrationCard(chatId, ctx);
          break;

        case "NEEDS_RESCOPE":
          await this.telegramBridge.sendNeedsRescopeCard(chatId, ctx, reason);
          break;

        case "DEPLOY_UNKNOWN":
          await this.telegramBridge.sendDeployUnknownCard(chatId, ctx, reason);
          break;

        case "PAUSED_RECOVERY":
        case "PAUSED_BUDGET":
        case "BLOCKED":
        case "CONFLICT_BLOCKED":
        case "SHIP_LOCK_BUSY":
          await this.telegramBridge.sendAttentionCard(chatId, ctx, reason);
          break;

        default:
          break;
      }
    }

    this.rememberSentCardKey(dedupKey);
    return true;
  }

  async dispatchPendingCards(): Promise<number> {
    if (!this.telegramBridge || !this.apiClient.getPendingCards) {
      return 0;
    }
    const chatIds = this.getAllowedChatIds();
    if (chatIds.length === 0) return 0;

    const { cards, pending_gates: pendingGates = [] } = await this.apiClient.getPendingCards({
      project_slugs: Object.keys(this.config.projects)
    });
    await this.notifyWaitingQuotaCards(cards).catch(() => undefined);
    let dispatched = 0;
    for (const item of cards) {
      if (item.run.status === "PAUSED" || item.package.status === "PAUSED") {
        continue;
      }
      const sent = await this.dispatchCardItem(item);
      if (sent) dispatched += 1;

      for (const gate of item.external_gates ?? []) {
        if (gate.status !== "pending" || gate.is_blocking_now === false) continue;
        const gateKey = `gate:${gate.id}:${gate.status}`;
        if (this.sentCardKeys.has(gateKey)) continue;
        for (const chatId of chatIds) {
          await this.telegramBridge.sendExternalGateCard(chatId, {
            gateId: gate.id,
            projectName: item.project.name,
            packageKey: item.package.key,
            label: gate.label,
            description: gate.description ?? null,
            defaultDecision: gate.default_decision ?? null,
            options: gate.options ?? [],
            waitingOnKeys: gate.waiting_on_keys ?? [],
            isBlockingNow: gate.is_blocking_now ?? true
          });
        }
        this.rememberSentCardKey(gateKey);
        dispatched += 1;
      }
    }

    for (const gateItem of pendingGates) {
      const waitingOnKeys = gateItem.waiting_on_keys ?? gateItem.gate.waiting_on_keys ?? [];
      const isBlockingNow =
        gateItem.is_blocking_now ??
        gateItem.gate.is_blocking_now ??
        (waitingOnKeys.length === 0);
      if (gateItem.gate.status !== "pending" || !isBlockingNow) continue;
      const gateKey = `gate:${gateItem.gate.id}:${gateItem.gate.status}`;
      if (this.sentCardKeys.has(gateKey)) continue;
      for (const chatId of chatIds) {
        await this.telegramBridge.sendExternalGateCard(chatId, {
          gateId: gateItem.gate.id,
          projectName: gateItem.project.name,
          packageKey: gateItem.package.key,
          label: gateItem.gate.label,
          description: gateItem.gate.description ?? null,
          defaultDecision: gateItem.gate.default_decision ?? null,
          options: gateItem.gate.options ?? [],
          waitingOnKeys,
          isBlockingNow
        });
      }
      this.rememberSentCardKey(gateKey);
      dispatched += 1;
    }

    return dispatched;
  }

  private async buildClaimPayload(): Promise<ClaimRequest> {
    const sharedMergeFilesByProject: Record<string, string[]> = {};
    const baseRefShaByProject: Record<string, string> = {};
    const defaultAutoShipByProject: Record<string, ProjectAutoShipPolicy> = {};

    for (const [slug, projCfg] of Object.entries(this.config.projects)) {
      if (projCfg.shared_merge_files && projCfg.shared_merge_files.length > 0) {
        sharedMergeFilesByProject[slug] = [...projCfg.shared_merge_files];
      }
      defaultAutoShipByProject[slug] = resolveEffectiveAutoShipPolicy(null, projCfg);
      const sha = await getRefSha(projCfg.repo_path, projCfg.base_ref).catch(() => null);
      if (sha) {
        baseRefShaByProject[slug] = sha;
      }
    }

    const activeRunIds = Array.from(this.activeRuns.keys());

    return {
      project_slugs: Object.keys(this.config.projects),
      lease_ttl_sec: this.config.runner.lease_ttl_sec,
      max_concurrent_runs: this.config.runner.max_concurrent_runs,
      ...(this.config.runner.max_concurrent_runs_per_project !== undefined
        ? { max_concurrent_runs_per_project: this.config.runner.max_concurrent_runs_per_project }
        : {}),
      ...(this.gitSha ? { runner_git_sha: this.gitSha } : {}),
      ...(activeRunIds.length > 0 ? { exclude_run_ids: activeRunIds } : {}),
      ...(Object.keys(defaultAutoShipByProject).length > 0
        ? { default_auto_ship_by_project: defaultAutoShipByProject }
        : {}),
      ...(Object.keys(sharedMergeFilesByProject).length > 0
        ? { shared_merge_files_by_project: sharedMergeFilesByProject }
        : {}),
      ...(Object.keys(baseRefShaByProject).length > 0
        ? { base_ref_sha_by_project: baseRefShaByProject }
        : {})
    };
  }

  private async processClaimedWork(
    claimRes: ClaimedWorkResponse,
    signal?: AbortSignal
  ): Promise<Omit<DaemonTickResult, "cardsDispatched">> {
    const mode = claimRes.mode;
    const runId = claimRes.run.id;
    let finalStatus: PackageRunStatus | undefined;
    let harnessOutcome: HarnessRunOutcome | undefined;
    let stageOutcome: StageDeployResult | undefined;
    let shipOutcome: ExecuteShipFlowResult | undefined;

    if (claimRes.mode === "ship") {
      shipOutcome = await this.executeShipForClaim(claimRes, signal);
      finalStatus = shipOutcome.status;
    } else if (claimRes.mode === "stage") {
      stageOutcome = await this.executeStageForRun(
        {
          project: claimRes.project,
          pkg: claimRes.package,
          run: claimRes.run,
          premergeVerdict: claimRes.run.premerge_verdict_json,
          checkpoints: claimRes.checkpoints,
          approvedProtectedCommitSha: claimRes.approved_protected_commit_sha,
          approvedDataMigration: Boolean(claimRes.approved_data_migration),
          projectAutoShipPolicy: claimRes.project_auto_ship_policy ?? null
        },
        signal
      );
      finalStatus = stageOutcome.status;
    } else {
      harnessOutcome = await this.harness.executeClaimedRun(claimRes);
      finalStatus = harnessOutcome.status;

      if (harnessOutcome.status === "WAITING_QUOTA") {
        await this.checkQuotaAttentionAndNotify().catch(() => undefined);
      }

      if (harnessOutcome.status === "READY_FOR_STAGING") {
        const readyRun: PublicRunDto = {
          ...claimRes.run,
          status: "READY_FOR_STAGING",
          head_commit_sha: harnessOutcome.headCommitSha ?? claimRes.run.head_commit_sha,
          base_trunk_sha: harnessOutcome.baseTrunkSha ?? claimRes.run.base_trunk_sha,
          premerge_verdict_json:
            harnessOutcome.premergeVerdict ?? claimRes.run.premerge_verdict_json
        };
        stageOutcome = await this.executeStageForRun(
          {
            project: claimRes.project,
            pkg: claimRes.package,
            run: readyRun,
            premergeVerdict: readyRun.premerge_verdict_json,
            checkpoints: claimRes.checkpoints,
            approvedProtectedCommitSha: claimRes.approved_protected_commit_sha,
            approvedDataMigration: Boolean(claimRes.approved_data_migration),
            projectAutoShipPolicy: claimRes.project_auto_ship_policy ?? null
          },
          signal
        );
        finalStatus = stageOutcome.status;
      }
    }

    return {
      claimed: true,
      mode,
      runId,
      finalStatus,
      harnessOutcome,
      stageOutcome,
      shipOutcome
    };
  }

  private async resolveFeedbackPortalVersion(): Promise<string> {
    const now = Date.now();
    if (
      this.cachedPortalFeedbackVersion &&
      this.cachedPortalFeedbackVersion.expiresAtMs > now
    ) {
      return this.cachedPortalFeedbackVersion.value;
    }

    const apiBase = this.config.api.base_url.trim().replace(/\/+$/, "");
    if (apiBase) {
      try {
        const res = await this.fetchImpl(`${apiBase}/api/health`, {
          method: "GET",
          headers: { accept: "application/json" },
          signal: AbortSignal.timeout(3_000)
        });
        if (res.ok) {
          const data = (await res.json()) as { git_sha?: unknown };
          const parsed = normalizeFeedbackGitVersion(data?.git_sha);
          if (parsed) {
            this.cachedPortalFeedbackVersion = {
              value: parsed,
              expiresAtMs: now + PORTAL_VERSION_CACHE_TTL_MS
            };
            return parsed;
          }
        }
      } catch {
        // Non-fatal: fall back to runtime gitSha or safe "v1"
      }
    }

    const runtimeFallback = normalizeFeedbackGitVersion(this.gitSha);
    return runtimeFallback ?? "v1";
  }

  private createSubscriberCommandsApi(): SubscriberCommandsApi {
    return {
      linkSubscription: async ({ token, chatId }) => {
        if (!this.apiClient.linkPortalSubscription) {
          return { linked: false, reason: "not_supported" };
        }
        try {
          const res = await this.apiClient.linkPortalSubscription({ token, chat_id: chatId });
          return { linked: Boolean(res.linked) };
        } catch (err) {
          if (err instanceof HttpApiError && (err.status === 404 || err.status === 410)) {
            return { linked: false, reason: "invalid_or_expired" };
          }
          throw err;
        }
      },
      unlinkSubscription: async ({ chatId }) => {
        if (!this.apiClient.unlinkPortalSubscription) {
          return { unlinked: false };
        }
        const res = await this.apiClient.unlinkPortalSubscription({ chat_id: chatId });
        return { unlinked: Boolean(res.unlinked) };
      },
      getFeedbackPortalUrl: async () => {
        if (!this.portalBaseUrl) {
          return null;
        }
        const version = await this.resolveFeedbackPortalVersion();
        return `${this.portalBaseUrl}/p/shipqueue?from=tg-shipqueue-bot&v=${encodeURIComponent(version)}`;
      }
    };
  }

  async dispatchPortalNotifications(): Promise<number> {
    if (
      !this.telegramClient ||
      !this.apiClient.claimPortalNotifications ||
      !this.apiClient.reportPortalNotification
    ) {
      return 0;
    }

    let claimed;
    try {
      claimed = await this.apiClient.claimPortalNotifications({ limit: 20, lease_sec: 60 });
    } catch (err) {
      this.logger.warn(
        `Portal notifications claim failed: ${this.redactor.redactString(
          err instanceof Error ? err.message : String(err)
        )}`
      );
      return 0;
    }

    let sentCount = 0;
    for (const notif of claimed.notifications) {
      try {
        if (notif.target_kind === "owner_telegram") {
          const ownerChats = this.getAllowedChatIds();
          if (ownerChats.length === 0) {
            await this.apiClient.reportPortalNotification(notif.id, {
              outcome: "failed",
              error: "No owner allowed_chat_ids configured"
            });
            continue;
          }
          let delivered = 0;
          let lastErr: unknown = null;
          for (const chatId of ownerChats) {
            try {
              await this.telegramClient.sendMessage({
                chatId,
                text: this.redactor.redactString(notif.message_text)
              });
              delivered += 1;
            } catch (err) {
              lastErr = err;
            }
          }
          if (delivered > 0) {
            await this.apiClient.reportPortalNotification(notif.id, { outcome: "sent" });
            sentCount += 1;
          } else {
            const isPermanent =
              lastErr instanceof TelegramApiError &&
              (lastErr.status === 400 || lastErr.status === 403);
            await this.apiClient.reportPortalNotification(notif.id, {
              outcome: isPermanent ? "failed" : "retry",
              error: lastErr instanceof Error ? lastErr.message : String(lastErr)
            });
          }
        } else {
          await this.telegramClient.sendMessage({
            chatId: notif.target_ref,
            text: this.redactor.redactString(notif.message_text)
          });
          await this.apiClient.reportPortalNotification(notif.id, { outcome: "sent" });
          sentCount += 1;
        }
      } catch (err) {
        const isPermanent =
          err instanceof TelegramApiError && (err.status === 400 || err.status === 403);
        await this.apiClient
          .reportPortalNotification(notif.id, {
            outcome: isPermanent ? "failed" : "retry",
            error: err instanceof Error ? err.message : String(err)
          })
          .catch(() => undefined);
      }
    }

    return sentCount;
  }

  async dispatchAvailableSlots(signal?: AbortSignal): Promise<{
    launchedRunIds: string[];
    cardsDispatched: number;
  }> {
    const launchedRunIds: string[] = [];
    const maxSlots = Math.max(1, this.config.runner.max_concurrent_runs);

    while (!signal?.aborted && this.activeRuns.size < maxSlots) {
      const claimPayload = await this.buildClaimPayload();
      const claimRes = await this.apiClient.claim(claimPayload);
      if (!claimRes.claimed) break;

      const runId = claimRes.run.id;
      const priorRunPromise = this.activeRuns.get(runId);

      const workerPromise: Promise<void> = (
        priorRunPromise ? priorRunPromise.catch(() => undefined) : Promise.resolve()
      )
        .then(() => this.processClaimedWork(claimRes, signal))
        .then((res) => {
          this.logger.info(
            `Processed run ${res.runId} (mode=${res.mode}, status=${res.finalStatus})`
          );
        })
        .catch((err) => {
          if (signal?.aborted) return;
          this.logger.error(
            `Worker run ${runId} error: ${this.redactor.redactString(
              err instanceof Error ? err.message : String(err)
            )}`
          );
        })
        .finally(() => {
          if (this.activeRuns.get(runId) === workerPromise) {
            this.activeRuns.delete(runId);
          }
        });

      this.activeRuns.set(runId, workerPromise);
      launchedRunIds.push(runId);
      if (priorRunPromise) {
        // Avoid spinning another claim against a server that ignored exclude_run_ids in this tick
        break;
      }
    }

    const cardsDispatched = await this.dispatchPendingCards();
    await this.dispatchPortalNotifications();
    return { launchedRunIds, cardsDispatched };
  }

  async tickOnce(signal?: AbortSignal): Promise<DaemonTickResult> {
    if (this.activeRuns.size >= Math.max(1, this.config.runner.max_concurrent_runs)) {
      const cardsDispatched = await this.dispatchPendingCards();
      await this.dispatchPortalNotifications();
      return { claimed: false, cardsDispatched };
    }

    const claimPayload = await this.buildClaimPayload();
    const claimRes = await this.apiClient.claim(claimPayload);

    let outcome: Omit<DaemonTickResult, "cardsDispatched"> = { claimed: false };
    if (claimRes.claimed) {
      const runId = claimRes.run.id;
      const execPromise = this.processClaimedWork(claimRes, signal);
      const tracked = execPromise.then(
        () => undefined,
        () => undefined
      );
      this.activeRuns.set(runId, tracked);
      try {
        outcome = await execPromise;
      } finally {
        this.activeRuns.delete(runId);
      }
    }

    const cardsDispatched = await this.dispatchPendingCards();
    await this.dispatchPortalNotifications();
    return { ...outcome, cardsDispatched };
  }

  async start(externalSignal?: AbortSignal): Promise<void> {
    const controller = new AbortController();
    this.abortController = controller;

    const onExternalAbort = () => controller.abort(externalSignal?.reason);
    if (externalSignal) {
      if (externalSignal.aborted) {
        controller.abort(externalSignal.reason);
      } else {
        externalSignal.addEventListener("abort", onExternalAbort, { once: true });
      }
    }

    const signal = controller.signal;
    let pollingPromise: Promise<void> | null = null;

    try {
      await this.reconcile();

      if (this.telegramClient && this.telegramBridge && !signal.aborted) {
        const ownerCommands = [
          { command: "status", description: "Статус очереди, запусков и квот" },
          { command: "pending", description: "Пакеты, ожидающие решения владельца" },
          { command: "gates", description: "Открытые внешние гейты" },
          { command: "pause", description: "Поставить очередь на глобальную паузу" },
          { command: "resume", description: "Снять очередь с глобальной паузы" },
          { command: "cancel", description: "Сбросить режим ввода или черновик правок" },
          { command: "feedback", description: "Открыть портал идей и багов" },
          { command: "help", description: "Список команд управления" }
        ];
        const subscriberCommands = [
          { command: "feedback", description: "Открыть портал идей и багов" },
          { command: "unsubscribe", description: "Отписаться от уведомлений портала" }
        ];

        for (const ownerChatId of this.getAllowedChatIds()) {
          const parsedChatId = /^-?\d+$/.test(String(ownerChatId))
            ? Number(ownerChatId)
            : ownerChatId;
          await this.telegramClient
            .setMyCommands(ownerCommands, {
              scope: { type: "chat", chat_id: parsedChatId },
              signal
            })
            .catch(() => undefined);
        }

        await this.telegramClient
          .setMyCommands(subscriberCommands, {
            scope: { type: "all_private_chats" },
            signal
          })
          .catch(() => undefined);

        pollingPromise = this.telegramClient.startPolling({
          onUpdate: async (update) => {
            try {
              await this.telegramBridge!.handleUpdate(update);
            } catch (err) {
              this.logger.error(
                `Telegram update error: ${this.redactor.redactString(
                  err instanceof Error ? err.message : String(err)
                )}`
              );
            }
          },
          onError: (err) => {
            this.logger.warn(`Telegram polling error: ${this.redactor.redactString(err.message)}`);
          },
          signal
        });
      }

      while (!signal.aborted) {
        try {
          if (Date.now() - this.lastQuotaProbeAtMs >= this.quotaProbeIntervalMs) {
            this.lastQuotaProbeAtMs = Date.now();
            await this.probeQuotasAndWake(new Date(), { skipPendingCardsFetch: true }).catch(
              (err) => {
                this.logger.warn(
                  `Quota probe error: ${this.redactor.redactString(
                    err instanceof Error ? err.message : String(err)
                  )}`
                );
              }
            );
          } else {
            await this.checkRequestedProbesNow().catch((err) => {
              this.logger.warn(
                `Requested quota probe error: ${this.redactor.redactString(
                  err instanceof Error ? err.message : String(err)
                )}`
              );
            });
          }

          await this.dispatchAvailableSlots(signal);
        } catch (err) {
          if (signal.aborted) break;
          this.logger.error(
            `Daemon tick error: ${this.redactor.redactString(
              err instanceof Error ? err.message : String(err)
            )}`
          );
        }

        if (!signal.aborted) {
          if (this.activeRuns.size > 0) {
            const sleepCtrl = new AbortController();
            const sleepSignal = linkSignals(signal, sleepCtrl.signal);
            try {
              await Promise.race([
                sleepWithAbort(this.pollIntervalMs, sleepSignal),
                ...this.activeRuns.values()
              ]);
            } finally {
              sleepCtrl.abort();
            }
          } else {
            await sleepWithAbort(this.pollIntervalMs, signal);
          }
        }
      }
    } finally {
      controller.abort();
      await this.waitForActiveRuns();
      if (pollingPromise) {
        await pollingPromise.catch(() => undefined);
      }
      if (externalSignal) {
        externalSignal.removeEventListener("abort", onExternalAbort);
      }
      if (this.abortController === controller) {
        this.abortController = null;
      }
    }
  }

  stop(): void {
    this.abortController?.abort();
  }
}
