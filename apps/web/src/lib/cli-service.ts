import { and, eq } from "drizzle-orm";
import {
  canTransition,
  importPackagesPayloadSchema,
  isPremergeGreen,
  isStagingLockReleasedOnTransition,
  packageRunStatusSchema,
  toPublicPackageDto,
  toPublicProjectDto,
  toPublicRunDto,
  validatePackageDag,
  type PackageRunStatus
} from "@shipqueue/contracts";
import {
  externalGates,
  ownerDecisions,
  packageDependencies,
  packages,
  projects,
  recordOwnerDecision,
  releaseStagingLock,
  revisionDrafts,
  runs,
  type ShipQueueDb
} from "@shipqueue/db";
import { z } from "zod";

const DESTRUCTIVE_MARKER_RE = /\b(?:DROP|IRREVERSIBLE)\b|НЕОБРАТИМ/iu;

export const registerProjectBodySchema = z
  .object({
    slug: z
      .string()
      .trim()
      .min(1)
      .regex(/^[a-z0-9-]+$/, "slug must be lowercase alphanumeric with hyphens"),
    name: z.string().trim().min(1),
    stage_url_template: z.string().trim().min(1).nullable().optional()
  })
  .strict();

export const satisfyGateBodySchema = z
  .object({
    gate_id: z.string().uuid(),
    satisfied_by: z.string().trim().min(1).default("owner")
  })
  .strict();

export const decideActionSchema = z.enum([
  "resume",
  "pause",
  "cancel",
  "release_staging",
  "approve_protected_paths",
  "retry",
  "rescope_restart",
  "request_revision"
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
    comment: z.string().nullable().optional()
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
  const [project] = await db
    .select()
    .from(projects)
    .where(eq(projects.slug, input.project_slug))
    .limit(1);

  if (!project) {
    return {
      ok: false,
      status: 404,
      body: { code: "PROJECT_NOT_FOUND", error: `Project ${input.project_slug} is not registered` }
    };
  }

  // Load existing packages and dependencies for full-graph cycle validation
  const existingPkgs = await db
    .select()
    .from(packages)
    .where(eq(packages.projectId, project.id));

  const existingById = new Map(existingPkgs.map((p) => [p.id, p]));
  const existingDepMap = new Map<string, string[]>();
  for (const existing of existingPkgs) {
    const depRows = await db
      .select({ dependsOnId: packageDependencies.dependsOnPackageId })
      .from(packageDependencies)
      .where(eq(packageDependencies.packageId, existing.id));
    existingDepMap.set(
      existing.key,
      depRows
        .map((r) => existingById.get(r.dependsOnId)?.key)
        .filter((k): k is string => Boolean(k))
    );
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
      dagNodes.push({
        key,
        depends_on: inc.depends_on.filter((d) => knownKeys.has(d))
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
      ok: false,
      status: 400,
      body: {
        code: "DAG_CYCLE",
        cycle: dagResult.cycle,
        message: dagResult.message
      }
    };
  }

  const now = new Date();
  const result = await db.transaction(async (tx) => {
    const keyToPackage = new Map<string, typeof packages.$inferSelect>();
    for (const existing of existingPkgs) {
      keyToPackage.set(existing.key, existing);
    }

    const importedRows: Array<typeof packages.$inferSelect> = [];
    for (const item of input.packages) {
      const combinedText = [
        item.title,
        item.plan_path,
        ...item.external_gates,
        ...item.depends_on.filter((d) => !knownKeys.has(d))
      ].join(" ");
      const destructive = item.destructive_gate || DESTRUCTIVE_MARKER_RE.test(combinedText);

      const existing = keyToPackage.get(item.key);
      if (existing) {
        const [updated] = await tx
          .update(packages)
          .set({
            title: item.title,
            planPath: item.plan_path,
            auditPath: item.audit_path ?? existing.auditPath,
            priorityScore: item.priority_score,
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
            planPath: item.plan_path,
            auditPath: item.audit_path ?? null,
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

      // Replace previous package_dependencies so DB state matches the DAG validated above
      await tx.delete(packageDependencies).where(eq(packageDependencies.packageId, pkg.id));

      const textualConditions: string[] = [...item.external_gates];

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
          textualConditions.push(dep);
        }
      }

      const uniqueConditions = Array.from(new Set(textualConditions.map((s) => s.trim()))).filter(
        Boolean
      );

      if (uniqueConditions.length > 0) {
        const existingGates = await tx
          .select()
          .from(externalGates)
          .where(eq(externalGates.packageId, pkg.id));
        const byLabel = new Map(existingGates.map((g) => [g.label, g]));

        for (const label of uniqueConditions) {
          const found = byLabel.get(label);
          if (found) {
            createdOrExistingGates.push({
              id: found.id,
              package_id: found.packageId,
              package_key: pkg.key,
              label: found.label,
              status: found.status
            });
          } else {
            const [gate] = await tx
              .insert(externalGates)
              .values({
                packageId: pkg.id,
                label,
                status: "pending"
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
      project_slug: project.slug,
      imported_count: importedRows.length,
      dependencies_count: dependenciesCount,
      packages: importedRows.map((row) =>
        toPublicPackageDto(row as unknown as Record<string, unknown>)
      ),
      external_gates: createdOrExistingGates
    };
  });

  return { ok: true, data: result };
}

export async function satisfyExternalGate(
  db: ShipQueueDb,
  input: z.infer<typeof satisfyGateBodySchema>
) {
  const now = new Date();
  const [updated] = await db
    .update(externalGates)
    .set({
      status: "satisfied",
      satisfiedBy: input.satisfied_by,
      satisfiedAt: now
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
    gate: {
      id: updated.id,
      package_id: updated.packageId,
      label: updated.label,
      status: updated.status,
      satisfied_by: updated.satisfiedBy,
      satisfied_at: updated.satisfiedAt?.toISOString() ?? null
    }
  };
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

  return db.transaction(async (tx) => {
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

    if (input.action === "approve_protected_paths" && !input.expected_commit_sha) {
      return {
        ok: false as const,
        status: 400,
        body: {
          code: "COMMIT_SHA_REQUIRED",
          error: "approve_protected_paths requires expected_commit_sha matching run head_commit_sha"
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
    } else if (input.action !== "release_staging") {
      switch (input.action) {
        case "pause":
          targetStatus = "PAUSED";
          break;
        case "cancel":
          targetStatus = "CANCELLED";
          break;
        case "approve_protected_paths":
          targetStatus = input.target_status ?? "VERIFYING";
          break;
        case "request_revision":
          targetStatus = "REVISION_QUEUED";
          break;
        case "retry":
          targetStatus =
            input.target_status ?? (canTransition(run.status, "QUEUED") ? "QUEUED" : "EXECUTING");
          break;
        case "resume":
          targetStatus =
            input.target_status ?? (canTransition(run.status, "EXECUTING") ? "EXECUTING" : "AUDITING");
          break;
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
    }

    const recorded = await recordOwnerDecision(tx as unknown as ShipQueueDb, {
      runId: run.id,
      decisionType: input.action,
      expectedCommitSha: input.expected_commit_sha ?? null,
      idempotencyKey: input.idempotency_key,
      actor: input.actor ?? defaultActor,
      source: input.source,
      comment: input.comment ?? null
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
      const [newRun] = await tx
        .insert(runs)
        .values({
          packageId: run.packageId,
          projectId: run.projectId,
          status: "QUEUED",
          attemptNo: run.attemptNo + 1,
          revisionNo: 0
        })
        .returning();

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
    const shouldClearPremerge =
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

    const [nextRun] = await tx
      .update(runs)
      .set(runUpdate)
      .where(eq(runs.id, run.id))
      .returning();

    await tx
      .update(packages)
      .set({ status: nextStatus, updatedAt: now })
      .where(eq(packages.id, run.packageId));

    if (input.action === "request_revision" && input.comment) {
      const [existingDraft] = await tx
        .select()
        .from(revisionDrafts)
        .where(eq(revisionDrafts.runId, run.id))
        .limit(1);
      const items = Array.isArray(existingDraft?.itemsJson) ? existingDraft.itemsJson : [];
      const nextItems = [...items, { type: "text", text: input.comment, at: now.toISOString() }];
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
}
