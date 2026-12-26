import crypto from "node:crypto";
import { and, desc, eq, inArray, or, sql } from "drizzle-orm";
import {
  canTransition,
  importPackagesPayloadSchema,
  isPremergeGreen,
  isSelfImprovePackage,
  isStagingLockReleasedOnTransition,
  isTechnicalPackageKey,
  packageRunStatusSchema,
  SELF_IMPROVE_PROJECT_SLUG,
  toPublicExternalGateDto,
  toPublicPackageDto,
  toPublicProjectDto,
  toPublicRunDto,
  validatePackageDag,
  type PackageRunStatus
} from "@shipqueue/contracts";
import {
  completePortalItemsOnPackageShipTx,
  externalGates,
  ownerDecisions,
  packageDependencies,
  packages,
  projects,
  recordOwnerDecision,
  releaseStagingLock,
  revisionDrafts,
  runs,
  stepCheckpoints,
  systemIncidents,
  systemState,
  unlinkPortalItemsOnPackageCancelTx,
  type ShipQueueDb
} from "@shipqueue/db";
import { z } from "zod";
import { getWebSecretRedactor } from "./auth";
import {
  getPendingSelfUpdateState,
  syncIncidentStatusOnRunTransitionTx,
  SYSTEM_STATE_DRAINING_KEY,
  SYSTEM_STATE_PENDING_SELF_UPDATE_KEY
} from "./self-improve-service";

const DESTRUCTIVE_MARKER_RE = /\b(?:DROP|IRREVERSIBLE)\b|НЕОБРАТИМ/iu;
const DESTRUCTIVE_SHIP_NONCE_STEP_KEY = "destructive_ship_nonce";
const DESTRUCTIVE_SHIP_NONCE_TTL_MS = 120_000;
const PAUSE_ORIGIN_STEP_KEY = "pause_origin";
const PAUSE_ORIGIN_STATES = new Set<PackageRunStatus>([
  "PAUSED",
  "PAUSED_BUDGET",
  "PAUSED_RECOVERY",
  "BLOCKED"
]);

const IMMUTABLE_GATE_STATUSES = new Set<PackageRunStatus>([
  "SHIPPED",
  "SHIPPING",
  "DEPLOY_UNKNOWN",
  "SHIP_LOCK_BUSY",
  "CANCELLED",
  "FAILED"
]);

function extractPgUniqueConflict(err: unknown): { code: string; constraint?: string } | null {
  if (!err || typeof err !== "object") return null;
  const e = err as {
    code?: string;
    constraint?: string;
    cause?: { code?: string; constraint?: string };
  };
  const code = e.code ?? e.cause?.code;
  if (code !== "23505") return null;
  return { code, constraint: e.constraint ?? e.cause?.constraint };
}

function classifyUniqueConflict(constraint?: string): { code: string; error: string } {
  if (constraint === "runs_one_shipping_per_project_uniq") {
    return {
      code: "PROJECT_SHIPPING_BUSY",
      error: "Another run in this project is already holding the shipping lock"
    };
  }
  if (constraint === "runs_one_active_per_package_uniq") {
    return {
      code: "PACKAGE_ACTIVE_RUN_EXISTS",
      error: "Another active run already exists for this package"
    };
  }
  if (constraint === "owner_decisions_idempotency_key_key") {
    return {
      code: "IDEMPOTENCY_KEY_CONFLICT",
      error: "idempotency_key is already bound to another decision"
    };
  }
  return {
    code: "UNIQUE_CONFLICT",
    error: constraint ? `Unique constraint conflict (${constraint})` : "Unique constraint conflict"
  };
}

function sha256Hex(value: string): string {
  return crypto.createHash("sha256").update(value, "utf8").digest("hex");
}

function timingSafeEqualHex(aHex: string, bHex: string): boolean {
  if (!/^[0-9a-f]+$/i.test(aHex) || !/^[0-9a-f]+$/i.test(bHex) || aHex.length !== bHex.length) {
    return false;
  }
  const a = Buffer.from(aHex, "hex");
  const b = Buffer.from(bHex, "hex");
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function isSafeHttpUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

export const registerProjectBodySchema = z
  .object({
    slug: z
      .string()
      .trim()
      .min(1)
      .regex(/^[a-z0-9-]+$/, "slug must be lowercase alphanumeric with hyphens"),
    name: z.string().trim().min(1),
    stage_url_template: z
      .string()
      .trim()
      .min(1)
      .refine(isSafeHttpUrl, "stage_url_template must be an http:// or https:// URL")
      .nullable()
      .optional()
  })
  .strict();

export const satisfyGateBodySchema = z
  .object({
    gate_id: z.string().uuid(),
    satisfied_by: z.string().trim().min(1).default("owner"),
    resolution_note: z.string().trim().max(4000).nullable().optional(),
    use_default: z.boolean().optional()
  })
  .strict();

export const decideActionSchema = z.enum([
  "resume",
  "pause",
  "cancel",
  "release_staging",
  "approve_protected_paths",
  "approve_data_migration",
  "retry",
  "rescope_restart",
  "request_revision",
  "ship",
  "apply_expand_migrations",
  "mark_shipped",
  "submit_owner_input",
  "rollback"
]);

export const decideRunBodySchema = z
  .object({
    run_id: z.string().uuid(),
    action: decideActionSchema,
    idempotency_key: z.string().trim().min(1),
    expected_commit_sha: z.string().trim().min(1).nullable().optional(),
    target_status: packageRunStatusSchema.optional(),
    actor: z.string().trim().min(1).optional(),
    source: z.string().trim().min(1).default("cli"),
    comment: z.string().nullable().optional(),
    confirm_nonce: z.string().trim().min(1).nullable().optional(),
    confirm_nonce_expires_at: z.string().trim().min(1).nullable().optional(),
    requires_expand_migration: z.boolean().optional(),
    rollback_target_sha: z.string().trim().min(1).nullable().optional()
  })
  .strict();

export async function registerProject(
  db: ShipQueueDb,
  input: z.infer<typeof registerProjectBodySchema>
) {
  const [row] = await db
    .insert(projects)
    .values({
      slug: input.slug,
      name: input.name,
      stageUrlTemplate: input.stage_url_template ?? null
    })
    .onConflictDoUpdate({
      target: projects.slug,
      set: {
        name: input.name,
        stageUrlTemplate: input.stage_url_template ?? null
      }
    })
    .returning();

  if (!row) {
    throw new Error("Failed to register project");
  }

  return toPublicProjectDto(row as unknown as Record<string, unknown>);
}

export async function importPackages(
  db: ShipQueueDb,
  input: z.infer<typeof importPackagesPayloadSchema>
): Promise<
  | {
      ok: true;
      data: {
        project_slug: string;
        imported_count: number;
        dependencies_count: number;
        packages: ReturnType<typeof toPublicPackageDto>[];
        external_gates: Array<{
          id: string;
          package_id: string;
          package_key: string;
          label: string;
          status: "pending" | "satisfied";
        }>;
      };
    }
  | { ok: false; status: number; body: Record<string, unknown> }
> {
  const now = new Date();
  const redactor = getWebSecretRedactor();
  return db.transaction(async (tx) => {
    // Serialize concurrent imports per project under FOR NO KEY UPDATE lock before reading/validating DAG
    const [project] = await tx
      .select()
      .from(projects)
      .where(eq(projects.slug, input.project_slug))
      .for("no key update");

    if (!project) {
      return {
        ok: false as const,
        status: 404,
        body: { code: "PROJECT_NOT_FOUND", error: `Project ${input.project_slug} is not registered` }
      };
    }

    // Load existing packages and dependencies inside the project lock for race-free cycle validation
    const existingPkgs = await tx
      .select()
      .from(packages)
      .where(eq(packages.projectId, project.id));

    const existingById = new Map(existingPkgs.map((p) => [p.id, p]));
    const existingDepMap = new Map<string, string[]>();
    if (existingPkgs.length > 0) {
      const existingIds = existingPkgs.map((p) => p.id);
      const allDepRows = await tx
        .select({
          packageId: packageDependencies.packageId,
          dependsOnId: packageDependencies.dependsOnPackageId
        })
        .from(packageDependencies)
        .where(inArray(packageDependencies.packageId, existingIds));

      for (const row of allDepRows) {
        const ownerKey = existingById.get(row.packageId)?.key;
        const depKey = existingById.get(row.dependsOnId)?.key;
        if (!ownerKey || !depKey) continue;
        const list = existingDepMap.get(ownerKey) ?? [];
        list.push(depKey);
        existingDepMap.set(ownerKey, list);
      }
    }

    const incomingByKey = new Map(input.packages.map((p) => [p.key, p]));
    const knownKeys = new Set<string>([
      ...existingPkgs.map((p) => p.key),
      ...input.packages.map((p) => p.key)
    ]);

    const dagNodes: Array<{ key: string; depends_on: string[] }> = [];
    for (const key of knownKeys) {
      const inc = incomingByKey.get(key);
      if (inc) {
        const keepExistingDeps =
          Boolean(input.preserve_existing_priority) &&
          existingDepMap.has(key) &&
          inc.depends_on.length === 0;
        dagNodes.push({
          key,
          depends_on: keepExistingDeps
            ? (existingDepMap.get(key) ?? [])
            : inc.depends_on.filter((d) => knownKeys.has(d))
        });
      } else {
        dagNodes.push({
          key,
          depends_on: existingDepMap.get(key) ?? []
        });
      }
    }

    const dagResult = validatePackageDag(dagNodes);
    if (!dagResult.ok) {
      return {
        ok: false as const,
        status: 400,
        body: {
          code: "DAG_CYCLE",
          cycle: dagResult.cycle,
          message: dagResult.message
        }
      };
    }

    const keyToPackage = new Map<string, typeof packages.$inferSelect>();
    for (const existing of existingPkgs) {
      keyToPackage.set(existing.key, existing);
    }

    const importedRows: Array<typeof packages.$inferSelect> = [];
    for (const item of input.packages) {
      const gateTexts = item.external_gates.flatMap((g) =>
        typeof g === "string"
          ? [g]
          : [g.label, g.description ?? "", g.default_decision ?? "", ...g.options]
      );
      const combinedText = [
        item.title,
        item.outcome_summary ?? "",
        item.plan_path,
        ...gateTexts,
        ...item.depends_on.filter((d) => !knownKeys.has(d))
      ].join(" ");
      const destructive = item.destructive_gate || DESTRUCTIVE_MARKER_RE.test(combinedText);
      const redactedOutcomeSummary =
        item.outcome_summary === undefined
          ? undefined
          : item.outcome_summary === null || item.outcome_summary.trim().length === 0
            ? null
            : redactor.redactString(item.outcome_summary.trim());

      const redactedPublicTitle =
        item.public_title === undefined
          ? undefined
          : item.public_title.trim().length > 0
            ? redactor.redactString(item.public_title.trim())
            : null;
      const redactedPublicSummary =
        item.public_summary === undefined
          ? undefined
          : item.public_summary.trim().length > 0
            ? redactor.redactString(item.public_summary.trim())
            : null;
      const shouldAutoPublish =
        Boolean(project.portalAutoPublishCards) &&
        !isTechnicalPackageKey(item.key) &&
        typeof redactedPublicTitle === "string" &&
        redactedPublicTitle.length > 0;

      const existing = keyToPackage.get(item.key);
      if (existing) {
        const nextPriority = input.preserve_existing_priority
          ? existing.priorityScore
          : item.priority_score;
        const nextOutcomeSummary =
          redactedOutcomeSummary !== undefined ? redactedOutcomeSummary : existing.outcomeSummary;
        const nextDraftPublicTitle =
          redactedPublicTitle !== undefined ? redactedPublicTitle : existing.draftPublicTitle;
        const nextDraftPublicSummary =
          redactedPublicSummary !== undefined ? redactedPublicSummary : existing.draftPublicSummary;
        const [updated] = await tx
          .update(packages)
          .set({
            title: item.title,
            outcomeSummary: nextOutcomeSummary,
            planPath: item.plan_path,
            auditPath: item.audit_path ?? existing.auditPath,
            draftPublicTitle: nextDraftPublicTitle,
            draftPublicSummary: nextDraftPublicSummary,
            ...(shouldAutoPublish
              ? {
                  publishedPublicTitle: redactedPublicTitle,
                  publishedPublicSummary:
                    redactedPublicSummary !== undefined
                      ? redactedPublicSummary
                      : existing.publishedPublicSummary,
                  publishedAt: existing.publishedAt ?? now
                }
              : {}),
            priorityScore: nextPriority,
            destructiveGate: existing.destructiveGate || destructive,
            updatedAt: now
          })
          .where(eq(packages.id, existing.id))
          .returning();
        if (updated) {
          keyToPackage.set(item.key, updated);
          importedRows.push(updated);
        }
      } else {
        const [inserted] = await tx
          .insert(packages)
          .values({
            projectId: project.id,
            key: item.key,
            title: item.title,
            outcomeSummary: redactedOutcomeSummary ?? null,
            planPath: item.plan_path,
            auditPath: item.audit_path ?? null,
            draftPublicTitle: redactedPublicTitle ?? null,
            draftPublicSummary: redactedPublicSummary ?? null,
            publishedPublicTitle: shouldAutoPublish ? redactedPublicTitle : null,
            publishedPublicSummary: shouldAutoPublish ? (redactedPublicSummary ?? null) : null,
            publishedAt: shouldAutoPublish ? now : null,
            status: "QUEUED",
            priorityScore: item.priority_score,
            destructiveGate: destructive
          })
          .returning();
        if (inserted) {
          keyToPackage.set(item.key, inserted);
          importedRows.push(inserted);
        }
      }
    }

    let dependenciesCount = 0;
    let gateInsertOrderOffsetMs = 0;
    const createdOrExistingGates: Array<{
      id: string;
      package_id: string;
      package_key: string;
      label: string;
      status: "pending" | "satisfied";
    }> = [];

    for (const item of input.packages) {
      const pkg = keyToPackage.get(item.key);
      if (!pkg) continue;

      const keepExistingDeps =
        Boolean(input.preserve_existing_priority) &&
        existingDepMap.has(item.key) &&
        item.depends_on.length === 0;

      if (!keepExistingDeps) {
        // Replace previous package_dependencies so DB state matches the DAG validated above
        await tx.delete(packageDependencies).where(eq(packageDependencies.packageId, pkg.id));
      }

      interface NormalizedGateSpec {
        label: string;
        isObjectSpec: boolean;
        description?: string | null;
        defaultDecision?: string | null;
        options?: string[];
      }
      const gateSpecsByLabel = new Map<string, NormalizedGateSpec>();

      for (const gateItem of item.external_gates) {
        if (typeof gateItem === "string") {
          const rawLabel = gateItem.trim();
          const label = rawLabel ? redactor.redactString(rawLabel) : "";
          if (label && !gateSpecsByLabel.has(label)) {
            gateSpecsByLabel.set(label, { label, isObjectSpec: false });
          }
        } else {
          const rawLabel = gateItem.label.trim();
          const label = rawLabel ? redactor.redactString(rawLabel) : "";
          if (!label) continue;
          const description =
            gateItem.description === undefined
              ? undefined
              : gateItem.description && gateItem.description.trim().length > 0
                ? redactor.redactString(gateItem.description.trim())
                : null;
          const defaultDecision =
            gateItem.default_decision === undefined
              ? undefined
              : gateItem.default_decision && gateItem.default_decision.trim().length > 0
                ? redactor.redactString(gateItem.default_decision.trim())
                : null;
          const options = gateItem.options
            .map((opt) => opt.trim())
            .filter(Boolean)
            .map((opt) => redactor.redactString(opt));
          gateSpecsByLabel.set(label, {
            label,
            isObjectSpec: true,
            description,
            defaultDecision,
            options
          });
        }
      }

      for (const dep of item.depends_on) {
        const targetPkg = keyToPackage.get(dep);
        if (targetPkg) {
          await tx
            .insert(packageDependencies)
            .values({
              packageId: pkg.id,
              dependsOnPackageId: targetPkg.id
            })
            .onConflictDoNothing();
          dependenciesCount += 1;
        } else {
          // Unknown dependency key treated fail-closed as a pending external gate
          const rawLabel = dep.trim();
          const label = rawLabel ? redactor.redactString(rawLabel) : "";
          if (label && !gateSpecsByLabel.has(label)) {
            gateSpecsByLabel.set(label, { label, isObjectSpec: false });
          }
        }
      }

      if (gateSpecsByLabel.size > 0) {
        const existingGates = await tx
          .select()
          .from(externalGates)
          .where(eq(externalGates.packageId, pkg.id));
        const byLabel = new Map(existingGates.map((g) => [g.label, g]));

        for (const spec of gateSpecsByLabel.values()) {
          const found = byLabel.get(spec.label);
          if (found) {
            let currentRow = found;
            if (spec.isObjectSpec) {
              const gateUpdate: Partial<typeof externalGates.$inferInsert> = {};
              if (spec.description !== undefined) {
                gateUpdate.description = spec.description;
              }
              if (spec.defaultDecision !== undefined) {
                gateUpdate.defaultDecision = spec.defaultDecision;
              }
              if (spec.options !== undefined) {
                gateUpdate.optionsJson = spec.options;
              }
              if (Object.keys(gateUpdate).length > 0) {
                const [updatedGate] = await tx
                  .update(externalGates)
                  .set(gateUpdate)
                  .where(eq(externalGates.id, found.id))
                  .returning();
                if (updatedGate) {
                  currentRow = updatedGate;
                }
              }
            }
            createdOrExistingGates.push({
              id: currentRow.id,
              package_id: currentRow.packageId,
              package_key: pkg.key,
              label: currentRow.label,
              status: currentRow.status
            });
          } else {
            const gateCreatedAt = new Date(now.getTime() + gateInsertOrderOffsetMs);
            gateInsertOrderOffsetMs += 1;
            const [gate] = await tx
              .insert(externalGates)
              .values({
                packageId: pkg.id,
                label: spec.label,
                description: spec.description ?? null,
                defaultDecision: spec.defaultDecision ?? null,
                optionsJson: spec.options ?? [],
                status: "pending",
                createdAt: gateCreatedAt
              })
              .returning();
            if (gate) {
              createdOrExistingGates.push({
                id: gate.id,
                package_id: gate.packageId,
                package_key: pkg.key,
                label: gate.label,
                status: gate.status
              });
            }
          }
        }
      }
    }

    return {
      ok: true as const,
      data: {
        project_slug: project.slug,
        imported_count: importedRows.length,
        dependencies_count: dependenciesCount,
        packages: importedRows.map((row) =>
          toPublicPackageDto(row as unknown as Record<string, unknown>)
        ),
        external_gates: createdOrExistingGates
      }
    };
  });
}

export async function satisfyExternalGate(
  db: ShipQueueDb,
  input: z.infer<typeof satisfyGateBodySchema>
) {
  const now = new Date();
  const redactor = getWebSecretRedactor();

  return db.transaction(async (tx) => {
    const [gateMeta] = await tx
      .select({ id: externalGates.id, packageId: externalGates.packageId })
      .from(externalGates)
      .where(eq(externalGates.id, input.gate_id))
      .limit(1);

    if (!gateMeta) {
      return {
        ok: false as const,
        status: 404,
        body: { code: "GATE_NOT_FOUND", error: `External gate ${input.gate_id} not found` }
      };
    }

    // Canonical parent-first lock order: packages FOR UPDATE before external_gates FOR UPDATE
    const [pkgRow] = await tx
      .select({ id: packages.id, status: packages.status })
      .from(packages)
      .where(eq(packages.id, gateMeta.packageId))
      .for("update");

    const [existing] = await tx
      .select()
      .from(externalGates)
      .where(eq(externalGates.id, input.gate_id))
      .for("update");

    if (!existing) {
      return {
        ok: false as const,
        status: 404,
        body: { code: "GATE_NOT_FOUND", error: `External gate ${input.gate_id} not found` }
      };
    }

    const [latestRunRow] = await tx
      .select({ id: runs.id, status: runs.status })
      .from(runs)
      .where(eq(runs.packageId, existing.packageId))
      .orderBy(desc(runs.attemptNo), desc(runs.createdAt))
      .limit(1);

    const blockingImmutableStatus =
      latestRunRow && IMMUTABLE_GATE_STATUSES.has(latestRunRow.status)
        ? latestRunRow.status
        : pkgRow && IMMUTABLE_GATE_STATUSES.has(pkgRow.status)
          ? pkgRow.status
          : null;

    if (blockingImmutableStatus) {
      return {
        ok: false as const,
        status: 409,
        body: {
          code: "PACKAGE_GATE_IMMUTABLE",
          error: `External gate cannot be modified in status ${blockingImmutableStatus}`
        }
      };
    }

    const explicitNote =
      typeof input.resolution_note === "string" ? input.resolution_note.trim() : "";
    const storedDefault =
      typeof existing.defaultDecision === "string" ? existing.defaultDecision.trim() : "";

    let nextResolutionNote: string | null;
    if (explicitNote.length > 0) {
      nextResolutionNote = redactor.redactString(explicitNote);
    } else if (input.use_default === true && storedDefault.length > 0) {
      nextResolutionNote = redactor.redactString(storedDefault);
    } else if (input.resolution_note !== undefined) {
      nextResolutionNote = null;
    } else if (existing.status === "satisfied") {
      nextResolutionNote = existing.resolutionNote;
    } else if (input.use_default !== false && storedDefault.length > 0) {
      nextResolutionNote = redactor.redactString(storedDefault);
    } else {
      nextResolutionNote = existing.resolutionNote;
    }

    const [updated] = await tx
      .update(externalGates)
      .set({
        status: "satisfied",
        satisfiedBy: redactor.redactString(input.satisfied_by),
        satisfiedAt: now,
        resolutionNote: nextResolutionNote
      })
      .where(eq(externalGates.id, input.gate_id))
      .returning();

    if (!updated) {
      return {
        ok: false as const,
        status: 404,
        body: { code: "GATE_NOT_FOUND", error: `External gate ${input.gate_id} not found` }
      };
    }

    return {
      ok: true as const,
      gate: toPublicExternalGateDto(updated as unknown as Record<string, unknown>, redactor)
    };
  });
}

class DecideTransactionAbort extends Error {
  readonly status: number;
  readonly body: Record<string, unknown>;

  constructor(status: number, body: Record<string, unknown>) {
    super(String(body.code ?? "DECIDE_ABORT"));
    this.status = status;
    this.body = body;
  }
}

export async function decideRun(
  db: ShipQueueDb,
  input: z.infer<typeof decideRunBodySchema>,
  defaultActor: string
): Promise<
  | {
      ok: true;
      data: {
        idempotent: boolean;
        decision: {
          id: string;
          run_id: string;
          decision_type: string;
          idempotency_key: string;
          expected_commit_sha: string | null;
          actor: string;
          source: string;
        };
        run: ReturnType<typeof toPublicRunDto>;
        new_run?: ReturnType<typeof toPublicRunDto>;
        staging_lock_released?: boolean;
      };
    }
  | { ok: false; status: number; body: Record<string, unknown> }
> {
  const now = new Date();
  const redactor = getWebSecretRedactor();

  try {
    return await db.transaction(async (tx) => {
    const [runMeta] = await tx
      .select({ id: runs.id, projectId: runs.projectId })
      .from(runs)
      .where(eq(runs.id, input.run_id))
      .limit(1);
    if (!runMeta) {
      return { ok: false as const, status: 404, body: { code: "RUN_NOT_FOUND", error: "Run not found" } };
    }

    // Canonical lock order: projects first (FOR NO KEY UPDATE), then runs (prevents 40P01 deadlock with claimNextRun)
    await tx.execute(sql`SELECT id FROM projects WHERE id = ${runMeta.projectId} FOR NO KEY UPDATE`);

    const [run] = await tx
      .select()
      .from(runs)
      .where(eq(runs.id, input.run_id))
      .for("update");
    if (!run) {
      return { ok: false as const, status: 404, body: { code: "RUN_NOT_FOUND", error: "Run not found" } };
    }

    // Check existing idempotency key FIRST inside the row lock: a retried request
    // sees the already-transitioned run state and must return idempotent: true.
    const [existingDecision] = await tx
      .select()
      .from(ownerDecisions)
      .where(eq(ownerDecisions.idempotencyKey, input.idempotency_key))
      .limit(1);

    if (existingDecision) {
      if (existingDecision.runId !== run.id) {
        return {
          ok: false as const,
          status: 409,
          body: {
            code: "IDEMPOTENCY_KEY_CONFLICT",
            error: "idempotency_key is already bound to a different run"
          }
        };
      }
      return {
        ok: true as const,
        data: {
          idempotent: true,
          decision: {
            id: existingDecision.id,
            run_id: existingDecision.runId,
            decision_type: existingDecision.decisionType,
            idempotency_key: existingDecision.idempotencyKey,
            expected_commit_sha: existingDecision.expectedCommitSha,
            actor: existingDecision.actor,
            source: existingDecision.source
          },
          run: toPublicRunDto(run as unknown as Record<string, unknown>)
        }
      };
    }

    if (
      (input.action === "approve_protected_paths" ||
        input.action === "approve_data_migration" ||
        input.action === "ship") &&
      !input.expected_commit_sha
    ) {
      return {
        ok: false as const,
        status: 400,
        body: {
          code: "COMMIT_SHA_REQUIRED",
          error: `${input.action} requires expected_commit_sha matching run head_commit_sha`
        }
      };
    }

    if (input.expected_commit_sha && run.headCommitSha !== input.expected_commit_sha) {
      return {
        ok: false as const,
        status: 409,
        body: {
          code: "COMMIT_SHA_MISMATCH",
          expected: input.expected_commit_sha,
          actual: run.headCommitSha
        }
      };
    }

    const [approvedDataMigRow] = await tx
      .select({ id: ownerDecisions.id })
      .from(ownerDecisions)
      .where(
        and(
          eq(ownerDecisions.runId, run.id),
          eq(ownerDecisions.decisionType, "approve_data_migration")
        )
      )
      .limit(1);
    const hasApprovedDataMigration = Boolean(approvedDataMigRow);

    const verifyTwoStepConfirmationNonce = async (): Promise<
      { ok: true } | { ok: false; status: number; body: Record<string, unknown> }
    > => {
      const actor = input.actor ?? defaultActor;
      if (!input.confirm_nonce) {
        const nonce = crypto.randomBytes(8).toString("hex");
        const nonceHash = sha256Hex(nonce);
        const expiresAt = new Date(now.getTime() + DESTRUCTIVE_SHIP_NONCE_TTL_MS).toISOString();
        await tx
          .insert(stepCheckpoints)
          .values({
            runId: run.id,
            stepKey: DESTRUCTIVE_SHIP_NONCE_STEP_KEY,
            commitSha: run.headCommitSha,
            payloadJson: {
              nonce_hash: nonceHash,
              commit_sha: run.headCommitSha,
              actor,
              expires_at: expiresAt
            }
          })
          .onConflictDoUpdate({
            target: [stepCheckpoints.runId, stepCheckpoints.stepKey],
            set: {
              commitSha: run.headCommitSha,
              payloadJson: {
                nonce_hash: nonceHash,
                commit_sha: run.headCommitSha,
                actor,
                expires_at: expiresAt
              }
            }
          });
        return {
          ok: false,
          status: 409,
          body: {
            code: "DESTRUCTIVE_CONFIRMATION_REQUIRED",
            error: "Destructive/data-migration gate requires a server-issued 2-step confirm_nonce",
            confirm_nonce: nonce,
            expires_at: expiresAt
          }
        };
      }

      const [checkpoint] = await tx
        .select()
        .from(stepCheckpoints)
        .where(
          and(
            eq(stepCheckpoints.runId, run.id),
            eq(stepCheckpoints.stepKey, DESTRUCTIVE_SHIP_NONCE_STEP_KEY)
          )
        )
        .for("update");

      const payload = checkpoint?.payloadJson ?? null;
      const storedHash = typeof payload?.nonce_hash === "string" ? payload.nonce_hash : "";
      const storedCommitSha = typeof payload?.commit_sha === "string" ? payload.commit_sha : "";
      const storedActor = typeof payload?.actor === "string" ? payload.actor : "";
      const storedExpiresAt = typeof payload?.expires_at === "string" ? payload.expires_at : "";

      if (!checkpoint || !storedHash || !storedExpiresAt) {
        return {
          ok: false,
          status: 409,
          body: {
            code: "DESTRUCTIVE_CONFIRMATION_INVALID",
            error: "No pending server confirmation nonce found for this run"
          }
        };
      }

      const serverExpiresMs = Date.parse(storedExpiresAt);
      if (Number.isNaN(serverExpiresMs) || serverExpiresMs < now.getTime()) {
        await tx
          .delete(stepCheckpoints)
          .where(
            and(
              eq(stepCheckpoints.runId, run.id),
              eq(stepCheckpoints.stepKey, DESTRUCTIVE_SHIP_NONCE_STEP_KEY)
            )
          );
        return {
          ok: false,
          status: 409,
          body: {
            code: "DESTRUCTIVE_CONFIRMATION_EXPIRED",
            error: "Server confirmation nonce has expired"
          }
        };
      }

      const providedHash = sha256Hex(input.confirm_nonce);
      const hashMatches = timingSafeEqualHex(providedHash, storedHash);
      if (!hashMatches || storedCommitSha !== run.headCommitSha || storedActor !== actor) {
        return {
          ok: false,
          status: 409,
          body: {
            code: "DESTRUCTIVE_CONFIRMATION_INVALID",
            error: "Invalid or mismatched confirmation nonce"
          }
        };
      }

      await tx
        .delete(stepCheckpoints)
        .where(
          and(
            eq(stepCheckpoints.runId, run.id),
            eq(stepCheckpoints.stepKey, DESTRUCTIVE_SHIP_NONCE_STEP_KEY)
          )
        );
      return { ok: true };
    };

    let targetStatus: PackageRunStatus | null = null;
    if (input.action === "rescope_restart") {
      if (run.status !== "NEEDS_RESCOPE") {
        return {
          ok: false as const,
          status: 400,
          body: {
            code: "INVALID_STATE",
            error: `rescope_restart requires NEEDS_RESCOPE status, got ${run.status}`
          }
        };
      }
      const [pkgRow] = await tx
        .select({ status: packages.status })
        .from(packages)
        .where(eq(packages.id, run.packageId))
        .limit(1);
      if (pkgRow && (pkgRow.status === "SHIPPED" || pkgRow.status === "CANCELLED")) {
        return {
          ok: false as const,
          status: 409,
          body: {
            code: "PACKAGE_ALREADY_TERMINAL",
            error: `Cannot rescope_restart package in terminal status ${pkgRow.status}`
          }
        };
      }
      const pkgRuns = await tx
        .select({ id: runs.id, status: runs.status, attemptNo: runs.attemptNo })
        .from(runs)
        .where(eq(runs.packageId, run.packageId));
      if (pkgRuns.some((r) => r.status === "SHIPPED")) {
        return {
          ok: false as const,
          status: 409,
          body: {
            code: "PACKAGE_ALREADY_SHIPPED",
            error: "Cannot rescope_restart a package that has already been SHIPPED"
          }
        };
      }
      if (pkgRuns.some((r) => r.attemptNo > run.attemptNo)) {
        return {
          ok: false as const,
          status: 409,
          body: {
            code: "RESCOPE_ALREADY_SUPERSEDED",
            error: "A newer run attempt already exists for this package"
          }
        };
      }
    } else if (input.action === "approve_data_migration") {
      const [projPkg] = await tx
        .select({
          projectSlug: projects.slug,
          packageKey: packages.key,
          destructiveGate: packages.destructiveGate
        })
        .from(packages)
        .innerJoin(projects, eq(packages.projectId, projects.id))
        .where(eq(packages.id, run.packageId))
        .limit(1);
      if (projPkg && isSelfImprovePackage(projPkg.projectSlug, projPkg.packageKey)) {
        return {
          ok: false as const,
          status: 400,
          body: {
            code: "SELF_IMPROVE_APPROVE_DATA_MIGRATION_FORBIDDEN",
            error: "approve_data_migration is strictly forbidden for Self-Improve packages"
          }
        };
      }
      if (
        run.status !== "AWAITING_ACCEPTANCE" &&
        run.status !== "BLOCKED" &&
        run.status !== "AWAITING_OWNER_MIGRATION"
      ) {
        return {
          ok: false as const,
          status: 400,
          body: {
            code: "INVALID_TRANSITION",
            error: `approve_data_migration requires AWAITING_ACCEPTANCE, BLOCKED, or AWAITING_OWNER_MIGRATION status, got ${run.status}`
          }
        };
      }
      if (!run.stageVerifiedSha || run.stageVerifiedSha !== run.headCommitSha) {
        return {
          ok: false as const,
          status: 409,
          body: {
            code: "STAGING_NOT_VERIFIED",
            error: "Run must have stage_verified_sha matching head_commit_sha before approving data migration"
          }
        };
      }
      if (!run.premergeVerdictJson || !isPremergeGreen(run.premergeVerdictJson)) {
        return {
          ok: false as const,
          status: 400,
          body: {
            code: "PREMERGE_NOT_GREEN",
            error: "approve_data_migration requires a green premerge_verdict_json"
          }
        };
      }
      const nonceCheck = await verifyTwoStepConfirmationNonce();
      if (!nonceCheck.ok) {
        return nonceCheck;
      }
      targetStatus = "SHIPPING";
    } else if (input.action === "ship") {
      if (run.status !== "AWAITING_ACCEPTANCE") {
        return {
          ok: false as const,
          status: 400,
          body: {
            code: "INVALID_TRANSITION",
            error: `ship requires AWAITING_ACCEPTANCE status, got ${run.status}`
          }
        };
      }
      if (run.hasContractMigration && !hasApprovedDataMigration) {
        return {
          ok: false as const,
          status: 409,
          body: {
            code: "CONTRACT_MIGRATION_MANUAL_ONLY",
            error: "Cannot auto-ship a run with contract migration; follow the manual runbook"
          }
        };
      }
      if (!run.stageVerifiedSha || run.stageVerifiedSha !== run.headCommitSha) {
        return {
          ok: false as const,
          status: 409,
          body: {
            code: "STAGING_NOT_VERIFIED",
            error: "Run must have stage_verified_sha matching head_commit_sha before shipping"
          }
        };
      }
      if (!run.premergeVerdictJson || !isPremergeGreen(run.premergeVerdictJson)) {
        return {
          ok: false as const,
          status: 400,
          body: {
            code: "PREMERGE_NOT_GREEN",
            error: "ship requires a green premerge_verdict_json"
          }
        };
      }
      const [pkg] = await tx
        .select({ destructiveGate: packages.destructiveGate })
        .from(packages)
        .where(eq(packages.id, run.packageId))
        .limit(1);
      if (pkg?.destructiveGate) {
        const nonceCheck = await verifyTwoStepConfirmationNonce();
        if (!nonceCheck.ok) {
          return nonceCheck;
        }
      }
      targetStatus = input.requires_expand_migration ? "AWAITING_OWNER_MIGRATION" : "SHIPPING";
    } else if (input.action === "apply_expand_migrations") {
      if (run.status !== "AWAITING_OWNER_MIGRATION") {
        return {
          ok: false as const,
          status: 400,
          body: {
            code: "INVALID_TRANSITION",
            error: `apply_expand_migrations requires AWAITING_OWNER_MIGRATION status, got ${run.status}`
          }
        };
      }
      if (run.hasContractMigration) {
        return {
          ok: false as const,
          status: 409,
          body: {
            code: "CONTRACT_MIGRATION_MANUAL_ONLY",
            error: "Contract migrations cannot be auto-applied; follow the manual runbook"
          }
        };
      }
      targetStatus = "SHIPPING";
    } else if (input.action === "mark_shipped") {
      if (run.status !== "DEPLOY_UNKNOWN") {
        return {
          ok: false as const,
          status: 400,
          body: {
            code: "INVALID_TRANSITION",
            error: `mark_shipped requires DEPLOY_UNKNOWN status, got ${run.status}`
          }
        };
      }
      targetStatus = "SHIPPED";
    } else if (input.action === "submit_owner_input") {
      if (run.status !== "AWAITING_OWNER_INPUT") {
        return {
          ok: false as const,
          status: 400,
          body: {
            code: "INVALID_TRANSITION",
            error: `submit_owner_input requires AWAITING_OWNER_INPUT status, got ${run.status}`
          }
        };
      }
      targetStatus = "AUDITING";
    } else if (input.action === "rollback") {
      if (run.status !== "DEPLOY_UNKNOWN") {
        return {
          ok: false as const,
          status: 400,
          body: {
            code: "INVALID_TRANSITION",
            error: `rollback requires DEPLOY_UNKNOWN status, got ${run.status}`
          }
        };
      }
      if (run.hasContractMigration) {
        return {
          ok: false as const,
          status: 409,
          body: {
            code: "ROLLBACK_BLOCKED_CONTRACT_MIGRATION",
            error: "Simple rollback is blocked because has_contract_migration is true"
          }
        };
      }
      targetStatus = input.target_status === "BLOCKED" ? "BLOCKED" : "FAILED";
    } else if (input.action !== "release_staging") {
      switch (input.action) {
        case "pause":
          targetStatus = "PAUSED";
          break;
        case "cancel":
          targetStatus = "CANCELLED";
          break;
        case "approve_protected_paths": {
          const [projPkg] = await tx
            .select({ projectSlug: projects.slug, packageKey: packages.key })
            .from(packages)
            .innerJoin(projects, eq(packages.projectId, projects.id))
            .where(eq(packages.id, run.packageId))
            .limit(1);
          if (projPkg && isSelfImprovePackage(projPkg.projectSlug, projPkg.packageKey)) {
            return {
              ok: false as const,
              status: 400,
              body: {
                code: "SELF_IMPROVE_APPROVE_PROTECTED_FORBIDDEN",
                error: "approve_protected_paths is strictly forbidden for Self-Improve packages"
              }
            };
          }
          if (run.status !== "BLOCKED") {
            return {
              ok: false as const,
              status: 400,
              body: {
                code: "INVALID_TRANSITION",
                error: `approve_protected_paths requires BLOCKED status, got ${run.status}`
              }
            };
          }
          const requestedTarget = input.target_status ?? "VERIFYING";
          if (requestedTarget !== "VERIFYING" && requestedTarget !== "EXECUTING") {
            return {
              ok: false as const,
              status: 400,
              body: {
                code: "INVALID_TRANSITION",
                error: `approve_protected_paths target_status must be VERIFYING or EXECUTING, got ${requestedTarget}`
              }
            };
          }
          targetStatus = requestedTarget;
          break;
        }
        case "request_revision":
          targetStatus = "REVISION_QUEUED";
          break;
        case "retry":
        case "resume": {
          if (run.status === "DEPLOY_UNKNOWN") {
            return {
              ok: false as const,
              status: 400,
              body: {
                code: "INVALID_TRANSITION",
                error: "Cannot exit DEPLOY_UNKNOWN via resume/retry; use mark_shipped, rollback, or cancel"
              }
            };
          }
          if (run.status === "AWAITING_OWNER_MIGRATION") {
            return {
              ok: false as const,
              status: 400,
              body: {
                code: "INVALID_TRANSITION",
                error:
                  "Cannot exit AWAITING_OWNER_MIGRATION via resume/retry; use apply_expand_migrations or cancel"
              }
            };
          }

          const hasGreenPremerge = Boolean(
            run.premergeVerdictJson && isPremergeGreen(run.premergeVerdictJson)
          );
          const hasVerifiedStage = Boolean(
            run.stageVerifiedSha &&
              run.headCommitSha &&
              run.stageVerifiedSha === run.headCommitSha
          );

          if (input.target_status) {
            targetStatus = input.target_status;
          } else if (run.status === "SHIP_LOCK_BUSY") {
            targetStatus = "SHIPPING";
          } else if (
            run.status === "CONFLICT_BLOCKED" &&
            run.headCommitSha === null &&
            run.revisionNo === 0
          ) {
            targetStatus = "AUDITING";
          } else if (PAUSE_ORIGIN_STATES.has(run.status)) {
            // Only consult pause_origin when exiting a PAUSED/PAUSED_BUDGET/PAUSED_RECOVERY/BLOCKED state
            const [pauseOriginCp] = await tx
              .select({ payloadJson: stepCheckpoints.payloadJson })
              .from(stepCheckpoints)
              .where(
                and(
                  eq(stepCheckpoints.runId, run.id),
                  eq(stepCheckpoints.stepKey, PAUSE_ORIGIN_STEP_KEY)
                )
              )
              .limit(1);

            const rawOrigin = pauseOriginCp?.payloadJson?.from_status;
            const parsedOrigin = packageRunStatusSchema.safeParse(rawOrigin);
            const originStatus = parsedOrigin.success ? parsedOrigin.data : null;

            const isOriginProtectedShip =
              originStatus === "SHIPPING" ||
              originStatus === "DEPLOY_UNKNOWN" ||
              originStatus === "AWAITING_OWNER_MIGRATION" ||
              originStatus === "SHIPPED";

            if (
              originStatus &&
              !isOriginProtectedShip &&
              canTransition(run.status, originStatus)
            ) {
              if (originStatus === "AWAITING_ACCEPTANCE" && (!hasGreenPremerge || !hasVerifiedStage)) {
                targetStatus = canTransition(run.status, "PREMERGE")
                  ? "PREMERGE"
                  : canTransition(run.status, "VERIFYING")
                    ? "VERIFYING"
                    : "EXECUTING";
              } else if (
                (originStatus === "READY_FOR_STAGING" || originStatus === "STAGING") &&
                !hasGreenPremerge
              ) {
                targetStatus = canTransition(run.status, "PREMERGE") ? "PREMERGE" : "VERIFYING";
              } else {
                targetStatus = originStatus;
              }
            } else if (
              isOriginProtectedShip &&
              hasGreenPremerge &&
              hasVerifiedStage &&
              canTransition(run.status, "AWAITING_ACCEPTANCE")
            ) {
              targetStatus = "AWAITING_ACCEPTANCE";
            } else if (input.action === "retry") {
              targetStatus = canTransition(run.status, "QUEUED") ? "QUEUED" : "EXECUTING";
            } else {
              targetStatus = canTransition(run.status, "EXECUTING") ? "EXECUTING" : "AUDITING";
            }
          } else if (input.action === "retry") {
            targetStatus = canTransition(run.status, "QUEUED") ? "QUEUED" : "EXECUTING";
          } else {
            targetStatus = canTransition(run.status, "EXECUTING") ? "EXECUTING" : "AUDITING";
          }

          const isProtectedShipTarget =
            targetStatus === "SHIPPING" ||
            targetStatus === "AWAITING_OWNER_MIGRATION" ||
            targetStatus === "SHIPPED";

          if (isProtectedShipTarget) {
            const isAllowedBusyRetry =
              run.status === "SHIP_LOCK_BUSY" && targetStatus === "SHIPPING";
            if (!isAllowedBusyRetry) {
              return {
                ok: false as const,
                status: 400,
                body: {
                  code: "INVALID_TRANSITION",
                  error: `Cannot transition to ${targetStatus} via ${input.action}; use dedicated ship/migration/mark_shipped action`
                }
              };
            }
            if (run.hasContractMigration && !hasApprovedDataMigration) {
              return {
                ok: false as const,
                status: 409,
                body: {
                  code: "CONTRACT_MIGRATION_MANUAL_ONLY",
                  error: "Cannot resume SHIPPING while has_contract_migration is true"
                }
              };
            }
          }
          break;
        }
      }

      if (!canTransition(run.status, targetStatus)) {
        return {
          ok: false as const,
          status: 400,
          body: {
            code: "INVALID_TRANSITION",
            error: `Decision ${input.action} cannot transition ${run.status} -> ${targetStatus}`
          }
        };
      }

      if (
        run.status === "CONFLICT_BLOCKED" &&
        targetStatus === "AUDITING" &&
        (run.headCommitSha !== null || run.revisionNo > 0)
      ) {
        return {
          ok: false as const,
          status: 400,
          body: {
            code: "INVALID_TRANSITION",
            error:
              "Transition CONFLICT_BLOCKED -> AUDITING is only allowed before any commits or revisions (head_commit_sha === null && revision_no === 0)"
          }
        };
      }

      if (targetStatus === "READY_FOR_STAGING" || targetStatus === "STAGING") {
        if (!run.premergeVerdictJson || !isPremergeGreen(run.premergeVerdictJson)) {
          return {
            ok: false as const,
            status: 400,
            body: {
              code: "PREMERGE_NOT_GREEN",
              error: `Transition to ${targetStatus} requires a green premerge_verdict_json`
            }
          };
        }
      }

      if (targetStatus === "AWAITING_ACCEPTANCE") {
        if (!run.premergeVerdictJson || !isPremergeGreen(run.premergeVerdictJson)) {
          return {
            ok: false as const,
            status: 400,
            body: {
              code: "PREMERGE_NOT_GREEN",
              error: "Transition to AWAITING_ACCEPTANCE requires a green premerge_verdict_json"
            }
          };
        }
        if (!run.stageVerifiedSha || !run.headCommitSha || run.stageVerifiedSha !== run.headCommitSha) {
          return {
            ok: false as const,
            status: 400,
            body: {
              code: "STAGING_NOT_VERIFIED",
              error: "Transition to AWAITING_ACCEPTANCE requires stage_verified_sha matching head_commit_sha"
            }
          };
        }
      }
    }

    const safeComment =
      input.comment != null ? redactor.redactString(input.comment) : null;

    const recorded = await recordOwnerDecision(tx as unknown as ShipQueueDb, {
      runId: run.id,
      decisionType: input.action,
      expectedCommitSha: input.expected_commit_sha ?? null,
      idempotencyKey: input.idempotency_key,
      actor: input.actor ?? defaultActor,
      source: input.source,
      comment: safeComment
    });

    const decisionDto = {
      id: recorded.decision.id,
      run_id: recorded.decision.runId,
      decision_type: recorded.decision.decisionType,
      idempotency_key: recorded.decision.idempotencyKey,
      expected_commit_sha: recorded.decision.expectedCommitSha,
      actor: recorded.decision.actor,
      source: recorded.decision.source
    };

    if (!recorded.inserted) {
      return {
        ok: true as const,
        data: {
          idempotent: true,
          decision: decisionDto,
          run: toPublicRunDto(run as unknown as Record<string, unknown>)
        }
      };
    }

    if (input.action === "release_staging") {
      const rel = await releaseStagingLock(tx as unknown as ShipQueueDb, run.projectId, run.id);
      return {
        ok: true as const,
        data: {
          idempotent: false,
          decision: decisionDto,
          run: toPublicRunDto(run as unknown as Record<string, unknown>),
          staging_lock_released: rel.released
        }
      };
    }

    if (input.action === "rescope_restart") {
      await tx.delete(revisionDrafts).where(eq(revisionDrafts.runId, run.id));

      const [maxRow] = await tx
        .select({ maxAttempt: sql<number>`COALESCE(MAX(${runs.attemptNo}), 0)` })
        .from(runs)
        .where(eq(runs.packageId, run.packageId));
      const nextAttemptNo = Number(maxRow?.maxAttempt ?? run.attemptNo) + 1;

      let newRun: typeof runs.$inferSelect | undefined;
      try {
        const [inserted] = await tx
          .insert(runs)
          .values({
            packageId: run.packageId,
            projectId: run.projectId,
            status: "QUEUED",
            attemptNo: nextAttemptNo,
            revisionNo: 0
          })
          .returning();
        newRun = inserted;
      } catch (err) {
        const conflict = extractPgUniqueConflict(err);
        if (conflict) {
          throw new DecideTransactionAbort(409, classifyUniqueConflict(conflict.constraint));
        }
        throw err;
      }

      await tx
        .update(packages)
        .set({ status: "QUEUED", updatedAt: now })
        .where(eq(packages.id, run.packageId));

      if (!newRun) {
        return {
          ok: false as const,
          status: 500,
          body: { code: "RESCOPE_CREATE_FAILED", error: "Failed to create restarted run" }
        };
      }

      return {
        ok: true as const,
        data: {
          idempotent: false,
          decision: decisionDto,
          run: toPublicRunDto(run as unknown as Record<string, unknown>),
          new_run: toPublicRunDto(newRun as unknown as Record<string, unknown>)
        }
      };
    }

    const nextStatus = targetStatus as PackageRunStatus;
    const isFailedRetryToQueued = run.status === "FAILED" && nextStatus === "QUEUED";
    const isConflictResetToAuditing =
      run.status === "CONFLICT_BLOCKED" &&
      nextStatus === "AUDITING" &&
      run.headCommitSha === null &&
      run.revisionNo === 0;
    const shouldClearPremerge =
      isFailedRetryToQueued ||
      nextStatus === "REVISION_QUEUED" ||
      nextStatus === "AUDITING" ||
      nextStatus === "EXECUTING" ||
      nextStatus === "VERIFYING";

    const runUpdate: Partial<typeof runs.$inferInsert> = {
      status: nextStatus,
      runnerId: null,
      leaseExpiresAt: null,
      activePgid: null,
      updatedAt: now
    };
    if (shouldClearPremerge) {
      runUpdate.premergeVerdictJson = null;
    }

    if (isConflictResetToAuditing) {
      runUpdate.baseTrunkSha = null;
      runUpdate.planSha256 = null;
      runUpdate.scopeFilesJson = null;
    }
    if (run.status === "WAITING_QUOTA" && nextStatus !== "WAITING_QUOTA") {
      runUpdate.quotaOriginStatus = null;
      runUpdate.resumeAt = null;
    }
    if (isFailedRetryToQueued) {
      const [maxAttemptRow] = await tx
        .select({ maxAttempt: sql<number>`COALESCE(MAX(${runs.attemptNo}), 0)` })
        .from(runs)
        .where(eq(runs.packageId, run.packageId));
      runUpdate.attemptNo = Number(maxAttemptRow?.maxAttempt ?? run.attemptNo) + 1;
      runUpdate.revisionNo = 0;
      runUpdate.baseTrunkSha = null;
      runUpdate.headCommitSha = null;
      runUpdate.stageVerifiedSha = null;
      runUpdate.planSha256 = null;
      runUpdate.stageUrl = null;
      runUpdate.rollbackTargetSha = null;
      runUpdate.minCompatibleRollbackSha = null;
      runUpdate.hasContractMigration = false;
      runUpdate.executorFamiliesJson = [];
      runUpdate.scopeFilesJson = null;
      runUpdate.activePoolId = null;
      runUpdate.activeModel = null;
      runUpdate.tier = "standard";
      runUpdate.localEligible = false;
      runUpdate.quotaOriginStatus = null;
      runUpdate.resumeAt = null;
    }
    if (input.action === "mark_shipped" && input.rollback_target_sha !== undefined) {
      runUpdate.rollbackTargetSha = input.rollback_target_sha;
    }

    let nextRun: typeof runs.$inferSelect | undefined;
    try {
      if (input.action === "ship" || input.action === "approve_data_migration") {
        // Atomic SQL CAS on current status AND head_commit_sha=$expected
        const [casUpdated] = await tx
          .update(runs)
          .set(runUpdate)
          .where(
            and(
              eq(runs.id, run.id),
              eq(runs.status, run.status),
              eq(runs.headCommitSha, input.expected_commit_sha!)
            )
          )
          .returning();
        nextRun = casUpdated;
        if (!nextRun) {
          throw new DecideTransactionAbort(409, {
            code: "CAS_CONFLICT",
            error: "Run state or head_commit_sha changed concurrently"
          });
        }
      } else {
        const [updated] = await tx
          .update(runs)
          .set(runUpdate)
          .where(eq(runs.id, run.id))
          .returning();
        nextRun = updated;
      }
    } catch (err) {
      if (err instanceof DecideTransactionAbort) throw err;
      const conflict = extractPgUniqueConflict(err);
      if (conflict) {
        throw new DecideTransactionAbort(409, classifyUniqueConflict(conflict.constraint));
      }
      throw err;
    }

    await tx
      .update(packages)
      .set({
        status: nextStatus,
        ...(nextStatus === "SHIPPED" ? { shippedAt: now } : {}),
        updatedAt: now
      })
      .where(eq(packages.id, run.packageId));

    if (nextStatus === "SHIPPED") {
      await completePortalItemsOnPackageShipTx(tx, {
        projectId: run.projectId,
        packageId: run.packageId,
        now
      });
    } else if (nextStatus === "CANCELLED") {
      await unlinkPortalItemsOnPackageCancelTx(tx, {
        projectId: run.projectId,
        packageId: run.packageId,
        now
      });
    }

    await syncIncidentStatusOnRunTransitionTx(tx, {
      packageId: run.packageId,
      runId: run.id,
      toStatus: nextStatus,
      reason: safeComment ?? `Owner action: ${input.action}`
    });

    if (isFailedRetryToQueued) {
      await tx.delete(stepCheckpoints).where(eq(stepCheckpoints.runId, run.id));
      await tx.delete(revisionDrafts).where(eq(revisionDrafts.runId, run.id));
    }

    if (run.status === "CONFLICT_BLOCKED" && nextStatus !== "CONFLICT_BLOCKED") {
      await tx
        .delete(stepCheckpoints)
        .where(
          and(
            eq(stepCheckpoints.runId, run.id),
            eq(stepCheckpoints.stepKey, "conflict_auto_heal")
          )
        );
    }

    if (
      (run.status === "BLOCKED" || run.status === "SHIP_LOCK_BUSY") &&
      nextStatus !== run.status
    ) {
      await tx
        .delete(stepCheckpoints)
        .where(
          and(
            eq(stepCheckpoints.runId, run.id),
            inArray(stepCheckpoints.stepKey, ["ship_block_auto_heal", "ship_auto_retry"])
          )
        );
    }

    if (isConflictResetToAuditing) {
      await tx
        .delete(stepCheckpoints)
        .where(
          and(
            eq(stepCheckpoints.runId, run.id),
            eq(stepCheckpoints.stepKey, "audit")
          )
        );
    }

    if (input.action === "mark_shipped") {
      const updatedIncidents = await tx
        .update(systemIncidents)
        .set({
          status: "applied",
          fixRunId: run.id,
          cooldownUntil: null,
          resolutionNote: safeComment ?? "Marked shipped by owner"
        })
        .where(
          or(
            eq(systemIncidents.fixRunId, run.id),
            eq(systemIncidents.fixPackageId, run.packageId)
          )
        )
        .returning({ id: systemIncidents.id });

      const [projRow] = await tx
        .select({ slug: projects.slug })
        .from(projects)
        .where(eq(projects.id, run.projectId))
        .limit(1);
      const pendingSelfUpdate = await getPendingSelfUpdateState(tx);
      const matchesPendingSelfUpdate = pendingSelfUpdate?.run_id === run.id;
      const isSelfImproveRun =
        matchesPendingSelfUpdate ||
        updatedIncidents.length > 0 ||
        projRow?.slug === SELF_IMPROVE_PROJECT_SLUG;

      if (matchesPendingSelfUpdate || (isSelfImproveRun && !pendingSelfUpdate)) {
        await tx
          .delete(systemState)
          .where(eq(systemState.key, SYSTEM_STATE_PENDING_SELF_UPDATE_KEY));
      }
      if (isSelfImproveRun) {
        await tx
          .insert(systemState)
          .values({
            key: SYSTEM_STATE_DRAINING_KEY,
            valueJson: {
              draining: false,
              expires_at: null,
              reason: "mark_shipped",
              updated_by_runner_id: null
            },
            updatedAt: now
          })
          .onConflictDoUpdate({
            target: systemState.key,
            set: {
              valueJson: {
                draining: false,
                expires_at: null,
                reason: "mark_shipped",
                updated_by_runner_id: null
              },
              updatedAt: now
            }
          });
      }
    }

    if (
      nextStatus === "SHIPPING" ||
      nextStatus === "SHIPPED" ||
      nextStatus === "CANCELLED" ||
      nextStatus === "FAILED" ||
      nextStatus === "NEEDS_RESCOPE"
    ) {
      await tx.delete(revisionDrafts).where(eq(revisionDrafts.runId, run.id));
    }

    if (PAUSE_ORIGIN_STATES.has(nextStatus) && !PAUSE_ORIGIN_STATES.has(run.status)) {
      const effectiveOriginStatus =
        run.status === "WAITING_QUOTA" && run.quotaOriginStatus
          ? run.quotaOriginStatus
          : run.status === "WAITING_SCOPE"
            ? run.headCommitSha || run.scopeFilesJson
              ? "EXECUTING"
              : "AUDITING"
            : run.status;
      await tx
        .insert(stepCheckpoints)
        .values({
          runId: run.id,
          stepKey: PAUSE_ORIGIN_STEP_KEY,
          commitSha: run.headCommitSha,
          payloadJson: {
            from_status: effectiveOriginStatus,
            to_status: nextStatus,
            at: now.toISOString()
          }
        })
        .onConflictDoUpdate({
          target: [stepCheckpoints.runId, stepCheckpoints.stepKey],
          set: {
            commitSha: run.headCommitSha,
            payloadJson: {
              from_status: effectiveOriginStatus,
              to_status: nextStatus,
              at: now.toISOString()
            }
          }
        });
    } else if (PAUSE_ORIGIN_STATES.has(run.status) && !PAUSE_ORIGIN_STATES.has(nextStatus)) {
      await tx
        .delete(stepCheckpoints)
        .where(
          and(
            eq(stepCheckpoints.runId, run.id),
            eq(stepCheckpoints.stepKey, PAUSE_ORIGIN_STEP_KEY)
          )
        );
    }

    if (input.action === "submit_owner_input" && safeComment) {
      await tx
        .insert(stepCheckpoints)
        .values({
          runId: run.id,
          stepKey: "owner_input",
          commitSha: run.headCommitSha,
          payloadJson: { response: safeComment, at: now.toISOString() }
        })
        .onConflictDoUpdate({
          target: [stepCheckpoints.runId, stepCheckpoints.stepKey],
          set: {
            commitSha: run.headCommitSha,
            payloadJson: { response: safeComment, at: now.toISOString() }
          }
        });
    }

    if (input.action === "request_revision" && safeComment) {
      const [existingDraft] = await tx
        .select()
        .from(revisionDrafts)
        .where(eq(revisionDrafts.runId, run.id))
        .limit(1);
      const items = Array.isArray(existingDraft?.itemsJson) ? existingDraft.itemsJson : [];
      const nextItems = [...items, { type: "text", text: safeComment, at: now.toISOString() }];
      await tx
        .insert(revisionDrafts)
        .values({
          runId: run.id,
          chatId: input.source,
          itemsJson: nextItems,
          updatedAt: now
        })
        .onConflictDoUpdate({
          target: revisionDrafts.runId,
          set: { itemsJson: nextItems, updatedAt: now }
        });
    }

    let stagingReleased = false;
    if (isStagingLockReleasedOnTransition(nextStatus)) {
      const rel = await tx
        .update(projects)
        .set({ activeStagingRunId: null })
        .where(and(eq(projects.id, run.projectId), eq(projects.activeStagingRunId, run.id)))
        .returning({ id: projects.id });
      stagingReleased = rel.length > 0;
    }

    if (!nextRun) {
      return {
        ok: false as const,
        status: 500,
        body: { code: "UPDATE_FAILED", error: "Failed to update run" }
      };
    }

    return {
      ok: true as const,
      data: {
        idempotent: false,
        decision: decisionDto,
        run: toPublicRunDto(nextRun as unknown as Record<string, unknown>),
        staging_lock_released: stagingReleased
      }
    };
  });
  } catch (err) {
    if (err instanceof DecideTransactionAbort) {
      return { ok: false as const, status: err.status, body: err.body };
    }
    throw err;
  }
}
