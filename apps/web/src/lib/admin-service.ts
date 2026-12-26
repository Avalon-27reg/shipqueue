import { and, asc, desc, eq, gt, inArray, isNull, ne } from "drizzle-orm";
import {
  MAX_RUN_ARTIFACT_BYTES,
  toPublicExternalGateDto,
  toPublicPackageDto,
  toPublicProjectDto,
  toPublicProviderHealthDto,
  toPublicRunArtifactDto,
  toPublicRunDto,
  toPublicRunEventDto,
  toPublicRunPhaseDto,
  type PackageRunStatus,
  type ProjectAutoShipPolicy,
  type PublicPackageDto,
  type PublicProjectDto,
  type PublicProviderHealthDto,
  type PublicRunArtifactDto,
  type PublicRunDto,
  type PublicRunEventDto,
  type PublicRunPhaseDto,
  type QueuePausedStateSnapshot,
  type RunArtifactKind
} from "@shipqueue/contracts";
import {
  externalGates,
  ownerDecisions,
  packageDependencies,
  packages,
  portalItems,
  projects,
  providerHealth,
  runArtifacts,
  runEvents,
  runPhases,
  runners,
  runs,
  stepCheckpoints,
  systemIncidents,
  type ShipQueueDb
} from "@shipqueue/db";
import { getWebSecretRedactor } from "./auth";
import { getAutoShipPoliciesMap, makeDefaultProjectAutoShipPolicy } from "./auto-ship-service";
import { getQueuePausedState } from "./self-improve-service";

const RUNNER_ONLINE_THRESHOLD_MS = 90_000;
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const ACTIVE_RUN_STATUSES = new Set<PackageRunStatus>([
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
  "WAITING_SCOPE"
]);

const ALLOWED_ARTIFACT_UPLOAD_STATUSES = new Set<PackageRunStatus>([
  "AUDITING",
  "EXECUTING",
  "VERIFYING",
  "PREMERGE",
  "READY_FOR_STAGING",
  "STAGING"
]);

const NON_BLOCKABLE_STATUSES = new Set<PackageRunStatus>([
  "SHIPPED",
  "CANCELLED",
  "FAILED",
  "SHIPPING",
  "SHIP_LOCK_BUSY",
  "DEPLOY_UNKNOWN"
]);

export interface AdminExternalGateDto {
  id: string;
  package_id: string;
  label: string;
  description?: string | null;
  default_decision?: string | null;
  options?: string[];
  waiting_on_keys?: string[];
  is_blocking_now?: boolean;
  status: "pending" | "satisfied";
  satisfied_by: string | null;
  satisfied_at: string | null;
  resolution_note: string | null;
  created_at: string;
}

export interface AdminRunDetailDto extends PublicRunDto {
  phases: PublicRunPhaseDto[];
  artifacts: PublicRunArtifactDto[];
  open_questions?: string[];
  approved_protected_commit_sha?: string | null;
  latest_error_reason?: string | null;
  checkpoints: Array<{
    step_key: string;
    commit_sha: string | null;
    payload_json: Record<string, unknown> | null;
  }>;
}

export interface AdminPackageItemDto extends PublicPackageDto {
  external_gates: AdminExternalGateDto[];
  latest_run: AdminRunDetailDto | null;
}

export interface AdminProjectOverviewDto extends PublicProjectDto {
  auto_ship_policy?: ProjectAutoShipPolicy;
  packages: AdminPackageItemDto[];
  open_gates: Array<AdminExternalGateDto & { package_key: string; package_title: string }>;
}

export interface AdminActiveRunSummaryDto {
  run_id: string;
  project_id: string;
  project_slug: string;
  project_name: string;
  package_id: string;
  package_key: string;
  package_title: string;
  status: PackageRunStatus;
  active_pool_id: string | null;
  active_model: string | null;
  tier: "standard" | "complex";
  attempt_no: number;
  revision_no: number;
  updated_at: string;
}

export interface AdminRunnerStatusDto {
  id: string;
  name: string;
  last_seen_at: string | null;
  online: boolean;
}

export interface AdminOverviewResponseDto {
  projects: AdminProjectOverviewDto[];
  active_runs: AdminActiveRunSummaryDto[];
  providers: PublicProviderHealthDto[];
  runners: AdminRunnerStatusDto[];
  incidents_count: number;
  portal_pending_triage_count?: number;
  queue_paused: QueuePausedStateSnapshot;
  server_time: string;
}

export function isPngBuffer(buf: Buffer): boolean {
  if (buf.length < PNG_MAGIC.length) return false;
  return buf.subarray(0, PNG_MAGIC.length).equals(PNG_MAGIC);
}

export async function getAdminOverview(
  db: ShipQueueDb,
  now: Date = new Date()
): Promise<AdminOverviewResponseDto> {
  const redactor = getWebSecretRedactor();

  const [
    projectRows,
    packageRows,
    depRows,
    runRows,
    gateRows,
    providerRows,
    runnerRows,
    activeIncidentRows,
    pendingPortalRows,
    queuePaused,
    autoShipPoliciesMap
  ] = await Promise.all([
    db.select().from(projects).orderBy(asc(projects.createdAt), asc(projects.slug)),
    db
      .select()
      .from(packages)
      .orderBy(desc(packages.priorityScore), asc(packages.createdAt), asc(packages.key)),
    db.select().from(packageDependencies),
    db.select().from(runs).orderBy(desc(runs.attemptNo), desc(runs.createdAt)),
    db.select().from(externalGates).orderBy(asc(externalGates.createdAt)),
    db.select().from(providerHealth).orderBy(asc(providerHealth.poolId)),
    db
      .select({
        id: runners.id,
        name: runners.name,
        lastSeenAt: runners.lastSeenAt
      })
      .from(runners)
      .where(isNull(runners.revokedAt))
      .orderBy(asc(runners.name)),
    db
      .select({ id: systemIncidents.id })
      .from(systemIncidents)
      .where(inArray(systemIncidents.status, ["open", "fix_in_progress", "ready_for_approval"])),
    db
      .select({ id: portalItems.id })
      .from(portalItems)
      .where(eq(portalItems.moderationStatus, "pending_triage")),
    getQueuePausedState(db),
    getAutoShipPoliciesMap(db)
  ]);

  // Latest run per package (runs already ordered by attempt_no DESC, created_at DESC)
  const latestRunByPackage = new Map<string, typeof runs.$inferSelect>();
  for (const r of runRows) {
    if (!latestRunByPackage.has(r.packageId)) {
      latestRunByPackage.set(r.packageId, r);
    }
  }

  const relevantRunIds = Array.from(latestRunByPackage.values()).map((r) => r.id);

  const [
    phaseRows,
    artifactRows,
    checkpointRows,
    ownerInputEventRows,
    approvedProtectedRows,
    latestBlockEventRows
  ] =
    relevantRunIds.length > 0
      ? await Promise.all([
          db
            .select()
            .from(runPhases)
            .where(inArray(runPhases.runId, relevantRunIds))
            .orderBy(asc(runPhases.phaseIndex)),
          // Strictly omit contentBytes from overview metadata
          db
            .select({
              id: runArtifacts.id,
              runId: runArtifacts.runId,
              kind: runArtifacts.kind,
              mimeType: runArtifacts.mimeType,
              sizeBytes: runArtifacts.sizeBytes,
              createdAt: runArtifacts.createdAt
            })
            .from(runArtifacts)
            .where(inArray(runArtifacts.runId, relevantRunIds))
            .orderBy(desc(runArtifacts.createdAt)),
          db
            .select({
              runId: stepCheckpoints.runId,
              stepKey: stepCheckpoints.stepKey,
              commitSha: stepCheckpoints.commitSha,
              payloadJson: stepCheckpoints.payloadJson
            })
            .from(stepCheckpoints)
            .where(inArray(stepCheckpoints.runId, relevantRunIds)),
          db
            .select({
              runId: runEvents.runId,
              seq: runEvents.seq,
              payloadJson: runEvents.payloadJson
            })
            .from(runEvents)
            .where(
              and(
                inArray(runEvents.runId, relevantRunIds),
                eq(runEvents.eventType, "audit.needs_owner_input")
              )
            )
            .orderBy(desc(runEvents.seq)),
          db
            .select({
              runId: ownerDecisions.runId,
              expectedCommitSha: ownerDecisions.expectedCommitSha
            })
            .from(ownerDecisions)
            .where(
              and(
                inArray(ownerDecisions.runId, relevantRunIds),
                eq(ownerDecisions.decisionType, "approve_protected_paths")
              )
            )
            .orderBy(desc(ownerDecisions.createdAt)),
          db
            .select({
              runId: runEvents.runId,
              message: runEvents.message
            })
            .from(runEvents)
            .where(
              and(
                inArray(runEvents.runId, relevantRunIds),
                inArray(runEvents.eventType, ["run.blocked", "run.error", "ship.preflight_blocked"])
              )
            )
            .orderBy(desc(runEvents.id))
        ])
      : [[], [], [], [], [], []];

  const approvedProtectedByRun = new Map<string, string | null>();
  for (const row of approvedProtectedRows) {
    if (!approvedProtectedByRun.has(row.runId)) {
      approvedProtectedByRun.set(row.runId, row.expectedCommitSha ?? null);
    }
  }
  const latestErrorReasonByRun = new Map<string, string | null>();
  for (const row of latestBlockEventRows) {
    if (!latestErrorReasonByRun.has(row.runId)) {
      latestErrorReasonByRun.set(row.runId, redactor.redactString(row.message));
    }
  }

  const openQuestionsByRun = new Map<string, string[]>();
  for (const ev of ownerInputEventRows) {
    if (openQuestionsByRun.has(ev.runId)) continue;
    const rawQuestions = ev.payloadJson?.open_questions;
    const questions = Array.isArray(rawQuestions)
      ? rawQuestions
          .filter((item): item is string => typeof item === "string" && item.trim().length > 0)
          .map((item) => redactor.redactString(item.trim()))
      : [];
    openQuestionsByRun.set(ev.runId, questions);
  }

  const phasesByRun = new Map<string, PublicRunPhaseDto[]>();
  for (const ph of phaseRows) {
    const list = phasesByRun.get(ph.runId) ?? [];
    list.push(toPublicRunPhaseDto(ph as unknown as Record<string, unknown>));
    phasesByRun.set(ph.runId, list);
  }

  const artifactsByRun = new Map<string, PublicRunArtifactDto[]>();
  for (const art of artifactRows) {
    const list = artifactsByRun.get(art.runId) ?? [];
    list.push(toPublicRunArtifactDto(art as unknown as Record<string, unknown>));
    artifactsByRun.set(art.runId, list);
  }

  const checkpointsByRun = new Map<
    string,
    Array<{
      step_key: string;
      commit_sha: string | null;
      payload_json: Record<string, unknown> | null;
    }>
  >();
  for (const cp of checkpointRows) {
    // Never leak internal confirmation nonce hashes to admin overview
    if (cp.stepKey === "destructive_ship_nonce") continue;
    let sanitizedPayload: Record<string, unknown> | null = null;
    if (cp.payloadJson) {
      const redacted = redactor.redactValue(cp.payloadJson);
      const {
        screenshots_desktop: _omittedDesktop,
        screenshots_mobile: _omittedMobile,
        ...restPayload
      } = redacted;
      void _omittedDesktop;
      void _omittedMobile;
      sanitizedPayload = restPayload;
    }
    const list = checkpointsByRun.get(cp.runId) ?? [];
    list.push({
      step_key: cp.stepKey,
      commit_sha: cp.commitSha,
      payload_json: sanitizedPayload
    });
    checkpointsByRun.set(cp.runId, list);
  }

  const packageById = new Map(packageRows.map((p) => [p.id, p]));
  const unshippedDepsByPkg = new Map<string, Array<typeof packages.$inferSelect>>();
  for (const dep of depRows) {
    const depPkg = packageById.get(dep.dependsOnPackageId);
    if (!depPkg || depPkg.status === "SHIPPED") continue;
    const list = unshippedDepsByPkg.get(dep.packageId) ?? [];
    list.push(depPkg);
    unshippedDepsByPkg.set(dep.packageId, list);
  }

  const waitingOnKeysByPackage = new Map<string, string[]>();
  for (const [pkgId, depPkgs] of unshippedDepsByPkg.entries()) {
    const sortedKeys = Array.from(
      new Set(
        [...depPkgs]
          .sort((a, b) => {
            const diff = a.createdAt.getTime() - b.createdAt.getTime();
            return diff !== 0 ? diff : a.key.localeCompare(b.key);
          })
          .map((p) => p.key)
      )
    );
    waitingOnKeysByPackage.set(pkgId, sortedKeys);
  }

  const gatesByPackage = new Map<string, AdminExternalGateDto[]>();
  for (const g of gateRows) {
    const baseDto = toPublicExternalGateDto(g as unknown as Record<string, unknown>, redactor);
    const waitingOnKeys = waitingOnKeysByPackage.get(g.packageId) ?? [];
    const ownerPkg = packageById.get(g.packageId);
    const ownerLatestRun = latestRunByPackage.get(g.packageId);
    const isNonBlockable =
      !ownerPkg ||
      NON_BLOCKABLE_STATUSES.has(ownerPkg.status) ||
      Boolean(ownerLatestRun && NON_BLOCKABLE_STATUSES.has(ownerLatestRun.status));
    const isPaused =
      ownerPkg?.status === "PAUSED" || ownerLatestRun?.status === "PAUSED";
    const isBlockingNow =
      !isNonBlockable && !isPaused && baseDto.status === "pending" && waitingOnKeys.length === 0;
    const list = gatesByPackage.get(g.packageId) ?? [];
    list.push({
      ...baseDto,
      waiting_on_keys: waitingOnKeys,
      is_blocking_now: isBlockingNow
    });
    gatesByPackage.set(g.packageId, list);
  }

  const packagesByProject = new Map<string, AdminPackageItemDto[]>();
  const openGatesByProject = new Map<
    string,
    Array<AdminExternalGateDto & { package_key: string; package_title: string }>
  >();

  const projectById = new Map(projectRows.map((p) => [p.id, p]));
  const activeRuns: AdminActiveRunSummaryDto[] = [];

  for (const pkg of packageRows) {
    const pkgDto = toPublicPackageDto(pkg as unknown as Record<string, unknown>);
    const pkgGates = gatesByPackage.get(pkg.id) ?? [];
    const latestRunRow = latestRunByPackage.get(pkg.id) ?? null;

    let latestRun: AdminRunDetailDto | null = null;
    if (latestRunRow) {
      const baseRun = toPublicRunDto(latestRunRow as unknown as Record<string, unknown>);
      latestRun = {
        ...baseRun,
        stage_url: baseRun.stage_url == null ? null : redactor.redactString(baseRun.stage_url),
        premerge_verdict_json:
          baseRun.premerge_verdict_json == null
            ? null
            : redactor.redactValue(baseRun.premerge_verdict_json),
        phases: phasesByRun.get(latestRunRow.id) ?? [],
        artifacts: artifactsByRun.get(latestRunRow.id) ?? [],
        open_questions: openQuestionsByRun.get(latestRunRow.id) ?? [],
        approved_protected_commit_sha: approvedProtectedByRun.get(latestRunRow.id) ?? null,
        latest_error_reason: latestErrorReasonByRun.get(latestRunRow.id) ?? null,
        checkpoints: checkpointsByRun.get(latestRunRow.id) ?? []
      };

      if (ACTIVE_RUN_STATUSES.has(latestRunRow.status)) {
        const proj = projectById.get(pkg.projectId);
        activeRuns.push({
          run_id: latestRunRow.id,
          project_id: pkg.projectId,
          project_slug: proj?.slug ?? "",
          project_name: proj?.name ?? "",
          package_id: pkg.id,
          package_key: pkg.key,
          package_title: pkg.title,
          status: latestRunRow.status,
          active_pool_id: latestRunRow.activePoolId,
          active_model: latestRunRow.activeModel,
          tier: latestRunRow.tier,
          attempt_no: latestRunRow.attemptNo,
          revision_no: latestRunRow.revisionNo,
          updated_at: latestRunRow.updatedAt.toISOString()
        });
      }
    }

    const projPkgs = packagesByProject.get(pkg.projectId) ?? [];
    projPkgs.push({
      ...pkgDto,
      external_gates: pkgGates,
      latest_run: latestRun
    });
    packagesByProject.set(pkg.projectId, projPkgs);

    const isPkgNonBlockable =
      NON_BLOCKABLE_STATUSES.has(pkg.status) ||
      Boolean(latestRunRow && NON_BLOCKABLE_STATUSES.has(latestRunRow.status));
    const openGates = isPkgNonBlockable
      ? []
      : pkgGates.filter((g) => g.status === "pending");
    if (openGates.length > 0) {
      const projGates = openGatesByProject.get(pkg.projectId) ?? [];
      for (const og of openGates) {
        projGates.push({
          ...og,
          package_key: pkg.key,
          package_title: pkg.title
        });
      }
      projGates.sort((a, b) => Number(Boolean(b.is_blocking_now)) - Number(Boolean(a.is_blocking_now)));
      openGatesByProject.set(pkg.projectId, projGates);
    }
  }

  const projectsOverview: AdminProjectOverviewDto[] = projectRows.map((p) => {
    const baseProj = toPublicProjectDto(p as unknown as Record<string, unknown>);
    return {
      ...baseProj,
      stage_url_template:
        baseProj.stage_url_template == null
          ? null
          : redactor.redactString(baseProj.stage_url_template),
      auto_ship_policy: autoShipPoliciesMap[p.slug] ?? makeDefaultProjectAutoShipPolicy(),
      packages: packagesByProject.get(p.id) ?? [],
      open_gates: openGatesByProject.get(p.id) ?? []
    };
  });

  const providersDto = providerRows.map((p) => {
    const dto = toPublicProviderHealthDto(p as unknown as Record<string, unknown>);
    return {
      ...dto,
      last_error: dto.last_error == null ? null : redactor.redactString(dto.last_error)
    };
  });

  const runnersDto: AdminRunnerStatusDto[] = runnerRows.map((r) => ({
    id: r.id,
    name: r.name,
    last_seen_at: r.lastSeenAt?.toISOString() ?? null,
    online: Boolean(r.lastSeenAt && now.getTime() - r.lastSeenAt.getTime() < RUNNER_ONLINE_THRESHOLD_MS)
  }));

  return {
    projects: projectsOverview,
    active_runs: activeRuns,
    providers: providersDto,
    runners: runnersDto,
    incidents_count: activeIncidentRows.length,
    portal_pending_triage_count: pendingPortalRows.length,
    queue_paused: queuePaused,
    server_time: now.toISOString()
  };
}

export async function listAdminEvents(
  db: ShipQueueDb,
  input: { projectId: string; afterSeq: number; limit: number }
): Promise<{
  project_id: string;
  after_seq: number;
  last_seq: number;
  events: PublicRunEventDto[];
}> {
  const redactor = getWebSecretRedactor();
  const rows = await db
    .select()
    .from(runEvents)
    .where(and(eq(runEvents.projectId, input.projectId), gt(runEvents.seq, input.afterSeq)))
    .orderBy(asc(runEvents.seq))
    .limit(input.limit);

  const events: PublicRunEventDto[] = rows.map((row) => {
    const dto = toPublicRunEventDto(row as unknown as Record<string, unknown>);
    return {
      ...dto,
      message: redactor.redactString(dto.message),
      payload_json: dto.payload_json ? redactor.redactValue(dto.payload_json) : null
    };
  });

  const lastSeq = events.length > 0 ? events[events.length - 1]!.seq : input.afterSeq;

  return {
    project_id: input.projectId,
    after_seq: input.afterSeq,
    last_seq: lastSeq,
    events
  };
}

export async function toggleAdminProvider(
  db: ShipQueueDb,
  poolId: string,
  requestedStatus?: "disabled" | "healthy",
  now: Date = new Date()
): Promise<
  | { ok: true; provider: PublicProviderHealthDto }
  | { ok: false; status: number; code: string; error: string }
> {
  const [existing] = await db
    .select()
    .from(providerHealth)
    .where(eq(providerHealth.poolId, poolId))
    .limit(1);

  if (!existing) {
    return {
      ok: false,
      status: 404,
      code: "PROVIDER_NOT_FOUND",
      error: `Provider pool ${poolId} not found`
    };
  }

  const nextStatus: "disabled" | "healthy" =
    requestedStatus ?? (existing.status === "disabled" ? "healthy" : "disabled");

  const updateSet: Partial<typeof providerHealth.$inferInsert> = {
    status: nextStatus,
    updatedAt: now
  };
  if (nextStatus === "healthy") {
    updateSet.cooldownUntil = null;
    updateSet.consecutiveFailures = 0;
    updateSet.lastError = null;
  }

  const [updated] = await db
    .update(providerHealth)
    .set(updateSet)
    .where(eq(providerHealth.poolId, poolId))
    .returning();

  if (!updated) {
    return {
      ok: false,
      status: 404,
      code: "PROVIDER_NOT_FOUND",
      error: `Provider pool ${poolId} not found`
    };
  }

  const redactor = getWebSecretRedactor();
  const dto = toPublicProviderHealthDto(updated as unknown as Record<string, unknown>);
  return {
    ok: true,
    provider: {
      ...dto,
      last_error: dto.last_error == null ? null : redactor.redactString(dto.last_error)
    }
  };
}

export async function requestAdminProviderProbe(
  db: ShipQueueDb,
  poolId?: string,
  now: Date = new Date()
): Promise<
  | {
      ok: true;
      requested_at: string;
      updated_count: number;
      providers: PublicProviderHealthDto[];
    }
  | { ok: false; status: number; code: string; error: string }
> {
  if (poolId) {
    const updated = await db
      .update(providerHealth)
      .set({ probeRequestedAt: now, updatedAt: now })
      .where(eq(providerHealth.poolId, poolId))
      .returning();

    if (updated.length === 0) {
      return {
        ok: false,
        status: 404,
        code: "PROVIDER_NOT_FOUND",
        error: `Provider pool ${poolId} not found`
      };
    }

    const redactor = getWebSecretRedactor();
    return {
      ok: true,
      requested_at: now.toISOString(),
      updated_count: updated.length,
      providers: updated.map((row) => {
        const dto = toPublicProviderHealthDto(row as unknown as Record<string, unknown>);
        return {
          ...dto,
          last_error: dto.last_error == null ? null : redactor.redactString(dto.last_error)
        };
      })
    };
  }

  const updated = await db
    .update(providerHealth)
    .set({ probeRequestedAt: now, updatedAt: now })
    .where(ne(providerHealth.status, "disabled"))
    .returning();

  const redactor = getWebSecretRedactor();
  return {
    ok: true,
    requested_at: now.toISOString(),
    updated_count: updated.length,
    providers: updated.map((row) => {
      const dto = toPublicProviderHealthDto(row as unknown as Record<string, unknown>);
      return {
        ...dto,
        last_error: dto.last_error == null ? null : redactor.redactString(dto.last_error)
      };
    })
  };
}

export async function uploadRunnerRunArtifact(
  db: ShipQueueDb,
  runnerId: string,
  runId: string,
  input: { kind: RunArtifactKind; bytes: Buffer },
  now: Date = new Date()
): Promise<
  | { ok: true; artifact: PublicRunArtifactDto }
  | { ok: false; status: number; code: string; error: string }
> {
  if (input.bytes.length === 0) {
    return {
      ok: false,
      status: 400,
      code: "EMPTY_ARTIFACT",
      error: "Artifact payload must not be empty"
    };
  }

  if (input.bytes.length > MAX_RUN_ARTIFACT_BYTES) {
    return {
      ok: false,
      status: 413,
      code: "ARTIFACT_TOO_LARGE",
      error: `Artifact exceeds maximum size of ${MAX_RUN_ARTIFACT_BYTES} bytes`
    };
  }

  if (!isPngBuffer(input.bytes)) {
    return {
      ok: false,
      status: 400,
      code: "INVALID_ARTIFACT_MIME",
      error: "Artifact content must be a valid PNG image"
    };
  }

  const [run] = await db
    .select({
      id: runs.id,
      runnerId: runs.runnerId,
      status: runs.status,
      leaseExpiresAt: runs.leaseExpiresAt
    })
    .from(runs)
    .where(eq(runs.id, runId))
    .limit(1);

  if (!run) {
    return { ok: false, status: 404, code: "RUN_NOT_FOUND", error: "Run not found" };
  }

  if (run.runnerId === null) {
    return {
      ok: false,
      status: 409,
      code: "LEASE_LOST",
      error: "Run is no longer assigned to any runner"
    };
  }
  if (run.runnerId !== runnerId) {
    return {
      ok: false,
      status: 409,
      code: "RUNNER_MISMATCH",
      error: "Run is owned by a different runner"
    };
  }
  if (!ALLOWED_ARTIFACT_UPLOAD_STATUSES.has(run.status)) {
    return {
      ok: false,
      status: 409,
      code: "INVALID_STATE_FOR_OPERATION",
      error: `Artifact upload is not allowed in run status ${run.status}`
    };
  }
  if (run.leaseExpiresAt === null || run.leaseExpiresAt.getTime() < now.getTime()) {
    return {
      ok: false,
      status: 409,
      code: "LEASE_LOST",
      error: "Runner lease has expired for this active run"
    };
  }

  const [inserted] = await db
    .insert(runArtifacts)
    .values({
      runId: run.id,
      kind: input.kind,
      mimeType: "image/png",
      sizeBytes: input.bytes.length,
      contentBytes: input.bytes
    })
    .returning({
      id: runArtifacts.id,
      runId: runArtifacts.runId,
      kind: runArtifacts.kind,
      mimeType: runArtifacts.mimeType,
      sizeBytes: runArtifacts.sizeBytes,
      createdAt: runArtifacts.createdAt
    });

  if (!inserted) {
    return {
      ok: false,
      status: 500,
      code: "ARTIFACT_INSERT_FAILED",
      error: "Failed to persist run artifact"
    };
  }

  return {
    ok: true,
    artifact: toPublicRunArtifactDto(inserted as unknown as Record<string, unknown>)
  };
}

export async function getRunArtifactById(
  db: ShipQueueDb,
  artifactId: string
): Promise<{
  id: string;
  mimeType: string;
  sizeBytes: number;
  contentBytes: Buffer;
} | null> {
  const [row] = await db
    .select({
      id: runArtifacts.id,
      mimeType: runArtifacts.mimeType,
      sizeBytes: runArtifacts.sizeBytes,
      contentBytes: runArtifacts.contentBytes
    })
    .from(runArtifacts)
    .where(eq(runArtifacts.id, artifactId))
    .limit(1);

  if (!row) return null;
  const contentBytes = Buffer.isBuffer(row.contentBytes)
    ? row.contentBytes
    : Buffer.from(row.contentBytes as Uint8Array);
  return {
    id: row.id,
    mimeType: row.mimeType,
    sizeBytes: row.sizeBytes,
    contentBytes
  };
}
