import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PublicPortalItemDto, PublicPortalProjectDto } from "@shipqueue/contracts";
import type {
  AdminOverviewResponseDto,
  AdminPackageItemDto,
  AdminProjectOverviewDto
} from "../lib/admin-service";

vi.mock("next/navigation", () => ({
  useRouter: () => ({
    replace: vi.fn(),
    refresh: vi.fn(),
    push: vi.fn()
  })
}));

(globalThis as unknown as { React: typeof React }).React = React;

import {
  buildUncachedUrl,
  createDragSafeStateBuffer,
  createLiveRefreshController,
  fetchLiveJson,
  notifyLiveSyncMutation,
  type BroadcastChannelLike,
  type LiveSyncState
} from "../lib/live-refresh";
import {
  AdminDashboardClient,
  buildAutoShipPolicySyncKey
} from "../app/admin/admin-dashboard-client";
import { AdminPortalTab, type AdminPortalTriageItemDto } from "../app/admin/admin-portal-tab";
import { PortalClient } from "../app/p/[slug]/portal-client";
import fs from "node:fs";
import path from "node:path";

const SAMPLE_PROJECT_ID = "11111111-1111-4111-8111-111111111111";
const SAMPLE_PKG_ID = "22222222-2222-4222-8222-222222222222";
const SAMPLE_RUN_ID = "33333333-3333-4333-8333-333333333333";

function makeSamplePackage(overrides: Partial<AdminPackageItemDto> = {}): AdminPackageItemDto {
  return {
    id: SAMPLE_PKG_ID,
    project_id: SAMPLE_PROJECT_ID,
    key: "portal-idea-2",
    title: "Автообновление канбана",
    outcome_summary: "Автообновление канбана",
    plan_path: "inline://portal-idea-2",
    audit_path: null,
    inline_plan_md: "# Автообновление канбана\n- [ ] Фаза 1",
    draft_public_title: "Автообновление канбана",
    draft_public_summary: "Канбан обновляется без F5",
    published_public_title: "Автообновление канбана",
    published_public_summary: "Канбан обновляется без F5",
    published_at: "2026-12-26T14:50:00.000Z",
    shipped_at: null,
    status: "QUEUED",
    priority_score: 100,
    destructive_gate: false,
    created_at: "2026-12-26T14:50:00.000Z",
    updated_at: "2026-12-26T14:50:00.000Z",
    external_gates: [],
    latest_run: null,
    ...overrides
  };
}

function makeSampleProject(
  packages: AdminPackageItemDto[] = [makeSamplePackage()]
): AdminProjectOverviewDto {
  return {
    id: SAMPLE_PROJECT_ID,
    slug: "shipqueue",
    name: "ShipQueue",
    stage_url_template: null,
    active_staging_run_id: null,
    last_event_seq: 1,
    queue_mode: "runner",
    portal_access_mode: "public",
    portal_auto_publish_cards: true,
    portal_tagline: "Живая очередь разработки",
    created_at: "2026-12-26T10:00:00.000Z",
    packages,
    open_gates: []
  };
}

function makeSampleOverview(
  packages: AdminPackageItemDto[] = [makeSamplePackage()]
): AdminOverviewResponseDto {
  return {
    projects: [makeSampleProject(packages)],
    active_runs: [],
    providers: [],
    runners: [
      {
        id: "44444444-4444-4444-8444-444444444444",
        name: "local-runner",
        last_seen_at: "2026-12-26T15:00:00.000Z",
        online: true
      }
    ],
    incidents_count: 0,
    portal_pending_triage_count: 0,
    queue_paused: { paused: false, paused_by: null, paused_at: null, reason: null },
    server_time: "2026-12-26T15:00:05.000Z"
  };
}

class FakeEventTarget {
  private listeners = new Map<string, Set<(ev?: unknown) => void>>();

  addEventListener(type: string, listener: (ev?: unknown) => void): void {
    const set = this.listeners.get(type) ?? new Set();
    set.add(listener);
    this.listeners.set(type, set);
  }

  removeEventListener(type: string, listener: (ev?: unknown) => void): void {
    this.listeners.get(type)?.delete(listener);
  }

  emit(type: string, ev?: unknown): void {
    for (const fn of this.listeners.get(type) ?? []) {
      fn(ev);
    }
  }
}

class FakeBroadcastHub {
  private channels = new Map<string, Set<FakeBroadcastChannel>>();

  create = (name: string): BroadcastChannelLike => {
    const ch = new FakeBroadcastChannel(name, this);
    const set = this.channels.get(name) ?? new Set();
    set.add(ch);
    this.channels.set(name, set);
    return ch;
  };

  post(sender: FakeBroadcastChannel, name: string, data: unknown): void {
    for (const peer of this.channels.get(name) ?? []) {
      if (peer !== sender && !peer.closed) {
        peer.deliver(data);
      }
    }
  }

  remove(ch: FakeBroadcastChannel, name: string): void {
    this.channels.get(name)?.delete(ch);
  }
}

class FakeBroadcastChannel implements BroadcastChannelLike {
  closed = false;
  onmessage: ((event: { data: unknown }) => void) | null = null;

  constructor(
    private readonly name: string,
    private readonly hub: FakeBroadcastHub
  ) {}

  postMessage(data: unknown): void {
    if (this.closed) return;
    this.hub.post(this, this.name, data);
  }

  deliver(data: unknown): void {
    this.onmessage?.({ data });
  }

  close(): void {
    this.closed = true;
    this.hub.remove(this, this.name);
  }
}

describe("Live Kanban & Main Page Auto-Refresh", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("1. buildUncachedUrl appends cache-busting _ts parameter cleanly without corrupting existing query or hash", () => {
    expect(buildUncachedUrl("/api/admin/overview", 1700000000123)).toBe(
      "/api/admin/overview?_ts=1700000000123"
    );
    expect(
      buildUncachedUrl("/api/admin/events?project_id=abc&after_seq=5&limit=100", 1700000000456)
    ).toBe("/api/admin/events?project_id=abc&after_seq=5&limit=100&_ts=1700000000456");
    expect(buildUncachedUrl("/api/portal/acme/roadmap#top", 1700000000789)).toBe(
      "/api/portal/acme/roadmap?_ts=1700000000789#top"
    );
  });

  it("2. fetchLiveJson enforces no-store/no-cache headers, classifies 401 and HTTP errors, catches network rejections, and aborts hung requests on timeout", async () => {
    const fetchMock = vi.fn<typeof fetch>();

    // Success case
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ ok: true, stage: "EXECUTING" }), {
        status: 200,
        headers: { "content-type": "application/json" }
      })
    );
    const okRes = await fetchLiveJson<{ ok: boolean; stage: string }>("/api/admin/overview", {
      fetchImpl: fetchMock,
      nowMs: 42
    });
    expect(okRes).toEqual({
      ok: true,
      status: 200,
      data: { ok: true, stage: "EXECUTING" }
    });
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/admin/overview?_ts=42",
      expect.objectContaining({
        cache: "no-store",
        credentials: "same-origin",
        headers: expect.objectContaining({
          "cache-control": "no-cache",
          pragma: "no-cache"
        })
      })
    );

    // 401 Unauthorized
    fetchMock.mockResolvedValueOnce(new Response("Unauthorized", { status: 401 }));
    const unauthRes = await fetchLiveJson("/api/admin/overview", { fetchImpl: fetchMock });
    expect(unauthRes).toEqual({ ok: false, kind: "unauthorized", status: 401 });

    // 502 Bad Gateway during web container restart
    fetchMock.mockResolvedValueOnce(new Response("Bad Gateway", { status: 502 }));
    const httpErrRes = await fetchLiveJson("/api/admin/overview", { fetchImpl: fetchMock });
    expect(httpErrRes).toEqual({ ok: false, kind: "http_error", status: 502 });

    // Network error (never throws unhandled rejection)
    fetchMock.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    const netErrRes = await fetchLiveJson("/api/admin/overview", { fetchImpl: fetchMock });
    expect(netErrRes.ok).toBe(false);
    if (!netErrRes.ok) {
      expect(netErrRes.kind).toBe("network_error");
    }

    // Hung TCP connection aborts cleanly after timeoutMs
    fetchMock.mockImplementationOnce((_input, init) => {
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          const abortErr = new Error("The operation was aborted");
          abortErr.name = "AbortError";
          reject(abortErr);
        });
      });
    });

    const hungPromise = fetchLiveJson("/api/admin/overview", {
      fetchImpl: fetchMock,
      timeoutMs: 3_000
    });
    await vi.advanceTimersByTimeAsync(3_100);
    const hungRes = await hungPromise;
    expect(hungRes).toEqual({ ok: false, kind: "aborted" });
  });

  it("3. createLiveRefreshController runs immediate sync, prevents overlapping interval polls, supersedes stale polls on mutation, and recovers from transient failures", async () => {
    const win = new FakeEventTarget();
    const doc = Object.assign(new FakeEventTarget(), {
      visibilityState: "visible" as DocumentVisibilityState
    });
    const states: LiveSyncState[] = [];

    let pendingResolvers: Array<{
      seq: number;
      reason: string;
      isLatest: () => boolean;
      signal: AbortSignal;
      resolve: (ok: boolean) => void;
    }> = [];

    const appliedStages: string[] = [];

    const controller = createLiveRefreshController({
      intervalMs: 2_000,
      eventTargetWindow: win,
      eventTargetDocument: doc,
      onStateChange: (st) => states.push(st),
      runRefresh: ({ seq, reason, signal, isLatest }) =>
        new Promise<boolean>((resolve) => {
          pendingResolvers.push({ seq, reason, isLatest, signal, resolve });
        })
    });

    controller.start();

    // 1) Runs immediately on start (0ms) so stale SSR / Router Cache pages refresh right away
    expect(pendingResolvers).toHaveLength(1);
    expect(pendingResolvers[0]?.reason).toBe("initial");

    // While request #1 is still in flight, advancing 6 seconds MUST NOT pile up overlapping interval polls!
    await vi.advanceTimersByTimeAsync(6_000);
    expect(pendingResolvers).toHaveLength(1);

    // Complete request #1
    pendingResolvers[0]!.resolve(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(states.at(-1)?.status).toBe("live");

    // Next scheduled tick fires after intervalMs (2,000ms)
    await vi.advanceTimersByTimeAsync(2_000);
    expect(pendingResolvers).toHaveLength(2);
    expect(pendingResolvers[1]?.reason).toBe("interval");

    // 2) Anti-race: while background interval request #2 is in flight (reading old QUEUED state),
    // a mutation triggers an immediate forced refresh (#3, reading new EXECUTING state)!
    const stalePoll = pendingResolvers[1]!;
    void controller.refresh("mutation");
    expect(pendingResolvers).toHaveLength(3);
    const freshMutationPoll = pendingResolvers[2]!;
    expect(stalePoll.signal.aborted).toBe(true);
    expect(stalePoll.isLatest()).toBe(false);
    expect(freshMutationPoll.isLatest()).toBe(true);

    // Fresh #3 resolves first and applies EXECUTING; late #2 resolves after and is ignored via isLatest()!
    if (freshMutationPoll.isLatest()) appliedStages.push("EXECUTING");
    freshMutationPoll.resolve(true);
    await vi.advanceTimersByTimeAsync(0);

    if (stalePoll.isLatest()) appliedStages.push("STALE_QUEUED");
    stalePoll.resolve(true);
    await vi.advanceTimersByTimeAsync(0);

    expect(appliedStages).toEqual(["EXECUTING"]);

    // 3) Server restart failure transitions state to 'reconnecting' and automatically recovers to 'live'
    pendingResolvers = [];
    await vi.advanceTimersByTimeAsync(2_000);
    expect(pendingResolvers).toHaveLength(1);
    pendingResolvers[0]!.resolve(false);
    await vi.advanceTimersByTimeAsync(0);
    expect(states.at(-1)?.status).toBe("reconnecting");
    expect(states.at(-1)?.consecutiveFailures).toBe(1);

    await vi.advanceTimersByTimeAsync(2_000);
    expect(pendingResolvers).toHaveLength(2);
    pendingResolvers[1]!.resolve(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(states.at(-1)?.status).toBe("live");
    expect(states.at(-1)?.consecutiveFailures).toBe(0);

    controller.stop();
  });

  it("4. pauses background timer ticks while tab is hidden and immediately refreshes on visibilitychange, focus, online, pageshow, and cross-tab BroadcastChannel", async () => {
    const win = new FakeEventTarget();
    const doc = Object.assign(new FakeEventTarget(), {
      visibilityState: "hidden" as DocumentVisibilityState
    });
    const hub = new FakeBroadcastHub();
    const reasons: string[] = [];

    const controller = createLiveRefreshController({
      intervalMs: 2_000,
      runImmediatelyOnStart: false,
      eventTargetWindow: win,
      eventTargetDocument: doc,
      broadcastChannelFactory: hub.create,
      runRefresh: async ({ reason }) => {
        reasons.push(reason);
        return true;
      }
    });

    controller.start();

    // Hidden tab does not wastefully spam interval ticks
    await vi.advanceTimersByTimeAsync(10_000);
    expect(reasons).toEqual([]);

    // User switches back to the Kanban tab -> immediate 0ms refresh + resumes interval ticks!
    doc.visibilityState = "visible";
    doc.emit("visibilitychange");
    await vi.advanceTimersByTimeAsync(0);
    expect(reasons).toEqual(["visibility"]);

    await vi.advanceTimersByTimeAsync(2_000);
    expect(reasons).toEqual(["visibility", "interval"]);

    // Window focus, network online, and BFCache pageshow each trigger immediate refresh
    win.emit("focus");
    await vi.advanceTimersByTimeAsync(0);
    expect(reasons.at(-1)).toBe("focus");

    win.emit("online");
    await vi.advanceTimersByTimeAsync(0);
    expect(reasons.at(-1)).toBe("online");

    win.emit("pageshow", { persisted: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(reasons.at(-1)).toBe("pageshow");

    // Cross-tab mutation (e.g. submitting idea or triaging in another tab) wakes Kanban tab immediately
    notifyLiveSyncMutation("shipqueue-live-sync", hub.create);
    await vi.advanceTimersByTimeAsync(0);
    expect(reasons.at(-1)).toBe("broadcast");

    controller.stop();
  });

  it("5. createDragSafeStateBuffer defers background overview updates mid-drag and flushes immediately on drag end", () => {
    let appliedStage = "QUEUED";
    let now = 1_000;
    const buffer = createDragSafeStateBuffer<string>({
      onApply: (next) => {
        appliedStage = next;
      },
      maxDragHoldMs: 10_000,
      nowFn: () => now
    });

    buffer.setDragging(true);
    // Background poll arrives while dragging card across Kanban columns -> deferred
    buffer.push("EXECUTING", { force: false });
    expect(appliedStage).toBe("QUEUED");

    // Newer poll arrives mid-drag -> replaces buffered snapshot
    buffer.push("VERIFYING", { force: false });
    expect(appliedStage).toBe("QUEUED");

    // Drag finishes -> buffered snapshot flushes immediately
    buffer.setDragging(false);
    expect(appliedStage).toBe("VERIFYING");

    // Safety guard: if browser loses dragend event (> maxDragHoldMs), updates resume automatically
    buffer.setDragging(true);
    now += 11_000;
    buffer.push("SHIPPED", { force: false });
    expect(appliedStage).toBe("SHIPPED");
  });

  it("6. renders live auto-refresh indicator on /admin Kanban, live run stage in AdminPortalTab, and live auto-refresh badge on /p/[slug]", () => {
    const activePkg = makeSamplePackage({
      status: "QUEUED",
      latest_run: {
        id: SAMPLE_RUN_ID,
        project_id: SAMPLE_PROJECT_ID,
        package_id: SAMPLE_PKG_ID,
        attempt_no: 1,
        status: "VERIFYING",
        runner_id: "44444444-4444-4444-8444-444444444444",
        lease_expires_at: "2026-12-26T15:05:00.000Z",
        base_trunk_sha: "aaaa111",
        head_commit_sha: "bbbb222",
        stage_verified_sha: null,
        plan_sha256: null,
        stage_url: null,
        rollback_target_sha: null,
        min_compatible_rollback_sha: null,
        active_pool_id: "agy-gemini",
        active_model: "gemini-carbon-high",
        tier: "complex",
        revision_no: 0,
        has_contract_migration: false,
        premerge_verdict_json: null,
        resume_at: null,
        created_at: "2026-12-26T15:00:00.000Z",
        updated_at: "2026-12-26T15:00:04.000Z",
        phases: [],
        artifacts: [],
        checkpoints: []
      }
    });

    const overview = makeSampleOverview([activePkg]);
    const adminHtml = renderToStaticMarkup(
      React.createElement(AdminDashboardClient, {
        initialOverview: overview,
        initialCsrfToken: "csrf-live-test"
      })
    );

    // Main Kanban reflects latest_run.status ("VERIFYING" -> "Проверки") and live sync status pill
    expect(adminHtml).toContain('data-live-sync-indicator="true"');
    expect(adminHtml).toContain('data-live-sync-state="live"');
    expect(adminHtml).toContain('data-package-status="VERIFYING"');

    // AdminPortalTab displays the linked package's live run stage ("Проверки"), not stale pkg.status ("В очереди")
    const linkedTriageItem: AdminPortalTriageItemDto = {
      id: "55555555-5555-4555-8555-555555555555",
      public_number: 2,
      kind: "idea",
      title: "Автообновление канбана",
      body: "Канбан должен обновляться без нажатия F5",
      source_screen: null,
      source_version: null,
      severity: null,
      visibility: "public",
      moderation_status: "linked_to_queue",
      decision_note: null,
      duplicate_of_item_id: null,
      linked_package_id: SAMPLE_PKG_ID,
      author_display_label: "Owner",
      votes_count: 1,
      viewer_has_voted: false,
      viewer_is_author: true,
      attachments: [],
      created_at: "2026-12-26T14:49:00.000Z",
      updated_at: "2026-12-26T14:50:00.000Z",
      project_id: SAMPLE_PROJECT_ID,
      project_slug: "shipqueue",
      project_name: "ShipQueue"
    };

    const portalTabHtml = renderToStaticMarkup(
      React.createElement(AdminPortalTab, {
        projects: overview.projects,
        selectedProjectId: SAMPLE_PROJECT_ID,
        csrfToken: "csrf-live-test",
        onSelectProjectId: () => undefined,
        onRefreshOverview: async () => undefined,
        onAuthExpired: () => undefined,
        onBackToBoard: () => undefined,
        initialItems: [linkedTriageItem]
      })
    );
    expect(portalTabHtml).toContain(">portal-idea-2</strong> (Проверки)");
    expect(portalTabHtml).toContain("portal-idea-2 — Автообновление канбана (Проверки)");

    // Public/team portal (/p/[slug]) renders live auto-refresh indicator on "Живая очередь"
    const portalProject: PublicPortalProjectDto = {
      id: SAMPLE_PROJECT_ID,
      slug: "shipqueue",
      name: "ShipQueue",
      queue_mode: "runner",
      portal_access_mode: "public",
      portal_tagline: "Живая очередь разработки"
    };
    const publicItems: PublicPortalItemDto[] = [];
    const portalHtml = renderToStaticMarkup(
      React.createElement(PortalClient, {
        initialRoadmap: {
          project: portalProject,
          buckets: { now: [], next: [], done: [], paused: [] },
          total_cards: 0
        },
        initialIdeas: publicItems,
        initialMyItems: publicItems
      })
    );
    expect(portalHtml).toContain('data-portal-live-sync="true"');
  });

  it("7. partitionPlansForBoard and main page blocks reflect full stage progression (QUEUED -> EXECUTING -> AWAITING_ACCEPTANCE -> SHIPPED) and BacklogPlansView updates shipped archive immediately", () => {
    // Stage 1: QUEUED in "queue" column, no active runs banner, no urgent decisions
    const queuedOverview = makeSampleOverview([makeSamplePackage({ status: "QUEUED" })]);
    const queuedHtml = renderToStaticMarkup(
      React.createElement(AdminDashboardClient, {
        initialOverview: queuedOverview,
        initialCsrfToken: "csrf-stage-1"
      })
    );
    expect(queuedHtml).toContain('data-package-status="QUEUED"');
    expect(queuedHtml).not.toContain('data-live-work-banner="true"');
    expect(queuedHtml).not.toContain("Нужно твоё решение сейчас");

    // Stage 2: EXECUTING -> moves to "work" column with live card animation + LiveConveyorBanner appears
    const executingPkg = makeSamplePackage({
      status: "EXECUTING",
      latest_run: {
        id: SAMPLE_RUN_ID,
        project_id: SAMPLE_PROJECT_ID,
        package_id: SAMPLE_PKG_ID,
        attempt_no: 1,
        status: "EXECUTING",
        runner_id: "44444444-4444-4444-8444-444444444444",
        lease_expires_at: "2026-12-26T15:05:00.000Z",
        base_trunk_sha: "aaaa111",
        head_commit_sha: "bbbb222",
        stage_verified_sha: null,
        plan_sha256: null,
        stage_url: null,
        rollback_target_sha: null,
        min_compatible_rollback_sha: null,
        active_pool_id: "agy-gemini",
        active_model: "gemini-carbon-high",
        tier: "complex",
        revision_no: 0,
        has_contract_migration: false,
        premerge_verdict_json: null,
        resume_at: null,
        created_at: "2026-12-26T15:00:00.000Z",
        updated_at: "2026-12-26T15:01:00.000Z",
        phases: [
          {
            id: "66666666-6666-4666-8666-666666666666",
            run_id: SAMPLE_RUN_ID,
            phase_index: 1,
            title: "Фаза 1. Реализация и модульные тесты",
            status: "running",
            executor_model: "gemini-carbon-high",
            reviewer_model: null,
            commit_sha: null,
            duration_ms: null,
            input_tokens: null,
            output_tokens: null,
            created_at: "2026-12-26T15:00:30.000Z",
            updated_at: "2026-12-26T15:01:00.000Z"
          }
        ],
        artifacts: [],
        checkpoints: []
      }
    });
    const executingOverview: AdminOverviewResponseDto = {
      ...makeSampleOverview([executingPkg]),
      active_runs: [
        {
          run_id: SAMPLE_RUN_ID,
          project_id: SAMPLE_PROJECT_ID,
          project_slug: "shipqueue",
          project_name: "ShipQueue",
          package_id: SAMPLE_PKG_ID,
          package_key: "portal-idea-2",
          package_title: "Автообновление канбана",
          status: "EXECUTING",
          active_pool_id: "agy-gemini",
          active_model: "gemini-carbon-high",
          tier: "complex",
          attempt_no: 1,
          revision_no: 0,
          updated_at: "2026-12-26T15:01:00.000Z"
        }
      ]
    };
    const executingHtml = renderToStaticMarkup(
      React.createElement(AdminDashboardClient, {
        initialOverview: executingOverview,
        initialCsrfToken: "csrf-stage-2"
      })
    );
    expect(executingHtml).toContain('data-live-work-banner="true"');
    expect(executingHtml).toContain('data-package-status="EXECUTING"');
    expect(executingHtml).toContain('data-live-card="true"');
    expect(executingHtml).toContain("Пишет код и модульные тесты");

    // Stage 3: AWAITING_ACCEPTANCE -> Urgent Decisions block automatically surfaces on main page
    const acceptancePkg = makeSamplePackage({
      ...executingPkg,
      status: "AWAITING_ACCEPTANCE",
      latest_run: {
        ...executingPkg.latest_run!,
        status: "AWAITING_ACCEPTANCE",
        stage_verified_sha: "bbbb222",
        stage_url: "https://stage.shipqueue.example.com"
      }
    });
    const acceptanceHtml = renderToStaticMarkup(
      React.createElement(AdminDashboardClient, {
        initialOverview: makeSampleOverview([acceptancePkg]),
        initialCsrfToken: "csrf-stage-3"
      })
    );
    expect(acceptanceHtml).toContain('data-package-status="AWAITING_ACCEPTANCE"');
    expect(acceptanceHtml).toContain("Нужно твоё решение сейчас (1)");

    // Stage 4: SHIPPED -> moves to "shipped" PROD column and clears urgent decisions
    const shippedPkg = makeSamplePackage({
      ...executingPkg,
      status: "SHIPPED",
      shipped_at: "2026-12-26T15:05:00.000Z",
      latest_run: {
        ...executingPkg.latest_run!,
        status: "SHIPPED"
      }
    });
    const shippedHtml = renderToStaticMarkup(
      React.createElement(AdminDashboardClient, {
        initialOverview: makeSampleOverview([shippedPkg]),
        initialCsrfToken: "csrf-stage-4"
      })
    );
    expect(shippedHtml).toContain('data-shipped-card-key="portal-idea-2"');
    expect(shippedHtml).toContain("PROD");
    expect(shippedHtml).not.toContain("Нужно твоё решение сейчас");
  });

  it("8. live overview refreshes do not reset Auto-Ship edit drafts or re-trigger non-silent AdminPortalTab fetches on unchanged project identity", () => {
    // 1) Auto-Ship sync key must remain identical across cloned overview snapshots when policy values are unchanged
    const key1 = buildAutoShipPolicySyncKey(SAMPLE_PROJECT_ID, {
      mode: "auto_ship_patterns",
      package_patterns: ["portal-*", "fix-*"],
      auto_approve_expand_migrations: true
    });
    const key2 = buildAutoShipPolicySyncKey(SAMPLE_PROJECT_ID, {
      mode: "auto_ship_patterns",
      package_patterns: ["portal-*", "fix-*"],
      auto_approve_expand_migrations: true
    });
    expect(key1).toBe(key2);

    // Key MUST change if project switches or any policy field actually changes
    expect(
      buildAutoShipPolicySyncKey("99999999-9999-4999-8999-999999999999", {
        mode: "auto_ship_patterns",
        package_patterns: ["portal-*", "fix-*"],
        auto_approve_expand_migrations: true
      })
    ).not.toBe(key1);
    expect(
      buildAutoShipPolicySyncKey(SAMPLE_PROJECT_ID, {
        mode: "manual",
        package_patterns: ["portal-*", "fix-*"],
        auto_approve_expand_migrations: true
      })
    ).not.toBe(key1);
    expect(
      buildAutoShipPolicySyncKey(SAMPLE_PROJECT_ID, {
        mode: "auto_ship_patterns",
        package_patterns: ["portal-*"],
        auto_approve_expand_migrations: true
      })
    ).not.toBe(key1);

    // 2) Settings tab renders live sync indicator and Auto-Ship settings section cleanly
    const settingsHtml = renderToStaticMarkup(
      React.createElement(AdminDashboardClient, {
        initialOverview: makeSampleOverview(),
        initialCsrfToken: "csrf-settings-live",
        initialTab: "settings"
      })
    );
    expect(settingsHtml).toContain('data-settings-infra-view="true"');
    expect(settingsHtml).toContain('data-live-sync-indicator="true"');

    // 3) AdminPortalTab fetch callbacks must key on selectedProjectId (primitive), never on the volatile selectedProject object reference
    const portalTabSrc = fs.readFileSync(
      path.resolve(process.cwd(), "src/app/admin/admin-portal-tab.tsx"),
      "utf8"
    );
    expect(portalTabSrc).not.toMatch(/\[\s*selectedProject\s*,\s*onAuthExpired\s*\]/);
    expect(portalTabSrc).not.toMatch(
      /\[\s*scopeAllProjects\s*,\s*selectedProject\s*,\s*statusFilter/
    );
  });
});
