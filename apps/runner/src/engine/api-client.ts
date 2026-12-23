import type {
  PackageRunStatus,
  PremergeVerdict,
  PublicPackageDto,
  PublicProjectDto,
  PublicRunDto
} from "@shipqueue/contracts";

export interface ReconcileResponse {
  recovered_run_ids: string[];
  deploy_unknown_run_ids: string[];
}

export interface ClaimedWorkResponse {
  claimed: true;
  mode: "plan" | "revision";
  run: PublicRunDto;
  package: PublicPackageDto;
  project: PublicProjectDto;
  revision_draft: unknown[];
  checkpoints: Array<{
    step_key: string;
    commit_sha: string | null;
    payload_json: Record<string, unknown> | null;
  }>;
  approved_protected_commit_sha: string | null;
}

export type ClaimResponse = ClaimedWorkResponse | { claimed: false };

export interface TransitionRequest {
  run_id: string;
  to_status: PackageRunStatus;
  head_commit_sha?: string | null;
  base_trunk_sha?: string | null;
  stage_verified_sha?: string | null;
  plan_sha256?: string | null;
  stage_url?: string | null;
  premerge_verdict_json?: PremergeVerdict | null;
  has_contract_migration?: boolean;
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

export interface RunnerApiClient {
  reconcile(): Promise<ReconcileResponse>;
  claim(input: { project_slugs?: string[]; lease_ttl_sec?: number }): Promise<ClaimResponse>;
  heartbeat(input: {
    run_id: string;
    active_pgid?: number | null;
    lease_ttl_sec?: number;
  }): Promise<{ ok: true; lease_expires_at: string }>;
  appendEvent(input: RunnerEventRequest): Promise<void>;
  transition(input: TransitionRequest): Promise<{ run: PublicRunDto; staging_lock_released: boolean }>;
  acquireStagingLock(projectId: string, runId: string): Promise<{ acquired: boolean }>;
  releaseStagingLock(projectId: string, runId: string): Promise<{ released: boolean }>;
  completeShip(input: {
    run_id: string;
    project_id: string;
    package_id: string;
    rollback_target_sha?: string | null;
  }): Promise<{ run_id: string; package_id: string; staging_lock_released: boolean }>;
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

export class HttpRunnerApiClient implements RunnerApiClient {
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
        "content-type": "application/json",
        authorization: `Bearer ${this.token}`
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

  reconcile(): Promise<ReconcileResponse> {
    return this.postJson<ReconcileResponse>("/api/runner/reconcile", {});
  }

  claim(input: { project_slugs?: string[]; lease_ttl_sec?: number }): Promise<ClaimResponse> {
    return this.postJson<ClaimResponse>("/api/runner/claim", input);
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
  }): Promise<{ run_id: string; package_id: string; staging_lock_released: boolean }> {
    return this.postJson("/api/runner/ship-complete", input);
  }
}
