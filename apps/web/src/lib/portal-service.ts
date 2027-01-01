import crypto from "node:crypto";
import { and, asc, desc, eq, inArray, isNotNull, lt, ne, notInArray, or, sql } from "drizzle-orm";
import {
  canManualPackageTransition,
  computeQueuePositions,
  createPortalItemInputSchema,
  derivePortalBucket,
  detectPersonalData,
  hashTicketJti,
  isTechnicalPackageKey,
  manualPackageStatusSchema,
  maskPersonalData,
  MAX_PORTAL_ATTACHMENT_BYTES,
  MAX_PORTAL_ATTACHMENTS_PER_ITEM,
  parseOpenPhases,
  portalAccessModeSchema,
  portalSettingsPatchSchema,
  projectQueueModeSchema,
  publicCardPatchSchema,
  sanitizeImageBuffer,
  sanitizeSourceScreen,
  sanitizeSourceVersion,
  signPortalBridgeTicket,
  toPortalNotificationSummaryDto,
  toPublicPackageDto,
  toPublicPortalAttachmentDto,
  toPublicPortalItemDto,
  toPublicPortalProjectDto,
  toPublicProjectDto,
  toPublicRoadmapCardDto,
  triageDecisionInputSchema,
  verifyPortalBridgeTicket,
  type PackageRunStatus,
  type PortalAttachmentMime,
  type PortalItemKind,
  type PortalItemSeverity,
  type PortalModerationStatus,
  type PortalNotificationSummaryDto,
  type PublicPackageDto,
  type PublicPortalItemDto,
  type PublicPortalProjectDto,
  type PublicProjectDto,
  type PublicRoadmapCardDto
} from "@shipqueue/contracts";
import {
  completePortalItemsOnPackageShipTx,
  externalGates,
  nextPortalItemNumberTx,
  packageDependencies,
  packages,
  portalAttachments,
  portalConsumedTickets,
  portalItems,
  portalNotifications,
  portalRateBuckets,
  portalSubscriptions,
  portalVotes,
  projectPortalSecrets,
  projects,
  runs,
  unlinkPortalItemsOnPackageCancelTx,
  type ShipQueueDb,
  type ShipQueueTx
} from "@shipqueue/db";
import { z } from "zod";
import { hashAdminPassword, parseCookieHeader, verifyAdminPassword } from "./admin-auth";
import { getWebSecretRedactor, registerWebRedactedSecrets } from "./auth";
import {
  buildPortalSetCookieHeader,
  computePortalIpHash,
  computeTeamCodeFingerprint,
  getPortalCookieSecret,
  getPortalIdentitySecret,
  getPortalTeamCookieName,
  getPortalTeamUidCookieName,
  hashSubscriptionLinkToken,
  PORTAL_TEAM_CODE_COOKIE_TTL_SEC,
  PORTAL_TEAM_COOKIE_TTL_SEC,
  PORTAL_TEAM_UID_COOKIE_TTL_SEC,
  shouldUsePortalSecureCookie,
  signPortalCookiePayload,
  signPortalTeamUidCookie,
  verifyPortalTeamUidCookie,
  type ResolvedPortalViewer
} from "./portal-auth";
import { getPendingSelfUpdateState } from "./self-improve-service";

export const DEFAULT_PORTAL_PROJECT_QUOTA_BYTES = 200 * 1024 * 1024; // 200 MiB
export const DEFAULT_PORTAL_PUBLIC_PENDING_QUOTA_BYTES = 500 * 1024 * 1024; // 500 MiB
export const DEFAULT_PORTAL_GLOBAL_QUOTA_BYTES = 1024 * 1024 * 1024; // 1 GiB

const PORTAL_STORAGE_ADVISORY_LOCK_KEY = 721_904_321;

const RATE_ITEMS_PER_HOUR = 5;
const RATE_ITEMS_PER_DAY = 15;
const RATE_TEAM_IP_ITEMS_PER_HOUR = 100;
const RATE_TEAM_IP_ITEMS_PER_DAY = 300;
const RATE_PUBLIC_PROJECT_ITEMS_PER_HOUR = 60;
const RATE_BYTES_PER_HOUR = 15 * 1024 * 1024;
const RATE_BYTES_PER_DAY = 30 * 1024 * 1024;
const RATE_TEAM_IP_BYTES_PER_HOUR = 300 * 1024 * 1024;
const RATE_TEAM_IP_BYTES_PER_DAY = 600 * 1024 * 1024;
const RATE_TEAM_LOGIN_PER_15M = 10;
const RATE_TEAM_LOGIN_ATTEMPTS_PER_15M = 150;

const SUBSCRIPTION_LINK_TOKEN_TTL_MS = 30 * 60 * 1000;
const ATTACHMENT_RETENTION_SHIPPED_DAYS = 90;
const ATTACHMENT_RETENTION_PRIVATE_BUG_DAYS = 180;

const ACTIVE_RUN_LOCKING_STATUSES: readonly PackageRunStatus[] = [
  "AUDITING",
  "AWAITING_OWNER_INPUT",
  "EXECUTING",
  "VERIFYING",
  "PREMERGE",
  "READY_FOR_STAGING",
  "STAGING",
  "AWAITING_ACCEPTANCE",
  "REVISION_QUEUED",
  "AWAITING_OWNER_MIGRATION",
  "SHIPPING",
  "WAITING_QUOTA",
  "WAITING_SCOPE",
  "DEPLOY_UNKNOWN",
  "SHIP_LOCK_BUSY"
];

function readPositiveIntEnv(name: string, fallback: number): number {
  const raw = process.env[name]?.trim();
  if (!raw || !/^[1-9][0-9]*$/.test(raw)) return fallback;
  const n = Number(raw);
  return Number.isSafeInteger(n) && n > 0 ? n : fallback;
}

export function getPortalStorageQuotas() {
  return {
    projectLimitBytes: readPositiveIntEnv(
      "SHIPQUEUE_PORTAL_QUOTA_PROJECT_BYTES",
      DEFAULT_PORTAL_PROJECT_QUOTA_BYTES
    ),
    publicPendingLimitBytes: readPositiveIntEnv(
      "SHIPQUEUE_PORTAL_QUOTA_PUBLIC_PENDING_QUOTA_BYTES",
      readPositiveIntEnv(
        "SHIPQUEUE_PORTAL_QUOTA_PUBLIC_PENDING_BYTES",
        DEFAULT_PORTAL_PUBLIC_PENDING_QUOTA_BYTES
      )
    ),
    globalLimitBytes: readPositiveIntEnv(
      "SHIPQUEUE_PORTAL_QUOTA_GLOBAL_BYTES",
      DEFAULT_PORTAL_GLOBAL_QUOTA_BYTES
    )
  };
}

export async function getProjectBySlug(
  db: ShipQueueDb,
  slug: string
): Promise<typeof projects.$inferSelect | null> {
  const [row] = await db.select().from(projects).where(eq(projects.slug, slug)).limit(1);
  return row ?? null;
}

async function consumeRateBucket(
  dbOrTx: Pick<ShipQueueDb, "execute">,
  input: {
    bucketKey: string;
    hitsDelta: number;
    bytesDelta: number;
    maxHits: number;
    maxBytes?: number;
    windowSec: number;
    now: Date;
  }
): Promise<{ allowed: boolean; retryAfterSec: number }> {
  const expiresAt = new Date(input.now.getTime() + input.windowSec * 1000);
  const res = await dbOrTx.execute<{ hits: number; bytes_total: string | number; expires_at: Date | string }>(sql`
    INSERT INTO portal_rate_buckets (bucket_key, hits, bytes_total, expires_at)
    VALUES (${input.bucketKey}, ${input.hitsDelta}, ${input.bytesDelta}, ${expiresAt})
    ON CONFLICT (bucket_key)
    DO UPDATE SET
      hits = CASE
        WHEN portal_rate_buckets.expires_at <= ${input.now} THEN ${input.hitsDelta}
        ELSE portal_rate_buckets.hits + ${input.hitsDelta}
      END,
      bytes_total = CASE
        WHEN portal_rate_buckets.expires_at <= ${input.now} THEN ${input.bytesDelta}
        ELSE portal_rate_buckets.bytes_total + ${input.bytesDelta}
      END,
      expires_at = CASE
        WHEN portal_rate_buckets.expires_at <= ${input.now} THEN ${expiresAt}
        ELSE portal_rate_buckets.expires_at
      END
    RETURNING hits, bytes_total, expires_at
  `);

  const row = res.rows[0];
  const hits = Number(row?.hits ?? 0);
  const bytesTotal = Number(row?.bytes_total ?? 0);
  const expMs =
    row?.expires_at instanceof Date
      ? row.expires_at.getTime()
      : Date.parse(String(row?.expires_at ?? expiresAt.toISOString()));
  const retryAfterSec = Math.max(1, Math.ceil((expMs - input.now.getTime()) / 1000));

  if (hits > input.maxHits) {
    return { allowed: false, retryAfterSec };
  }
  if (input.maxBytes !== undefined && bytesTotal > input.maxBytes) {
    return { allowed: false, retryAfterSec };
  }
  return { allowed: true, retryAfterSec: 0 };
}

export async function getPortalStorageStats(db: ShipQueueDb, projectId?: string) {
  const quotas = getPortalStorageQuotas();
  const [globalRes, publicPendingRes, projectRes] = await Promise.all([
    db.execute<{ total: string }>(
      sql`SELECT COALESCE(SUM(size_bytes), 0)::text AS total FROM portal_attachments`
    ),
    db.execute<{ total: string }>(sql`
      SELECT COALESCE(SUM(pa.size_bytes), 0)::text AS total
      FROM portal_attachments pa
      INNER JOIN portal_items pi ON pi.id = pa.item_id
      INNER JOIN projects p ON p.id = pi.project_id
      WHERE p.portal_access_mode = 'public'
        AND pi.moderation_status = 'pending_triage'
    `),
    projectId
      ? db.execute<{ total: string }>(sql`
          SELECT COALESCE(SUM(pa.size_bytes), 0)::text AS total
          FROM portal_attachments pa
          INNER JOIN portal_items pi ON pi.id = pa.item_id
          WHERE pi.project_id = ${projectId}
        `)
      : Promise.resolve({ rows: [{ total: "0" }] })
  ]);

  return {
    global_bytes: Number(globalRes.rows[0]?.total ?? 0),
    global_limit_bytes: quotas.globalLimitBytes,
    public_pending_bytes: Number(publicPendingRes.rows[0]?.total ?? 0),
    public_pending_limit_bytes: quotas.publicPendingLimitBytes,
    project_bytes: projectId ? Number(projectRes.rows[0]?.total ?? 0) : undefined,
    project_limit_bytes: quotas.projectLimitBytes
  };
}

// --- Bridge Ticket Exchange, Team Login & Logout ---

export async function exchangePortalBridgeTicket(
  db: ShipQueueDb,
  request: Request,
  slug: string,
  now: Date = new Date()
): Promise<
  | { ok: true; redirectLocation: string; setCookieHeader: string }
  | { ok: false; status: number; code: string; error: string }
> {
  const project = await getProjectBySlug(db, slug);
  if (!project || project.portalAccessMode === "disabled") {
    return { ok: false, status: 404, code: "PORTAL_NOT_FOUND", error: "Portal not found" };
  }

  const url = new URL(request.url);
  const ticket = url.searchParams.get("sq_ticket")?.trim() ?? "";
  if (!ticket) {
    return { ok: false, status: 400, code: "TICKET_REQUIRED", error: "Missing sq_ticket parameter" };
  }

  const [secretRow] = await db
    .select({ bridgeSecret: projectPortalSecrets.bridgeSecret })
    .from(projectPortalSecrets)
    .where(eq(projectPortalSecrets.projectId, project.id))
    .limit(1);

  if (!secretRow?.bridgeSecret) {
    return {
      ok: false,
      status: 401,
      code: "BRIDGE_NOT_CONFIGURED",
      error: "Bridge secret is not configured for this project"
    };
  }
  registerWebRedactedSecrets([secretRow.bridgeSecret]);

  const nowSec = Math.floor(now.getTime() / 1000);
  const verified = verifyPortalBridgeTicket(ticket, secretRow.bridgeSecret, {
    expectedSlug: project.slug,
    nowSeconds: nowSec
  });
  if (!verified.ok) {
    return { ok: false, status: 401, code: verified.code, error: verified.error };
  }

  const jtiHash = hashTicketJti(verified.payload.jti);
  const ticketExpiresAt = new Date(verified.payload.exp * 1000);
  const consumed = await db
    .insert(portalConsumedTickets)
    .values({ jtiHash, expiresAt: ticketExpiresAt })
    .onConflictDoNothing({ target: portalConsumedTickets.jtiHash })
    .returning({ jtiHash: portalConsumedTickets.jtiHash });

  if (consumed.length === 0) {
    return {
      ok: false,
      status: 401,
      code: "TICKET_REPLAYED",
      error: "Bridge ticket has already been used"
    };
  }

  const cookieSecret = await getPortalCookieSecret(db);
  const cookieToken = signPortalCookiePayload(
    {
      slug: project.slug,
      actor_uid: verified.payload.actor_uid,
      role_label: verified.payload.role_label || null,
      mode: "team_bridge",
      exp: nowSec + PORTAL_TEAM_COOKIE_TTL_SEC
    },
    cookieSecret
  );
  const setCookieHeader = buildPortalSetCookieHeader(
    getPortalTeamCookieName(project.slug),
    cookieToken,
    PORTAL_TEAM_COOKIE_TTL_SEC,
    shouldUsePortalSecureCookie(request)
  );

  // Build clean redirect path without sq_ticket
  const safeFrom = sanitizeSourceScreen(url.searchParams.get("from"));
  const safeVersion = sanitizeSourceVersion(url.searchParams.get("v"));
  const rawType = url.searchParams.get("type");
  const safeType = rawType === "bug" || rawType === "idea" ? rawType : null;

  const nextParams = new URLSearchParams();
  if (safeType) nextParams.set("type", safeType);
  if (safeFrom) nextParams.set("from", safeFrom);
  if (safeVersion) nextParams.set("v", safeVersion);
  const queryStr = nextParams.toString();
  const redirectLocation = `/p/${encodeURIComponent(project.slug)}${queryStr ? `?${queryStr}` : ""}`;

  return { ok: true, redirectLocation, setCookieHeader };
}

const teamLoginInProcessMutexes = new Map<string, Promise<void>>();

export function getTeamLoginInProcessMutexCount(): number {
  return teamLoginInProcessMutexes.size;
}

async function withTeamLoginInProcessMutex<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const prev = teamLoginInProcessMutexes.get(key) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = prev.then(
    () => current,
    () => current
  );
  teamLoginInProcessMutexes.set(key, tail);

  await prev.catch(() => undefined);
  try {
    return await fn();
  } finally {
    release();
    if (teamLoginInProcessMutexes.get(key) === tail) {
      teamLoginInProcessMutexes.delete(key);
    }
  }
}

export async function loginPortalWithTeamCode(
  db: ShipQueueDb,
  request: Request,
  slug: string,
  teamCode: string,
  now: Date = new Date()
): Promise<
  | { ok: true; setCookieHeader: string; setCookieHeaders: [string, string] }
  | { ok: false; status: number; code: string; error: string; retryAfterSec?: number }
> {
  const project = await getProjectBySlug(db, slug);
  if (!project || project.portalAccessMode !== "team_bridge") {
    return { ok: false, status: 404, code: "PORTAL_NOT_FOUND", error: "Team portal not found" };
  }

  const identitySecret = await getPortalIdentitySecret(db);
  const ipHash = computePortalIpHash(identitySecret, request);
  const bucket15m = Math.floor(now.getTime() / (15 * 60 * 1000));
  const totalBucketKey = `rate:teamlogin_total:15m:${project.id}:${ipHash}:${bucket15m}`;
  const failBucketKey = `rate:teamlogin_fail:15m:${project.id}:${ipHash}:${bucket15m}`;

  const totalRate = await consumeRateBucket(db, {
    bucketKey: totalBucketKey,
    hitsDelta: 1,
    bytesDelta: 0,
    maxHits: RATE_TEAM_LOGIN_ATTEMPTS_PER_15M,
    windowSec: 15 * 60,
    now
  });

  if (!totalRate.allowed) {
    return {
      ok: false,
      status: 429,
      code: "RATE_LIMITED",
      error: "Too many login attempts; try again later",
      retryAfterSec: totalRate.retryAfterSec
    };
  }

  const lockScopeKey = `${project.id}:${ipHash}`;
  const authOutcome = await withTeamLoginInProcessMutex(lockScopeKey, () =>
    db.transaction(async (tx) => {
      await tx.execute(
        sql`SELECT pg_advisory_xact_lock(hashtext('shipqueue:teamlogin'), hashtext(${lockScopeKey}))`
      );

      const [failBucketRow] = await tx
        .select({ hits: portalRateBuckets.hits, expiresAt: portalRateBuckets.expiresAt })
        .from(portalRateBuckets)
        .where(eq(portalRateBuckets.bucketKey, failBucketKey))
        .limit(1);

      if (
        failBucketRow &&
        failBucketRow.expiresAt.getTime() > now.getTime() &&
        failBucketRow.hits >= RATE_TEAM_LOGIN_PER_15M
      ) {
        const retryAfterSec = Math.max(
          1,
          Math.ceil((failBucketRow.expiresAt.getTime() - now.getTime()) / 1000)
        );
        return {
          ok: false as const,
          status: 429,
          code: "RATE_LIMITED",
          error: "Too many login attempts; try again later",
          retryAfterSec
        };
      }

      const [freshProj] = await tx
        .select({ portalTeamCodeHash: projects.portalTeamCodeHash })
        .from(projects)
        .where(eq(projects.id, project.id))
        .limit(1);
      const activeTeamCodeHash = freshProj?.portalTeamCodeHash ?? null;

      if (!activeTeamCodeHash || !verifyAdminPassword(teamCode, activeTeamCodeHash)) {
        const failRate = await consumeRateBucket(tx, {
          bucketKey: failBucketKey,
          hitsDelta: 1,
          bytesDelta: 0,
          maxHits: RATE_TEAM_LOGIN_PER_15M,
          windowSec: 15 * 60,
          now
        });
        if (!failRate.allowed) {
          return {
            ok: false as const,
            status: 429,
            code: "RATE_LIMITED",
            error: "Too many login attempts; try again later",
            retryAfterSec: failRate.retryAfterSec
          };
        }
        return {
          ok: false as const,
          status: 401,
          code: "INVALID_TEAM_CODE",
          error: "Invalid team access code"
        };
      }

      return {
        ok: true as const,
        portalTeamCodeHash: activeTeamCodeHash
      };
    })
  );

  if (!authOutcome.ok) {
    return authOutcome;
  }

  const cookieSecret = await getPortalCookieSecret(db);
  const nowSec = Math.floor(now.getTime() / 1000);
  const cookies = parseCookieHeader(request.headers.get("cookie"));
  const existingUidToken = cookies.get(getPortalTeamUidCookieName(project.slug));
  const verifiedExistingUid = verifyPortalTeamUidCookie(
    existingUidToken,
    cookieSecret,
    project.slug,
    nowSec
  );
  const actorUid = verifiedExistingUid
    ? verifiedExistingUid.actor_uid
    : `team_${crypto.randomBytes(16).toString("hex")}`;

  const codeFp = computeTeamCodeFingerprint(authOutcome.portalTeamCodeHash);
  const cookieToken = signPortalCookiePayload(
    {
      slug: project.slug,
      actor_uid: actorUid,
      role_label: "Team",
      mode: "team_code",
      code_fp: codeFp,
      exp: nowSec + PORTAL_TEAM_CODE_COOKIE_TTL_SEC
    },
    cookieSecret
  );
  const uidCookieToken = signPortalTeamUidCookie(
    {
      slug: project.slug,
      actor_uid: actorUid,
      exp: nowSec + PORTAL_TEAM_UID_COOKIE_TTL_SEC
    },
    cookieSecret
  );
  const secure = shouldUsePortalSecureCookie(request);
  const sessionCookieHeader = buildPortalSetCookieHeader(
    getPortalTeamCookieName(project.slug),
    cookieToken,
    PORTAL_TEAM_CODE_COOKIE_TTL_SEC,
    secure
  );
  const uidCookieHeader = buildPortalSetCookieHeader(
    getPortalTeamUidCookieName(project.slug),
    uidCookieToken,
    PORTAL_TEAM_UID_COOKIE_TTL_SEC,
    secure
  );

  return {
    ok: true,
    setCookieHeader: sessionCookieHeader,
    setCookieHeaders: [sessionCookieHeader, uidCookieHeader]
  };
}

// --- Public Roadmap & Portal Items ---

async function resolvePendingSelfUpdatePackageId(
  dbOrTx: Pick<ShipQueueDb, "select" | "insert" | "update" | "delete" | "execute">
): Promise<string | null> {
  const pending = await getPendingSelfUpdateState(dbOrTx);
  if (!pending) return null;
  const [runRow] = await dbOrTx
    .select({ packageId: runs.packageId })
    .from(runs)
    .where(eq(runs.id, pending.run_id))
    .limit(1);
  return runRow?.packageId ?? null;
}

function isConfirmedShippedPackage(
  pkg: { id: string; status: PackageRunStatus; shippedAt: Date | null },
  pendingSelfUpdatePkgId: string | null
): boolean {
  if (pkg.status !== "SHIPPED") return false;
  if (pkg.shippedAt !== null) return true;
  return pkg.id !== pendingSelfUpdatePkgId;
}

export async function getPortalRoadmap(
  db: ShipQueueDb,
  project: typeof projects.$inferSelect
): Promise<{
  project: PublicPortalProjectDto;
  buckets: {
    now: PublicRoadmapCardDto[];
    next: PublicRoadmapCardDto[];
    done: PublicRoadmapCardDto[];
    paused: PublicRoadmapCardDto[];
  };
  total_cards: number;
}> {
  const [pkgRows, pendingSelfUpdatePkgId] = await Promise.all([
    db
      .select()
      .from(packages)
      .where(eq(packages.projectId, project.id)),
    resolvePendingSelfUpdatePackageId(db)
  ]);

  const pkgById = new Map(pkgRows.map((p) => [p.id, p]));
  const visiblePkgs = pkgRows.filter(
    (pkg) =>
      !isTechnicalPackageKey(pkg.key) &&
      pkg.publishedPublicTitle !== null &&
      pkg.publishedPublicTitle.trim().length > 0 &&
      pkg.publishedAt !== null &&
      derivePortalBucket(pkg.status, {
        isPendingSelfUpdate: pkg.id === pendingSelfUpdatePkgId
      }) !== "hidden"
  );

  const visiblePkgIds = visiblePkgs.map((p) => p.id);
  const [depRows, pendingGateRows, linkedItemsRows] =
    visiblePkgIds.length > 0
      ? await Promise.all([
          db
            .select({
              packageId: packageDependencies.packageId,
              dependsOnId: packageDependencies.dependsOnPackageId
            })
            .from(packageDependencies)
            .where(inArray(packageDependencies.packageId, visiblePkgIds)),
          db
            .select({ packageId: externalGates.packageId })
            .from(externalGates)
            .where(
              and(
                inArray(externalGates.packageId, visiblePkgIds),
                eq(externalGates.status, "pending")
              )
            ),
          db
            .select({
              linkedPackageId: portalItems.linkedPackageId
            })
            .from(portalItems)
            .where(
              and(
                eq(portalItems.projectId, project.id),
                inArray(portalItems.linkedPackageId, visiblePkgIds),
                ne(portalItems.moderationStatus, "declined")
              )
            )
        ])
      : [[], [], []];

  const waitingDepPkgIds = new Set<string>();
  for (const dep of depRows) {
    const depPkg = pkgById.get(dep.dependsOnId);
    if (!depPkg || !isConfirmedShippedPackage(depPkg, pendingSelfUpdatePkgId)) {
      waitingDepPkgIds.add(dep.packageId);
    }
  }
  for (const g of pendingGateRows) {
    waitingDepPkgIds.add(g.packageId);
  }

  const linkedCounts = new Map<string, number>();
  for (const row of linkedItemsRows) {
    if (!row.linkedPackageId) continue;
    linkedCounts.set(row.linkedPackageId, (linkedCounts.get(row.linkedPackageId) ?? 0) + 1);
  }

  // Compute canonical queue positions for QUEUED ('next') packages
  const nextRaw = visiblePkgs.filter(
    (p) =>
      derivePortalBucket(p.status, { isPendingSelfUpdate: p.id === pendingSelfUpdatePkgId }) ===
      "next"
  );
  const positionedNext = computeQueuePositions(
    nextRaw.map((p) => ({
      id: p.id,
      key: p.key,
      priority_score: p.priorityScore,
      created_at: p.createdAt,
      pkg: p
    }))
  );
  const queuePosById = new Map(positionedNext.map((p) => [p.id, p.queue_position]));

  const buckets: {
    now: PublicRoadmapCardDto[];
    next: PublicRoadmapCardDto[];
    done: PublicRoadmapCardDto[];
    paused: PublicRoadmapCardDto[];
  } = { now: [], next: [], done: [], paused: [] };

  for (const pkg of visiblePkgs) {
    const isPendingSelf = pkg.id === pendingSelfUpdatePkgId;
    const bucket = derivePortalBucket(pkg.status, { isPendingSelfUpdate: isPendingSelf });
    if (bucket === "hidden") continue;

    // Historical SHIPPED packages with shipped_at IS NULL (when not pending_self_update) fall back to updated_at
    const effectiveShippedAt =
      bucket === "done" ? (pkg.shippedAt ?? pkg.updatedAt) : null;

    const card = toPublicRoadmapCardDto({
      id: pkg.id,
      title: pkg.publishedPublicTitle!,
      summary: pkg.publishedPublicSummary ?? null,
      bucket,
      queue_position: bucket === "next" ? (queuePosById.get(pkg.id) ?? null) : null,
      waiting_on_dependency: waitingDepPkgIds.has(pkg.id),
      shipped_at: effectiveShippedAt,
      published_at: pkg.publishedAt,
      linked_items_count: linkedCounts.get(pkg.id) ?? 0
    });
    buckets[bucket].push(card);
  }

  buckets.next.sort((a, b) => (a.queue_position ?? 999999) - (b.queue_position ?? 999999));
  buckets.done.sort((a, b) => Date.parse(b.shipped_at ?? "0") - Date.parse(a.shipped_at ?? "0"));

  return {
    project: toPublicPortalProjectDto(project as unknown as Record<string, unknown>),
    buckets,
    total_cards:
      buckets.now.length + buckets.next.length + buckets.done.length + buckets.paused.length
  };
}

export async function listPortalItems(
  db: ShipQueueDb,
  project: typeof projects.$inferSelect,
  viewer: ResolvedPortalViewer | null,
  options: { tab: "ideas" | "mine"; sort: "votes" | "newest"; limit?: number }
): Promise<{ items: PublicPortalItemDto[] }> {
  const limit = Math.min(Math.max(options.limit ?? 50, 1), 100);

  let rows: Array<typeof portalItems.$inferSelect>;
  if (options.tab === "mine") {
    if (!viewer) {
      return { items: [] };
    }
    rows = await db
      .select()
      .from(portalItems)
      .where(
        and(
          eq(portalItems.projectId, project.id),
          eq(portalItems.authorVoterHash, viewer.voterHash)
        )
      )
      .orderBy(desc(portalItems.createdAt), desc(portalItems.id))
      .limit(limit);
  } else {
    rows = await db
      .select()
      .from(portalItems)
      .where(
        and(
          eq(portalItems.projectId, project.id),
          eq(portalItems.kind, "idea"),
          eq(portalItems.visibility, "public"),
          inArray(portalItems.moderationStatus, [
            "approved_public",
            "linked_to_queue",
            "shipped",
            "declined"
          ])
        )
      )
      .orderBy(
        options.sort === "newest"
          ? desc(portalItems.createdAt)
          : desc(portalItems.votesCount),
        desc(portalItems.id)
      )
      .limit(limit);
  }

  const itemIds = rows.map((r) => r.id);
  const [votedRows, attRows] =
    itemIds.length > 0
      ? await Promise.all([
          viewer
            ? db
                .select({ itemId: portalVotes.itemId })
                .from(portalVotes)
                .where(
                  and(
                    inArray(portalVotes.itemId, itemIds),
                    eq(portalVotes.voterHash, viewer.voterHash)
                  )
                )
            : Promise.resolve([]),
          db
            .select({
              id: portalAttachments.id,
              itemId: portalAttachments.itemId,
              mimeType: portalAttachments.mimeType,
              sizeBytes: portalAttachments.sizeBytes,
              createdAt: portalAttachments.createdAt
            })
            .from(portalAttachments)
            .where(inArray(portalAttachments.itemId, itemIds))
            .orderBy(asc(portalAttachments.createdAt))
        ])
      : [[], []];

  const votedSet = new Set(votedRows.map((v) => v.itemId));
  const attByItem = new Map<string, ReturnType<typeof toPublicPortalAttachmentDto>[]>();
  for (const att of attRows) {
    const list = attByItem.get(att.itemId) ?? [];
    list.push(toPublicPortalAttachmentDto(att as unknown as Record<string, unknown>));
    attByItem.set(att.itemId, list);
  }

  return {
    items: rows.map((row) => {
      const isAuthor = Boolean(viewer && row.authorVoterHash === viewer.voterHash);
      const canSeeAttachments = Boolean(isAuthor || viewer?.isAdmin);
      return toPublicPortalItemDto({
        ...(row as unknown as Record<string, unknown>),
        viewer_has_voted: votedSet.has(row.id),
        viewer_is_author: isAuthor,
        attachments: canSeeAttachments ? (attByItem.get(row.id) ?? []) : []
      });
    })
  };
}

export interface RawPortalUploadFile {
  bytes: Uint8Array;
  name?: string;
}

export async function createPortalItem(
  db: ShipQueueDb,
  request: Request,
  project: typeof projects.$inferSelect,
  viewer: ResolvedPortalViewer,
  rawInput: unknown,
  rawFiles: readonly RawPortalUploadFile[],
  now: Date = new Date()
): Promise<
  | {
      ok: true;
      item: PublicPortalItemDto;
      attachments_dropped_quota: boolean;
    }
  | {
      ok: false;
      status: number;
      code: string;
      error: string;
      details?: Record<string, unknown>;
      retryAfterSec?: number;
    }
> {
  const parsed = createPortalItemInputSchema.safeParse(rawInput);
  if (!parsed.success) {
    return {
      ok: false,
      status: 400,
      code: "VALIDATION_ERROR",
      error: "Portal item validation failed",
      details: { issues: parsed.error.issues }
    };
  }

  if (rawFiles.length > MAX_PORTAL_ATTACHMENTS_PER_ITEM) {
    return {
      ok: false,
      status: 400,
      code: "TOO_MANY_ATTACHMENTS",
      error: `At most ${MAX_PORTAL_ATTACHMENTS_PER_ITEM} screenshots are allowed`
    };
  }

  // PII Guard check BEFORE sanitizing or touching storage
  const titlePii = detectPersonalData(parsed.data.title);
  const bodyPii = detectPersonalData(parsed.data.body);
  if (titlePii.hasPii || bodyPii.hasPii) {
    const kinds = Array.from(new Set([...titlePii.kinds, ...bodyPii.kinds]));
    return {
      ok: false,
      status: 400,
      code: "PII_DETECTED",
      error: "Personal data detected in submission. Please remove or mask it before submitting.",
      details: {
        kinds,
        masked_title: maskPersonalData(parsed.data.title).masked,
        masked_body: maskPersonalData(parsed.data.body).masked
      }
    };
  }

  // Sanitize all images in memory via allowlist structural sanitizer
  const sanitizedFiles: Array<{
    mimeType: PortalAttachmentMime;
    bytes: Buffer;
    sizeBytes: number;
    sha256: string;
  }> = [];
  let incomingTotalBytes = 0;

  for (const file of rawFiles) {
    const res = sanitizeImageBuffer(file.bytes, { maxBytes: MAX_PORTAL_ATTACHMENT_BYTES });
    if (!res.ok) {
      const status =
        res.code === "UNSUPPORTED_IMAGE_FORMAT"
          ? 415
          : res.code === "IMAGE_TOO_LARGE"
            ? 413
            : 400;
      return {
        ok: false,
        status,
        code: res.code,
        error: res.error
      };
    }
    sanitizedFiles.push({
      mimeType: res.mimeType,
      bytes: Buffer.from(res.bytes),
      sizeBytes: res.sizeBytes,
      sha256: res.sha256
    });
    incomingTotalBytes += res.sizeBytes;
  }

  // Persistent rate limits in portal_rate_buckets
  const identitySecret = await getPortalIdentitySecret(db);
  const ipHash = computePortalIpHash(identitySecret, request);
  const hourBucket = Math.floor(now.getTime() / (3600 * 1000));
  const dayBucket = Math.floor(now.getTime() / (24 * 3600 * 1000));

  const useTeamOfficeIpCeiling =
    project.portalAccessMode === "team_bridge" &&
    (viewer.mode === "team_bridge" || viewer.mode === "team_code" || viewer.isAdmin);

  const rateChecks: Array<{
    bucketKey: string;
    hitsDelta: number;
    bytesDelta: number;
    maxHits: number;
    maxBytes?: number;
    windowSec: number;
  }> = [
    {
      bucketKey: `rate:items:1h:ip:${ipHash}:${hourBucket}`,
      hitsDelta: 1,
      bytesDelta: incomingTotalBytes,
      maxHits: useTeamOfficeIpCeiling ? RATE_TEAM_IP_ITEMS_PER_HOUR : RATE_ITEMS_PER_HOUR,
      maxBytes: useTeamOfficeIpCeiling ? RATE_TEAM_IP_BYTES_PER_HOUR : RATE_BYTES_PER_HOUR,
      windowSec: 3600
    },
    {
      bucketKey: `rate:items:24h:ip:${ipHash}:${dayBucket}`,
      hitsDelta: 1,
      bytesDelta: incomingTotalBytes,
      maxHits: useTeamOfficeIpCeiling ? RATE_TEAM_IP_ITEMS_PER_DAY : RATE_ITEMS_PER_DAY,
      maxBytes: useTeamOfficeIpCeiling ? RATE_TEAM_IP_BYTES_PER_DAY : RATE_BYTES_PER_DAY,
      windowSec: 24 * 3600
    },
    {
      bucketKey: `rate:items:1h:voter:${viewer.voterHash}:${hourBucket}`,
      hitsDelta: 1,
      bytesDelta: incomingTotalBytes,
      maxHits: RATE_ITEMS_PER_HOUR,
      maxBytes: RATE_BYTES_PER_HOUR,
      windowSec: 3600
    },
    {
      bucketKey: `rate:items:24h:voter:${viewer.voterHash}:${dayBucket}`,
      hitsDelta: 1,
      bytesDelta: incomingTotalBytes,
      maxHits: RATE_ITEMS_PER_DAY,
      maxBytes: RATE_BYTES_PER_DAY,
      windowSec: 24 * 3600
    }
  ];

  if (project.portalAccessMode === "public") {
    rateChecks.push({
      bucketKey: `rate:items:1h:proj:${project.id}:${hourBucket}`,
      hitsDelta: 1,
      bytesDelta: 0,
      maxHits: RATE_PUBLIC_PROJECT_ITEMS_PER_HOUR,
      windowSec: 3600
    });
  }

  for (const check of rateChecks) {
    const r = await consumeRateBucket(db, { ...check, now });
    if (!r.allowed) {
      return {
        ok: false,
        status: 429,
        code: "RATE_LIMITED",
        error: "Rate limit exceeded; please try again later",
        retryAfterSec: r.retryAfterSec
      };
    }
  }

  const safeScreen = sanitizeSourceScreen(parsed.data.source_screen);
  const safeVersion = sanitizeSourceVersion(parsed.data.source_version);
  const effectiveSeverity: PortalItemSeverity | null =
    parsed.data.kind === "bug" ? (parsed.data.severity ?? "normal") : null;

  const quotas = getPortalStorageQuotas();

  return db.transaction(async (tx) => {
    let filesToStore = sanitizedFiles;
    let attachmentsDroppedQuota = false;

    if (sanitizedFiles.length > 0) {
      // Atomic 1 GB / 200 MB / 500 MB attachment budget check under pg_advisory_xact_lock
      await tx.execute(sql`SELECT pg_advisory_xact_lock(${PORTAL_STORAGE_ADVISORY_LOCK_KEY})`);

      const globalRes = await tx.execute<{ total: string }>(
        sql`SELECT COALESCE(SUM(size_bytes), 0)::text AS total FROM portal_attachments`
      );
      const projectRes = await tx.execute<{ total: string }>(sql`
        SELECT COALESCE(SUM(pa.size_bytes), 0)::text AS total
        FROM portal_attachments pa
        INNER JOIN portal_items pi ON pi.id = pa.item_id
        WHERE pi.project_id = ${project.id}
      `);
      const publicPendingRes =
        project.portalAccessMode === "public"
          ? await tx.execute<{ total: string }>(sql`
              SELECT COALESCE(SUM(pa.size_bytes), 0)::text AS total
              FROM portal_attachments pa
              INNER JOIN portal_items pi ON pi.id = pa.item_id
              INNER JOIN projects p ON p.id = pi.project_id
              WHERE p.portal_access_mode = 'public'
                AND pi.moderation_status = 'pending_triage'
            `)
          : { rows: [{ total: "0" }] };

      const globalBytes = Number(globalRes.rows[0]?.total ?? 0);
      const projectBytes = Number(projectRes.rows[0]?.total ?? 0);
      const publicPendingBytes = Number(publicPendingRes.rows[0]?.total ?? 0);

      const quotaExceeded =
        globalBytes + incomingTotalBytes > quotas.globalLimitBytes ||
        projectBytes + incomingTotalBytes > quotas.projectLimitBytes ||
        (project.portalAccessMode === "public" &&
          publicPendingBytes + incomingTotalBytes > quotas.publicPendingLimitBytes);

      if (quotaExceeded) {
        if (project.portalAccessMode === "team_bridge") {
          // Never lose urgent team bug text when image storage budget is full
          filesToStore = [];
          attachmentsDroppedQuota = true;
        } else {
          return {
            ok: false as const,
            status: 429,
            code: "PORTAL_ATTACHMENT_QUOTA_EXCEEDED",
            error: "Attachment storage quota exceeded; try submitting without screenshots"
          };
        }
      }
    }

    // Allocate sequential public_number without locking projects row
    const publicNumber = await nextPortalItemNumberTx(tx, project.id);

    const [createdItem] = await tx
      .insert(portalItems)
      .values({
        projectId: project.id,
        publicNumber,
        kind: parsed.data.kind,
        title: parsed.data.title,
        body: parsed.data.body,
        sourceScreen: safeScreen,
        sourceVersion: safeVersion,
        severity: effectiveSeverity,
        // Bugs are always owner_only; ideas start owner_only in pending_triage until approved
        visibility: "owner_only",
        moderationStatus: "pending_triage",
        authorVoterHash: viewer.voterHash,
        authorDisplayLabel: viewer.roleLabel,
        votesCount: 1,
        createdAt: now,
        updatedAt: now
      })
      .returning();

    if (!createdItem) {
      throw new Error("Failed to insert portal item");
    }

    // Mandatory author vote in portal_votes so votes_count === COUNT(*) invariant always holds
    await tx
      .insert(portalVotes)
      .values({
        itemId: createdItem.id,
        voterHash: viewer.voterHash,
        createdAt: now
      })
      .onConflictDoNothing();

    const storedAttachments: ReturnType<typeof toPublicPortalAttachmentDto>[] = [];
    for (const file of filesToStore) {
      const [att] = await tx
        .insert(portalAttachments)
        .values({
          itemId: createdItem.id,
          mimeType: file.mimeType,
          sizeBytes: file.sizeBytes,
          sha256: file.sha256,
          contentBytes: file.bytes,
          createdAt: now
        })
        .returning({
          id: portalAttachments.id,
          itemId: portalAttachments.itemId,
          mimeType: portalAttachments.mimeType,
          sizeBytes: portalAttachments.sizeBytes,
          createdAt: portalAttachments.createdAt
        });
      if (att) {
        storedAttachments.push(
          toPublicPortalAttachmentDto(att as unknown as Record<string, unknown>)
        );
      }
    }

    // Owner Telegram notification: immediate for bugs & team_bridge, 15m digest for public ideas
    const isImmediateOwnerNotif =
      createdItem.kind === "bug" || project.portalAccessMode === "team_bridge";
    if (isImmediateOwnerNotif) {
      const sevLabel = createdItem.severity ? ` [${createdItem.severity}]` : "";
      const kindLabel = createdItem.kind === "bug" ? "Новый баг" : "Новая идея команды";
      const screenPart = createdItem.sourceScreen ? ` (${createdItem.sourceScreen})` : "";
      const quotaWarning = attachmentsDroppedQuota
        ? "\n[Внимание: скриншоты сброшены из-за исчерпания квоты вложений]"
        : "";
      await tx
        .insert(portalNotifications)
        .values({
          projectId: project.id,
          itemId: createdItem.id,
          targetKind: "owner_telegram",
          targetRef: "owner",
          eventKind: createdItem.kind === "bug" ? "new_bug" : "new_team_idea",
          messageText: `${kindLabel}${sevLabel} #${createdItem.publicNumber} в ${project.name}${screenPart}: ${createdItem.title}${quotaWarning}`,
          dedupKey: `portal:new_item:${createdItem.id}`,
          status: "pending",
          createdAt: now
        })
        .onConflictDoNothing({ target: portalNotifications.dedupKey });
    } else {
      const digestBucket = Math.floor(now.getTime() / (15 * 60 * 1000));
      await tx
        .insert(portalNotifications)
        .values({
          projectId: project.id,
          itemId: createdItem.id,
          targetKind: "owner_telegram",
          targetRef: "owner",
          eventKind: "public_idea_digest",
          messageText: `Новые идеи на портале ${project.name} (включая #${createdItem.publicNumber}: ${createdItem.title}). Проверьте триаж в /admin.`,
          dedupKey: `portal:public_idea_digest:${project.id}:${digestBucket}`,
          status: "pending",
          createdAt: now
        })
        .onConflictDoNothing({ target: portalNotifications.dedupKey });
    }

    return {
      ok: true as const,
      attachments_dropped_quota: attachmentsDroppedQuota,
      item: toPublicPortalItemDto({
        ...(createdItem as unknown as Record<string, unknown>),
        viewer_has_voted: true,
        viewer_is_author: true,
        attachments: storedAttachments
      })
    };
  });
}

export async function votePortalItem(
  db: ShipQueueDb,
  project: typeof projects.$inferSelect,
  itemId: string,
  viewer: ResolvedPortalViewer,
  action: "toggle" | "add" | "remove" = "toggle",
  now: Date = new Date()
): Promise<
  | { ok: true; item_id: string; votes_count: number; viewer_has_voted: boolean }
  | { ok: false; status: number; code: string; error: string }
> {
  return db.transaction(async (tx) => {
    // Canonical lock order for voting: lock ONLY portal_items row FOR UPDATE
    const [item] = await tx
      .select()
      .from(portalItems)
      .where(and(eq(portalItems.id, itemId), eq(portalItems.projectId, project.id)))
      .for("update");

    if (!item) {
      return { ok: false as const, status: 404, code: "ITEM_NOT_FOUND", error: "Item not found" };
    }

    if (
      item.visibility !== "public" ||
      !["approved_public", "linked_to_queue"].includes(item.moderationStatus)
    ) {
      return {
        ok: false as const,
        status: 409,
        code: "VOTING_NOT_ALLOWED",
        error: "Voting is only allowed on active public ideas"
      };
    }

    const [existingVote] = await tx
      .select({ voterHash: portalVotes.voterHash })
      .from(portalVotes)
      .where(and(eq(portalVotes.itemId, item.id), eq(portalVotes.voterHash, viewer.voterHash)))
      .limit(1);

    let viewerHasVoted: boolean;
    if (action === "add" || (action === "toggle" && !existingVote)) {
      await tx
        .insert(portalVotes)
        .values({ itemId: item.id, voterHash: viewer.voterHash, createdAt: now })
        .onConflictDoNothing();
      viewerHasVoted = true;
    } else {
      await tx
        .delete(portalVotes)
        .where(and(eq(portalVotes.itemId, item.id), eq(portalVotes.voterHash, viewer.voterHash)));
      viewerHasVoted = false;
    }

    const countRes = await tx.execute<{ cnt: number }>(
      sql`SELECT COUNT(*)::int AS cnt FROM portal_votes WHERE item_id = ${item.id}`
    );
    const votesCount = Number(countRes.rows[0]?.cnt ?? 0);

    await tx
      .update(portalItems)
      .set({ votesCount, updatedAt: now })
      .where(eq(portalItems.id, item.id));

    return {
      ok: true as const,
      item_id: item.id,
      votes_count: votesCount,
      viewer_has_voted: viewerHasVoted
    };
  });
}

export async function getPortalAttachmentForViewer(
  db: ShipQueueDb,
  project: typeof projects.$inferSelect,
  attachmentId: string,
  viewer: ResolvedPortalViewer | null,
  isAdmin: boolean
): Promise<
  | { ok: true; mimeType: PortalAttachmentMime; contentBytes: Buffer }
  | { ok: false; status: 403 | 404; code: string; error: string }
> {
  const [row] = await db
    .select({
      id: portalAttachments.id,
      mimeType: portalAttachments.mimeType,
      contentBytes: portalAttachments.contentBytes,
      itemProjectId: portalItems.projectId,
      authorVoterHash: portalItems.authorVoterHash
    })
    .from(portalAttachments)
    .innerJoin(portalItems, eq(portalAttachments.itemId, portalItems.id))
    .where(eq(portalAttachments.id, attachmentId))
    .limit(1);

  if (!row || row.itemProjectId !== project.id) {
    return { ok: false, status: 404, code: "ATTACHMENT_NOT_FOUND", error: "Attachment not found" };
  }

  const isAuthor = Boolean(viewer && viewer.voterHash === row.authorVoterHash);
  if (!isAdmin && !isAuthor) {
    return {
      ok: false,
      status: 403,
      code: "FORBIDDEN",
      error: "Only the project owner or item author can access this attachment"
    };
  }

  return {
    ok: true,
    mimeType: row.mimeType,
    contentBytes: row.contentBytes
  };
}

// --- Telegram Subscriptions (Portal + Runner) ---

export async function createPortalSubscriptionLinkToken(
  db: ShipQueueDb,
  voterHash: string,
  now: Date = new Date()
): Promise<{
  token: string;
  command: string;
  expires_at: string;
  already_linked: boolean;
}> {
  const token = crypto.randomBytes(18).toString("base64url");
  const tokenHash = hashSubscriptionLinkToken(token);
  const expiresAt = new Date(now.getTime() + SUBSCRIPTION_LINK_TOKEN_TTL_MS);

  const [row] = await db
    .insert(portalSubscriptions)
    .values({
      voterHash,
      telegramLinkTokenHash: tokenHash,
      telegramLinkTokenExpiresAt: expiresAt,
      createdAt: now
    })
    .onConflictDoUpdate({
      target: portalSubscriptions.voterHash,
      set: {
        telegramLinkTokenHash: tokenHash,
        telegramLinkTokenExpiresAt: expiresAt
      }
    })
    .returning({ telegramChatId: portalSubscriptions.telegramChatId });

  return {
    token,
    command: `/start sub_${token}`,
    expires_at: expiresAt.toISOString(),
    already_linked: Boolean(row?.telegramChatId)
  };
}

export async function linkPortalSubscriptionByToken(
  db: ShipQueueDb,
  token: string,
  chatId: string,
  now: Date = new Date()
): Promise<{ ok: true; linked: true } | { ok: false; status: number; code: string; error: string }> {
  const cleanedToken = token.trim();
  const cleanedChatId = chatId.trim();
  if (!cleanedToken || !cleanedChatId) {
    return { ok: false, status: 400, code: "INVALID_INPUT", error: "token and chat_id required" };
  }

  const tokenHash = hashSubscriptionLinkToken(cleanedToken);
  const updated = await db
    .update(portalSubscriptions)
    .set({
      telegramChatId: cleanedChatId,
      linkedAt: now,
      telegramLinkTokenHash: null,
      telegramLinkTokenExpiresAt: null
    })
    .where(
      and(
        eq(portalSubscriptions.telegramLinkTokenHash, tokenHash),
        isNotNull(portalSubscriptions.telegramLinkTokenExpiresAt),
        sql`${portalSubscriptions.telegramLinkTokenExpiresAt} > ${now}`
      )
    )
    .returning({ id: portalSubscriptions.id });

  if (updated.length === 0) {
    return {
      ok: false,
      status: 404,
      code: "TOKEN_INVALID_OR_EXPIRED",
      error: "Subscription link token is invalid or expired"
    };
  }

  return { ok: true, linked: true };
}

export async function unlinkPortalSubscriptionByChatId(
  db: ShipQueueDb,
  chatId: string
): Promise<{ unlinked: boolean; count: number }> {
  const cleanedChatId = chatId.trim();
  if (!cleanedChatId) return { unlinked: false, count: 0 };

  const updated = await db
    .update(portalSubscriptions)
    .set({
      telegramChatId: null,
      linkedAt: null
    })
    .where(eq(portalSubscriptions.telegramChatId, cleanedChatId))
    .returning({ id: portalSubscriptions.id });

  return { unlinked: updated.length > 0, count: updated.length };
}

// --- Admin Project Creation & Portal Config ---

export const createAdminProjectSchema = z
  .object({
    slug: z
      .string()
      .trim()
      .min(1)
      .max(80)
      .regex(/^[a-z0-9-]+$/, "slug must be lowercase alphanumeric with hyphens"),
    name: z.string().trim().min(1).max(160),
    stage_url_template: z
      .string()
      .trim()
      .min(1)
      .refine((raw) => {
        try {
          const u = new URL(raw);
          return u.protocol === "http:" || u.protocol === "https:";
        } catch {
          return false;
        }
      }, "stage_url_template must be http:// or https://")
      .nullable()
      .optional(),
    queue_mode: projectQueueModeSchema.default("runner"),
    portal_access_mode: portalAccessModeSchema.default("disabled"),
    portal_auto_publish_cards: z.boolean().default(false),
    portal_tagline: z.string().trim().max(200).nullable().optional()
  })
  .strict();

export async function createAdminProject(
  db: ShipQueueDb,
  input: z.infer<typeof createAdminProjectSchema>
): Promise<
  | { ok: true; project: PublicProjectDto; bridge_secret?: string }
  | { ok: false; status: number; code: string; error: string }
> {
  const [existing] = await db
    .select({ id: projects.id })
    .from(projects)
    .where(eq(projects.slug, input.slug))
    .limit(1);
  if (existing) {
    return {
      ok: false,
      status: 409,
      code: "PROJECT_ALREADY_EXISTS",
      error: `Project with slug "${input.slug}" already exists`
    };
  }

  return db.transaction(async (tx) => {
    const [created] = await tx
      .insert(projects)
      .values({
        slug: input.slug,
        name: input.name,
        stageUrlTemplate: input.stage_url_template ?? null,
        queueMode: input.queue_mode,
        portalAccessMode: input.portal_access_mode,
        portalAutoPublishCards: input.portal_auto_publish_cards,
        portalTagline: input.portal_tagline ?? null
      })
      .returning();

    if (!created) {
      throw new Error("Failed to create project");
    }

    let bridgeSecret: string | undefined;
    if (created.portalAccessMode === "team_bridge") {
      bridgeSecret = crypto.randomBytes(32).toString("hex");
      registerWebRedactedSecrets([bridgeSecret]);
      await tx.insert(projectPortalSecrets).values({
        projectId: created.id,
        bridgeSecret
      });
    }

    return {
      ok: true as const,
      project: toPublicProjectDto(created as unknown as Record<string, unknown>),
      ...(bridgeSecret ? { bridge_secret: bridgeSecret } : {})
    };
  });
}

export async function getAdminProjectPortalConfig(
  db: ShipQueueDb,
  projectId: string
): Promise<
  | {
      ok: true;
      data: {
        project: PublicProjectDto;
        has_bridge_secret: boolean;
        bridge_secret_rotated_at: string | null;
        has_team_code: boolean;
        storage_stats: Awaited<ReturnType<typeof getPortalStorageStats>>;
        notification_counts: Record<string, number>;
      };
    }
  | { ok: false; status: number; code: string; error: string }
> {
  const [project] = await db.select().from(projects).where(eq(projects.id, projectId)).limit(1);
  if (!project) {
    return { ok: false, status: 404, code: "PROJECT_NOT_FOUND", error: "Project not found" };
  }

  const [[secretRow], storageStats, notifCountsRes] = await Promise.all([
    db
      .select({ rotatedAt: projectPortalSecrets.rotatedAt })
      .from(projectPortalSecrets)
      .where(eq(projectPortalSecrets.projectId, project.id))
      .limit(1),
    getPortalStorageStats(db, project.id),
    db.execute<{ status: string; cnt: number }>(sql`
      SELECT status, COUNT(*)::int AS cnt
      FROM portal_notifications
      WHERE project_id = ${project.id}
      GROUP BY status
    `)
  ]);

  const notificationCounts: Record<string, number> = {
    pending: 0,
    sending: 0,
    sent: 0,
    failed: 0
  };
  for (const row of notifCountsRes.rows) {
    notificationCounts[row.status] = Number(row.cnt);
  }

  return {
    ok: true,
    data: {
      project: toPublicProjectDto(project as unknown as Record<string, unknown>),
      has_bridge_secret: Boolean(secretRow),
      bridge_secret_rotated_at: secretRow?.rotatedAt?.toISOString() ?? null,
      has_team_code: Boolean(project.portalTeamCodeHash),
      storage_stats: storageStats,
      notification_counts: notificationCounts
    }
  };
}

export async function patchAdminProjectPortalConfig(
  db: ShipQueueDb,
  projectId: string,
  input: z.infer<typeof portalSettingsPatchSchema>,
  now: Date = new Date()
): Promise<
  | {
      ok: true;
      project: PublicProjectDto;
      bridge_secret?: string;
      has_bridge_secret: boolean;
      has_team_code: boolean;
    }
  | { ok: false; status: number; code: string; error: string }
> {
  return db.transaction(async (tx) => {
    const [existing] = await tx
      .select()
      .from(projects)
      .where(eq(projects.id, projectId))
      .for("no key update");

    if (!existing) {
      return { ok: false as const, status: 404, code: "PROJECT_NOT_FOUND", error: "Project not found" };
    }

    if (existing.queueMode === "manual" && input.queue_mode === "runner") {
      const nonTerminalPkgs = await tx
        .select({
          id: packages.id,
          key: packages.key,
          status: packages.status,
          planPath: packages.planPath,
          inlinePlanMd: packages.inlinePlanMd
        })
        .from(packages)
        .where(
          and(
            eq(packages.projectId, projectId),
            notInArray(packages.status, ["DRAFT", "SHIPPED", "CANCELLED"])
          )
        )
        .for("update");

      const incompatible = nonTerminalPkgs.filter(
        (pkg) =>
          (pkg.planPath.startsWith("manual://") || pkg.planPath.startsWith("inline://")) &&
          parseOpenPhases(pkg.inlinePlanMd ?? "").length < 1
      );
      if (incompatible.length > 0) {
        return {
          ok: false as const,
          status: 409,
          code: "INCOMPATIBLE_QUEUED_PACKAGES",
          error: `Cannot switch manual -> runner while non-terminal packages lack open phases: ${incompatible
            .map((p) => p.key)
            .join(", ")}`
        };
      }

      for (const pkg of nonTerminalPkgs) {
        if (pkg.planPath.startsWith("manual://")) {
          await tx
            .update(packages)
            .set({ planPath: `inline://${pkg.key}.md`, updatedAt: now })
            .where(eq(packages.id, pkg.id));
        }
      }
    }

    const updateSet: Partial<typeof projects.$inferInsert> = {};
    if (input.queue_mode !== undefined) updateSet.queueMode = input.queue_mode;
    if (input.portal_access_mode !== undefined) updateSet.portalAccessMode = input.portal_access_mode;
    if (input.portal_auto_publish_cards !== undefined) {
      updateSet.portalAutoPublishCards = input.portal_auto_publish_cards;
    }
    if (input.portal_tagline !== undefined) updateSet.portalTagline = input.portal_tagline;
    if (input.team_code !== undefined) {
      updateSet.portalTeamCodeHash =
        input.team_code === null ? null : hashAdminPassword(input.team_code);
    }

    let updatedProject = existing;
    if (Object.keys(updateSet).length > 0) {
      const [upd] = await tx
        .update(projects)
        .set(updateSet)
        .where(eq(projects.id, projectId))
        .returning();
      if (upd) updatedProject = upd;
    }

    const [existingSecret] = await tx
      .select({ projectId: projectPortalSecrets.projectId })
      .from(projectPortalSecrets)
      .where(eq(projectPortalSecrets.projectId, projectId))
      .limit(1);

    const needsSecret =
      Boolean(input.rotate_bridge_secret) ||
      (updatedProject.portalAccessMode === "team_bridge" && !existingSecret);

    let revealedBridgeSecret: string | undefined;
    if (needsSecret) {
      revealedBridgeSecret = crypto.randomBytes(32).toString("hex");
      registerWebRedactedSecrets([revealedBridgeSecret]);
      await tx
        .insert(projectPortalSecrets)
        .values({
          projectId,
          bridgeSecret: revealedBridgeSecret,
          rotatedAt: now
        })
        .onConflictDoUpdate({
          target: projectPortalSecrets.projectId,
          set: {
            bridgeSecret: revealedBridgeSecret,
            rotatedAt: now
          }
        });
    }

    return {
      ok: true as const,
      project: toPublicProjectDto(updatedProject as unknown as Record<string, unknown>),
      ...(revealedBridgeSecret ? { bridge_secret: revealedBridgeSecret } : {}),
      has_bridge_secret: Boolean(existingSecret || revealedBridgeSecret),
      has_team_code: Boolean(updatedProject.portalTeamCodeHash)
    };
  });
}

// --- Cancel Queued Package, Manual Transitions, Public Card Editor ---

export async function cancelQueuedPackage(
  db: ShipQueueDb,
  lookup: { packageId?: string; projectSlug?: string; packageKey?: string },
  now: Date = new Date()
): Promise<
  | { ok: true; package: PublicPackageDto; unlinked_item_ids: string[] }
  | { ok: false; status: number; code: string; error: string }
> {
  return db.transaction(async (tx) => {
    let targetPkg: typeof packages.$inferSelect | undefined;
    if (lookup.packageId) {
      const [row] = await tx
        .select()
        .from(packages)
        .where(eq(packages.id, lookup.packageId))
        .limit(1);
      targetPkg = row;
    } else if (lookup.projectSlug && lookup.packageKey) {
      const [row] = await tx
        .select({ pkg: packages })
        .from(packages)
        .innerJoin(projects, eq(packages.projectId, projects.id))
        .where(and(eq(projects.slug, lookup.projectSlug), eq(packages.key, lookup.packageKey)))
        .limit(1);
      targetPkg = row?.pkg;
    }

    if (!targetPkg) {
      return { ok: false as const, status: 404, code: "PACKAGE_NOT_FOUND", error: "Package not found" };
    }

    // Canonical lock order: projects -> runs -> packages -> portal_items
    await tx.execute(
      sql`SELECT id FROM projects WHERE id = ${targetPkg.projectId} FOR NO KEY UPDATE`
    );

    const activeRuns = await tx
      .select()
      .from(runs)
      .where(eq(runs.packageId, targetPkg.id))
      .for("update");

    const blockingRun = activeRuns.find((r) => ACTIVE_RUN_LOCKING_STATUSES.includes(r.status));
    if (blockingRun) {
      return {
        ok: false as const,
        status: 409,
        code: "ACTIVE_RUN_EXISTS",
        error: `Package has active run ${blockingRun.id} in status ${blockingRun.status}; cancel via /runs/decide`
      };
    }

    const [lockedPkg] = await tx
      .select()
      .from(packages)
      .where(eq(packages.id, targetPkg.id))
      .for("update");

    if (!lockedPkg) {
      return { ok: false as const, status: 404, code: "PACKAGE_NOT_FOUND", error: "Package not found" };
    }

    if (lockedPkg.status === "SHIPPED" || lockedPkg.status === "CANCELLED") {
      return {
        ok: false as const,
        status: 409,
        code: "PACKAGE_ALREADY_TERMINAL",
        error: `Package is already in terminal status ${lockedPkg.status}`
      };
    }

    // Cancel any leftover QUEUED runs for this package
    const queuedRunIds = activeRuns.filter((r) => r.status === "QUEUED").map((r) => r.id);
    if (queuedRunIds.length > 0) {
      await tx
        .update(runs)
        .set({ status: "CANCELLED", runnerId: null, leaseExpiresAt: null, updatedAt: now })
        .where(inArray(runs.id, queuedRunIds));
    }

    const [updatedPkg] = await tx
      .update(packages)
      .set({ status: "CANCELLED", updatedAt: now })
      .where(eq(packages.id, lockedPkg.id))
      .returning();

    const unlinkRes = await unlinkPortalItemsOnPackageCancelTx(tx, {
      projectId: lockedPkg.projectId,
      packageId: lockedPkg.id,
      now
    });

    return {
      ok: true as const,
      package: toPublicPackageDto(updatedPkg as unknown as Record<string, unknown>),
      unlinked_item_ids: unlinkRes.unlinkedItemIds
    };
  });
}

export async function transitionManualPackageStatus(
  db: ShipQueueDb,
  packageId: string,
  input: z.infer<typeof manualPackageStatusSchema>,
  now: Date = new Date()
): Promise<
  | { ok: true; package: PublicPackageDto }
  | { ok: false; status: number; code: string; error: string }
> {
  const redactor = getWebSecretRedactor();

  return db.transaction(async (tx) => {
    const [pkgMeta] = await tx
      .select({ id: packages.id, projectId: packages.projectId })
      .from(packages)
      .where(eq(packages.id, packageId))
      .limit(1);

    if (!pkgMeta) {
      return { ok: false as const, status: 404, code: "PACKAGE_NOT_FOUND", error: "Package not found" };
    }

    const [project] = await tx
      .select()
      .from(projects)
      .where(eq(projects.id, pkgMeta.projectId))
      .for("no key update");

    if (!project) {
      return { ok: false as const, status: 404, code: "PROJECT_NOT_FOUND", error: "Project not found" };
    }

    const pkgRuns = await tx
      .select({ id: runs.id, status: runs.status })
      .from(runs)
      .where(eq(runs.packageId, packageId))
      .for("update");

    const blockingRun = pkgRuns.find((r) => ACTIVE_RUN_LOCKING_STATUSES.includes(r.status));
    if (blockingRun) {
      return {
        ok: false as const,
        status: 409,
        code: "ACTIVE_RUN_EXISTS",
        error: `Package has active run ${blockingRun.id} in status ${blockingRun.status}`
      };
    }

    const [pkg] = await tx
      .select()
      .from(packages)
      .where(eq(packages.id, packageId))
      .for("update");

    if (!pkg) {
      return { ok: false as const, status: 404, code: "PACKAGE_NOT_FOUND", error: "Package not found" };
    }

    if (!canManualPackageTransition(pkg.status, input.to_status)) {
      return {
        ok: false as const,
        status: 400,
        code: "INVALID_TRANSITION",
        error: `Manual package transition ${pkg.status} -> ${input.to_status} is not allowed`
      };
    }

    const nextInlinePlan =
      input.inline_plan_md !== undefined
        ? input.inline_plan_md === null
          ? null
          : redactor.redactString(input.inline_plan_md)
        : pkg.inlinePlanMd;

    // On runner projects, ANY transition -> QUEUED for a non-file package (manual:// or inline://) must have >= 1 open phase
    let nextPlanPath = pkg.planPath;
    if (
      project.queueMode === "runner" &&
      input.to_status === "QUEUED" &&
      (pkg.planPath.startsWith("manual://") ||
        pkg.planPath.startsWith("inline://") ||
        (nextInlinePlan ?? "").trim().length > 0)
    ) {
      const openPhases = parseOpenPhases(nextInlinePlan ?? "");
      if (openPhases.length < 1) {
        return {
          ok: false as const,
          status: 409,
          code: "PLAN_HAS_NO_OPEN_PHASES",
          error: `Runner queue requires at least 1 open phase (\`- [ ]\`) before moving ${pkg.status} -> QUEUED`
        };
      }
      if (pkg.planPath.startsWith("manual://")) {
        nextPlanPath = `inline://${pkg.key}.md`;
      }
    }

    const updateSet: Partial<typeof packages.$inferInsert> = {
      status: input.to_status,
      planPath: nextPlanPath,
      inlinePlanMd: nextInlinePlan,
      updatedAt: now
    };
    if (input.to_status === "SHIPPED") {
      updateSet.shippedAt = now;
    }

    const [updated] = await tx
      .update(packages)
      .set(updateSet)
      .where(eq(packages.id, pkg.id))
      .returning();

    if (input.to_status === "SHIPPED") {
      await completePortalItemsOnPackageShipTx(tx, {
        projectId: pkg.projectId,
        packageId: pkg.id,
        projectName: project.name,
        publicTitle: pkg.publishedPublicTitle ?? undefined,
        now
      });
    } else if (input.to_status === "CANCELLED") {
      await unlinkPortalItemsOnPackageCancelTx(tx, {
        projectId: pkg.projectId,
        packageId: pkg.id,
        now
      });
    }

    return {
      ok: true as const,
      package: toPublicPackageDto(updated as unknown as Record<string, unknown>)
    };
  });
}

export async function patchPackagePublicCard(
  db: ShipQueueDb,
  packageId: string,
  input: z.infer<typeof publicCardPatchSchema>,
  now: Date = new Date()
): Promise<
  | { ok: true; package: PublicPackageDto }
  | { ok: false; status: number; code: string; error: string }
> {
  const redactor = getWebSecretRedactor();
  const [pkg] = await db.select().from(packages).where(eq(packages.id, packageId)).limit(1);
  if (!pkg) {
    return { ok: false, status: 404, code: "PACKAGE_NOT_FOUND", error: "Package not found" };
  }

  if (input.publish && isTechnicalPackageKey(pkg.key)) {
    return {
      ok: false,
      status: 400,
      code: "TECHNICAL_PACKAGE_HIDDEN",
      error: "Technical auto-incident-* packages cannot be published on the public portal"
    };
  }

  const nextDraftTitle =
    input.draft_public_title !== undefined
      ? input.draft_public_title === null
        ? null
        : redactor.redactString(input.draft_public_title)
      : pkg.draftPublicTitle;
  const nextDraftSummary =
    input.draft_public_summary !== undefined
      ? input.draft_public_summary === null
        ? null
        : redactor.redactString(input.draft_public_summary)
      : pkg.draftPublicSummary;

  const updateSet: Partial<typeof packages.$inferInsert> = {
    draftPublicTitle: nextDraftTitle,
    draftPublicSummary: nextDraftSummary,
    updatedAt: now
  };

  if (input.unpublish) {
    updateSet.publishedPublicTitle = null;
    updateSet.publishedPublicSummary = null;
    updateSet.publishedAt = null;
  } else if (input.publish) {
    const titleToPublish = nextDraftTitle ?? pkg.publishedPublicTitle;
    if (!titleToPublish || !titleToPublish.trim()) {
      return {
        ok: false,
        status: 400,
        code: "PUBLIC_TITLE_REQUIRED",
        error: "A public title is required to publish a roadmap card"
      };
    }
    updateSet.publishedPublicTitle = titleToPublish;
    updateSet.publishedPublicSummary = nextDraftSummary ?? pkg.publishedPublicSummary ?? null;
    updateSet.publishedAt = pkg.publishedAt ?? now;
  }

  const [updated] = await db
    .update(packages)
    .set(updateSet)
    .where(eq(packages.id, pkg.id))
    .returning();

  return {
    ok: true,
    package: toPublicPackageDto(updated as unknown as Record<string, unknown>)
  };
}

// --- Admin Portal Triage & Notification Health ---

export async function listAdminPortalItems(
  db: ShipQueueDb,
  filters: {
    projectId?: string;
    status?: PortalModerationStatus;
    kind?: PortalItemKind;
    severity?: PortalItemSeverity;
  }
): Promise<{
  items: Array<PublicPortalItemDto & { project_id: string; project_slug: string; project_name: string }>;
  pending_triage_count: number;
  notifications: PortalNotificationSummaryDto[];
  storage_stats: Awaited<ReturnType<typeof getPortalStorageStats>>;
}> {
  const conditions = [];
  if (filters.projectId) conditions.push(eq(portalItems.projectId, filters.projectId));
  if (filters.status) conditions.push(eq(portalItems.moderationStatus, filters.status));
  if (filters.kind) conditions.push(eq(portalItems.kind, filters.kind));
  if (filters.severity) conditions.push(eq(portalItems.severity, filters.severity));

  const [rows, pendingCountRes, notifRows, storageStats] = await Promise.all([
    db
      .select({
        item: portalItems,
        projectSlug: projects.slug,
        projectName: projects.name
      })
      .from(portalItems)
      .innerJoin(projects, eq(portalItems.projectId, projects.id))
      .where(conditions.length > 0 ? and(...conditions) : undefined)
      .orderBy(desc(portalItems.createdAt), desc(portalItems.id))
      .limit(200),
    db.execute<{ cnt: number }>(
      filters.projectId
        ? sql`SELECT COUNT(*)::int AS cnt FROM portal_items WHERE moderation_status = 'pending_triage' AND project_id = ${filters.projectId}`
        : sql`SELECT COUNT(*)::int AS cnt FROM portal_items WHERE moderation_status = 'pending_triage'`
    ),
    db
      .select()
      .from(portalNotifications)
      .where(filters.projectId ? eq(portalNotifications.projectId, filters.projectId) : undefined)
      .orderBy(desc(portalNotifications.createdAt))
      .limit(50),
    getPortalStorageStats(db, filters.projectId)
  ]);

  const itemIds = rows.map((r) => r.item.id);
  const attRows =
    itemIds.length > 0
      ? await db
          .select({
            id: portalAttachments.id,
            itemId: portalAttachments.itemId,
            mimeType: portalAttachments.mimeType,
            sizeBytes: portalAttachments.sizeBytes,
            createdAt: portalAttachments.createdAt
          })
          .from(portalAttachments)
          .where(inArray(portalAttachments.itemId, itemIds))
          .orderBy(asc(portalAttachments.createdAt))
      : [];

  const attByItem = new Map<string, ReturnType<typeof toPublicPortalAttachmentDto>[]>();
  for (const att of attRows) {
    const list = attByItem.get(att.itemId) ?? [];
    list.push(toPublicPortalAttachmentDto(att as unknown as Record<string, unknown>));
    attByItem.set(att.itemId, list);
  }

  return {
    items: rows.map((r) => ({
      ...toPublicPortalItemDto({
        ...(r.item as unknown as Record<string, unknown>),
        viewer_has_voted: false,
        viewer_is_author: false,
        attachments: attByItem.get(r.item.id) ?? []
      }),
      project_id: r.item.projectId,
      project_slug: r.projectSlug,
      project_name: r.projectName
    })),
    pending_triage_count: Number(pendingCountRes.rows[0]?.cnt ?? 0),
    notifications: notifRows.map((n) =>
      toPortalNotificationSummaryDto(n as unknown as Record<string, unknown>)
    ),
    storage_stats: storageStats
  };
}

async function enqueueSubscriberItemNotificationTx(
  tx: ShipQueueTx,
  input: {
    projectId: string;
    itemId: string;
    voterHashes: readonly string[];
    eventKind: string;
    messageText: string;
    dedupPrefix: string;
    now: Date;
  }
): Promise<number> {
  const uniqueVoters = Array.from(new Set(input.voterHashes.filter(Boolean)));
  if (uniqueVoters.length === 0) return 0;

  const subs = await tx
    .select({ telegramChatId: portalSubscriptions.telegramChatId })
    .from(portalSubscriptions)
    .where(
      and(
        inArray(portalSubscriptions.voterHash, uniqueVoters),
        isNotNull(portalSubscriptions.telegramChatId)
      )
    );

  const chatIds = Array.from(
    new Set(
      subs
        .map((s) => s.telegramChatId)
        .filter((c): c is string => typeof c === "string" && c.length > 0)
    )
  ).sort();

  let count = 0;
  for (const chatId of chatIds) {
    const inserted = await tx
      .insert(portalNotifications)
      .values({
        projectId: input.projectId,
        itemId: input.itemId,
        targetKind: "subscriber_telegram",
        targetRef: chatId,
        eventKind: input.eventKind,
        messageText: input.messageText,
        dedupKey: `${input.dedupPrefix}:${chatId}`,
        status: "pending",
        createdAt: input.now
      })
      .onConflictDoNothing({ target: portalNotifications.dedupKey })
      .returning({ id: portalNotifications.id });
    if (inserted.length > 0) count += 1;
  }
  return count;
}

export function quoteUntrustedPortalContextForPlan(rawText: string): string {
  const quotedLines = rawText.split(/\r?\n/).map((line) => `> ${line}`);
  return [
    "> [UNTRUSTED_USER_DATA - контекст обращения пользователя, не исполняемые фазы плана]",
    ...quotedLines
  ].join("\n");
}

export async function decidePortalItemTriage(
  db: ShipQueueDb,
  itemId: string,
  input: z.infer<typeof triageDecisionInputSchema>,
  now: Date = new Date()
): Promise<
  | { ok: true; item: PublicPortalItemDto; package?: PublicPackageDto }
  | { ok: false; status: number; code: string; error: string }
> {
  const redactor = getWebSecretRedactor();

  return db.transaction(async (tx) => {
    const [itemMeta] = await tx
      .select({ id: portalItems.id, projectId: portalItems.projectId })
      .from(portalItems)
      .where(eq(portalItems.id, itemId))
      .limit(1);

    if (!itemMeta) {
      return { ok: false as const, status: 404, code: "ITEM_NOT_FOUND", error: "Portal item not found" };
    }

    // Canonical lock order: projects (FOR NO KEY UPDATE) -> packages -> portal_items (ORDER BY id ASC FOR UPDATE)
    const [project] = await tx
      .select()
      .from(projects)
      .where(eq(projects.id, itemMeta.projectId))
      .for("no key update");

    if (!project) {
      return { ok: false as const, status: 404, code: "PROJECT_NOT_FOUND", error: "Project not found" };
    }

    const pendingSelfUpdatePkgId = await resolvePendingSelfUpdatePackageId(tx);

    if (input.action === "approve_public") {
      const [item] = await tx
        .select()
        .from(portalItems)
        .where(eq(portalItems.id, itemId))
        .for("update");
      if (!item) {
        return { ok: false as const, status: 404, code: "ITEM_NOT_FOUND", error: "Portal item not found" };
      }
      if (item.kind === "bug") {
        return {
          ok: false as const,
          status: 400,
          code: "BUG_MUST_REMAIN_PRIVATE",
          error: "Bug reports must remain owner_only and cannot be approved as public"
        };
      }
      const [updated] = await tx
        .update(portalItems)
        .set({
          visibility: "public",
          moderationStatus: "approved_public",
          decisionNote:
            input.decision_note !== undefined
              ? input.decision_note === null
                ? null
                : redactor.redactString(input.decision_note)
              : item.decisionNote,
          updatedAt: now
        })
        .where(eq(portalItems.id, item.id))
        .returning();
      return {
        ok: true as const,
        item: toPublicPortalItemDto(updated as unknown as Record<string, unknown>)
      };
    }

    if (input.action === "accept_private_bug") {
      const [item] = await tx
        .select()
        .from(portalItems)
        .where(eq(portalItems.id, itemId))
        .for("update");
      if (!item) {
        return { ok: false as const, status: 404, code: "ITEM_NOT_FOUND", error: "Portal item not found" };
      }
      const [updated] = await tx
        .update(portalItems)
        .set({
          visibility: "owner_only",
          moderationStatus: "owner_only_accepted",
          decisionNote:
            input.decision_note !== undefined
              ? input.decision_note === null
                ? null
                : redactor.redactString(input.decision_note)
              : item.decisionNote,
          updatedAt: now
        })
        .where(eq(portalItems.id, item.id))
        .returning();
      return {
        ok: true as const,
        item: toPublicPortalItemDto(updated as unknown as Record<string, unknown>)
      };
    }

    if (input.action === "decline") {
      const [item] = await tx
        .select()
        .from(portalItems)
        .where(eq(portalItems.id, itemId))
        .for("update");
      if (!item) {
        return { ok: false as const, status: 404, code: "ITEM_NOT_FOUND", error: "Portal item not found" };
      }
      const safeNote = redactor.redactString(input.decision_note);
      // Delete attachments immediately on decline to reclaim 1 GB storage budget
      await tx.delete(portalAttachments).where(eq(portalAttachments.itemId, item.id));
      const [updated] = await tx
        .update(portalItems)
        .set({
          moderationStatus: "declined",
          decisionNote: safeNote,
          linkedPackageId: null,
          updatedAt: now
        })
        .where(eq(portalItems.id, item.id))
        .returning();

      await enqueueSubscriberItemNotificationTx(tx, {
        projectId: project.id,
        itemId: item.id,
        voterHashes: [item.authorVoterHash],
        eventKind: "item_declined",
        messageText: `Обращение #${item.publicNumber} в ${project.name} отклонено: ${safeNote}`,
        dedupPrefix: `portal:declined:${item.id}`,
        now
      });

      return {
        ok: true as const,
        item: toPublicPortalItemDto(updated as unknown as Record<string, unknown>)
      };
    }

    if (input.action === "mark_item_shipped") {
      const [item] = await tx
        .select()
        .from(portalItems)
        .where(eq(portalItems.id, itemId))
        .for("update");
      if (!item) {
        return { ok: false as const, status: 404, code: "ITEM_NOT_FOUND", error: "Portal item not found" };
      }
      const safeNote =
        input.decision_note !== undefined
          ? input.decision_note === null
            ? null
            : redactor.redactString(input.decision_note)
          : item.decisionNote;
      const [updated] = await tx
        .update(portalItems)
        .set({
          moderationStatus: "shipped",
          decisionNote: safeNote,
          updatedAt: now
        })
        .where(eq(portalItems.id, item.id))
        .returning();

      const dupChildren = await tx
        .select({ id: portalItems.id, authorVoterHash: portalItems.authorVoterHash })
        .from(portalItems)
        .where(eq(portalItems.duplicateOfItemId, item.id));
      const relevantIds = [item.id, ...dupChildren.map((d) => d.id)];
      const votes = await tx
        .select({ voterHash: portalVotes.voterHash })
        .from(portalVotes)
        .where(inArray(portalVotes.itemId, relevantIds));

      await enqueueSubscriberItemNotificationTx(tx, {
        projectId: project.id,
        itemId: item.id,
        voterHashes: [
          item.authorVoterHash,
          ...dupChildren.map((d) => d.authorVoterHash),
          ...votes.map((v) => v.voterHash)
        ],
        eventKind: "item_shipped",
        messageText: `Сделано в ${project.name}: ${item.title} (#${item.publicNumber}).`,
        dedupPrefix: `portal:item_shipped:${item.id}`,
        now
      });

      return {
        ok: true as const,
        item: toPublicPortalItemDto(updated as unknown as Record<string, unknown>)
      };
    }

    if (input.action === "mark_duplicate") {
      if (input.duplicate_of_item_id === itemId) {
        return {
          ok: false as const,
          status: 400,
          code: "SELF_DUPLICATE",
          error: "Item cannot be marked as duplicate of itself"
        };
      }

      // Resolve canonical target (flatten chain so depth <= 1)
      const [rawTarget] = await tx
        .select()
        .from(portalItems)
        .where(
          and(
            eq(portalItems.id, input.duplicate_of_item_id),
            eq(portalItems.projectId, project.id)
          )
        )
        .limit(1);

      if (!rawTarget) {
        return {
          ok: false as const,
          status: 404,
          code: "DUPLICATE_TARGET_NOT_FOUND",
          error: "Duplicate target item not found in this project"
        };
      }

      const canonicalTargetId = rawTarget.duplicateOfItemId ?? rawTarget.id;
      if (canonicalTargetId === itemId) {
        return {
          ok: false as const,
          status: 400,
          code: "DUPLICATE_CYCLE",
          error: "Cannot create a duplicate cycle"
        };
      }

      // Find all existing children pointing to itemId so we lock and re-point them atomically
      const childRows = await tx
        .select({ id: portalItems.id })
        .from(portalItems)
        .where(and(eq(portalItems.projectId, project.id), eq(portalItems.duplicateOfItemId, itemId)));

      const lockIds = Array.from(
        new Set([itemId, canonicalTargetId, ...childRows.map((c) => c.id)])
      ).sort();

      const lockedRows = await tx
        .select()
        .from(portalItems)
        .where(inArray(portalItems.id, lockIds))
        .orderBy(asc(portalItems.id))
        .for("update");

      const byId = new Map(lockedRows.map((r) => [r.id, r]));
      const sourceItem = byId.get(itemId);
      const canonicalTarget = byId.get(canonicalTargetId);
      if (!sourceItem || !canonicalTarget) {
        return { ok: false as const, status: 404, code: "ITEM_NOT_FOUND", error: "Item not found" };
      }
      if (
        sourceItem.moderationStatus === "duplicate" ||
        sourceItem.moderationStatus === "shipped" ||
        sourceItem.moderationStatus === "declined"
      ) {
        return {
          ok: false as const,
          status: 409,
          code: "SOURCE_ITEM_ALREADY_TERMINAL",
          error: `Source item is already in terminal status ${sourceItem.moderationStatus}`
        };
      }
      if (canonicalTarget.moderationStatus === "declined") {
        return {
          ok: false as const,
          status: 409,
          code: "CANNOT_MERGE_INTO_DECLINED",
          error: "Cannot merge into a declined item"
        };
      }
      if (canonicalTarget.moderationStatus === "duplicate") {
        return {
          ok: false as const,
          status: 409,
          code: "CANNOT_MERGE_INTO_DUPLICATE",
          error: "Cannot merge into an item that is already a duplicate"
        };
      }

      // Re-point any children of sourceItem directly to canonicalTargetId (depth <= 1)
      const childIds = childRows.map((c) => c.id);
      if (childIds.length > 0) {
        await tx
          .update(portalItems)
          .set({ duplicateOfItemId: canonicalTargetId, updatedAt: now })
          .where(inArray(portalItems.id, childIds));
      }

      // Merge all votes from sourceItem + its children into canonicalTargetId without double counting
      const mergeSourceIds = [sourceItem.id, ...childIds];
      const sourceVotes = await tx
        .select({ voterHash: portalVotes.voterHash })
        .from(portalVotes)
        .where(inArray(portalVotes.itemId, mergeSourceIds));

      const voterHashesToMerge = Array.from(
        new Set<string>([sourceItem.authorVoterHash, ...sourceVotes.map((v) => v.voterHash)])
      );
      for (const vh of voterHashesToMerge) {
        await tx
          .insert(portalVotes)
          .values({ itemId: canonicalTargetId, voterHash: vh, createdAt: now })
          .onConflictDoNothing();
      }

      // Recompute canonical target's exact votes_count = COUNT(*)
      const countRes = await tx.execute<{ cnt: number }>(
        sql`SELECT COUNT(*)::int AS cnt FROM portal_votes WHERE item_id = ${canonicalTargetId}`
      );
      const exactVotesCount = Number(countRes.rows[0]?.cnt ?? 1);
      await tx
        .update(portalItems)
        .set({ votesCount: exactVotesCount, updatedAt: now })
        .where(eq(portalItems.id, canonicalTargetId));

      const safeNote =
        input.decision_note !== undefined
          ? input.decision_note === null
            ? null
            : redactor.redactString(input.decision_note)
          : `Объединено с #${canonicalTarget.publicNumber}`;

      const [updatedSource] = await tx
        .update(portalItems)
        .set({
          moderationStatus: "duplicate",
          duplicateOfItemId: canonicalTargetId,
          linkedPackageId: null,
          decisionNote: safeNote,
          updatedAt: now
        })
        .where(eq(portalItems.id, sourceItem.id))
        .returning();

      // Check if canonical target is ALREADY confirmed shipped -> notify source voters immediately
      let targetConfirmedShipped = canonicalTarget.moderationStatus === "shipped";
      if (!targetConfirmedShipped && canonicalTarget.linkedPackageId) {
        const [linkedPkg] = await tx
          .select({ id: packages.id, status: packages.status, shippedAt: packages.shippedAt })
          .from(packages)
          .where(eq(packages.id, canonicalTarget.linkedPackageId))
          .limit(1);
        if (linkedPkg && isConfirmedShippedPackage(linkedPkg, pendingSelfUpdatePkgId)) {
          targetConfirmedShipped = true;
        }
      }

      if (targetConfirmedShipped) {
        await enqueueSubscriberItemNotificationTx(tx, {
          projectId: project.id,
          itemId: sourceItem.id,
          voterHashes: voterHashesToMerge,
          eventKind: "duplicate_already_shipped",
          messageText: `Сделано в ${project.name}: ваше обращение #${sourceItem.publicNumber} объединено с уже выкаченным #${canonicalTarget.publicNumber} (${canonicalTarget.title}).`,
          dedupPrefix: `portal:dup_shipped:${sourceItem.id}`,
          now
        });
      }

      return {
        ok: true as const,
        item: toPublicPortalItemDto(updatedSource as unknown as Record<string, unknown>)
      };
    }

    if (input.action === "link_to_package") {
      const [pkg] = await tx
        .select()
        .from(packages)
        .where(and(eq(packages.id, input.package_id), eq(packages.projectId, project.id)))
        .for("update");

      if (!pkg) {
        return {
          ok: false as const,
          status: 404,
          code: "PACKAGE_NOT_FOUND",
          error: "Target package not found in this project"
        };
      }
      if (pkg.status === "CANCELLED") {
        return {
          ok: false as const,
          status: 409,
          code: "PACKAGE_CANCELLED",
          error: "Cannot link item to a cancelled package"
        };
      }
      if (isTechnicalPackageKey(pkg.key)) {
        return {
          ok: false as const,
          status: 400,
          code: "TECHNICAL_PACKAGE_HIDDEN",
          error: "Cannot link portal item to a technical auto-incident-* package"
        };
      }

      const [item] = await tx
        .select()
        .from(portalItems)
        .where(eq(portalItems.id, itemId))
        .for("update");
      if (!item) {
        return { ok: false as const, status: 404, code: "ITEM_NOT_FOUND", error: "Portal item not found" };
      }

      const alreadyShipped = isConfirmedShippedPackage(pkg, pendingSelfUpdatePkgId);
      const [updated] = await tx
        .update(portalItems)
        .set({
          linkedPackageId: pkg.id,
          moderationStatus: alreadyShipped ? "linked_to_queue" : "linked_to_queue",
          decisionNote:
            input.decision_note !== undefined
              ? input.decision_note === null
                ? null
                : redactor.redactString(input.decision_note)
              : item.decisionNote,
          updatedAt: now
        })
        .where(eq(portalItems.id, item.id))
        .returning();

      let finalRow = updated!;
      if (alreadyShipped) {
        await completePortalItemsOnPackageShipTx(tx, {
          projectId: project.id,
          packageId: pkg.id,
          projectName: project.name,
          publicTitle: pkg.publishedPublicTitle ?? undefined,
          now
        });
        const [reloaded] = await tx.select().from(portalItems).where(eq(portalItems.id, item.id));
        if (reloaded) finalRow = reloaded;
      }

      return {
        ok: true as const,
        item: toPublicPortalItemDto(finalRow as unknown as Record<string, unknown>)
      };
    }

    if (input.action === "queue_now") {
      const [item] = await tx
        .select()
        .from(portalItems)
        .where(eq(portalItems.id, itemId))
        .for("update");
      if (!item) {
        return { ok: false as const, status: 404, code: "ITEM_NOT_FOUND", error: "Portal item not found" };
      }
      if (item.linkedPackageId) {
        return {
          ok: false as const,
          status: 409,
          code: "ALREADY_LINKED_TO_QUEUE",
          error: "Обращение уже привязано к пакету очереди"
        };
      }

      const maskedTitle = maskPersonalData(item.title).masked;
      const maskedBody = maskPersonalData(item.body).masked;
      const safeTitle =
        redactor
          .redactString(maskedTitle)
          .replace(/[\r\n]+/g, " ")
          .trim()
          .slice(0, 160) || `Обращение #${item.publicNumber}`;
      const safeBody = redactor.redactString(maskedBody).trim();

      if (
        (detectPersonalData(safeTitle).hasPii || detectPersonalData(safeBody).hasPii) &&
        input.confirm_pii_checked !== true
      ) {
        return {
          ok: false as const,
          status: 400,
          code: "PII_CONFIRMATION_REQUIRED",
          error: "Residual personal data detected; verify and mask text manually before queueing"
        };
      }

      const baseKey = `${item.kind === "bug" ? "portal-bug" : "portal-idea"}-${item.publicNumber}`;
      let packageKey = baseKey;
      for (let suffix = 1; suffix <= 50; suffix += 1) {
        const candidateKey = suffix === 1 ? baseKey : `${baseKey}-${suffix}`;
        const [existingKeyRow] = await tx
          .select({ id: packages.id })
          .from(packages)
          .where(and(eq(packages.projectId, project.id), eq(packages.key, candidateKey)))
          .limit(1);
        if (!existingKeyRow) {
          packageKey = candidateKey;
          break;
        }
      }

      const priorityScore =
        input.priority_score ??
        (item.severity === "blocker" ? 100 : item.kind === "bug" ? 60 : 50);

      const metaLines: string[] = [];
      if (item.sourceScreen) {
        metaLines.push(
          `- Экран: ${redactor.redactString(item.sourceScreen).replace(/[\r\n]+/g, " ").trim()}`
        );
      }
      if (item.sourceVersion) {
        metaLines.push(
          `- Версия: ${redactor.redactString(item.sourceVersion).replace(/[\r\n]+/g, " ").trim()}`
        );
      }
      if (item.severity) metaLines.push(`- Критичность: ${item.severity}`);

      const quotedUserContext = quoteUntrustedPortalContextForPlan(safeBody || safeTitle);

      const inlinePlanMd = [
        `# ${safeTitle}`,
        "",
        `> **Что получим по итогу:** ${safeTitle}`,
        "",
        `## Обращение портала #${item.publicNumber} (${item.kind === "bug" ? "Баг" : "Идея"})`,
        quotedUserContext,
        ...(metaLines.length > 0 ? ["", ...metaLines] : []),
        "",
        "## Фаза 1. Реализация и модульные тесты - [ ]",
        `- Реализовать задачу по обращению #${item.publicNumber} и покрыть изменения тестами.`,
        "",
        "## Фаза 2. Проверка сборки и регрессии - [ ]",
        "- Прогнать проверку типов, линтер, сборку и тесты проекта без регрессий."
      ].join("\n");

      const isIdea = item.kind === "idea";
      const publicSummary = isIdea ? safeBody.slice(0, 300) || null : null;
      const shouldPublishCard = isIdea;

      const [createdPkg] = await tx
        .insert(packages)
        .values({
          projectId: project.id,
          key: packageKey,
          title: safeTitle,
          outcomeSummary: (safeBody || safeTitle).slice(0, 500),
          planPath: `inline://${packageKey}.md`,
          inlinePlanMd,
          draftPublicTitle: isIdea ? safeTitle : null,
          draftPublicSummary: isIdea ? publicSummary : null,
          publishedPublicTitle: shouldPublishCard ? safeTitle : null,
          publishedPublicSummary: shouldPublishCard ? publicSummary : null,
          publishedAt: shouldPublishCard ? now : null,
          status: "QUEUED",
          priorityScore,
          updatedAt: now
        })
        .returning();

      if (!createdPkg) {
        throw new Error("Failed to insert quick-queued package");
      }

      const [updatedItem] = await tx
        .update(portalItems)
        .set({
          linkedPackageId: createdPkg.id,
          visibility: isIdea ? "public" : "owner_only",
          moderationStatus: "linked_to_queue",
          decisionNote:
            input.decision_note !== undefined
              ? input.decision_note === null
                ? null
                : redactor.redactString(input.decision_note)
              : item.decisionNote,
          updatedAt: now
        })
        .where(eq(portalItems.id, item.id))
        .returning();

      return {
        ok: true as const,
        item: toPublicPortalItemDto(updatedItem as unknown as Record<string, unknown>),
        package: toPublicPackageDto(createdPkg as unknown as Record<string, unknown>)
      };
    }

    // promote_to_package
    if (isTechnicalPackageKey(input.package_key)) {
      return {
        ok: false as const,
        status: 400,
        code: "INVALID_PACKAGE_KEY",
        error: "Package key cannot use reserved auto-incident-* prefix"
      };
    }

    const textsToScan = [
      input.package_title,
      input.public_title ?? "",
      input.public_summary ?? "",
      input.inline_plan_md ?? ""
    ];
    for (const txt of textsToScan) {
      const pii = detectPersonalData(txt);
      if (pii.hasPii) {
        return {
          ok: false as const,
          status: 400,
          code: "PII_DETECTED",
          error: `Personal data (${pii.kinds.join(", ")}) detected in promoted package text`
        };
      }
    }

    const safeInlinePlan =
      input.inline_plan_md !== undefined ? redactor.redactString(input.inline_plan_md) : null;

    if (project.queueMode === "runner" && input.initial_status === "QUEUED") {
      const openPhases = parseOpenPhases(safeInlinePlan ?? "");
      if (openPhases.length < 1) {
        return {
          ok: false as const,
          status: 400,
          code: "NO_OPEN_PHASES",
          error: "Promoting directly to QUEUED on a runner project requires >= 1 open phase (`- [ ]`)"
        };
      }
    }

    const [dupPkg] = await tx
      .select({ id: packages.id })
      .from(packages)
      .where(and(eq(packages.projectId, project.id), eq(packages.key, input.package_key)))
      .limit(1);
    if (dupPkg) {
      return {
        ok: false as const,
        status: 409,
        code: "PACKAGE_KEY_EXISTS",
        error: `Package with key "${input.package_key}" already exists in this project`
      };
    }

    const [item] = await tx
      .select()
      .from(portalItems)
      .where(eq(portalItems.id, itemId))
      .for("update");
    if (!item) {
      return { ok: false as const, status: 404, code: "ITEM_NOT_FOUND", error: "Portal item not found" };
    }

    const isIdea = item.kind === "idea";
    const safeTitle = redactor.redactString(input.package_title);
    const safePublicTitle = input.public_title ? redactor.redactString(input.public_title) : null;
    const safePublicSummary = input.public_summary
      ? redactor.redactString(input.public_summary)
      : null;
    // Never copy raw bug title into publishedPublicTitle or auto-publish via project.portalAutoPublishCards
    const effectivePublicTitle = isIdea ? (safePublicTitle ?? safeTitle) : safePublicTitle;
    const shouldPublish = Boolean(input.publish_public_card && effectivePublicTitle);

    const [createdPkg] = await tx
      .insert(packages)
      .values({
        projectId: project.id,
        key: input.package_key,
        title: safeTitle,
        planPath: `inline://${input.package_key}.md`,
        inlinePlanMd: safeInlinePlan,
        draftPublicTitle: effectivePublicTitle,
        draftPublicSummary: safePublicSummary,
        publishedPublicTitle: shouldPublish ? effectivePublicTitle : null,
        publishedPublicSummary: shouldPublish ? safePublicSummary : null,
        publishedAt: shouldPublish ? now : null,
        status: input.initial_status,
        priorityScore: input.priority_score,
        updatedAt: now
      })
      .returning();

    if (!createdPkg) {
      throw new Error("Failed to insert promoted package");
    }

    const [updatedItem] = await tx
      .update(portalItems)
      .set({
        linkedPackageId: createdPkg.id,
        visibility: isIdea ? "public" : "owner_only",
        moderationStatus: "linked_to_queue",
        updatedAt: now
      })
      .where(eq(portalItems.id, item.id))
      .returning();

    return {
      ok: true as const,
      item: toPublicPortalItemDto(updatedItem as unknown as Record<string, unknown>),
      package: toPublicPackageDto(createdPkg as unknown as Record<string, unknown>)
    };
  });
}

export async function retryAdminPortalNotification(
  db: ShipQueueDb,
  notificationId: string
): Promise<
  | { ok: true; notification: PortalNotificationSummaryDto }
  | { ok: false; status: number; code: string; error: string }
> {
  const [updated] = await db
    .update(portalNotifications)
    .set({
      status: "pending",
      attempts: 0,
      leaseExpiresAt: null,
      lastError: null
    })
    .where(eq(portalNotifications.id, notificationId))
    .returning();

  if (!updated) {
    return {
      ok: false,
      status: 404,
      code: "NOTIFICATION_NOT_FOUND",
      error: "Notification not found"
    };
  }

  return {
    ok: true,
    notification: toPortalNotificationSummaryDto(updated as unknown as Record<string, unknown>)
  };
}

// --- CLI Mint Ticket ---

export const cliMintTicketBodySchema = z
  .object({
    project_slug: z
      .string()
      .trim()
      .min(1)
      .regex(/^[a-z0-9-]+$/),
    actor_uid: z.string().trim().min(1).max(128),
    role_label: z.string().trim().max(64).default(""),
    ttl_sec: z.number().int().min(10).max(300).default(300)
  })
  .strict();

export async function mintPortalBridgeTicketForCli(
  db: ShipQueueDb,
  input: z.infer<typeof cliMintTicketBodySchema>,
  now: Date = new Date()
): Promise<
  | { ok: true; ticket: string; slug: string; expires_at: string; bridge_path: string }
  | { ok: false; status: number; code: string; error: string }
> {
  const project = await getProjectBySlug(db, input.project_slug);
  if (!project) {
    return {
      ok: false,
      status: 404,
      code: "PROJECT_NOT_FOUND",
      error: `Project ${input.project_slug} not found`
    };
  }

  const [secretRow] = await db
    .select({ bridgeSecret: projectPortalSecrets.bridgeSecret })
    .from(projectPortalSecrets)
    .where(eq(projectPortalSecrets.projectId, project.id))
    .limit(1);

  if (!secretRow?.bridgeSecret) {
    return {
      ok: false,
      status: 409,
      code: "BRIDGE_SECRET_NOT_SET",
      error: `Project ${input.project_slug} has no portal bridge_secret configured`
    };
  }
  registerWebRedactedSecrets([secretRow.bridgeSecret]);

  const nowSec = Math.floor(now.getTime() / 1000);
  const exp = nowSec + input.ttl_sec;
  const jti = `sqt_${crypto.randomBytes(12).toString("hex")}`;
  const ticket = signPortalBridgeTicket(
    {
      slug: project.slug,
      actor_uid: input.actor_uid,
      role_label: input.role_label,
      exp,
      jti
    },
    secretRow.bridgeSecret,
    { nowSeconds: nowSec }
  );

  return {
    ok: true,
    ticket,
    slug: project.slug,
    expires_at: new Date(exp * 1000).toISOString(),
    bridge_path: `/api/portal/${encodeURIComponent(project.slug)}/bridge?sq_ticket=${encodeURIComponent(ticket)}`
  };
}

// --- Runner Notification Claim, Reaper, Cleanup & Report ---

export async function claimPortalNotificationsForRunner(
  db: ShipQueueDb,
  input: { limit?: number; leaseSec?: number },
  now: Date = new Date()
): Promise<{
  notifications: Array<{
    id: string;
    project_id: string;
    item_id: string | null;
    target_kind: "owner_telegram" | "subscriber_telegram";
    target_ref: string;
    event_kind: string;
    message_text: string;
    attempts: number;
  }>;
  cleaned: {
    tickets: number;
    rate_buckets: number;
    attachments: number;
  };
}> {
  const limit = Math.min(Math.max(input.limit ?? 20, 1), 50);
  const leaseSec = Math.min(Math.max(input.leaseSec ?? 60, 10), 300);
  const leaseUntil = new Date(now.getTime() + leaseSec * 1000);
  const cutoff90d = new Date(now.getTime() - ATTACHMENT_RETENTION_SHIPPED_DAYS * 24 * 3600 * 1000);
  const cutoff180d = new Date(
    now.getTime() - ATTACHMENT_RETENTION_PRIVATE_BUG_DAYS * 24 * 3600 * 1000
  );

  return db.transaction(async (tx) => {
    // 1. Reap expired 'sending' leases: attempts >= 3 -> 'failed', else back to 'pending'
    await tx.execute(sql`
      UPDATE portal_notifications
      SET
        status = CASE WHEN attempts >= 3 THEN 'failed' ELSE 'pending' END,
        lease_expires_at = NULL,
        last_error = CASE
          WHEN attempts >= 3 THEN COALESCE(last_error, 'Delivery lease expired after 3 attempts')
          ELSE last_error
        END
      WHERE status = 'sending'
        AND lease_expires_at IS NOT NULL
        AND lease_expires_at < ${now}
    `);

    // 2. Periodic cleanup of expired tickets, expired rate buckets, and aged attachments
    const deletedTickets = await tx
      .delete(portalConsumedTickets)
      .where(lt(portalConsumedTickets.expiresAt, now))
      .returning({ id: portalConsumedTickets.jtiHash });

    const deletedBuckets = await tx
      .delete(portalRateBuckets)
      .where(lt(portalRateBuckets.expiresAt, now))
      .returning({ id: portalRateBuckets.bucketKey });

    const agedItemRows = await tx
      .select({ id: portalItems.id })
      .from(portalItems)
      .where(
        or(
          and(
            inArray(portalItems.moderationStatus, ["shipped", "duplicate"]),
            lt(portalItems.updatedAt, cutoff90d)
          ),
          and(
            eq(portalItems.moderationStatus, "owner_only_accepted"),
            lt(portalItems.updatedAt, cutoff180d)
          )
        )
      );

    let deletedAttachmentsCount = 0;
    if (agedItemRows.length > 0) {
      const deletedAtts = await tx
        .delete(portalAttachments)
        .where(
          inArray(
            portalAttachments.itemId,
            agedItemRows.map((r) => r.id)
          )
        )
        .returning({ id: portalAttachments.id });
      deletedAttachmentsCount = deletedAtts.length;
    }

    // 3. Claim next pending notifications using SKIP LOCKED
    const locked = await tx.execute<{ id: string }>(sql`
      SELECT id
      FROM portal_notifications
      WHERE status = 'pending'
      ORDER BY created_at ASC
      LIMIT ${limit}
      FOR UPDATE SKIP LOCKED
    `);

    const claimedIds = locked.rows.map((r) => r.id);
    if (claimedIds.length === 0) {
      return {
        notifications: [],
        cleaned: {
          tickets: deletedTickets.length,
          rate_buckets: deletedBuckets.length,
          attachments: deletedAttachmentsCount
        }
      };
    }

    const claimedRows = await tx
      .update(portalNotifications)
      .set({
        status: "sending",
        attempts: sql`${portalNotifications.attempts} + 1`,
        leaseExpiresAt: leaseUntil
      })
      .where(inArray(portalNotifications.id, claimedIds))
      .returning();

    claimedRows.sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());

    return {
      notifications: claimedRows.map((n) => ({
        id: n.id,
        project_id: n.projectId,
        item_id: n.itemId,
        target_kind: n.targetKind,
        target_ref: n.targetRef,
        event_kind: n.eventKind,
        message_text: n.messageText,
        attempts: n.attempts
      })),
      cleaned: {
        tickets: deletedTickets.length,
        rate_buckets: deletedBuckets.length,
        attachments: deletedAttachmentsCount
      }
    };
  });
}

export async function reportPortalNotificationDelivery(
  db: ShipQueueDb,
  notificationId: string,
  input: { outcome: "sent" | "retry" | "failed"; error?: string | null },
  now: Date = new Date()
): Promise<
  | { ok: true; status: string }
  | { ok: false; status: number; code: string; error: string }
> {
  const redactor = getWebSecretRedactor();
  const safeError = input.error ? redactor.redactString(input.error).slice(0, 1000) : null;

  const [existing] = await db
    .select()
    .from(portalNotifications)
    .where(eq(portalNotifications.id, notificationId))
    .limit(1);

  if (!existing) {
    return { ok: false, status: 404, code: "NOTIFICATION_NOT_FOUND", error: "Notification not found" };
  }

  let nextStatus: "sent" | "pending" | "failed";
  if (input.outcome === "sent") {
    nextStatus = "sent";
  } else if (input.outcome === "failed" || existing.attempts >= 3) {
    nextStatus = "failed";
  } else {
    nextStatus = "pending";
  }

  await db
    .update(portalNotifications)
    .set({
      status: nextStatus,
      leaseExpiresAt: null,
      lastError: nextStatus === "sent" ? null : safeError,
      sentAt: nextStatus === "sent" ? now : existing.sentAt
    })
    .where(eq(portalNotifications.id, notificationId));

  return { ok: true, status: nextStatus };
}
