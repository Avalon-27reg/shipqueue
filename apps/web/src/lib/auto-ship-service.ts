import crypto from "node:crypto";
import { and, asc, eq, inArray, isNull, sql } from "drizzle-orm";
import {
  AUTO_SHIP_POLICY_MODES,
  isPackageCoveredByFullAutoShip,
  isPremergeGreen,
  isSelfImprovePackage,
  projectAutoShipPolicySchema,
  type AutoShipPolicyMode,
  type ProjectAutoShipPolicy
} from "@shipqueue/contracts";
import {
  appendRunEventTx,
  ownerDecisions,
  packages,
  projects,
  runs,
  systemState,
  type ShipQueueDb
} from "@shipqueue/db";
import { z } from "zod";
import { getWebSecretRedactor } from "./auth";

export const SYSTEM_STATE_AUTO_SHIP_POLICIES_KEY = "auto_ship_policies";

type DbOrTx = Pick<ShipQueueDb, "select" | "insert" | "update" | "delete" | "execute">;

export const setProjectAutoShipBodySchema = z
  .object({
    project_slug: z.string().trim().min(1).max(120),
    mode: z.enum(AUTO_SHIP_POLICY_MODES),
    package_patterns: z
      .array(z.string().trim().min(1).max(120))
      .max(50)
      .default([]),
    auto_approve_expand_migrations: z.boolean().default(true)
  })
  .strict();

export function makeDefaultProjectAutoShipPolicy(): ProjectAutoShipPolicy {
  return {
    mode: "manual",
    package_patterns: [],
    auto_approve_expand_migrations: false,
    updated_at: null,
    updated_by: null
  };
}

export async function getAutoShipPoliciesMap(
  db: DbOrTx
): Promise<Record<string, ProjectAutoShipPolicy>> {
  const [row] = await db
    .select()
    .from(systemState)
    .where(eq(systemState.key, SYSTEM_STATE_AUTO_SHIP_POLICIES_KEY))
    .limit(1);

  const raw = row?.valueJson;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return {};
  }

  const out: Record<string, ProjectAutoShipPolicy> = {};
  for (const [slug, val] of Object.entries(raw)) {
    const parsed = projectAutoShipPolicySchema.safeParse(val);
    if (parsed.success) {
      out[slug] = parsed.data;
    }
  }
  return out;
}

export async function setProjectAutoShipPolicy(
  db: ShipQueueDb,
  input: z.infer<typeof setProjectAutoShipBodySchema> & { actor: string },
  now: Date = new Date()
): Promise<
  | {
      ok: true;
      project_slug: string;
      policy: ProjectAutoShipPolicy;
      promoted_run_ids: string[];
    }
  | {
      ok: false;
      status: number;
      code: string;
      error: string;
    }
> {
  const redactor = getWebSecretRedactor();
  const normalizedPatterns = Array.from(
    new Set(
      input.package_patterns
        .map((p) => redactor.redactString(p.trim()))
        .filter((p) => p.length > 0)
    )
  ).slice(0, 50);

  const safeActor = redactor.redactString(input.actor.trim() || "owner:admin").slice(0, 120);
  const policy: ProjectAutoShipPolicy = projectAutoShipPolicySchema.parse({
    mode: input.mode,
    package_patterns: normalizedPatterns,
    auto_approve_expand_migrations: input.auto_approve_expand_migrations,
    updated_at: now.toISOString(),
    updated_by: safeActor
  });

  return db.transaction(async (tx) => {
    const [project] = await tx
      .select()
      .from(projects)
      .where(eq(projects.slug, input.project_slug))
      .for("update");

    if (!project) {
      return {
        ok: false as const,
        status: 404,
        code: "PROJECT_NOT_FOUND",
        error: `Project "${input.project_slug}" not found`
      };
    }

    // Serialize concurrent updates across different projects on the shared auto_ship_policies map
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${SYSTEM_STATE_AUTO_SHIP_POLICIES_KEY}))`);

    const existingMap = await getAutoShipPoliciesMap(tx);
    const nextMap: Record<string, unknown> = {
      ...existingMap,
      [project.slug]: policy
    };

    await tx
      .insert(systemState)
      .values({
        key: SYSTEM_STATE_AUTO_SHIP_POLICIES_KEY,
        valueJson: nextMap,
        updatedAt: now
      })
      .onConflictDoUpdate({
        target: systemState.key,
        set: {
          valueJson: nextMap,
          updatedAt: now
        }
      });

    // Immediately auto-promote any currently waiting green non-destructive runs covered by the new policy
    const promotedRunIds: string[] = [];
    if (policy.mode === "auto_ship_patterns" || policy.mode === "auto_ship_all") {
      const waitingRuns = await tx
        .select()
        .from(runs)
        .where(
          and(
            eq(runs.projectId, project.id),
            inArray(runs.status, ["AWAITING_ACCEPTANCE", "AWAITING_OWNER_MIGRATION"]),
            isNull(runs.runnerId)
          )
        )
        .orderBy(asc(runs.updatedAt), asc(runs.id))
        .for("update");

      for (const waitingRun of waitingRuns) {
        if (waitingRun.hasContractMigration) continue;
        if (!waitingRun.headCommitSha || waitingRun.stageVerifiedSha !== waitingRun.headCommitSha) {
          continue;
        }
        if (!waitingRun.premergeVerdictJson || !isPremergeGreen(waitingRun.premergeVerdictJson)) {
          continue;
        }
        if (
          waitingRun.status === "AWAITING_OWNER_MIGRATION" &&
          !policy.auto_approve_expand_migrations
        ) {
          continue;
        }

        const [pkg] = await tx
          .select()
          .from(packages)
          .where(eq(packages.id, waitingRun.packageId))
          .limit(1);
        if (!pkg) continue;
        if (isSelfImprovePackage(project.slug, pkg.key)) continue;

        const coverage = isPackageCoveredByFullAutoShip(pkg.key, policy, pkg.destructiveGate);
        if (!coverage.covered) continue;

        const decisionType = policy.auto_approve_expand_migrations
          ? "apply_expand_migrations"
          : "ship";
        const idempKey = `policy-save-promote:${waitingRun.id}:${waitingRun.headCommitSha}:${crypto.randomUUID()}`;

        await tx.insert(ownerDecisions).values({
          runId: waitingRun.id,
          decisionType,
          idempotencyKey: idempKey,
          expectedCommitSha: waitingRun.headCommitSha,
          actor: `policy:${policy.mode}`,
          source: "admin_policy",
          comment: `Auto-promoted by project policy (${policy.mode}${coverage.matchedPattern ? `: ${coverage.matchedPattern}` : ""})`
        });

        await tx
          .update(runs)
          .set({
            status: "SHIPPING",
            updatedAt: now
          })
          .where(eq(runs.id, waitingRun.id));

        await tx
          .update(packages)
          .set({
            status: "SHIPPING",
            updatedAt: now
          })
          .where(eq(packages.id, pkg.id));

        await appendRunEventTx(tx, {
          runId: waitingRun.id,
          projectId: project.id,
          eventType: "stage.auto_ship.triggered",
          level: "info",
          message: `Автовыкат (${policy.mode}${coverage.matchedPattern ? `, маска ${coverage.matchedPattern}` : ""}): запуск переведён в SHIPPING`,
          payloadJson: {
            policy_mode: policy.mode,
            matched_pattern: coverage.matchedPattern,
            head_commit_sha: waitingRun.headCommitSha
          }
        });

        promotedRunIds.push(waitingRun.id);
      }
    }

    return {
      ok: true as const,
      project_slug: project.slug,
      policy,
      promoted_run_ids: promotedRunIds
    };
  });
}

export type { AutoShipPolicyMode, ProjectAutoShipPolicy };
export { sql };
