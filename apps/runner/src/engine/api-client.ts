import type {
  PackageRunStatus,
  PendingSelfUpdateState,
  PremergeVerdict,
  ProjectAutoShipPolicy,
  PublicPackageDto,
  PublicProjectDto,
  PublicProviderHealthDto,
  PublicRunArtifactDto,
  PublicRunDto,
  QueuePausedStateSnapshot,
  RunArtifactKind,
  SystemIncidentCategory
} from "@shipqueue/contracts";

export interface ReconcileRequest {
  git_sha?: string | null;
  boot_id?: string | null;
}

export interface ReconcileResponse {
  recovered_run_ids: string[];
  deploy_unknown_run_ids: string[];
  pending_self_update?: PendingSelfUpdateState | null;
}

export interface RunnerSystemStatusResponse {
  web_git_sha: string | null;
  draining: boolean;
  draining_expires_at: string | null;
  queue_paused?: QueuePausedStateSnapshot;
  pending_self_update: PendingSelfUpdateState | null;
  runner_id: string;
  runner_git_sha: string | null;
  boot_id: string | null;
  last_reconcile_ok_at: string | null;
  active_other_runs_count: number;
}

export type ClaimMode = "plan" | "revision" | "stage" | "ship";

export interface ClaimedWorkResponse {
  claimed: true;
  mode: ClaimMode;
  run: PublicRunDto;
  package: PublicPackageDto;
  project: PublicProjectDto;
  revision_draft: unknown[];
  checkpoints: Array<{
    step_key: string;
    commit_sha: string | null;
    payload_json: Record<string, unknown> | null;
  }>;
  external_gates?: RunnerExternalGateDto[];
  approved_protected_commit_sha: string | null;
  approved_data_migration?: boolean;
  owner_approved_expand_migrations?: boolean;
  project_auto_ship_policy?: ProjectAutoShipPolicy;
}

export interface RunnerExternalGateDto {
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
  resolution_note?: string | null;
  created_at: string;
}

export interface RunnerRunContextResponse {
  run: PublicRunDto;
  package: PublicPackageDto;
  project: PublicProjectDto;
  checkpoints: Array<{
    step_key: string;
    commit_sha: string | null;
    payload_json: Record<string, unknown> | null;
  }>;
  approved_protected_commit_sha: string | null;
  approved_data_migration?: boolean;
  external_gates: RunnerExternalGateDto[];
  revision_draft: unknown[];
}

export interface PendingCardItem {
  run: PublicRunDto;
  package: PublicPackageDto;
  project: PublicProjectDto;
  checkpoints: Array<{
    step_key: string;
    commit_sha: string | null;
    payload_json: Record<string, unknown> | null;
  }>;
  external_gates: RunnerExternalGateDto[];
  latest_event: {
    id?: number;
    seq?: number;
    event_type: string;
    level: string;
    message: string;
    payload_json: Record<string, unknown> | null;
    created_at: string;
  } | null;
}

export interface PendingGateCardItem {
  gate: RunnerExternalGateDto;
  package: PublicPackageDto;
  project: PublicProjectDto;
  waiting_on_keys?: string[];
  is_blocking_now?: boolean;
}

export interface PendingCardsResponse {
  cards: PendingCardItem[];
  pending_gates?: PendingGateCardItem[];
  future_gates_count?: number;
}

export interface RevisionDraftHttpDto {
  run_id: string;
  chat_id: string | null;
  items: unknown[];
  updated_at: string | null;
}

export type ClaimResponse = ClaimedWorkResponse | { claimed: false };

export interface ClaimRequest {
  project_slugs?: string[];
  lease_ttl_sec?: number;
  max_concurrent_runs?: number;
  max_concurrent_runs_per_project?: number;
  runner_git_sha?: string;
  exclude_run_ids?: string[];
  default_auto_ship_by_project?: Record<string, ProjectAutoShipPolicy>;
  shared_merge_files_by_project?: Record<string, string[]>;
  base_ref_sha_by_project?: Record<string, string>;
}

export interface CheckScopeRequest {
  run_id: string;
  changed_files: string[];
  shared_merge_files?: string[];
}

export interface CheckScopeResponse {
  conflict: boolean;
  out_of_scope_files: string[];
  conflicting_files: string[];
  conflicting_run_ids: string[];
  merged_scope_files: string[];
}

export interface TransitionRequest {
  run_id: string;
  to_status: PackageRunStatus;
  head_commit_sha?: string | null;
  base_trunk_sha?: string | null;
  stage_verified_sha?: string | null;
  plan_sha256?: string | null;
  stage_url?: string | null;
  rollback_target_sha?: string | null;
  min_compatible_rollback_sha?: string | null;
  premerge_verdict_json?: PremergeVerdict | null;
  has_contract_migration?: boolean;
  resume_at?: string | null;
  active_pool_id?: string | null;
  active_model?: string | null;
  executor_families_json?: string[];
  scope_files_json?: string[] | null;
  shared_merge_files?: string[];
  tier?: "standard" | "complex";
  local_eligible?: boolean;
  release_lease?: boolean;
  conflict_base_sha?: string | null;
  phase?: {
    phase_index: number;
    title: string;
    status: string;
    executor_model?: string | null;
    reviewer_model?: string | null;
    commit_sha?: string | null;
    duration_ms?: number | null;
    input_tokens?: number | null;
    output_tokens?: number | null;
  };
  checkpoint?: {
    step_key: string;
    commit_sha?: string | null;
    payload_json?: Record<string, unknown> | null;
  };
  reason?: string;
}

export interface RunnerEventRequest {
  run_id: string;
  project_id: string;
  event_type: string;
  level?: "debug" | "info" | "warn" | "error";
  message: string;
  payload_json?: Record<string, unknown> | null;
}

export interface ClaimedPortalNotificationDto {
  id: string;
  project_id: string;
  item_id: string | null;
  target_kind: "owner_telegram" | "subscriber_telegram";
  target_ref: string;
  event_kind: string;
  message_text: string;
  attempts: number;
}

export interface ClaimPortalNotificationsResponse {
  notifications: ClaimedPortalNotificationDto[];
  cleaned?: {
    tickets: number;
    rate_buckets: number;
    attachments: number;
  };
}

export interface RunnerApiClient {
  reconcile(input?: ReconcileRequest): Promise<ReconcileResponse>;
  claim(input: ClaimRequest): Promise<ClaimResponse>;
  heartbeat(input: {
    run_id: string;
    active_pgid?: number | null;
    lease_ttl_sec?: number;
  }): Promise<{ ok: true; lease_expires_at: string }>;
  appendEvent(input: RunnerEventRequest): Promise<void>;
  transition(input: TransitionRequest): Promise<{ run: PublicRunDto; staging_lock_released: boolean }>;
  checkScope?(input: CheckScopeRequest): Promise<CheckScopeResponse>;
  acquireStagingLock(projectId: string, runId: string): Promise<{ acquired: boolean }>;
  releaseStagingLock(projectId: string, runId: string): Promise<{ released: boolean }>;
  completeShip(input: {
    run_id: string;
    project_id: string;
    package_id: string;
    rollback_target_sha?: string | null;
    min_compatible_rollback_sha?: string | null;
    pending_self_update?: {
      prev_sha: string;
      new_sha: string;
      release_dir: string;
      prev_boot_id?: string | null;
    } | null;
  }): Promise<{ run_id: string; package_id: string; staging_lock_released: boolean }>;
  enqueueIncidentFix?(input: {
    signature: string;
    category: SystemIncidentCategory;
    sample_run_id?: string | null;
    sample_package_key?: string | null;
    redacted_context_json?: Record<string, unknown> | null;
    threshold?: number;
    daily_limit?: number;
  }): Promise<unknown>;
  setDraining?(input: {
    draining: boolean;
    timeout_minutes?: number;
    reason?: string;
  }): Promise<unknown>;
  getRunnerStatus?(): Promise<RunnerSystemStatusResponse>;
  reportSelfUpdate?(input: {
    run_id: string;
    outcome: "verified" | "rolled_back";
    prev_sha: string;
    new_sha: string;
    reason?: string;
  }): Promise<unknown>;
  getRunContext?(runId: string): Promise<RunnerRunContextResponse>;
  getPendingCards?(input?: {
    project_slugs?: string[];
    include_future_gates?: boolean;
  }): Promise<PendingCardsResponse>;
  getRevisionDraft?(query: { run_id?: string; chat_id?: string }): Promise<RevisionDraftHttpDto>;
  putRevisionDraft?(input: {
    run_id: string;
    chat_id: string;
    items: unknown[];
    append?: boolean;
  }): Promise<RevisionDraftHttpDto>;
  deleteRevisionDraft?(runId: string): Promise<{ deleted: boolean; run_id: string }>;
  decideRun?(input: Record<string, unknown>): Promise<unknown>;
  satisfyGate?(input: {
    gate_id: string;
    satisfied_by?: string;
    resolution_note?: string | null;
    use_default?: boolean;
  }): Promise<unknown>;
  setQueuePaused?(input: {
    paused: boolean;
    reason?: string | null;
    actor?: string;
  }): Promise<{ ok: boolean; queue_paused: QueuePausedStateSnapshot }>;
  listProviders?(): Promise<{ providers: PublicProviderHealthDto[] }>;
  upsertProviderHealth?(input: {
    pool_id: string;
    adapter: string;
    family: string;
    status: "healthy" | "cooldown" | "exhausted" | "disabled";
    cooldown_until?: string | null;
    remaining_5h_pct?: number | null;
    remaining_weekly_pct?: number | null;
    consecutive_failures?: number;
    last_error?: string | null;
    last_probe_at?: string | null;
    clear_probe_request?: boolean;
  }): Promise<{ provider: PublicProviderHealthDto }>;
  wakeWaitingQuota?(input: {
    project_slugs?: string[];
    recovered_pool_ids?: string[];
    base_ref_sha_by_project?: Record<string, string>;
    force?: boolean;
    routing_snapshot?: {
      min_independent_review_families: number;
      non_disabled_cloud_review_families: string[];
      non_disabled_cloud_premerge_families: string[];
      healthy_pools: Array<{
        id: string;
        family: string;
        roles: Array<"implement" | "audit" | "review" | "premerge">;
        local_fallback: boolean;
      }>;
    };
  }): Promise<{ woken_run_ids: string[]; re_audit_run_ids: string[] }>;
  uploadRunArtifact?(input: {
    run_id: string;
    kind: RunArtifactKind;
    content_base64: string;
  }): Promise<{ artifact: PublicRunArtifactDto }>;
  claimPortalNotifications?(input?: {
    limit?: number;
    lease_sec?: number;
  }): Promise<ClaimPortalNotificationsResponse>;
  reportPortalNotification?(
    id: string,
    input: { outcome: "sent" | "retry" | "failed"; error?: string | null }
  ): Promise<{ ok: boolean; status?: string }>;
  linkPortalSubscription?(input: {
    token: string;
    chat_id: string;
  }): Promise<{ linked: boolean }>;
  unlinkPortalSubscription?(input: {
    chat_id: string;
  }): Promise<{ unlinked: boolean; count?: number }>;
}

export class HttpApiError extends Error {
  readonly status: number;
  readonly body: unknown;

  constructor(status: number, body: unknown, message?: string) {
    super(message ?? `HTTP ${status}: ${JSON.stringify(body)}`);
    this.name = "HttpApiError";
    this.status = status;
    this.body = body;
  }
}

export interface BridgeApiClient {
  decideRun(input: Record<string, unknown>): Promise<unknown>;
  satisfyGate(input: {
    gate_id: string;
    satisfied_by?: string;
    resolution_note?: string | null;
    use_default?: boolean;
  }): Promise<unknown>;
  setQueuePaused(input: {
    paused: boolean;
    reason?: string | null;
    actor?: string;
  }): Promise<{ ok: boolean; queue_paused: QueuePausedStateSnapshot }>;
}

export class HttpBridgeApiClient implements BridgeApiClient {
  private readonly baseUrl: string;
  private readonly token: string;
  private readonly fetchImpl: typeof fetch;

  constructor(options: { baseUrl: string; token: string; fetchImpl?: typeof fetch }) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, "");
    this.token = options.token;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  private async postJson<T>(urlPath: string, body: unknown): Promise<T> {
    const res = await this.fetchImpl(`${this.baseUrl}${urlPath}`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${this.token}`,
        "content-type": "application/json"
      },
      body: JSON.stringify(body)
    });

    const text = await res.text();
    let parsed: unknown = null;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {
      parsed = { raw: text };
    }

    if (!res.ok) {
      throw new HttpApiError(res.status, parsed);
    }

    return parsed as T;
  }

  decideRun(input: Record<string, unknown>): Promise<unknown> {
    return this.postJson("/api/cli/runs/decide", input);
  }

  satisfyGate(input: {
    gate_id: string;
    satisfied_by?: string;
    resolution_note?: string | null;
    use_default?: boolean;
  }): Promise<unknown> {
    return this.postJson("/api/cli/gates/satisfy", input);
  }

  setQueuePaused(input: {
    paused: boolean;
    reason?: string | null;
    actor?: string;
  }): Promise<{ ok: boolean; queue_paused: QueuePausedStateSnapshot }> {
    return this.postJson("/api/cli/queue/pause", input);
  }
}

export class HttpRunnerApiClient implements RunnerApiClient {
  private readonly baseUrl: string;
  private readonly token: string;
  private readonly fetchImpl: typeof fetch;

  constructor(options: { baseUrl: string; token: string; fetchImpl?: typeof fetch }) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, "");
    this.token = options.token;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  private async requestJson<T>(method: string, urlPath: string, body?: unknown): Promise<T> {
    const headers: Record<string, string> = {
      authorization: `Bearer ${this.token}`
    };
    if (body !== undefined) {
      headers["content-type"] = "application/json";
    }
    const res = await this.fetchImpl(`${this.baseUrl}${urlPath}`, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined
    });

    const text = await res.text();
    let parsed: unknown = null;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {
      parsed = { raw: text };
    }

    if (!res.ok) {
      throw new HttpApiError(res.status, parsed);
    }

    return parsed as T;
  }

  private postJson<T>(urlPath: string, body: unknown): Promise<T> {
    return this.requestJson<T>("POST", urlPath, body);
  }

  reconcile(input?: ReconcileRequest): Promise<ReconcileResponse> {
    return this.postJson<ReconcileResponse>("/api/runner/reconcile", input ?? {});
  }

  claim(input: ClaimRequest): Promise<ClaimResponse> {
    return this.postJson<ClaimResponse>("/api/runner/claim", input);
  }

  checkScope(input: CheckScopeRequest): Promise<CheckScopeResponse> {
    return this.postJson<CheckScopeResponse>(
      `/api/runner/runs/${encodeURIComponent(input.run_id)}/check-scope`,
      {
        changed_files: input.changed_files,
        ...(input.shared_merge_files ? { shared_merge_files: input.shared_merge_files } : {})
      }
    );
  }

  heartbeat(input: {
    run_id: string;
    active_pgid?: number | null;
    lease_ttl_sec?: number;
  }): Promise<{ ok: true; lease_expires_at: string }> {
    return this.postJson<{ ok: true; lease_expires_at: string }>("/api/runner/heartbeat", input);
  }

  async appendEvent(input: RunnerEventRequest): Promise<void> {
    await this.postJson("/api/runner/events", input);
  }

  transition(
    input: TransitionRequest
  ): Promise<{ run: PublicRunDto; staging_lock_released: boolean }> {
    return this.postJson("/api/runner/transition", input);
  }

  acquireStagingLock(projectId: string, runId: string): Promise<{ acquired: boolean }> {
    return this.postJson("/api/runner/staging-lock/acquire", {
      project_id: projectId,
      run_id: runId
    });
  }

  releaseStagingLock(projectId: string, runId: string): Promise<{ released: boolean }> {
    return this.postJson("/api/runner/staging-lock/release", {
      project_id: projectId,
      run_id: runId
    });
  }

  completeShip(input: {
    run_id: string;
    project_id: string;
    package_id: string;
    rollback_target_sha?: string | null;
    min_compatible_rollback_sha?: string | null;
    pending_self_update?: {
      prev_sha: string;
      new_sha: string;
      release_dir: string;
      prev_boot_id?: string | null;
    } | null;
  }): Promise<{ run_id: string; package_id: string; staging_lock_released: boolean }> {
    return this.postJson("/api/runner/ship-complete", input);
  }

  enqueueIncidentFix(input: {
    signature: string;
    category: SystemIncidentCategory;
    sample_run_id?: string | null;
    sample_package_key?: string | null;
    redacted_context_json?: Record<string, unknown> | null;
    threshold?: number;
    daily_limit?: number;
  }): Promise<unknown> {
    return this.postJson("/api/runner/incidents/enqueue-fix", input);
  }

  setDraining(input: {
    draining: boolean;
    timeout_minutes?: number;
    reason?: string;
  }): Promise<unknown> {
    return this.postJson("/api/runner/system-state/draining", input);
  }

  getRunnerStatus(): Promise<RunnerSystemStatusResponse> {
    return this.requestJson("GET", "/api/runner/status");
  }

  reportSelfUpdate(input: {
    run_id: string;
    outcome: "verified" | "rolled_back";
    prev_sha: string;
    new_sha: string;
    reason?: string;
  }): Promise<unknown> {
    return this.postJson("/api/runner/self-update/report", input);
  }

  getRunContext(runId: string): Promise<RunnerRunContextResponse> {
    return this.requestJson("GET", `/api/runner/runs/${encodeURIComponent(runId)}`);
  }

  getPendingCards(input?: {
    project_slugs?: string[];
    include_future_gates?: boolean;
  }): Promise<PendingCardsResponse> {
    const slugs = input?.project_slugs?.filter(Boolean) ?? [];
    const parts: string[] = [];
    if (slugs.length > 0) {
      parts.push(`project_slugs=${encodeURIComponent(slugs.join(","))}`);
    }
    if (input?.include_future_gates) {
      parts.push("include_future_gates=1");
    }
    const query = parts.length > 0 ? `?${parts.join("&")}` : "";
    return this.requestJson("GET", `/api/runner/pending-cards${query}`);
  }

  getRevisionDraft(query: {
    run_id?: string;
    chat_id?: string;
  }): Promise<RevisionDraftHttpDto> {
    const params = new URLSearchParams();
    if (query.run_id) params.set("run_id", query.run_id);
    if (query.chat_id) params.set("chat_id", query.chat_id);
    return this.requestJson("GET", `/api/runner/revision-drafts?${params.toString()}`);
  }

  putRevisionDraft(input: {
    run_id: string;
    chat_id: string;
    items: unknown[];
    append?: boolean;
  }): Promise<RevisionDraftHttpDto> {
    return this.requestJson("PUT", "/api/runner/revision-drafts", input);
  }

  deleteRevisionDraft(runId: string): Promise<{ deleted: boolean; run_id: string }> {
    const params = new URLSearchParams({ run_id: runId });
    return this.requestJson("DELETE", `/api/runner/revision-drafts?${params.toString()}`);
  }

  decideRun(input: Record<string, unknown>): Promise<unknown> {
    return this.postJson("/api/cli/runs/decide", input);
  }

  satisfyGate(input: {
    gate_id: string;
    satisfied_by?: string;
    resolution_note?: string | null;
    use_default?: boolean;
  }): Promise<unknown> {
    return this.postJson("/api/cli/gates/satisfy", input);
  }

  setQueuePaused(input: {
    paused: boolean;
    reason?: string | null;
    actor?: string;
  }): Promise<{ ok: boolean; queue_paused: QueuePausedStateSnapshot }> {
    return this.postJson("/api/cli/queue/pause", input);
  }

  listProviders(): Promise<{ providers: PublicProviderHealthDto[] }> {
    return this.requestJson("GET", "/api/runner/providers");
  }

  upsertProviderHealth(input: {
    pool_id: string;
    adapter: string;
    family: string;
    status: "healthy" | "cooldown" | "exhausted" | "disabled";
    cooldown_until?: string | null;
    remaining_5h_pct?: number | null;
    remaining_weekly_pct?: number | null;
    consecutive_failures?: number;
    last_error?: string | null;
    last_probe_at?: string | null;
    clear_probe_request?: boolean;
  }): Promise<{ provider: PublicProviderHealthDto }> {
    return this.postJson("/api/runner/providers/health", input);
  }

  wakeWaitingQuota(input: {
    project_slugs?: string[];
    recovered_pool_ids?: string[];
    base_ref_sha_by_project?: Record<string, string>;
    force?: boolean;
    routing_snapshot?: {
      min_independent_review_families: number;
      non_disabled_cloud_review_families: string[];
      non_disabled_cloud_premerge_families: string[];
      healthy_pools: Array<{
        id: string;
        family: string;
        roles: Array<"implement" | "audit" | "review" | "premerge">;
        local_fallback: boolean;
      }>;
    };
  }): Promise<{ woken_run_ids: string[]; re_audit_run_ids: string[] }> {
    return this.postJson("/api/runner/providers/wake-waiting-quota", input);
  }

  uploadRunArtifact(input: {
    run_id: string;
    kind: RunArtifactKind;
    content_base64: string;
  }): Promise<{ artifact: PublicRunArtifactDto }> {
    return this.postJson(`/api/runner/runs/${encodeURIComponent(input.run_id)}/artifacts`, {
      kind: input.kind,
      content_base64: input.content_base64
    });
  }

  claimPortalNotifications(input?: {
    limit?: number;
    lease_sec?: number;
  }): Promise<ClaimPortalNotificationsResponse> {
    return this.postJson("/api/runner/portal/notifications/claim", input ?? {});
  }

  reportPortalNotification(
    id: string,
    input: { outcome: "sent" | "retry" | "failed"; error?: string | null }
  ): Promise<{ ok: boolean; status?: string }> {
    return this.postJson(
      `/api/runner/portal/notifications/${encodeURIComponent(id)}/report`,
      input
    );
  }

  linkPortalSubscription(input: {
    token: string;
    chat_id: string;
  }): Promise<{ linked: boolean }> {
    return this.postJson("/api/runner/portal/subscriptions/link", input);
  }

  unlinkPortalSubscription(input: {
    chat_id: string;
  }): Promise<{ unlinked: boolean; count?: number }> {
    return this.postJson("/api/runner/portal/subscriptions/unlink", input);
  }
}
