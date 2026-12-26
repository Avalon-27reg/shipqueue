import crypto from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { and, desc, eq, inArray, isNotNull, ne, or, sql } from "drizzle-orm";
import {
  SELF_IMPROVE_MODIFIABLE_FILES,
  SELF_IMPROVE_NEW_TEST_DIRS,
  SELF_IMPROVE_PACKAGE_PREFIX,
  SELF_IMPROVE_PROJECT_SLUG,
  toPublicPackageDto,
  toPublicSystemIncidentDto,
  WORKING_STATES_FOR_RECOVERY,
  type PackageRunStatus,
  type PendingSelfUpdateState,
  type PublicPackageDto,
  type PublicSystemIncidentDto,
  type QueuePausedStateSnapshot,
  type SystemIncidentCategory
} from "@shipqueue/contracts";
import { resolveRuntimeGitSha } from "@shipqueue/contracts/runtime-git-sha";
import {
  appendRunEventTx,
  completePortalItemsOnPackageShipTx,
  packages,
  projects,
  runners,
  runs,
  systemIncidents,
  systemState,
  unlinkPortalItemsOnPackageCancelTx,
  type ShipQueueDb
} from "@shipqueue/db";
import { z } from "zod";
import { getWebSecretRedactor } from "./auth";

export const SYSTEM_STATE_DRAINING_KEY = "draining";
export const SYSTEM_STATE_PENDING_SELF_UPDATE_KEY = "pending_self_update";
export const SYSTEM_STATE_QUEUE_PAUSED_KEY = "queue_paused";
export type { QueuePausedStateSnapshot };
const SELF_IMPROVE_COOLDOWN_HOURS = 72;

const ACTIVE_CONCURRENCY_STATUSES: readonly PackageRunStatus[] = [
  ...WORKING_STATES_FOR_RECOVERY,
  "SHIPPING"
];

type DbOrTx = Pick<ShipQueueDb, "select" | "insert" | "update" | "delete" | "execute">;
type DbTx = Parameters<Parameters<ShipQueueDb["transaction"]>[0]>[0];

export const systemIncidentCategorySchema = z.enum([
  "adapter_parse",
  "quota_pattern",
  "git_worktree",
  "runner_crash",
  "circuit_breaker",
  "deploy_contract",
  "other"
]);

export const enqueueIncidentFixBodySchema = z
  .object({
    signature: z.string().trim().min(1).max(200),
    category: systemIncidentCategorySchema,
    sample_run_id: z.string().uuid().nullable().optional(),
    sample_package_key: z.string().trim().min(1).max(200).nullable().optional(),
    redacted_context_json: z.record(z.unknown()).nullable().optional(),
    threshold: z.number().int().min(1).max(20).default(2),
    daily_limit: z.number().int().min(1).max(20).default(2)
  })
  .strict();

export const setDrainingBodySchema = z
  .object({
    draining: z.boolean(),
    timeout_minutes: z.number().int().min(1).max(60).default(15),
    reason: z.string().trim().max(500).optional()
  })
  .strict();

export const setQueuePausedBodySchema = z
  .object({
    paused: z.boolean(),
    reason: z.string().trim().max(500).nullable().optional(),
    actor: z.string().trim().min(1).max(200).optional()
  })
  .strict();

export const pendingSelfUpdateInputSchema = z
  .object({
    prev_sha: z.string().trim().min(7).max(64),
    new_sha: z.string().trim().min(7).max(64),
    release_dir: z.string().trim().min(1).max(500),
    prev_boot_id: z.string().trim().min(1).max(200).nullable().optional()
  })
  .strict();

export const selfUpdateReportBodySchema = z
  .object({
    run_id: z.string().uuid(),
    outcome: z.enum(["verified", "rolled_back"]),
    prev_sha: z.string().trim().min(7).max(64),
    new_sha: z.string().trim().min(7).max(64),
    reason: z.string().trim().max(2000).optional()
  })
  .strict();

export interface DrainingStateSnapshot {
  draining: boolean;
  expires_at: string | null;
  reason: string | null;
  updated_by_runner_id: string | null;
}

export interface AdminIncidentListItemDto extends PublicSystemIncidentDto {
  fix_package_key: string | null;
  fix_package_title: string | null;
  fix_package_status: PackageRunStatus | null;
}

export function buildSelfImproveInlinePlanMd(params: {
  signature: string;
  category: SystemIncidentCategory;
  redactedContextJson: Record<string, unknown> | null;
}): string {
  const ctxBlock =
    params.redactedContextJson != null
      ? JSON.stringify(params.redactedContextJson, null, 2)
      : "{}";

  return [
    `# Self-Improve Fix: ${params.signature}`,
    "",
    `- **Сигнатура:** \`${params.signature}\``,
    `- **Категория:** \`${params.category}\``,
    "",
    "## Ограничения allowlist (жёсткие, нарушение = терминальный CANCELLED)",
    `- Разрешённые к изменению файлы: ${SELF_IMPROVE_MODIFIABLE_FILES.map((f) => `\`${f}\``).join(", ")}`,
    `- Разрешённые новые тесты (только новые файлы \`*.test.ts\`, существующие тесты и золотой корпус не трогать): ${SELF_IMPROVE_NEW_TEST_DIRS.map((d) => `\`${d}*.test.ts\``).join(", ")}`,
    "",
    "## Обезличенный контекст инцидента",
    "```json",
    ctxBlock,
    "```",
    "",
    "### Фаза 1. Воспроизвести красным тестом в новом файле и исправить строго в пределах allowlist - [ ]",
    "- Добавить новый файл теста `*.test.ts` в разрешённый каталог `__tests__/` с воспроизведением инцидента.",
    "- Исправить парсер/классификатор строго в разрешённом файле из allowlist, не затрагивая золотой корпус тестов и прочие модули."
  ].join("\n");
}

function sanitizeIncidentDto(
  row: typeof systemIncidents.$inferSelect
): PublicSystemIncidentDto {
  const redactor = getWebSecretRedactor();
  const base = toPublicSystemIncidentDto(row as unknown as Record<string, unknown>);
  return {
    ...base,
    signature: redactor.redactString(base.signature),
    redacted_context_json:
      base.redacted_context_json != null
        ? redactor.redactValue(base.redacted_context_json)
        : null,
    resolution_note:
      base.resolution_note != null ? redactor.redactString(base.resolution_note) : null
  };
}

export async function getEffectiveDrainingState(
  dbOrTx: DbOrTx,
  now: Date = new Date()
): Promise<DrainingStateSnapshot> {
  const [row] = await dbOrTx
    .select()
    .from(systemState)
    .where(eq(systemState.key, SYSTEM_STATE_DRAINING_KEY))
    .limit(1);

  if (!row || !row.valueJson || typeof row.valueJson !== "object") {
    return {
      draining: false,
      expires_at: null,
      reason: null,
      updated_by_runner_id: null
    };
  }

  const val = row.valueJson as Record<string, unknown>;
  const rawDraining = Boolean(val.draining);
  const rawExpires = typeof val.expires_at === "string" ? val.expires_at : null;
  const expiresMs = rawExpires ? Date.parse(rawExpires) : Number.NaN;
  const isActive = rawDraining && Number.isFinite(expiresMs) && expiresMs > now.getTime();

  return {
    draining: isActive,
    expires_at: isActive ? rawExpires : null,
    reason: typeof val.reason === "string" ? val.reason : null,
    updated_by_runner_id:
      typeof val.updated_by_runner_id === "string" ? val.updated_by_runner_id : null
  };
}

export async function getPendingSelfUpdateState(
  dbOrTx: DbOrTx
): Promise<PendingSelfUpdateState | null> {
  const [row] = await dbOrTx
    .select()
    .from(systemState)
    .where(eq(systemState.key, SYSTEM_STATE_PENDING_SELF_UPDATE_KEY))
    .limit(1);

  if (!row || !row.valueJson || typeof row.valueJson !== "object") {
    return null;
  }

  const val = row.valueJson as Record<string, unknown>;
  if (
    typeof val.run_id !== "string" ||
    typeof val.project_id !== "string" ||
    typeof val.prev_sha !== "string" ||
    typeof val.new_sha !== "string" ||
    typeof val.release_dir !== "string"
  ) {
    return null;
  }

  return {
    run_id: val.run_id,
    project_id: val.project_id,
    prev_sha: val.prev_sha,
    new_sha: val.new_sha,
    release_dir: val.release_dir,
    prev_boot_id: typeof val.prev_boot_id === "string" ? val.prev_boot_id : null,
    created_at:
      typeof val.created_at === "string" ? val.created_at : row.updatedAt.toISOString()
  };
}

export async function setSystemDraining(
  db: ShipQueueDb,
  runnerId: string,
  input: z.infer<typeof setDrainingBodySchema>,
  now: Date = new Date()
): Promise<DrainingStateSnapshot> {
  const redactor = getWebSecretRedactor();
  const expiresAt = input.draining
    ? new Date(now.getTime() + input.timeout_minutes * 60_000).toISOString()
    : null;
  const safeReason =
    input.reason != null ? redactor.redactString(input.reason).slice(0, 500) : null;

  const payload = {
    draining: input.draining,
    expires_at: expiresAt,
    reason: safeReason,
    updated_by_runner_id: runnerId
  };

  await db
    .insert(systemState)
    .values({
      key: SYSTEM_STATE_DRAINING_KEY,
      valueJson: payload,
      updatedAt: now
    })
    .onConflictDoUpdate({
      target: systemState.key,
      set: {
        valueJson: payload,
        updatedAt: now
      }
    });

  return payload;
}

export async function getQueuePausedState(
  dbOrTx: DbOrTx
): Promise<QueuePausedStateSnapshot> {
  const [row] = await dbOrTx
    .select()
    .from(systemState)
    .where(eq(systemState.key, SYSTEM_STATE_QUEUE_PAUSED_KEY))
    .limit(1);

  if (!row || !row.valueJson || typeof row.valueJson !== "object") {
    return {
      paused: false,
      paused_by: null,
      paused_at: null,
      reason: null
    };
  }

  const redactor = getWebSecretRedactor();
  const val = row.valueJson as Record<string, unknown>;
  const paused = Boolean(val.paused);
  if (!paused) {
    return {
      paused: false,
      paused_by: null,
      paused_at: null,
      reason: null
    };
  }

  return {
    paused: true,
    paused_by:
      typeof val.paused_by === "string" ? redactor.redactString(val.paused_by) : null,
    paused_at: typeof val.paused_at === "string" ? val.paused_at : row.updatedAt.toISOString(),
    reason: typeof val.reason === "string" ? redactor.redactString(val.reason) : null
  };
}

export async function setQueuePausedState(
  db: ShipQueueDb,
  input: { paused: boolean; actor: string; reason?: string | null },
  now: Date = new Date()
): Promise<QueuePausedStateSnapshot> {
  const redactor = getWebSecretRedactor();
  const trimmedReason = typeof input.reason === "string" ? input.reason.trim() : "";
  const safeReason =
    input.paused && trimmedReason.length > 0
      ? redactor.redactString(trimmedReason).slice(0, 500)
      : null;
  const safeActor = input.paused
    ? redactor.redactString(input.actor.trim() || "owner").slice(0, 200)
    : null;

  const payload: QueuePausedStateSnapshot = input.paused
    ? {
        paused: true,
        paused_by: safeActor,
        paused_at: now.toISOString(),
        reason: safeReason
      }
    : {
        paused: false,
        paused_by: null,
        paused_at: null,
        reason: null
      };

  const payloadRecord = payload as unknown as Record<string, unknown>;

  await db
    .insert(systemState)
    .values({
      key: SYSTEM_STATE_QUEUE_PAUSED_KEY,
      valueJson: payloadRecord,
      updatedAt: now
    })
    .onConflictDoUpdate({
      target: systemState.key,
      set: {
        valueJson: payloadRecord,
        updatedAt: now
      }
    });

  return payload;
}

function parsePositiveIntEnv(raw: string | undefined): number | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!/^[1-9][0-9]*$/.test(trimmed)) return null;
  const parsed = Number(trimmed);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
}

export async function enqueueIncidentFix(
  db: ShipQueueDb,
  runnerId: string,
  input: z.infer<typeof enqueueIncidentFixBodySchema>,
  now: Date = new Date()
): Promise<
  | {
      ok: true;
      status: 200 | 201;
      body: {
        enqueued: boolean;
        reason?: string;
        incident: PublicSystemIncidentDto;
        package?: PublicPackageDto;
      };
    }
  | {
      ok: false;
      status: number;
      body: {
        code: string;
        error: string;
        enqueued?: false;
        reason?: string;
        incident?: PublicSystemIncidentDto;
      };
    }
> {
  if (input.sample_package_key?.startsWith(SELF_IMPROVE_PACKAGE_PREFIX)) {
    return {
      ok: false,
      status: 400,
      body: {
        code: "SELF_IMPROVE_RECURSION_FORBIDDEN",
        error: "Self-improve cannot enqueue an incident fix from an auto-incident-* package"
      }
    };
  }

  const envMaxDaily = parsePositiveIntEnv(process.env.SHIPQUEUE_SELF_IMPROVE_MAX_DAILY_LIMIT);
  const envMinThreshold = parsePositiveIntEnv(process.env.SHIPQUEUE_SELF_IMPROVE_MIN_THRESHOLD);
  const effectiveDailyLimit =
    envMaxDaily !== null ? Math.min(input.daily_limit, envMaxDaily) : input.daily_limit;
  const effectiveThreshold =
    envMinThreshold !== null ? Math.max(input.threshold, envMinThreshold) : input.threshold;

  const redactor = getWebSecretRedactor();
  const safeSignature = redactor.redactString(input.signature).slice(0, 200);
  const safeContext =
    input.redacted_context_json != null
      ? redactor.redactValue(input.redacted_context_json)
      : null;

  return db.transaction(async (tx) => {
    if (input.sample_run_id) {
      const [sampleRow] = await tx
        .select({ packageKey: packages.key })
        .from(runs)
        .innerJoin(packages, eq(runs.packageId, packages.id))
        .where(eq(runs.id, input.sample_run_id))
        .limit(1);

      if (sampleRow?.packageKey.startsWith(SELF_IMPROVE_PACKAGE_PREFIX)) {
        return {
          ok: false as const,
          status: 400,
          body: {
            code: "SELF_IMPROVE_RECURSION_FORBIDDEN",
            error: "Self-improve cannot enqueue an incident fix from a run of auto-incident-*"
          }
        };
      }
    } else if (!input.sample_package_key) {
      const [activeSelfImproveRun] = await tx
        .select({ packageKey: packages.key })
        .from(runs)
        .innerJoin(packages, eq(runs.packageId, packages.id))
        .where(
          and(
            eq(runs.runnerId, runnerId),
            sql`${packages.key} LIKE ${`${SELF_IMPROVE_PACKAGE_PREFIX}%`}`,
            or(
              inArray(runs.status, [...ACTIVE_CONCURRENCY_STATUSES]),
              and(isNotNull(runs.leaseExpiresAt), sql`${runs.leaseExpiresAt} >= ${now}`)
            )
          )
        )
        .limit(1);

      if (activeSelfImproveRun) {
        return {
          ok: false as const,
          status: 400,
          body: {
            code: "SELF_IMPROVE_RECURSION_FORBIDDEN",
            error:
              "Self-improve cannot enqueue an incident fix while runner holds an active auto-incident-* run"
          }
        };
      }
    }

    // Canonical lock order: lock shipqueue project row FOR UPDATE first
    const [sqProject] = await tx
      .select()
      .from(projects)
      .where(eq(projects.slug, SELF_IMPROVE_PROJECT_SLUG))
      .for("update");

    if (!sqProject) {
      return {
        ok: false as const,
        status: 404,
        body: {
          code: "SELF_IMPROVE_PROJECT_NOT_REGISTERED",
          error: `Project "${SELF_IMPROVE_PROJECT_SLUG}" is not registered`
        }
      };
    }

    // Upsert system_incidents atomically under project lock
    const [existingIncident] = await tx
      .select()
      .from(systemIncidents)
      .where(eq(systemIncidents.signature, safeSignature))
      .for("update");

    if (existingIncident?.sampleRunId) {
      const [existingSampleRow] = await tx
        .select({ packageKey: packages.key })
        .from(runs)
        .innerJoin(packages, eq(runs.packageId, packages.id))
        .where(eq(runs.id, existingIncident.sampleRunId))
        .limit(1);

      if (existingSampleRow?.packageKey.startsWith(SELF_IMPROVE_PACKAGE_PREFIX)) {
        return {
          ok: false as const,
          status: 400,
          body: {
            code: "SELF_IMPROVE_RECURSION_FORBIDDEN",
            error:
              "Self-improve cannot enqueue an incident fix linked to an auto-incident-* sample_run_id"
          }
        };
      }
    }

    let incident: typeof systemIncidents.$inferSelect;
    if (existingIncident) {
      const [updated] = await tx
        .update(systemIncidents)
        .set({
          category: input.category,
          occurrences: existingIncident.occurrences + 1,
          lastSeenAt: now,
          sampleRunId: input.sample_run_id ?? existingIncident.sampleRunId,
          redactedContextJson: safeContext ?? existingIncident.redactedContextJson
        })
        .where(eq(systemIncidents.id, existingIncident.id))
        .returning();
      incident = updated!;
    } else {
      const [inserted] = await tx
        .insert(systemIncidents)
        .values({
          signature: safeSignature,
          category: input.category,
          status: "open",
          occurrences: 1,
          firstSeenAt: now,
          lastSeenAt: now,
          sampleRunId: input.sample_run_id ?? null,
          redactedContextJson: safeContext
        })
        .returning();
      incident = inserted!;
    }

    if (incident.status === "ignored") {
      return {
        ok: true as const,
        status: 200 as const,
        body: {
          enqueued: false,
          reason: "ignored",
          incident: sanitizeIncidentDto(incident)
        }
      };
    }

    const hasActiveFix =
      incident.status === "fix_in_progress" ||
      incident.status === "ready_for_approval" ||
      (incident.fixPackageId !== null && incident.status === "open");

    if (hasActiveFix) {
      return {
        ok: true as const,
        status: 200 as const,
        body: {
          enqueued: false,
          reason: "already_in_progress",
          incident: sanitizeIncidentDto(incident)
        }
      };
    }

    if (
      incident.status === "rolled_back" &&
      incident.cooldownUntil &&
      incident.cooldownUntil.getTime() > now.getTime()
    ) {
      return {
        ok: true as const,
        status: 200 as const,
        body: {
          enqueued: false,
          reason: "cooldown_active",
          incident: sanitizeIncidentDto(incident)
        }
      };
    }

    if (incident.occurrences < effectiveThreshold) {
      return {
        ok: true as const,
        status: 200 as const,
        body: {
          enqueued: false,
          reason: "below_threshold",
          incident: sanitizeIncidentDto(incident)
        }
      };
    }

    // Atomic daily quota reservation
    const quotaRes = await tx.execute<{ count: number }>(sql`
      INSERT INTO self_improve_daily_quota (day_utc, count)
      VALUES ((CURRENT_TIMESTAMP AT TIME ZONE 'UTC')::date, 1)
      ON CONFLICT (day_utc)
      DO UPDATE SET count = self_improve_daily_quota.count + 1
      WHERE self_improve_daily_quota.count < ${effectiveDailyLimit}
      RETURNING count
    `);

    if (quotaRes.rows.length === 0) {
      return {
        ok: false as const,
        status: 429,
        body: {
          code: "DAILY_QUOTA_EXCEEDED",
          error: `Self-improve daily quota limit (${effectiveDailyLimit}) exceeded for today`,
          enqueued: false as const,
          reason: "daily_quota_exceeded",
          incident: sanitizeIncidentDto(incident)
        }
      };
    }

    // Deterministic, collision-free auto-incident-* package key
    const safeSlug =
      safeSignature
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-+|-+$/g, "")
        .slice(0, 24) || "incident";
    const sigHash = crypto.createHash("sha256").update(safeSignature).digest("hex").slice(0, 8);
    let pkgKey = `${SELF_IMPROVE_PACKAGE_PREFIX}${safeSlug}-${sigHash}`;

    const [existingPkg] = await tx
      .select({ id: packages.id })
      .from(packages)
      .where(and(eq(packages.projectId, sqProject.id), eq(packages.key, pkgKey)))
      .limit(1);

    if (existingPkg) {
      pkgKey = `${pkgKey}-${Date.now().toString(36)}`;
    }

    const inlinePlanMd = buildSelfImproveInlinePlanMd({
      signature: safeSignature,
      category: input.category,
      redactedContextJson: incident.redactedContextJson
    });

    const [createdPkg] = await tx
      .insert(packages)
      .values({
        projectId: sqProject.id,
        key: pkgKey,
        title: `Auto-fix: ${safeSignature}`.slice(0, 140),
        planPath: `inline://${pkgKey}.md`,
        inlinePlanMd,
        status: "QUEUED",
        priorityScore: 50,
        destructiveGate: false,
        updatedAt: now
      })
      .returning();

    if (!createdPkg) {
      throw new Error("Failed to insert self-improve fix package");
    }

    const [updatedIncident] = await tx
      .update(systemIncidents)
      .set({
        status: "fix_in_progress",
        fixPackageId: createdPkg.id,
        fixRunId: null,
        cooldownUntil: null,
        resolutionNote: null
      })
      .where(eq(systemIncidents.id, incident.id))
      .returning();

    return {
      ok: true as const,
      status: 201 as const,
      body: {
        enqueued: true,
        incident: sanitizeIncidentDto(updatedIncident!),
        package: toPublicPackageDto(createdPkg as unknown as Record<string, unknown>)
      }
    };
  });
}

export async function getRunnerSystemStatus(
  db: ShipQueueDb,
  runnerId: string,
  now: Date = new Date()
) {
  const [[runnerRow], draining, queuePaused, pendingSelfUpdate, sqProjectRows] =
    await Promise.all([
      db
        .select({
          id: runners.id,
          gitSha: runners.gitSha,
          bootId: runners.bootId,
          lastReconcileOkAt: runners.lastReconcileOkAt
        })
        .from(runners)
        .where(eq(runners.id, runnerId))
        .limit(1),
      getEffectiveDrainingState(db, now),
      getQueuePausedState(db),
      getPendingSelfUpdateState(db),
      db
        .select({ id: projects.id })
        .from(projects)
        .where(eq(projects.slug, SELF_IMPROVE_PROJECT_SLUG))
        .limit(1)
    ]);

  const sqProjectId = sqProjectRows[0]?.id ?? null;

  const activeRunsRows = await db
    .select({
      id: runs.id,
      projectId: runs.projectId,
      status: runs.status
    })
    .from(runs)
    .where(
      and(
        isNotNull(runs.runnerId),
        or(
          inArray(runs.status, [...ACTIVE_CONCURRENCY_STATUSES]),
          and(
            eq(runs.status, "READY_FOR_STAGING"),
            isNotNull(runs.leaseExpiresAt),
            sql`${runs.leaseExpiresAt} >= ${now}`
          )
        )
      )
    );

  const activeOtherRunsCount = activeRunsRows.filter(
    (r) => !(sqProjectId && r.projectId === sqProjectId && r.status === "SHIPPING")
  ).length;

  let moduleDir = process.cwd();
  try {
    moduleDir = path.dirname(fileURLToPath(import.meta.url));
  } catch {
    moduleDir = process.cwd();
  }

  return {
    web_git_sha: resolveRuntimeGitSha({ startDirs: [process.cwd(), moduleDir] }),
    draining: draining.draining,
    draining_expires_at: draining.expires_at,
    queue_paused: queuePaused,
    pending_self_update: pendingSelfUpdate,
    runner_id: runnerRow?.id ?? runnerId,
    runner_git_sha: runnerRow?.gitSha ?? null,
    boot_id: runnerRow?.bootId ?? null,
    last_reconcile_ok_at: runnerRow?.lastReconcileOkAt?.toISOString() ?? null,
    active_other_runs_count: activeOtherRunsCount
  };
}

export async function reportSelfUpdateOutcome(
  db: ShipQueueDb,
  runnerId: string,
  input: z.infer<typeof selfUpdateReportBodySchema>,
  now: Date = new Date()
): Promise<
  | {
      ok: true;
      data: {
        ok: true;
        outcome: "verified" | "rolled_back";
        event_seq: number;
        incident: PublicSystemIncidentDto | null;
      };
    }
  | { ok: false; status: number; code: string; error: string }
> {
  const redactor = getWebSecretRedactor();
  const safeReason =
    input.reason != null ? redactor.redactString(input.reason).slice(0, 2000) : null;

  return db.transaction(async (tx) => {
    const [runMeta] = await tx
      .select({ id: runs.id, projectId: runs.projectId })
      .from(runs)
      .where(eq(runs.id, input.run_id))
      .limit(1);

    if (!runMeta) {
      return { ok: false as const, status: 404, code: "RUN_NOT_FOUND", error: "Run not found" };
    }

    // Canonical lock order: projects first (FOR NO KEY UPDATE), then runs
    const [project] = await tx
      .select({ id: projects.id, slug: projects.slug })
      .from(projects)
      .where(eq(projects.id, runMeta.projectId))
      .for("no key update");

    if (!project || project.slug !== SELF_IMPROVE_PROJECT_SLUG) {
      return {
        ok: false as const,
        status: 400,
        code: "INVALID_SELF_UPDATE_PROJECT",
        error: `Self-update report is only allowed for project "${SELF_IMPROVE_PROJECT_SLUG}"`
      };
    }

    const [run] = await tx
      .select()
      .from(runs)
      .where(eq(runs.id, input.run_id))
      .for("update");

    if (!run) {
      return { ok: false as const, status: 404, code: "RUN_NOT_FOUND", error: "Run not found" };
    }

    const eventType =
      input.outcome === "verified" ? "self_update.verified" : "self_update.rolled_back";
    const message =
      input.outcome === "verified"
        ? `Self-update verified: ${input.prev_sha.slice(0, 10)} -> ${input.new_sha.slice(0, 10)}${safeReason ? ` (${safeReason})` : ""}`
        : `Self-update rolled back to ${input.prev_sha.slice(0, 10)}: ${safeReason ?? "verification failed"}`;

    const ev = await appendRunEventTx(tx, {
      runId: run.id,
      projectId: run.projectId,
      eventType,
      level: input.outcome === "verified" ? "info" : "error",
      message: redactor.redactString(message),
      payloadJson: {
        outcome: input.outcome,
        prev_sha: input.prev_sha,
        new_sha: input.new_sha,
        reason: safeReason,
        reported_by_runner_id: runnerId
      }
    });

    // Update linked system_incident (by fix_run_id or fix_package_id)
    const [incident] = await tx
      .select()
      .from(systemIncidents)
      .where(
        or(eq(systemIncidents.fixRunId, run.id), eq(systemIncidents.fixPackageId, run.packageId))
      )
      .for("update");

    let updatedIncident: PublicSystemIncidentDto | null = null;
    if (incident) {
      const nextStatus = input.outcome === "verified" ? "applied" : "rolled_back";
      const cooldownUntil =
        input.outcome === "rolled_back"
          ? new Date(now.getTime() + SELF_IMPROVE_COOLDOWN_HOURS * 3600 * 1000)
          : null;

      const [upd] = await tx
        .update(systemIncidents)
        .set({
          status: nextStatus,
          fixRunId: run.id,
          cooldownUntil,
          resolutionNote: safeReason ?? (input.outcome === "verified" ? "Self-update verified" : "Self-update rolled back")
        })
        .where(eq(systemIncidents.id, incident.id))
        .returning();
      if (upd) {
        updatedIncident = sanitizeIncidentDto(upd);
      }
    }

    if (input.outcome === "verified") {
      await tx
        .update(packages)
        .set({ shippedAt: now, updatedAt: now })
        .where(eq(packages.id, run.packageId));
      await completePortalItemsOnPackageShipTx(tx, {
        projectId: run.projectId,
        packageId: run.packageId,
        now
      });
    } else {
      await tx
        .update(packages)
        .set({ status: "FAILED", shippedAt: null, updatedAt: now })
        .where(eq(packages.id, run.packageId));
      await unlinkPortalItemsOnPackageCancelTx(tx, {
        projectId: run.projectId,
        packageId: run.packageId,
        now
      });
    }

    // Clear pending_self_update and turn off draining atomically
    await tx
      .delete(systemState)
      .where(eq(systemState.key, SYSTEM_STATE_PENDING_SELF_UPDATE_KEY));

    await tx
      .insert(systemState)
      .values({
        key: SYSTEM_STATE_DRAINING_KEY,
        valueJson: {
          draining: false,
          expires_at: null,
          reason: `self_update_${input.outcome}`,
          updated_by_runner_id: runnerId
        },
        updatedAt: now
      })
      .onConflictDoUpdate({
        target: systemState.key,
        set: {
          valueJson: {
            draining: false,
            expires_at: null,
            reason: `self_update_${input.outcome}`,
            updated_by_runner_id: runnerId
          },
          updatedAt: now
        }
      });

    return {
      ok: true as const,
      data: {
        ok: true as const,
        outcome: input.outcome,
        event_seq: ev.seq,
        incident: updatedIncident
      }
    };
  });
}

export async function syncIncidentStatusOnRunTransitionTx(
  tx: DbTx,
  params: {
    packageId: string;
    runId: string;
    toStatus: PackageRunStatus;
    reason?: string | null;
  }
): Promise<void> {
  if (params.toStatus === "AWAITING_ACCEPTANCE") {
    await tx
      .update(systemIncidents)
      .set({
        status: "ready_for_approval",
        fixRunId: params.runId
      })
      .where(
        and(
          eq(systemIncidents.fixPackageId, params.packageId),
          inArray(systemIncidents.status, ["open", "fix_in_progress", "ready_for_approval"])
        )
      );
    return;
  }

  if (params.toStatus === "CANCELLED") {
    const redactor = getWebSecretRedactor();
    const note = params.reason
      ? redactor.redactString(params.reason).slice(0, 1000)
      : "Fix run cancelled";
    await tx
      .update(systemIncidents)
      .set({
        status: "ignored",
        fixRunId: params.runId,
        resolutionNote: note
      })
      .where(
        and(
          eq(systemIncidents.fixPackageId, params.packageId),
          ne(systemIncidents.status, "applied"),
          ne(systemIncidents.status, "rolled_back")
        )
      );
  }
}

export async function listAdminIncidents(
  db: ShipQueueDb
): Promise<AdminIncidentListItemDto[]> {
  const rows = await db
    .select({
      incident: systemIncidents,
      pkgKey: packages.key,
      pkgTitle: packages.title,
      pkgStatus: packages.status
    })
    .from(systemIncidents)
    .leftJoin(packages, eq(systemIncidents.fixPackageId, packages.id))
    .orderBy(desc(systemIncidents.lastSeenAt));

  return rows.map((r) => ({
    ...sanitizeIncidentDto(r.incident),
    fix_package_key: r.pkgKey ?? null,
    fix_package_title: r.pkgTitle ?? null,
    fix_package_status: r.pkgStatus ?? null
  }));
}

export async function ignoreAdminIncident(
  db: ShipQueueDb,
  incidentId: string,
  note?: string
): Promise<
  | { ok: true; incident: PublicSystemIncidentDto }
  | { ok: false; status: number; code: string; error: string }
> {
  const redactor = getWebSecretRedactor();
  const safeNote = note ? redactor.redactString(note).slice(0, 1000) : "Ignored by owner in /admin";

  const [updated] = await db
    .update(systemIncidents)
    .set({
      status: "ignored",
      resolutionNote: safeNote
    })
    .where(eq(systemIncidents.id, incidentId))
    .returning();

  if (!updated) {
    return {
      ok: false,
      status: 404,
      code: "INCIDENT_NOT_FOUND",
      error: `Incident ${incidentId} not found`
    };
  }

  return {
    ok: true,
    incident: sanitizeIncidentDto(updated)
  };
}
