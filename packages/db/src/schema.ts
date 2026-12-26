import {
  type AnyPgColumn,
  bigint,
  bigserial,
  boolean,
  check,
  customType,
  date,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid
} from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import type {
  PackageRunStatus,
  PortalAccessMode,
  PortalAttachmentMime,
  PortalItemKind,
  PortalItemSeverity,
  PortalItemVisibility,
  PortalModerationStatus,
  PortalNotificationStatus,
  PortalNotificationTargetKind,
  PremergeVerdict,
  ProjectQueueMode,
  RunArtifactKind,
  SystemIncidentCategory,
  SystemIncidentStatus
} from "@shipqueue/contracts";

const bytea = customType<{ data: Buffer; driverData: Buffer }>({
  dataType() {
    return "bytea";
  }
});

const STATUS_CHECK_SQL = sql`status IN (
  'DRAFT','QUEUED','AUDITING','AWAITING_OWNER_INPUT','EXECUTING','VERIFYING',
  'PREMERGE','READY_FOR_STAGING','STAGING','AWAITING_ACCEPTANCE','REVISION_QUEUED',
  'AWAITING_OWNER_MIGRATION','SHIPPING','SHIPPED','PAUSED','PAUSED_BUDGET',
  'PAUSED_RECOVERY','CONFLICT_BLOCKED','NEEDS_RESCOPE','SHIP_LOCK_BUSY',
  'DEPLOY_UNKNOWN','BLOCKED','FAILED','CANCELLED','WAITING_QUOTA','WAITING_SCOPE'
)`;

export const projects = pgTable(
  "projects",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    slug: text("slug").notNull().unique(),
    name: text("name").notNull(),
    stageUrlTemplate: text("stage_url_template"),
    activeStagingRunId: uuid("active_staging_run_id"),
    lastEventSeq: bigint("last_event_seq", { mode: "number" }).notNull().default(0),
    queueMode: text("queue_mode").$type<ProjectQueueMode>().notNull().default("runner"),
    portalAccessMode: text("portal_access_mode")
      .$type<PortalAccessMode>()
      .notNull()
      .default("disabled"),
    portalTeamCodeHash: text("portal_team_code_hash"),
    portalAutoPublishCards: boolean("portal_auto_publish_cards").notNull().default(false),
    portalTagline: text("portal_tagline"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow()
  },
  () => [
    check("projects_queue_mode_check", sql`queue_mode IN ('runner', 'manual')`),
    check(
      "projects_portal_access_mode_check",
      sql`portal_access_mode IN ('disabled', 'public', 'team_bridge')`
    )
  ]
);

export const packages = pgTable(
  "packages",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    key: text("key").notNull(),
    title: text("title").notNull(),
    outcomeSummary: text("outcome_summary"),
    planPath: text("plan_path").notNull(),
    auditPath: text("audit_path"),
    inlinePlanMd: text("inline_plan_md"),
    draftPublicTitle: text("draft_public_title"),
    draftPublicSummary: text("draft_public_summary"),
    publishedPublicTitle: text("published_public_title"),
    publishedPublicSummary: text("published_public_summary"),
    publishedAt: timestamp("published_at", { withTimezone: true }),
    shippedAt: timestamp("shipped_at", { withTimezone: true }),
    status: text("status").$type<PackageRunStatus>().notNull().default("DRAFT"),
    priorityScore: integer("priority_score").notNull().default(0),
    destructiveGate: boolean("destructive_gate").notNull().default(false),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow()
  },
  (table) => [
    unique("packages_project_id_key_key").on(table.projectId, table.key),
    index("packages_project_status_priority_idx").on(
      table.projectId,
      table.status,
      sql`${table.priorityScore} DESC`
    ),
    check("packages_status_check", STATUS_CHECK_SQL)
  ]
);

export const packageDependencies = pgTable(
  "package_dependencies",
  {
    packageId: uuid("package_id")
      .notNull()
      .references(() => packages.id, { onDelete: "cascade" }),
    dependsOnPackageId: uuid("depends_on_package_id")
      .notNull()
      .references(() => packages.id, { onDelete: "cascade" })
  },
  (table) => [
    primaryKey({ columns: [table.packageId, table.dependsOnPackageId] }),
    index("package_dependencies_depends_on_idx").on(table.dependsOnPackageId),
    check("package_dependencies_no_self_dep", sql`${table.packageId} <> ${table.dependsOnPackageId}`)
  ]
);

export const externalGates = pgTable(
  "external_gates",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    packageId: uuid("package_id")
      .notNull()
      .references(() => packages.id, { onDelete: "cascade" }),
    label: text("label").notNull(),
    description: text("description"),
    defaultDecision: text("default_decision"),
    optionsJson: jsonb("options_json")
      .$type<string[]>()
      .notNull()
      .default(sql`'[]'::jsonb`),
    status: text("status").$type<"pending" | "satisfied">().notNull().default("pending"),
    satisfiedBy: text("satisfied_by"),
    satisfiedAt: timestamp("satisfied_at", { withTimezone: true }),
    resolutionNote: text("resolution_note"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow()
  },
  () => [check("external_gates_status_check", sql`status IN ('pending', 'satisfied')`)]
);

export const runners = pgTable("runners", {
  id: uuid("id").defaultRandom().primaryKey(),
  name: text("name").notNull().unique(),
  tokenHash: text("token_hash").notNull().unique(),
  lastSeenAt: timestamp("last_seen_at", { withTimezone: true }),
  revokedAt: timestamp("revoked_at", { withTimezone: true }),
  gitSha: text("git_sha"),
  bootId: text("boot_id"),
  lastReconcileOkAt: timestamp("last_reconcile_ok_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow()
});

export const adminSessions = pgTable(
  "admin_sessions",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    tokenHash: text("token_hash").notNull().unique(),
    csrfTokenHash: text("csrf_token_hash").notNull(),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    lastSeenAt: timestamp("last_seen_at", { withTimezone: true }),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow()
  },
  (table) => [index("admin_sessions_expires_at_idx").on(table.expiresAt)]
);

export const runs = pgTable(
  "runs",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    packageId: uuid("package_id")
      .notNull()
      .references(() => packages.id, { onDelete: "cascade" }),
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    status: text("status").$type<PackageRunStatus>().notNull(),
    attemptNo: integer("attempt_no").notNull().default(1),
    revisionNo: integer("revision_no").notNull().default(0),
    runnerId: uuid("runner_id").references(() => runners.id, { onDelete: "set null" }),
    leaseExpiresAt: timestamp("lease_expires_at", { withTimezone: true }),
    activePgid: integer("active_pgid"),
    baseTrunkSha: text("base_trunk_sha"),
    headCommitSha: text("head_commit_sha"),
    stageVerifiedSha: text("stage_verified_sha"),
    planSha256: text("plan_sha256"),
    stageUrl: text("stage_url"),
    rollbackTargetSha: text("rollback_target_sha"),
    minCompatibleRollbackSha: text("min_compatible_rollback_sha"),
    hasContractMigration: boolean("has_contract_migration").notNull().default(false),
    premergeVerdictJson: jsonb("premerge_verdict_json").$type<PremergeVerdict | null>(),
    quotaOriginStatus: text("quota_origin_status").$type<PackageRunStatus | null>(),
    resumeAt: timestamp("resume_at", { withTimezone: true }),
    activePoolId: text("active_pool_id"),
    activeModel: text("active_model"),
    executorFamiliesJson: jsonb("executor_families_json")
      .$type<string[]>()
      .notNull()
      .default(sql`'[]'::jsonb`),
    scopeFilesJson: jsonb("scope_files_json").$type<string[] | null>(),
    tier: text("tier").$type<"standard" | "complex">().notNull().default("standard"),
    localEligible: boolean("local_eligible").notNull().default(false),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow()
  },
  (table) => [
    check("runs_status_check", STATUS_CHECK_SQL),
    uniqueIndex("runs_one_active_per_package_uniq")
      .on(table.packageId)
      .where(
        sql`status NOT IN ('SHIPPED', 'FAILED', 'BLOCKED', 'PAUSED', 'CANCELLED', 'NEEDS_RESCOPE')`
      ),
    uniqueIndex("runs_one_shipping_per_project_uniq")
      .on(table.projectId)
      .where(
        sql`status IN ('SHIPPING', 'AWAITING_OWNER_MIGRATION', 'DEPLOY_UNKNOWN', 'SHIP_LOCK_BUSY')`
      )
  ]
);

export const runPhases = pgTable(
  "run_phases",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    runId: uuid("run_id")
      .notNull()
      .references(() => runs.id, { onDelete: "cascade" }),
    phaseIndex: integer("phase_index").notNull(),
    title: text("title").notNull(),
    status: text("status").notNull(),
    executorModel: text("executor_model"),
    reviewerModel: text("reviewer_model"),
    commitSha: text("commit_sha"),
    durationMs: integer("duration_ms"),
    inputTokens: integer("input_tokens"),
    outputTokens: integer("output_tokens"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow()
  },
  (table) => [unique("run_phases_run_id_phase_index_key").on(table.runId, table.phaseIndex)]
);

export const stepCheckpoints = pgTable(
  "step_checkpoints",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    runId: uuid("run_id")
      .notNull()
      .references(() => runs.id, { onDelete: "cascade" }),
    stepKey: text("step_key").notNull(),
    commitSha: text("commit_sha"),
    payloadJson: jsonb("payload_json").$type<Record<string, unknown> | null>(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow()
  },
  (table) => [unique("step_checkpoints_run_id_step_key_key").on(table.runId, table.stepKey)]
);

export const revisionDrafts = pgTable("revision_drafts", {
  runId: uuid("run_id")
    .primaryKey()
    .references(() => runs.id, { onDelete: "cascade" }),
  chatId: text("chat_id").notNull(),
  itemsJson: jsonb("items_json").$type<unknown[]>().notNull().default(sql`'[]'::jsonb`),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow()
});

export const runEvents = pgTable(
  "run_events",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    runId: uuid("run_id")
      .notNull()
      .references(() => runs.id, { onDelete: "cascade" }),
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    seq: bigint("seq", { mode: "number" }).notNull(),
    eventType: text("event_type").notNull(),
    level: text("level").notNull().default("info"),
    message: text("message").notNull(),
    payloadJson: jsonb("payload_json").$type<Record<string, unknown> | null>(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow()
  },
  (table) => [
    unique("run_events_project_id_seq_key").on(table.projectId, table.seq),
    index("run_events_run_seq_idx").on(table.runId, table.seq)
  ]
);

export const ownerDecisions = pgTable("owner_decisions", {
  id: uuid("id").defaultRandom().primaryKey(),
  runId: uuid("run_id")
    .notNull()
    .references(() => runs.id, { onDelete: "cascade" }),
  decisionType: text("decision_type").notNull(),
  expectedCommitSha: text("expected_commit_sha"),
  idempotencyKey: text("idempotency_key").notNull().unique(),
  actor: text("actor").notNull(),
  source: text("source").notNull(),
  comment: text("comment"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow()
});

export const providerHealth = pgTable(
  "provider_health",
  {
    poolId: text("pool_id").primaryKey(),
    adapter: text("adapter").notNull(),
    family: text("family").notNull(),
    status: text("status")
      .$type<"healthy" | "cooldown" | "exhausted" | "disabled">()
      .notNull(),
    cooldownUntil: timestamp("cooldown_until", { withTimezone: true }),
    remaining5hPct: integer("remaining_5h_pct"),
    remainingWeeklyPct: integer("remaining_weekly_pct"),
    consecutiveFailures: integer("consecutive_failures").notNull().default(0),
    lastError: text("last_error"),
    lastProbeAt: timestamp("last_probe_at", { withTimezone: true }),
    probeRequestedAt: timestamp("probe_requested_at", { withTimezone: true }),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow()
  },
  () => [
    check(
      "provider_health_status_check",
      sql`status IN ('healthy', 'cooldown', 'exhausted', 'disabled')`
    )
  ]
);

export const runArtifacts = pgTable(
  "run_artifacts",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    runId: uuid("run_id")
      .notNull()
      .references(() => runs.id, { onDelete: "cascade" }),
    kind: text("kind").$type<RunArtifactKind>().notNull(),
    mimeType: text("mime_type").$type<"image/png">().notNull(),
    sizeBytes: integer("size_bytes").notNull(),
    contentBytes: bytea("content_bytes").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow()
  },
  (table) => [
    index("run_artifacts_run_id_idx").on(table.runId, sql`${table.createdAt} DESC`),
    check("run_artifacts_kind_check", sql`kind IN ('screenshot_desktop', 'screenshot_mobile')`),
    check("run_artifacts_mime_type_check", sql`mime_type = 'image/png'`),
    check("run_artifacts_size_bytes_check", sql`size_bytes > 0 AND size_bytes <= 5242880`)
  ]
);

export const systemIncidents = pgTable(
  "system_incidents",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    signature: text("signature").notNull().unique(),
    category: text("category").$type<SystemIncidentCategory>().notNull(),
    status: text("status").$type<SystemIncidentStatus>().notNull(),
    occurrences: integer("occurrences").notNull().default(1),
    firstSeenAt: timestamp("first_seen_at", { withTimezone: true }).notNull().defaultNow(),
    lastSeenAt: timestamp("last_seen_at", { withTimezone: true }).notNull().defaultNow(),
    sampleRunId: uuid("sample_run_id").references(() => runs.id, { onDelete: "set null" }),
    redactedContextJson: jsonb("redacted_context_json").$type<Record<string, unknown> | null>(),
    fixPackageId: uuid("fix_package_id").references(() => packages.id, { onDelete: "set null" }),
    fixRunId: uuid("fix_run_id").references(() => runs.id, { onDelete: "set null" }),
    cooldownUntil: timestamp("cooldown_until", { withTimezone: true }),
    resolutionNote: text("resolution_note")
  },
  (table) => [
    uniqueIndex("system_incidents_fix_package_uniq")
      .on(table.fixPackageId)
      .where(sql`fix_package_id IS NOT NULL`),
    index("system_incidents_last_seen_idx").on(sql`${table.lastSeenAt} DESC`),
    check(
      "system_incidents_category_check",
      sql`category IN ('adapter_parse','quota_pattern','git_worktree','runner_crash','circuit_breaker','deploy_contract','other')`
    ),
    check(
      "system_incidents_status_check",
      sql`status IN ('open','fix_in_progress','ready_for_approval','applied','rolled_back','ignored')`
    )
  ]
);

export const selfImproveDailyQuota = pgTable("self_improve_daily_quota", {
  dayUtc: date("day_utc", { mode: "string" }).primaryKey(),
  count: integer("count").notNull().default(0)
});

export const systemState = pgTable("system_state", {
  key: text("key").primaryKey(),
  valueJson: jsonb("value_json").$type<Record<string, unknown>>().notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow()
});

export const portalItemCounters = pgTable("portal_item_counters", {
  projectId: uuid("project_id")
    .primaryKey()
    .references(() => projects.id, { onDelete: "cascade" }),
  lastNo: integer("last_no").notNull().default(0)
});

export const projectPortalSecrets = pgTable("project_portal_secrets", {
  projectId: uuid("project_id")
    .primaryKey()
    .references(() => projects.id, { onDelete: "cascade" }),
  bridgeSecret: text("bridge_secret").notNull(),
  rotatedAt: timestamp("rotated_at", { withTimezone: true }).notNull().defaultNow()
});

export const portalConsumedTickets = pgTable(
  "portal_consumed_tickets",
  {
    jtiHash: text("jti_hash").primaryKey(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull()
  },
  (table) => [index("portal_consumed_tickets_expires_at_idx").on(table.expiresAt)]
);

export const portalRateBuckets = pgTable(
  "portal_rate_buckets",
  {
    bucketKey: text("bucket_key").primaryKey(),
    hits: integer("hits").notNull().default(0),
    bytesTotal: bigint("bytes_total", { mode: "number" }).notNull().default(0),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull()
  },
  (table) => [index("portal_rate_buckets_expires_at_idx").on(table.expiresAt)]
);

export const portalItems = pgTable(
  "portal_items",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    publicNumber: integer("public_number").notNull(),
    kind: text("kind").$type<PortalItemKind>().notNull(),
    title: text("title").notNull(),
    body: text("body").notNull(),
    sourceScreen: text("source_screen"),
    sourceVersion: text("source_version"),
    severity: text("severity").$type<PortalItemSeverity | null>(),
    visibility: text("visibility").$type<PortalItemVisibility>().notNull(),
    moderationStatus: text("moderation_status").$type<PortalModerationStatus>().notNull(),
    decisionNote: text("decision_note"),
    duplicateOfItemId: uuid("duplicate_of_item_id").references(
      (): AnyPgColumn => portalItems.id,
      { onDelete: "set null" }
    ),
    linkedPackageId: uuid("linked_package_id").references(() => packages.id, {
      onDelete: "set null"
    }),
    authorVoterHash: text("author_voter_hash").notNull(),
    authorDisplayLabel: text("author_display_label"),
    votesCount: integer("votes_count").notNull().default(1),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow()
  },
  (table) => [
    unique("portal_items_project_id_public_number_key").on(table.projectId, table.publicNumber),
    index("portal_items_project_kind_status_votes_idx").on(
      table.projectId,
      table.kind,
      table.moderationStatus,
      sql`${table.votesCount} DESC`,
      sql`${table.id} DESC`
    ),
    index("portal_items_project_kind_status_created_idx").on(
      table.projectId,
      table.kind,
      table.moderationStatus,
      sql`${table.createdAt} DESC`,
      sql`${table.id} DESC`
    ),
    index("portal_items_project_author_created_idx").on(
      table.projectId,
      table.authorVoterHash,
      sql`${table.createdAt} DESC`,
      sql`${table.id} DESC`
    ),
    index("portal_items_linked_package_idx")
      .on(table.linkedPackageId)
      .where(sql`linked_package_id IS NOT NULL`),
    index("portal_items_duplicate_of_idx")
      .on(table.duplicateOfItemId)
      .where(sql`duplicate_of_item_id IS NOT NULL`),
    check("portal_items_kind_check", sql`kind IN ('idea', 'bug')`),
    check("portal_items_title_len_check", sql`char_length(title) <= 160`),
    check("portal_items_body_len_check", sql`char_length(body) <= 4000`),
    check(
      "portal_items_severity_check",
      sql`severity IS NULL OR severity IN ('blocker', 'normal', 'minor')`
    ),
    check("portal_items_visibility_check", sql`visibility IN ('public', 'owner_only')`),
    check(
      "portal_items_moderation_status_check",
      sql`moderation_status IN ('pending_triage', 'approved_public', 'owner_only_accepted', 'linked_to_queue', 'shipped', 'duplicate', 'declined')`
    ),
    check(
      "portal_items_no_self_duplicate_check",
      sql`duplicate_of_item_id IS NULL OR duplicate_of_item_id <> id`
    ),
    check(
      "portal_items_decline_note_check",
      sql`moderation_status <> 'declined' OR char_length(btrim(coalesce(decision_note, ''))) >= 10`
    )
  ]
);

export const portalVotes = pgTable(
  "portal_votes",
  {
    itemId: uuid("item_id")
      .notNull()
      .references(() => portalItems.id, { onDelete: "cascade" }),
    voterHash: text("voter_hash").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow()
  },
  (table) => [primaryKey({ columns: [table.itemId, table.voterHash] })]
);

export const portalAttachments = pgTable(
  "portal_attachments",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    itemId: uuid("item_id")
      .notNull()
      .references(() => portalItems.id, { onDelete: "cascade" }),
    mimeType: text("mime_type").$type<PortalAttachmentMime>().notNull(),
    sizeBytes: integer("size_bytes").notNull(),
    sha256: text("sha256").notNull(),
    contentBytes: bytea("content_bytes").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow()
  },
  (table) => [
    index("portal_attachments_item_id_idx").on(table.itemId),
    check(
      "portal_attachments_mime_type_check",
      sql`mime_type IN ('image/png', 'image/jpeg', 'image/webp')`
    ),
    check("portal_attachments_size_bytes_check", sql`size_bytes > 0 AND size_bytes <= 3145728`)
  ]
);

export const portalSubscriptions = pgTable("portal_subscriptions", {
  id: uuid("id").defaultRandom().primaryKey(),
  voterHash: text("voter_hash").notNull().unique(),
  telegramLinkTokenHash: text("telegram_link_token_hash").unique(),
  telegramLinkTokenExpiresAt: timestamp("telegram_link_token_expires_at", {
    withTimezone: true
  }),
  telegramChatId: text("telegram_chat_id"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  linkedAt: timestamp("linked_at", { withTimezone: true })
});

export const portalNotifications = pgTable(
  "portal_notifications",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    itemId: uuid("item_id").references(() => portalItems.id, { onDelete: "cascade" }),
    targetKind: text("target_kind").$type<PortalNotificationTargetKind>().notNull(),
    targetRef: text("target_ref").notNull(),
    eventKind: text("event_kind").notNull(),
    messageText: text("message_text").notNull(),
    dedupKey: text("dedup_key").notNull().unique(),
    status: text("status").$type<PortalNotificationStatus>().notNull().default("pending"),
    attempts: integer("attempts").notNull().default(0),
    leaseExpiresAt: timestamp("lease_expires_at", { withTimezone: true }),
    lastError: text("last_error"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    sentAt: timestamp("sent_at", { withTimezone: true })
  },
  (table) => [
    index("portal_notifications_dispatch_idx").on(
      table.status,
      table.leaseExpiresAt,
      sql`${table.createdAt} ASC`
    ),
    check(
      "portal_notifications_target_kind_check",
      sql`target_kind IN ('owner_telegram', 'subscriber_telegram')`
    ),
    check(
      "portal_notifications_status_check",
      sql`status IN ('pending', 'sending', 'sent', 'failed')`
    )
  ]
);

export const schema = {
  projects,
  packages,
  packageDependencies,
  externalGates,
  runners,
  adminSessions,
  runs,
  runPhases,
  runArtifacts,
  stepCheckpoints,
  revisionDrafts,
  runEvents,
  ownerDecisions,
  providerHealth,
  systemIncidents,
  selfImproveDailyQuota,
  systemState,
  portalItemCounters,
  projectPortalSecrets,
  portalConsumedTickets,
  portalRateBuckets,
  portalItems,
  portalVotes,
  portalAttachments,
  portalSubscriptions,
  portalNotifications
};
