import { z } from "zod";
import { packageRunStatusSchema, type PackageRunStatus } from "./state-machine.js";

export const PROJECT_QUEUE_MODES = ["runner", "manual"] as const;
export type ProjectQueueMode = (typeof PROJECT_QUEUE_MODES)[number];
export const projectQueueModeSchema = z.enum(PROJECT_QUEUE_MODES);

export const PORTAL_ACCESS_MODES = ["disabled", "public", "team_bridge"] as const;
export type PortalAccessMode = (typeof PORTAL_ACCESS_MODES)[number];
export const portalAccessModeSchema = z.enum(PORTAL_ACCESS_MODES);

export const PORTAL_ITEM_KINDS = ["idea", "bug"] as const;
export type PortalItemKind = (typeof PORTAL_ITEM_KINDS)[number];
export const portalItemKindSchema = z.enum(PORTAL_ITEM_KINDS);

export const PORTAL_ITEM_SEVERITIES = ["blocker", "normal", "minor"] as const;
export type PortalItemSeverity = (typeof PORTAL_ITEM_SEVERITIES)[number];
export const portalItemSeveritySchema = z.enum(PORTAL_ITEM_SEVERITIES);

export const PORTAL_ITEM_VISIBILITIES = ["public", "owner_only"] as const;
export type PortalItemVisibility = (typeof PORTAL_ITEM_VISIBILITIES)[number];
export const portalItemVisibilitySchema = z.enum(PORTAL_ITEM_VISIBILITIES);

export const PORTAL_MODERATION_STATUSES = [
  "pending_triage",
  "approved_public",
  "owner_only_accepted",
  "linked_to_queue",
  "shipped",
  "duplicate",
  "declined"
] as const;
export type PortalModerationStatus = (typeof PORTAL_MODERATION_STATUSES)[number];
export const portalModerationStatusSchema = z.enum(PORTAL_MODERATION_STATUSES);

export const PORTAL_ATTACHMENT_MIMES = ["image/png", "image/jpeg", "image/webp"] as const;
export type PortalAttachmentMime = (typeof PORTAL_ATTACHMENT_MIMES)[number];
export const portalAttachmentMimeSchema = z.enum(PORTAL_ATTACHMENT_MIMES);

export const PORTAL_NOTIFICATION_TARGET_KINDS = [
  "owner_telegram",
  "subscriber_telegram"
] as const;
export type PortalNotificationTargetKind = (typeof PORTAL_NOTIFICATION_TARGET_KINDS)[number];

export const PORTAL_NOTIFICATION_STATUSES = [
  "pending",
  "sending",
  "sent",
  "failed"
] as const;
export type PortalNotificationStatus = (typeof PORTAL_NOTIFICATION_STATUSES)[number];

export const PORTAL_BUCKETS = ["now", "next", "done", "paused", "hidden"] as const;
export type PortalBucket = (typeof PORTAL_BUCKETS)[number];
export const portalBucketSchema = z.enum(PORTAL_BUCKETS);

export const MAX_PORTAL_TITLE_LENGTH = 160;
export const MAX_PORTAL_BODY_LENGTH = 4000;
export const MAX_PORTAL_PUBLIC_SUMMARY_LENGTH = 1000;
export const MIN_DECLINE_NOTE_LENGTH = 10;
export const MAX_PORTAL_ATTACHMENT_BYTES = 3 * 1024 * 1024;
export const MAX_PORTAL_ATTACHMENTS_PER_ITEM = 3;
export const MAX_PORTAL_MULTIPART_BYTES = 10 * 1024 * 1024;

export const TECHNICAL_PACKAGE_KEY_PREFIX = "auto-incident-";

export function isTechnicalPackageKey(key: string): boolean {
  return key.startsWith(TECHNICAL_PACKAGE_KEY_PREFIX);
}

export type DerivePortalBucketOptions =
  | {
      isPendingSelfUpdate?: boolean;
      shippedAt?: string | Date | null;
    }
  | string
  | Date
  | null;

/**
 * Exhaustive mapping from all 26 PackageRunStatus values to public roadmap buckets.
 * A SHIPPED package with an active pending_self_update or shippedAt === null stays in 'now' until verified.
 */
export function derivePortalBucket(
  status: PackageRunStatus,
  options?: DerivePortalBucketOptions
): PortalBucket {
  switch (status) {
    case "SHIPPED": {
      if (options === null) {
        return "now";
      }
      if (typeof options === "string" || options instanceof Date) {
        return "done";
      }
      if (options && typeof options === "object") {
        if (options.isPendingSelfUpdate) {
          return "now";
        }
        if ("shippedAt" in options && options.shippedAt === null) {
          return "now";
        }
      }
      return "done";
    }
    case "QUEUED":
      return "next";
    case "AUDITING":
    case "AWAITING_OWNER_INPUT":
    case "EXECUTING":
    case "VERIFYING":
    case "PREMERGE":
    case "READY_FOR_STAGING":
    case "STAGING":
    case "AWAITING_ACCEPTANCE":
    case "REVISION_QUEUED":
    case "AWAITING_OWNER_MIGRATION":
    case "SHIPPING":
    case "WAITING_QUOTA":
    case "WAITING_SCOPE":
      return "now";
    case "PAUSED":
    case "PAUSED_BUDGET":
    case "PAUSED_RECOVERY":
    case "CONFLICT_BLOCKED":
    case "NEEDS_RESCOPE":
    case "SHIP_LOCK_BUSY":
    case "DEPLOY_UNKNOWN":
    case "BLOCKED":
    case "FAILED":
      return "paused";
    case "DRAFT":
    case "CANCELLED":
      return "hidden";
    default: {
      const exhaustiveCheck: never = status;
      throw new Error(`Unhandled PackageRunStatus: ${String(exhaustiveCheck)}`);
    }
  }
}

export interface QueuePositionInput {
  id: string;
  key: string;
  priority_score: number;
  created_at: Date | string;
}

function toTimestampMs(value: Date | string): number {
  const ms = value instanceof Date ? value.getTime() : Date.parse(value);
  return Number.isFinite(ms) ? ms : 0;
}

/**
 * Canonical queue ordering comparator:
 * priority_score DESC, created_at ASC, key ASC.
 */
export function compareQueueOrder(a: QueuePositionInput, b: QueuePositionInput): number {
  if (a.priority_score !== b.priority_score) {
    return b.priority_score - a.priority_score;
  }
  const aTime = toTimestampMs(a.created_at);
  const bTime = toTimestampMs(b.created_at);
  if (aTime !== bTime) {
    return aTime - bTime;
  }
  if (a.key < b.key) return -1;
  if (a.key > b.key) return 1;
  return 0;
}

export function computeQueuePositions<T extends QueuePositionInput>(
  items: readonly T[]
): Array<T & { queue_position: number }> {
  const sorted = [...items].sort(compareQueueOrder);
  return sorted.map((item, idx) => ({
    ...item,
    queue_position: idx + 1
  }));
}

/**
 * Allowed status transitions for packages managed manually without an active runner run.
 */
export const MANUAL_PACKAGE_TRANSITIONS: Record<PackageRunStatus, readonly PackageRunStatus[]> = {
  DRAFT: ["QUEUED", "CANCELLED"],
  QUEUED: ["EXECUTING", "PAUSED", "CANCELLED"],
  AUDITING: [],
  AWAITING_OWNER_INPUT: [],
  EXECUTING: ["SHIPPED", "PAUSED", "QUEUED", "CANCELLED"],
  VERIFYING: [],
  PREMERGE: [],
  READY_FOR_STAGING: [],
  STAGING: [],
  AWAITING_ACCEPTANCE: [],
  REVISION_QUEUED: [],
  AWAITING_OWNER_MIGRATION: [],
  SHIPPING: [],
  SHIPPED: [],
  PAUSED: ["QUEUED", "EXECUTING", "CANCELLED"],
  PAUSED_BUDGET: ["QUEUED", "CANCELLED"],
  PAUSED_RECOVERY: ["QUEUED", "CANCELLED"],
  CONFLICT_BLOCKED: ["QUEUED", "CANCELLED"],
  NEEDS_RESCOPE: ["QUEUED", "CANCELLED"],
  SHIP_LOCK_BUSY: [],
  DEPLOY_UNKNOWN: [],
  BLOCKED: ["QUEUED", "EXECUTING", "CANCELLED"],
  FAILED: ["QUEUED", "CANCELLED"],
  CANCELLED: [],
  WAITING_QUOTA: [],
  WAITING_SCOPE: []
};

export function canManualPackageTransition(
  from: PackageRunStatus,
  to: PackageRunStatus
): boolean {
  return MANUAL_PACKAGE_TRANSITIONS[from].includes(to);
}

const MAX_SOURCE_SCREEN_LENGTH = 120;
const DANGEROUS_SCHEME_RE = /^(?:javascript|data|vbscript|file|blob|about):/i;

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) {
      return true;
    }
  }
  return false;
}

/**
 * Sanitizes `?from=` / `source_screen` to a safe relative path or screen identifier.
 * Rejects URLs with scheme/host, protocol-relative paths, CRLF/control chars, and `..` traversal.
 * Strips query strings and fragments so tokens or PII from host URLs are never persisted.
 */
export function sanitizeSourceScreen(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || hasControlChar(trimmed)) return null;
  if (trimmed.includes("://") || trimmed.includes("\\")) return null;
  if (trimmed.startsWith("//") || DANGEROUS_SCHEME_RE.test(trimmed)) return null;

  // Strip query string and fragment before validating path characters
  const stripped = trimmed.split(/[?#]/, 1)[0]?.trim() ?? "";
  if (!stripped || stripped.length > MAX_SOURCE_SCREEN_LENGTH) return null;
  if (stripped.startsWith("//")) return null;

  if (stripped.startsWith("/")) {
    const collapsed = stripped.replace(/\/{2,}/g, "/");
    if (!/^\/[A-Za-z0-9/._:~@-]*$/.test(collapsed)) return null;
    const segments = collapsed.split("/");
    if (segments.some((seg) => seg === "..")) return null;
    return collapsed;
  }

  // Non-slash-prefixed screen label (no colon to prevent scheme smuggling)
  if (!/^[A-Za-z0-9][A-Za-z0-9/._-]*$/.test(stripped)) return null;
  const segments = stripped.split("/");
  if (segments.some((seg) => seg === "..")) return null;
  return stripped;
}

export function sanitizeSourceVersion(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 64 || hasControlChar(trimmed)) return null;
  if (!/^[A-Za-z0-9._+-]+$/.test(trimmed)) return null;
  return trimmed;
}

// --- Input validation schemas ---

export const createPortalItemInputSchema = z
  .object({
    kind: portalItemKindSchema,
    title: z.string().trim().min(1).max(MAX_PORTAL_TITLE_LENGTH),
    body: z.string().trim().min(1).max(MAX_PORTAL_BODY_LENGTH),
    source_screen: z.string().max(256).nullable().optional(),
    source_version: z.string().max(64).nullable().optional(),
    severity: portalItemSeveritySchema.nullable().optional()
  })
  .strict();

export const portalSettingsPatchSchema = z
  .object({
    queue_mode: projectQueueModeSchema.optional(),
    portal_access_mode: portalAccessModeSchema.optional(),
    portal_auto_publish_cards: z.boolean().optional(),
    portal_tagline: z.string().trim().max(200).nullable().optional(),
    team_code: z.string().trim().min(4).max(128).nullable().optional(),
    rotate_bridge_secret: z.boolean().optional()
  })
  .strict();

export const publicCardPatchSchema = z
  .object({
    draft_public_title: z.string().trim().min(1).max(MAX_PORTAL_TITLE_LENGTH).nullable().optional(),
    draft_public_summary: z
      .string()
      .trim()
      .max(MAX_PORTAL_PUBLIC_SUMMARY_LENGTH)
      .nullable()
      .optional(),
    publish: z.boolean().optional(),
    unpublish: z.boolean().optional()
  })
  .strict();

export const manualPackageStatusSchema = z
  .object({
    to_status: packageRunStatusSchema,
    inline_plan_md: z.string().max(200_000).nullable().optional()
  })
  .strict();

export const triageDecisionInputSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("approve_public"), decision_note: z.string().trim().max(1000).nullable().optional() }).strict(),
  z.object({ action: z.literal("accept_private_bug"), decision_note: z.string().trim().max(1000).nullable().optional() }).strict(),
  z.object({ action: z.literal("decline"), decision_note: z.string().trim().min(MIN_DECLINE_NOTE_LENGTH).max(1000) }).strict(),
  z.object({ action: z.literal("mark_item_shipped"), decision_note: z.string().trim().max(1000).nullable().optional() }).strict(),
  z.object({ action: z.literal("mark_duplicate"), duplicate_of_item_id: z.string().uuid(), decision_note: z.string().trim().max(1000).nullable().optional() }).strict(),
  z.object({ action: z.literal("link_to_package"), package_id: z.string().uuid(), decision_note: z.string().trim().max(1000).nullable().optional() }).strict(),
  z.object({
    action: z.literal("queue_now"),
    priority_score: z.number().int().optional(),
    decision_note: z.string().trim().max(1000).nullable().optional(),
    confirm_pii_checked: z.boolean().optional()
  }).strict(),
  z.object({
    action: z.literal("promote_to_package"),
    package_key: z.string().trim().min(1).max(80).regex(/^[A-Za-z0-9._-]+$/),
    package_title: z.string().trim().min(1).max(160),
    public_title: z.string().trim().min(1).max(160).optional(),
    public_summary: z.string().trim().max(MAX_PORTAL_PUBLIC_SUMMARY_LENGTH).optional(),
    inline_plan_md: z.string().max(200_000).optional(),
    initial_status: z.enum(["DRAFT", "QUEUED"]).default("DRAFT"),
    priority_score: z.number().int().default(0),
    publish_public_card: z.boolean().default(false),
    confirm_pii_checked: z.literal(true)
  }).strict()
]);

// --- Strict Allowlist DTOs ---

function pick(record: Record<string, unknown>, snake: string, camel: string): unknown {
  if (snake in record) return record[snake];
  if (camel in record) return record[camel];
  return undefined;
}

function iso(value: unknown): string {
  if (value instanceof Date) return value.toISOString();
  if (typeof value === "string") return value;
  throw new TypeError("Expected Date or ISO string");
}

function nullableIso(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  return iso(value);
}

export interface PublicPortalProjectDto {
  id: string;
  slug: string;
  name: string;
  queue_mode: ProjectQueueMode;
  portal_access_mode: PortalAccessMode;
  portal_tagline: string | null;
}

export interface PublicRoadmapCardDto {
  id: string;
  title: string;
  summary: string | null;
  bucket: PortalBucket;
  queue_position: number | null;
  waiting_on_dependency: boolean;
  shipped_at: string | null;
  published_at: string | null;
  linked_items_count: number;
}

export interface PublicPortalAttachmentDto {
  id: string;
  item_id: string;
  mime_type: PortalAttachmentMime;
  size_bytes: number;
  created_at: string;
}

export interface PublicPortalItemDto {
  id: string;
  public_number: number;
  kind: PortalItemKind;
  title: string;
  body: string;
  source_screen: string | null;
  source_version: string | null;
  severity: PortalItemSeverity | null;
  visibility: PortalItemVisibility;
  moderation_status: PortalModerationStatus;
  decision_note: string | null;
  duplicate_of_item_id: string | null;
  linked_package_id: string | null;
  author_display_label: string | null;
  votes_count: number;
  viewer_has_voted: boolean;
  viewer_is_author: boolean;
  attachments: PublicPortalAttachmentDto[];
  created_at: string;
  updated_at: string;
}

export interface PortalNotificationSummaryDto {
  id: string;
  project_id: string;
  item_id: string | null;
  target_kind: PortalNotificationTargetKind;
  event_kind: string;
  status: PortalNotificationStatus;
  attempts: number;
  last_error: string | null;
  created_at: string;
  sent_at: string | null;
}

export function toPublicPortalProjectDto(
  row: Record<string, unknown>
): PublicPortalProjectDto {
  const queueMode = pick(row, "queue_mode", "queueMode");
  const accessMode = pick(row, "portal_access_mode", "portalAccessMode");
  const tagline = pick(row, "portal_tagline", "portalTagline");
  return {
    id: String(row.id),
    slug: String(row.slug),
    name: String(row.name),
    queue_mode: queueMode === "manual" ? "manual" : "runner",
    portal_access_mode:
      accessMode === "public" || accessMode === "team_bridge" ? accessMode : "disabled",
    portal_tagline: tagline == null ? null : String(tagline)
  };
}

export function toPublicRoadmapCardDto(row: Record<string, unknown>): PublicRoadmapCardDto {
  const summary = pick(row, "summary", "summary");
  const queuePos = pick(row, "queue_position", "queuePosition");
  const waiting = pick(row, "waiting_on_dependency", "waitingOnDependency");
  const shippedAt = pick(row, "shipped_at", "shippedAt");
  const publishedAt = pick(row, "published_at", "publishedAt");
  const linkedCount = pick(row, "linked_items_count", "linkedItemsCount");
  return {
    id: String(row.id),
    title: String(row.title),
    summary: summary == null ? null : String(summary),
    bucket: String(row.bucket) as PortalBucket,
    queue_position: queuePos == null ? null : Number(queuePos),
    waiting_on_dependency: Boolean(waiting),
    shipped_at: nullableIso(shippedAt),
    published_at: nullableIso(publishedAt),
    linked_items_count: Number(linkedCount ?? 0)
  };
}

export function toPublicPortalAttachmentDto(
  row: Record<string, unknown>
): PublicPortalAttachmentDto {
  return {
    id: String(row.id),
    item_id: String(pick(row, "item_id", "itemId")),
    mime_type: String(pick(row, "mime_type", "mimeType")) as PortalAttachmentMime,
    size_bytes: Number(pick(row, "size_bytes", "sizeBytes")),
    created_at: iso(pick(row, "created_at", "createdAt"))
  };
}

export function toPublicPortalItemDto(row: Record<string, unknown>): PublicPortalItemDto {
  const sourceScreen = pick(row, "source_screen", "sourceScreen");
  const sourceVersion = pick(row, "source_version", "sourceVersion");
  const severity = pick(row, "severity", "severity");
  const decisionNote = pick(row, "decision_note", "decisionNote");
  const duplicateOf = pick(row, "duplicate_of_item_id", "duplicateOfItemId");
  const linkedPkg = pick(row, "linked_package_id", "linkedPackageId");
  const authorLabel = pick(row, "author_display_label", "authorDisplayLabel");
  const rawAttachments = pick(row, "attachments", "attachments");
  const attachments = Array.isArray(rawAttachments)
    ? rawAttachments.map((att) => toPublicPortalAttachmentDto(att as Record<string, unknown>))
    : [];

  return {
    id: String(row.id),
    public_number: Number(pick(row, "public_number", "publicNumber")),
    kind: String(row.kind) as PortalItemKind,
    title: String(row.title),
    body: String(row.body),
    source_screen: sourceScreen == null ? null : String(sourceScreen),
    source_version: sourceVersion == null ? null : String(sourceVersion),
    severity: severity == null ? null : (String(severity) as PortalItemSeverity),
    visibility: String(row.visibility) as PortalItemVisibility,
    moderation_status: String(
      pick(row, "moderation_status", "moderationStatus")
    ) as PortalModerationStatus,
    decision_note: decisionNote == null ? null : String(decisionNote),
    duplicate_of_item_id: duplicateOf == null ? null : String(duplicateOf),
    linked_package_id: linkedPkg == null ? null : String(linkedPkg),
    author_display_label: authorLabel == null ? null : String(authorLabel),
    votes_count: Number(pick(row, "votes_count", "votesCount") ?? 1),
    viewer_has_voted: Boolean(pick(row, "viewer_has_voted", "viewerHasVoted")),
    viewer_is_author: Boolean(pick(row, "viewer_is_author", "viewerIsAuthor")),
    attachments,
    created_at: iso(pick(row, "created_at", "createdAt")),
    updated_at: iso(pick(row, "updated_at", "updatedAt"))
  };
}

export function toPortalNotificationSummaryDto(
  row: Record<string, unknown>
): PortalNotificationSummaryDto {
  const itemId = pick(row, "item_id", "itemId");
  const lastError = pick(row, "last_error", "lastError");
  return {
    id: String(row.id),
    project_id: String(pick(row, "project_id", "projectId")),
    item_id: itemId == null ? null : String(itemId),
    target_kind: String(pick(row, "target_kind", "targetKind")) as PortalNotificationTargetKind,
    event_kind: String(pick(row, "event_kind", "eventKind")),
    status: String(row.status) as PortalNotificationStatus,
    attempts: Number(row.attempts ?? 0),
    last_error: lastError == null ? null : String(lastError),
    created_at: iso(pick(row, "created_at", "createdAt")),
    sent_at: nullableIso(pick(row, "sent_at", "sentAt"))
  };
}
