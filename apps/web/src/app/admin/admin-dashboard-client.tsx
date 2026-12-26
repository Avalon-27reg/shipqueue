"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import type {
  AutoShipPolicyMode,
  PackageRunStatus,
  ProjectAutoShipPolicy,
  PublicRunEventDto
} from "@shipqueue/contracts";
import type { AdminExternalGateDto, AdminOverviewResponseDto } from "../../lib/admin-service";
import type { KanbanColumnId } from "../../lib/package-move-service";
import type { AdminIncidentListItemDto } from "../../lib/self-improve-service";
import {
  collectOwnerActionItems,
  formatCooldownRemaining,
  formatTimeShort,
  getAvailableRunActions,
  getIncidentBadgeClasses,
  getProviderBadgeClasses,
  getStatusBadgeClasses,
  INCIDENT_STATUS_LABELS_RU,
  PROVIDER_STATUS_LABELS_RU,
  resolveAdminStageUrl,
  selectDefaultPackageForOwner,
  STATUS_LABELS_RU
} from "./admin-format";
import { AdminGateCard, isAdminGateBlockingNow } from "./admin-gate-card";
import {
  BacklogPlansView,
  LiveConveyorBanner,
  partitionPlansForBoard,
  resolvePlanOutcomeText,
  TOP_KANBAN_LIMIT,
  Top10KanbanView
} from "./admin-kanban-board";
import { AdminRunDetail } from "./admin-run-detail";
import { AdminPortalTab } from "./admin-portal-tab";
import { ThemeToggle } from "../../components/theme-toggle";
import {
  createDragSafeStateBuffer,
  fetchLiveJson,
  LIVE_REFRESH_INTERVAL_MS,
  notifyLiveSyncMutation,
  useLiveAutoRefresh
} from "../../lib/live-refresh";

export type AdminBoardTab = "board" | "backlog" | "portal" | "settings" | "incidents";

interface AdminDashboardClientProps {
  initialOverview: AdminOverviewResponseDto;
  initialCsrfToken: string;
  brandLabel?: string;
  initialTab?: AdminBoardTab;
}

const MAX_LOCAL_EVENTS = 250;

function resolveRunFreeTextAction(
  status: PackageRunStatus
): "submit_owner_input" | "request_revision" | "resume" | "retry" {
  if (status === "AWAITING_OWNER_INPUT") return "submit_owner_input";
  if (status === "AWAITING_ACCEPTANCE") return "request_revision";
  if (status === "FAILED") return "retry";
  return "resume";
}

export function buildAutoShipPolicySyncKey(
  projectId: string | null | undefined,
  policy: ProjectAutoShipPolicy | null | undefined
): string {
  return JSON.stringify({
    projectId: projectId ?? null,
    mode: policy?.mode ?? "manual",
    package_patterns: policy?.package_patterns ?? [],
    auto_approve_expand_migrations: Boolean(policy?.auto_approve_expand_migrations)
  });
}

export function AdminDashboardClient({
  initialOverview,
  initialCsrfToken,
  brandLabel = "Доска владельца",
  initialTab = "board"
}: AdminDashboardClientProps) {
  const router = useRouter();
  const [overview, setOverview] = useState<AdminOverviewResponseDto>(initialOverview);
  const [csrfToken, setCsrfToken] = useState<string>(initialCsrfToken);
  const [projectFilterId, setProjectFilterId] = useState<string>("all");
  const [selectedProjectId, setSelectedProjectId] = useState<string | null>(
    () => selectDefaultPackageForOwner(initialOverview.projects).projectId
  );
  const [selectedPackageId, setSelectedPackageId] = useState<string | null>(
    () => selectDefaultPackageForOwner(initialOverview.projects).packageId
  );
  const [events, setEvents] = useState<PublicRunEventDto[]>([]);
  const [nowMs, setNowMs] = useState<number>(() => Date.parse(initialOverview.server_time));
  const [busyPoolId, setBusyPoolId] = useState<string | null>(null);
  const [probingAll, setProbingAll] = useState(false);
  const [busyGateId, setBusyGateId] = useState<string | null>(null);
  const [gateNotes, setGateNotes] = useState<Record<string, string>>({});
  const [runReplyNotes, setRunReplyNotes] = useState<Record<string, string>>({});
  const [busyRunDecisionId, setBusyRunDecisionId] = useState<string | null>(null);
  const [togglingQueuePause, setTogglingQueuePause] = useState(false);
  const [activeTab, setActiveTab] = useState<AdminBoardTab>(
    initialTab === "incidents" ? "settings" : initialTab
  );
  const [incidents, setIncidents] = useState<AdminIncidentListItemDto[]>([]);
  const [loadingIncidents, setLoadingIncidents] = useState(false);
  const [busyIncidentId, setBusyIncidentId] = useState<string | null>(null);
  const [busyMovePackageId, setBusyMovePackageId] = useState<string | null>(null);
  const [editingSummaryPkgId, setEditingSummaryPkgId] = useState<string | null>(null);
  const [summaryDraft, setSummaryDraft] = useState<string>("");
  const [backlogInitialFilter, setBacklogInitialFilter] = useState<"all" | "shipped">("all");
  const [bannerError, setBannerError] = useState<string | null>(null);
  const [bannerInfo, setBannerInfo] = useState<string | null>(null);
  const [editingAutoShip, setEditingAutoShip] = useState(false);
  const [savingAutoShip, setSavingAutoShip] = useState(false);
  const [autoShipModeDraft, setAutoShipModeDraft] = useState<AutoShipPolicyMode>("manual");
  const [autoShipPatternsDraft, setAutoShipPatternsDraft] = useState<string>("");
  const [autoShipExpandDraft, setAutoShipExpandDraft] = useState<boolean>(true);

  const routerRef = useRef(router);
  routerRef.current = router;

  const lastSeqRef = useRef<number>(0);
  const activeProjectIdRef = useRef<string | null>(selectedProjectId);
  const activeTabRef = useRef<AdminBoardTab>(activeTab);
  activeTabRef.current = activeTab;

  const overviewReqSeqRef = useRef<number>(0);
  const eventsEpochRef = useRef<number>(0);
  const incidentsReqSeqRef = useRef<number>(0);
  const hasLoadedIncidentsRef = useRef<boolean>(false);
  const lastInitialServerTimeRef = useRef<string>(initialOverview.server_time);

  const handleAuthExpired = useCallback(() => {
    routerRef.current.replace("/admin/login");
  }, []);

  const applyOverviewSnapshot = useCallback((next: AdminOverviewResponseDto) => {
    setOverview(next);
    setNowMs(Date.parse(next.server_time) || Date.now());
    setSelectedProjectId((prev) => {
      if (prev && next.projects.some((p) => p.id === prev)) return prev;
      return selectDefaultPackageForOwner(next.projects).projectId;
    });
  }, []);

  const overviewBuffer = useMemo(
    () =>
      createDragSafeStateBuffer<AdminOverviewResponseDto>({
        onApply: applyOverviewSnapshot
      }),
    [applyOverviewSnapshot]
  );

  const handleDragActiveChange = useCallback(
    (isDragging: boolean) => {
      overviewBuffer.setDragging(isDragging);
    },
    [overviewBuffer]
  );

  useEffect(() => {
    if (initialOverview.server_time === lastInitialServerTimeRef.current) return;
    lastInitialServerTimeRef.current = initialOverview.server_time;
    overviewBuffer.push(initialOverview, { force: true });
  }, [initialOverview, overviewBuffer]);

  const refreshOverview = useCallback(
    async (options?: { signal?: AbortSignal; force?: boolean }): Promise<boolean> => {
      const reqSeq = ++overviewReqSeqRef.current;
      const result = await fetchLiveJson<AdminOverviewResponseDto>("/api/admin/overview", {
        signal: options?.signal
      });
      if (!result.ok) {
        if (result.kind === "unauthorized") {
          handleAuthExpired();
        }
        return Boolean(options?.signal?.aborted);
      }
      if (reqSeq !== overviewReqSeqRef.current) {
        return true;
      }
      overviewBuffer.push(result.data, { force: Boolean(options?.force) });
      return true;
    },
    [handleAuthExpired, overviewBuffer]
  );

  const fetchNewEvents = useCallback(
    async (
      projectId: string,
      reset: boolean,
      options?: { signal?: AbortSignal }
    ): Promise<boolean> => {
      const epoch = reset ? ++eventsEpochRef.current : eventsEpochRef.current;
      const afterSeq = reset ? 0 : lastSeqRef.current;
      const result = await fetchLiveJson<{
        project_id: string;
        last_seq: number;
        events: PublicRunEventDto[];
      }>(
        `/api/admin/events?project_id=${encodeURIComponent(projectId)}&after_seq=${afterSeq}&limit=100`,
        { signal: options?.signal }
      );
      if (!result.ok) {
        if (result.kind === "unauthorized") {
          handleAuthExpired();
        }
        return Boolean(options?.signal?.aborted);
      }

      if (activeProjectIdRef.current !== projectId || epoch !== eventsEpochRef.current) {
        return true;
      }

      const data = result.data;
      if (reset) {
        lastSeqRef.current = data.last_seq;
        setEvents(data.events.slice(-MAX_LOCAL_EVENTS));
      } else if (data.events.length > 0) {
        lastSeqRef.current = Math.max(lastSeqRef.current, data.last_seq);
        setEvents((prev) => {
          const seen = new Set(prev.map((e) => e.seq));
          const merged = [...prev];
          for (const ev of data.events) {
            if (!seen.has(ev.seq)) {
              merged.push(ev);
              seen.add(ev.seq);
            }
          }
          merged.sort((a, b) => a.seq - b.seq);
          return merged.slice(-MAX_LOCAL_EVENTS);
        });
      }
      return true;
    },
    [handleAuthExpired]
  );

  useEffect(() => {
    if (csrfToken) return;
    void fetchLiveJson<{ csrf_token?: string }>("/api/admin/auth/me").then((res) => {
      if (res.ok && res.data.csrf_token) {
        setCsrfToken(res.data.csrf_token);
      }
    });
  }, [csrfToken]);

  useEffect(() => {
    activeProjectIdRef.current = selectedProjectId;
    lastSeqRef.current = 0;
    setEvents([]);
    if (!selectedProjectId) return;
    void fetchNewEvents(selectedProjectId, true);
  }, [selectedProjectId, fetchNewEvents]);

  const refreshIncidents = useCallback(
    async (options?: { silent?: boolean; signal?: AbortSignal }): Promise<boolean> => {
      const reqSeq = ++incidentsReqSeqRef.current;
      if (!options?.silent) {
        setLoadingIncidents(true);
      }
      try {
        const result = await fetchLiveJson<{ incidents: AdminIncidentListItemDto[] }>(
          "/api/admin/incidents",
          { signal: options?.signal }
        );
        if (!result.ok) {
          if (result.kind === "unauthorized") {
            handleAuthExpired();
          }
          return Boolean(options?.signal?.aborted);
        }
        hasLoadedIncidentsRef.current = true;
        if (reqSeq === incidentsReqSeqRef.current) {
          setIncidents(result.data.incidents ?? []);
        }
        return true;
      } finally {
        if (!options?.silent) {
          setLoadingIncidents(false);
        }
      }
    },
    [handleAuthExpired]
  );

  useEffect(() => {
    if (activeTab === "settings") {
      void refreshIncidents({ silent: hasLoadedIncidentsRef.current });
    }
  }, [activeTab, refreshIncidents]);

  const { liveState, triggerRefresh } = useLiveAutoRefresh({
    intervalMs: LIVE_REFRESH_INTERVAL_MS,
    runImmediatelyOnMount: true,
    runRefresh: async ({ signal, reason }) => {
      const forceImmediate = reason === "manual" || reason === "mutation";
      const tasks: Array<Promise<boolean>> = [
        refreshOverview({ signal, force: forceImmediate })
      ];
      if (activeTabRef.current === "settings") {
        tasks.push(refreshIncidents({ silent: true, signal }));
      }
      const pid = activeProjectIdRef.current;
      if (pid) {
        tasks.push(fetchNewEvents(pid, false, { signal }));
      }
      const results = await Promise.all(tasks);
      return results[0] ?? false;
    }
  });

  const hasLiveTimers = useMemo(
    () =>
      overview.active_runs.length > 0 ||
      overview.providers.some((p) => Boolean(p.cooldown_until)),
    [overview.active_runs.length, overview.providers]
  );

  useEffect(() => {
    if (!hasLiveTimers) return;
    const tick = setInterval(() => {
      setNowMs((prev) => prev + 1000);
    }, 1000);
    return () => clearInterval(tick);
  }, [hasLiveTimers]);

  const {
    top10: top10Cards,
    backlog: backlogCards,
    recentShipped: recentShippedCards,
    allShipped: allShippedCards,
    totalShippedCount
  } = useMemo(
    () => partitionPlansForBoard(overview.projects, projectFilterId),
    [overview.projects, projectFilterId]
  );

  const ownerActionItems = useMemo(() => {
    const scopedProjects =
      projectFilterId === "all"
        ? overview.projects
        : overview.projects.filter((p) => p.id === projectFilterId);
    return collectOwnerActionItems(scopedProjects);
  }, [overview.projects, projectFilterId]);

  const selectedProject = useMemo(
    () => overview.projects.find((p) => p.id === selectedProjectId) ?? overview.projects[0] ?? null,
    [overview.projects, selectedProjectId]
  );

  const selectedProjectPolicyMode: AutoShipPolicyMode =
    selectedProject?.auto_ship_policy?.mode ?? "manual";
  const selectedProjectPolicyPatternsJson = JSON.stringify(
    selectedProject?.auto_ship_policy?.package_patterns ?? []
  );
  const selectedProjectPolicyExpand = Boolean(
    selectedProject?.auto_ship_policy?.auto_approve_expand_migrations
  );

  const selectedProjectPolicy: ProjectAutoShipPolicy = useMemo(
    () => ({
      mode: selectedProjectPolicyMode,
      package_patterns: JSON.parse(selectedProjectPolicyPatternsJson) as string[],
      auto_approve_expand_migrations: selectedProjectPolicyExpand
    }),
    [selectedProjectPolicyMode, selectedProjectPolicyPatternsJson, selectedProjectPolicyExpand]
  );

  const autoShipPolicySyncKey = buildAutoShipPolicySyncKey(
    selectedProject?.id,
    selectedProjectPolicy
  );

  useEffect(() => {
    setEditingAutoShip(false);
    setAutoShipModeDraft(selectedProjectPolicy.mode);
    setAutoShipPatternsDraft(selectedProjectPolicy.package_patterns.join(", "));
    setAutoShipExpandDraft(selectedProjectPolicy.auto_approve_expand_migrations);
  }, [autoShipPolicySyncKey, selectedProjectPolicy]);

  useEffect(() => {
    if (!selectedProject) {
      setSelectedPackageId(null);
      return;
    }
    setSelectedPackageId((prev) => {
      if (prev && selectedProject.packages.some((pkg) => pkg.id === prev)) return prev;
      return (
        selectDefaultPackageForOwner([selectedProject]).packageId ??
        selectedProject.packages[0]?.id ??
        null
      );
    });
  }, [selectedProject]);

  async function postPackageMove(payload: Record<string, unknown>, packageId: string) {
    setBusyMovePackageId(packageId);
    setBannerError(null);
    setBannerInfo(null);
    try {
      const res = await fetch("/api/admin/packages/move", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-csrf-token": csrfToken
        },
        body: JSON.stringify(payload)
      });
      if (res.status === 401) {
        handleAuthExpired();
        return false;
      }
      const data = (await res.json().catch(() => ({}))) as {
        ok?: boolean;
        message?: string;
        error?: string;
      };
      if (!res.ok) {
        setBannerError(data.error ?? "Не удалось переместить план");
        return false;
      }
      if (data.message) {
        setBannerInfo(data.message);
      }
      await refreshOverview({ force: true });
      notifyLiveSyncMutation();
      return true;
    } catch {
      setBannerError("Ошибка сети при перемещении плана");
      return false;
    } finally {
      setBusyMovePackageId(null);
    }
  }

  async function handleReorderPosition(
    packageId: string,
    position: "max" | "top10" | "up" | "down" | "bottom"
  ) {
    const ok = await postPackageMove(
      {
        action: "reorder",
        package_id: packageId,
        position
      },
      packageId
    );
    if (ok && (position === "top10" || position === "max") && activeTab === "backlog") {
      setActiveTab("board");
    }
  }

  async function handleReorderList(draggedPackageId: string, orderedIds: string[]) {
    await postPackageMove(
      {
        action: "reorder",
        package_id: draggedPackageId,
        ordered_package_ids: orderedIds
      },
      draggedPackageId
    );
  }

  async function handleMoveColumn(packageId: string, targetColumn: KanbanColumnId) {
    await postPackageMove(
      {
        action: "move_column",
        package_id: packageId,
        target_column: targetColumn
      },
      packageId
    );
  }

  async function handleSaveOutcomeSummary(packageId: string) {
    const ok = await postPackageMove(
      {
        action: "update_summary",
        package_id: packageId,
        outcome_summary: summaryDraft.trim() || null
      },
      packageId
    );
    if (ok) {
      setEditingSummaryPkgId(null);
    }
  }

  async function handleQuickRunDecision(
    runId: string,
    action: string,
    extra: Record<string, unknown> = {},
    successText = "Решение отправлено конвейеру"
  ) {
    setBusyRunDecisionId(runId);
    setBannerError(null);
    setBannerInfo(null);
    try {
      const res = await fetch("/api/admin/runs/decide", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-csrf-token": csrfToken
        },
        body: JSON.stringify({
          run_id: runId,
          action,
          idempotency_key: `web-urgent-${runId}-${action}-${Date.now()}`,
          ...extra
        })
      });
      if (res.status === 401) {
        handleAuthExpired();
        return;
      }
      const data = (await res.json().catch(() => ({}))) as { error?: string };
      if (!res.ok) {
        setBannerError(data.error ?? "Не удалось отправить решение");
        return;
      }
      setRunReplyNotes((prev) => {
        const copy = { ...prev };
        delete copy[runId];
        return copy;
      });
      setBannerInfo(successText);
      await refreshOverview({ force: true });
      notifyLiveSyncMutation();
    } catch {
      setBannerError("Ошибка сети при отправке решения");
    } finally {
      setBusyRunDecisionId(null);
    }
  }

  async function handleSaveAutoShipPolicy() {
    if (!selectedProject) return;
    setSavingAutoShip(true);
    setBannerError(null);
    setBannerInfo(null);
    const parsedPatterns = autoShipPatternsDraft
      .split(",")
      .map((s) => s.trim())
      .filter((s) => s.length > 0);
    try {
      const res = await fetch("/api/admin/projects/auto-ship", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-csrf-token": csrfToken
        },
        body: JSON.stringify({
          project_slug: selectedProject.slug,
          mode: autoShipModeDraft,
          package_patterns: parsedPatterns,
          auto_approve_expand_migrations: autoShipExpandDraft
        })
      });
      if (res.status === 401) {
        handleAuthExpired();
        return;
      }
      if (!res.ok) {
        const body = (await res.json().catch(() => ({}))) as { error?: string };
        setBannerError(body.error ?? "Не удалось сохранить режим автовыката");
        return;
      }
      const data = (await res.json().catch(() => ({}))) as { promoted_run_ids?: string[] };
      const promotedCount = data.promoted_run_ids?.length ?? 0;
      setEditingAutoShip(false);
      setBannerInfo(
        promotedCount > 0
          ? `Режим выката сохранён, в прод отправлено ожидавших пакетов: ${promotedCount}`
          : "Режим выката проекта сохранён"
      );
      await refreshOverview({ force: true });
      notifyLiveSyncMutation();
    } catch {
      setBannerError("Ошибка сети при сохранении режима выката");
    } finally {
      setSavingAutoShip(false);
    }
  }

  const selectedPackage = useMemo(
    () =>
      selectedProject?.packages.find((pkg) => pkg.id === selectedPackageId) ??
      selectedProject?.packages[0] ??
      null,
    [selectedProject, selectedPackageId]
  );

  const blockingNowGates = useMemo(() => {
    const scopedProjects =
      projectFilterId === "all"
        ? overview.projects
        : overview.projects.filter((p) => p.id === projectFilterId);
    return scopedProjects.flatMap((proj) =>
      (proj.open_gates ?? [])
        .filter(isAdminGateBlockingNow)
        .map((g) => ({
          ...g,
          project_name: overview.projects.length > 1 ? proj.name : undefined
        }))
    );
  }, [overview.projects, projectFilterId]);

  const futureGates = useMemo(() => {
    const scopedProjects =
      projectFilterId === "all"
        ? overview.projects
        : overview.projects.filter((p) => p.id === projectFilterId);
    return scopedProjects.flatMap((proj) =>
      (proj.open_gates ?? [])
        .filter((g) => !isAdminGateBlockingNow(g))
        .map((g) => ({
          ...g,
          project_name: overview.projects.length > 1 ? proj.name : undefined
        }))
    );
  }, [overview.projects, projectFilterId]);

  const totalUrgentDecisionsCount = blockingNowGates.length + ownerActionItems.length;

  const onlineRunnersCount = useMemo(
    () => overview.runners.filter((r) => r.online).length,
    [overview.runners]
  );

  const queuePaused = overview.queue_paused ?? {
    paused: false,
    paused_by: null,
    paused_at: null,
    reason: null
  };

  async function handleToggleQueuePause() {
    const nextPaused = !queuePaused.paused;
    setTogglingQueuePause(true);
    setBannerError(null);
    setBannerInfo(null);
    try {
      const res = await fetch("/api/admin/queue/pause", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-csrf-token": csrfToken
        },
        body: JSON.stringify({ paused: nextPaused })
      });
      if (res.status === 401) {
        handleAuthExpired();
        return;
      }
      if (!res.ok) {
        const body = (await res.json().catch(() => ({}))) as { error?: string };
        setBannerError(body.error ?? "Не удалось переключить паузу очереди");
        return;
      }
      setBannerInfo(
        nextPaused
          ? "Конвейер поставлен на глобальную паузу"
          : "Глобальная пауза очереди снята"
      );
      await refreshOverview({ force: true });
      notifyLiveSyncMutation();
    } catch {
      setBannerError("Ошибка сети при переключении паузы очереди");
    } finally {
      setTogglingQueuePause(false);
    }
  }

  async function handleLogout() {
    await fetch("/api/admin/auth/logout", {
      method: "POST",
      headers: { "x-csrf-token": csrfToken }
    }).catch(() => undefined);
    router.replace("/admin/login");
    router.refresh();
  }

  async function handleToggleProvider(poolId: string) {
    setBusyPoolId(poolId);
    setBannerError(null);
    setBannerInfo(null);
    try {
      const res = await fetch(`/api/admin/providers/${encodeURIComponent(poolId)}/toggle`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-csrf-token": csrfToken
        },
        body: JSON.stringify({})
      });
      if (res.status === 401) {
        handleAuthExpired();
        return;
      }
      if (!res.ok) {
        const body = (await res.json().catch(() => ({}))) as { error?: string };
        setBannerError(body.error ?? "Не удалось переключить пул");
        return;
      }
      await refreshOverview({ force: true });
      notifyLiveSyncMutation();
    } catch {
      setBannerError("Ошибка сети при переключении пула");
    } finally {
      setBusyPoolId(null);
    }
  }

  async function handleProbeAllProviders() {
    setProbingAll(true);
    setBannerError(null);
    setBannerInfo(null);
    try {
      const res = await fetch("/api/admin/providers/probe", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-csrf-token": csrfToken
        },
        body: JSON.stringify({})
      });
      if (res.status === 401) {
        handleAuthExpired();
        return;
      }
      if (!res.ok) {
        const body = (await res.json().catch(() => ({}))) as { error?: string };
        setBannerError(body.error ?? "Не удалось запросить проверку квот");
        return;
      }
      setBannerInfo("Запрос перепроверки квот отправлен раннеру");
      await refreshOverview({ force: true });
      notifyLiveSyncMutation();
    } catch {
      setBannerError("Ошибка сети при запросе проверки квот");
    } finally {
      setProbingAll(false);
    }
  }

  async function handleSatisfyGate(gate: AdminExternalGateDto, forceUseDefault = false) {
    setBusyGateId(gate.id);
    setBannerError(null);
    setBannerInfo(null);
    const note = forceUseDefault ? "" : (gateNotes[gate.id] ?? "").trim();
    const hasDefaultDecision = Boolean(
      gate.default_decision && gate.default_decision.trim().length > 0
    );
    try {
      const res = await fetch("/api/admin/gates/satisfy", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-csrf-token": csrfToken
        },
        body: JSON.stringify({
          gate_id: gate.id,
          ...(note.length > 0
            ? { resolution_note: note }
            : hasDefaultDecision
              ? { use_default: true }
              : {})
        })
      });
      if (res.status === 401) {
        handleAuthExpired();
        return;
      }
      if (!res.ok) {
        const body = (await res.json().catch(() => ({}))) as { error?: string };
        setBannerError(body.error ?? "Не удалось подтвердить гейт");
        return;
      }
      setGateNotes((prev) => {
        const copy = { ...prev };
        delete copy[gate.id];
        return copy;
      });
      setBannerInfo("Решение сохранено и гейт закрыт");
      await refreshOverview({ force: true });
      notifyLiveSyncMutation();
    } catch {
      setBannerError("Ошибка сети при подтверждении гейта");
    } finally {
      setBusyGateId(null);
    }
  }

  async function handleIgnoreIncident(incidentId: string) {
    setBusyIncidentId(incidentId);
    setBannerError(null);
    setBannerInfo(null);
    try {
      const res = await fetch(`/api/admin/incidents/${encodeURIComponent(incidentId)}/ignore`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-csrf-token": csrfToken
        },
        body: JSON.stringify({})
      });
      if (res.status === 401) {
        handleAuthExpired();
        return;
      }
      if (!res.ok) {
        const body = (await res.json().catch(() => ({}))) as { error?: string };
        setBannerError(body.error ?? "Не удалось скрыть инцидент");
        return;
      }
      setBannerInfo("Инцидент переведён в статус «Игнорируется»");
      await Promise.all([refreshIncidents({ silent: true }), refreshOverview({ force: true })]);
      notifyLiveSyncMutation();
    } catch {
      setBannerError("Ошибка сети при обновлении инцидента");
    } finally {
      setBusyIncidentId(null);
    }
  }

  function handleJumpToFixPackage(fixPackageId: string) {
    for (const proj of overview.projects) {
      if (proj.packages.some((p) => p.id === fixPackageId)) {
        setSelectedProjectId(proj.id);
        setSelectedPackageId(fixPackageId);
        setActiveTab("board");
        return;
      }
    }
  }

  function selectCardAndScroll(projectId: string, packageId: string) {
    setSelectedProjectId(projectId);
    setSelectedPackageId(packageId);
    if (typeof document !== "undefined") {
      setTimeout(() => {
        document.getElementById("owner-package-desk")?.scrollIntoView({
          behavior: "smooth",
          block: "nearest"
        });
      }, 40);
    }
  }

  return (
    <div className="min-h-screen bg-[#F8F7FC] text-[#171522]">
      {/* Brand Top Bar */}
      <header className="border-b border-[#E5E1F0] bg-[#FFFFFF]/95 sm:sticky sm:top-0 sm:z-20 sm:backdrop-blur-md">
        <div className="mx-auto flex max-w-[1560px] flex-wrap items-center justify-between gap-3 px-4 sm:px-6 py-3 sm:gap-4">
          <div className="flex flex-wrap items-center gap-3">
            <div className="flex items-center gap-2.5">
              <span className="grid h-8 w-8 place-items-center rounded-xl bg-[#7D30EF] text-xs font-semibold tracking-tight text-[#FFFFFF]">
                SQ
              </span>
              <div className="leading-tight">
                <span className="block text-sm font-semibold tracking-[-0.01em] text-[#171522]">
                  ShipQueue
                </span>
                <span className="block text-[11px] font-medium text-[#5B1BC4]">{brandLabel}</span>
              </div>
            </div>

            {/* Primary Navigation Tabs */}
            <nav aria-label="Разделы доски" className="ml-1 flex flex-wrap items-center gap-1.5">
              <button
                type="button"
                data-tab="board"
                onClick={() => setActiveTab("board")}
                className={`flex items-center gap-1.5 rounded-xl border px-3 py-1.5 text-xs font-medium transition-colors ${
                  activeTab === "board"
                    ? "border-[#7D30EF] bg-[#7D30EF] text-[#FFFFFF]"
                    : "border-[#E5E1F0] bg-[#F8F7FC] text-[#171522] hover:border-[#7D30EF]"
                }`}
              >
                <span>Канбан · Топ-{TOP_KANBAN_LIMIT}</span>
                <span
                  className={`font-mono-tabular rounded px-1.5 py-0.5 text-[10.5px] ${
                    activeTab === "board"
                      ? "bg-[#5B1BC4] text-[#FFFFFF]"
                      : "bg-[#FFFFFF] text-[#5C5773]"
                  }`}
                >
                  {top10Cards.length}
                </span>
              </button>

              <button
                type="button"
                data-tab="backlog"
                onClick={() => setActiveTab("backlog")}
                className={`flex items-center gap-1.5 rounded-xl border px-3 py-1.5 text-xs font-medium transition-colors ${
                  activeTab === "backlog"
                    ? "border-[#7D30EF] bg-[#7D30EF] text-[#FFFFFF]"
                    : "border-[#E5E1F0] bg-[#F8F7FC] text-[#171522] hover:border-[#7D30EF]"
                }`}
              >
                <span>Остальные планы ({backlogCards.length})</span>
              </button>

              <button
                type="button"
                data-tab="portal"
                onClick={() => setActiveTab("portal")}
                className={`flex items-center gap-1.5 rounded-xl border px-3 py-1.5 text-xs font-medium transition-colors ${
                  activeTab === "portal"
                    ? "border-[#7D30EF] bg-[#7D30EF] text-[#FFFFFF]"
                    : "border-[#E5E1F0] bg-[#F8F7FC] text-[#171522] hover:border-[#7D30EF]"
                }`}
              >
                <span>Идеи и баги:</span>
                <span
                  className={`font-mono-tabular rounded px-1.5 py-0.5 text-[10.5px] font-semibold ${
                    activeTab === "portal"
                      ? "bg-[#5B1BC4] text-[#FFFFFF]"
                      : (overview.portal_pending_triage_count ?? 0) > 0
                        ? "bg-[#FBF3DB] text-[#8A5A00]"
                        : "bg-[#FFFFFF] text-[#5C5773]"
                  }`}
                >
                  {overview.portal_pending_triage_count ?? 0}
                </span>
              </button>

              <button
                type="button"
                data-tab="settings"
                onClick={() => setActiveTab("settings")}
                className={`flex items-center gap-1.5 rounded-xl border px-3 py-1.5 text-xs font-medium transition-colors ${
                  activeTab === "settings"
                    ? "border-[#7D30EF] bg-[#7D30EF] text-[#FFFFFF]"
                    : "border-[#E5E1F0] bg-[#F8F7FC] text-[#171522] hover:border-[#7D30EF]"
                }`}
              >
                <span>Настройки и инфраструктура</span>
                {overview.incidents_count > 0 ? (
                  <span
                    className={`font-mono-tabular rounded px-1.5 py-0.5 text-[10.5px] font-semibold ${
                      activeTab === "settings"
                        ? "bg-[#5B1BC4] text-[#FFFFFF]"
                        : "bg-[#FBF3DB] text-[#8A5A00]"
                    }`}
                  >
                    {overview.incidents_count}
                  </span>
                ) : null}
              </button>
            </nav>
          </div>

          <div className="flex flex-wrap items-center gap-2 text-xs sm:gap-2.5">
            {selectedProject && selectedProject.portal_access_mode !== "disabled" ? (
              <a
                href={`/p/${encodeURIComponent(selectedProject.slug)}?tab=ideas`}
                target="_blank"
                rel="noopener noreferrer"
                data-portal-ideas-link="true"
                className="rounded-xl border border-[#D7C6FC] bg-[#F5F0FF] px-3 py-1.5 text-xs font-medium text-[#5B1BC4] transition-colors hover:border-[#7D30EF]"
              >
                Витрина «Идеи»
              </a>
            ) : null}

            <div className="flex items-center gap-2 rounded-xl border border-[#E5E1F0] bg-[#F8F7FC] px-3 py-1.5">
              <span
                className={`inline-block h-2 w-2 rounded-full ${
                  onlineRunnersCount > 0 ? "sq-live-dot bg-[#16A34A]" : "bg-[#9F2F2D]"
                }`}
              />
              <span className="text-[#5C5773]">Раннер:</span>
              <span className="font-mono-tabular font-medium text-[#171522]">
                {onlineRunnersCount > 0 ? "онлайн" : "офлайн"}
              </span>
            </div>

            <button
              type="button"
              data-action="toggle-queue-pause"
              disabled={togglingQueuePause}
              onClick={() => void handleToggleQueuePause()}
              className={`rounded-xl border px-3 py-1.5 text-xs font-medium transition-colors disabled:opacity-50 ${
                queuePaused.paused
                  ? "border-[#8A5A00] bg-[#FBF3DB] text-[#8A5A00] hover:border-[#7D30EF]"
                  : "border-[#E5E1F0] bg-[#FFFFFF] text-[#171522] hover:border-[#7D30EF]"
              }`}
            >
              {togglingQueuePause
                ? "Сохранение..."
                : queuePaused.paused
                  ? "Снять очередь с паузы"
                  : "Пауза очереди"}
            </button>

            <button
              type="button"
              data-live-sync-indicator="true"
              data-live-sync-state={liveState.status}
              onClick={() => void triggerRefresh("manual")}
              title={
                liveState.status === "reconnecting"
                  ? "Восстановление связи с сервером — нажмите для повторного обновления"
                  : "Автообновление канбана активно — нажмите, чтобы обновить сейчас"
              }
              aria-label="Статус автообновления доски"
              className={`inline-flex items-center gap-1.5 rounded-xl border px-2.5 py-1.5 text-xs transition-colors ${
                liveState.status === "reconnecting"
                  ? "border-[#EDE0B5] bg-[#FBF3DB] text-[#8A5A00] hover:border-[#7D30EF]"
                  : "border-[#E5E1F0] bg-[#F8F7FC] text-[#5C5773] hover:border-[#7D30EF] hover:text-[#171522]"
              }`}
            >
              <span
                className={`inline-block h-1.5 w-1.5 rounded-full ${
                  liveState.status === "reconnecting"
                    ? "bg-[#8A5A00]"
                    : "sq-live-dot bg-[#16A34A]"
                }`}
              />
              <span className="font-mono-tabular">
                {liveState.status === "reconnecting"
                  ? "Переподключение..."
                  : `Авто · ${formatTimeShort(overview.server_time)}`}
              </span>
            </button>

            <ThemeToggle compact />

            <button
              type="button"
              onClick={handleLogout}
              className="rounded-xl border border-[#E5E1F0] bg-[#FFFFFF] px-3 py-1.5 text-xs font-medium text-[#5C5773] transition-colors hover:border-[#7D30EF] hover:text-[#171522]"
            >
              Выйти
            </button>
          </div>
        </div>
      </header>

      <main className="mx-auto max-w-[1560px] space-y-5 px-4 py-5 sm:px-6 sm:py-6">
        {queuePaused.paused ? (
          <div
            role="status"
            data-queue-paused-banner
            className="rounded-xl border border-[#EDE0B5] bg-[#FBF3DB] px-4 py-3 text-sm text-[#8A5A00]"
          >
            <p className="font-medium">
              Конвейер стоит на глобальной паузе - новые пакеты не берутся в работу, пока вы не
              снимете паузу
            </p>
            {queuePaused.reason ? (
              <p className="mt-1 text-xs text-[#5C5773]">Причина: {queuePaused.reason}</p>
            ) : null}
          </div>
        ) : null}

        {bannerError ? (
          <div
            role="alert"
            className="rounded-xl border border-[#F0C8CA] bg-[#FDEBEC] px-4 py-2.5 text-sm text-[#9F2F2D]"
          >
            {bannerError}
          </div>
        ) : null}

        {bannerInfo ? (
          <div
            role="status"
            className="rounded-xl border border-[#D7C6FC] bg-[#F5F0FF] px-4 py-2.5 text-sm text-[#5B1BC4]"
          >
            {bannerInfo}
          </div>
        ) : null}

        {/* SEPARATE PORTAL TRIAGE TAB */}
        {activeTab === "portal" ? (
          <AdminPortalTab
            projects={overview.projects}
            selectedProjectId={selectedProject?.id ?? null}
            csrfToken={csrfToken}
            onSelectProjectId={(pid) => setSelectedProjectId(pid)}
            onRefreshOverview={async () => {
              await refreshOverview({ force: true });
            }}
            onAuthExpired={handleAuthExpired}
            onBackToBoard={() => setActiveTab("board")}
          />
        ) : activeTab === "settings" ? (
          <div data-settings-infra-view="true" className="space-y-5">
            {/* 1. Project Auto-Ship Settings & Conveyor Mode */}
            <section
              aria-label="Настройки автовыката проектов"
              className="rounded-2xl border border-[#E5E1F0] bg-[#FFFFFF] p-5"
            >
              <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[#E5E1F0] pb-4">
                <div>
                  <h1 className="text-base font-semibold text-[#171522]">
                    Настройки выката проектов и конвейера
                  </h1>
                  <p className="mt-0.5 text-xs text-[#5C5773]">
                    Выберите проект для настройки правил автоматического выката в прод и миграций БД
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => setActiveTab("board")}
                  className="rounded-xl border border-[#D7C6FC] bg-[#F5F0FF] px-3.5 py-1.5 text-xs font-medium text-[#5B1BC4] transition-colors hover:bg-[#7D30EF] hover:text-[#FFFFFF]"
                >
                  ← На главный Канбан
                </button>
              </div>

              <div className="mt-4 flex flex-wrap items-center gap-2">
                {overview.projects.map((proj) => {
                  const isSel = selectedProject?.id === proj.id;
                  return (
                    <button
                      key={proj.id}
                      type="button"
                      onClick={() => setSelectedProjectId(proj.id)}
                      className={`rounded-xl border px-3.5 py-1.5 text-xs font-medium transition-colors ${
                        isSel
                          ? "border-[#7D30EF] bg-[#7D30EF] text-[#FFFFFF]"
                          : "border-[#E5E1F0] bg-[#F8F7FC] text-[#171522] hover:border-[#7D30EF]"
                      }`}
                    >
                      {proj.name} ({proj.packages.length})
                    </button>
                  );
                })}
              </div>

              {selectedProject ? (
                <div
                  data-project-autoship-panel={selectedProject.slug}
                  className="mt-4 rounded-xl border border-[#E5E1F0] bg-[#F8F7FC] p-4"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="text-xs text-[#5C5773]">
                      <span className="mr-1.5 rounded bg-[#EBE1FF] px-1.5 py-0.5 text-[11px] font-medium text-[#5B1BC4]">
                        {selectedProject.name}
                      </span>
                      <span className="font-medium text-[#171522]">Режим выката в прод: </span>
                      {selectedProjectPolicy.mode === "auto_ship_all" ? (
                        <span>
                          Автовыкат всех зелёных пакетов
                          {selectedProjectPolicy.auto_approve_expand_migrations
                            ? " · expand-миграции авто"
                            : ""}
                        </span>
                      ) : selectedProjectPolicy.mode === "auto_ship_patterns" ? (
                        <span>
                          Автовыкат по маскам{" "}
                          <span className="font-mono-tabular text-[#171522]">
                            {selectedProjectPolicy.package_patterns.join(", ") || "не заданы"}
                          </span>
                          {selectedProjectPolicy.auto_approve_expand_migrations
                            ? " · expand-миграции авто"
                            : ""}
                        </span>
                      ) : selectedProjectPolicy.mode === "auto_ship_safe" ? (
                        <span>Только внутренние пакеты без UI и SQL (auto_ship_safe)</span>
                      ) : (
                        <span>Ручная приёмка владельцем на стенде</span>
                      )}
                    </div>
                    <button
                      type="button"
                      data-action="toggle-edit-autoship"
                      onClick={() => setEditingAutoShip((v) => !v)}
                      className="rounded-lg border border-[#E5E1F0] bg-[#FFFFFF] px-3 py-1.5 text-xs font-medium text-[#171522] transition-colors hover:border-[#7D30EF]"
                    >
                      {editingAutoShip ? "Скрыть настройки" : "Настроить автовыкат"}
                    </button>
                  </div>

                  {editingAutoShip ? (
                    <div className="mt-3 space-y-3 border-t border-[#E5E1F0] pt-3 text-xs">
                      <div className="grid gap-3 sm:grid-cols-2">
                        <label className="block space-y-1">
                          <span className="block text-[#5C5773]">Режим при зелёных проверках</span>
                          <select
                            value={autoShipModeDraft}
                            onChange={(e) =>
                              setAutoShipModeDraft(e.target.value as AutoShipPolicyMode)
                            }
                            className="w-full rounded-lg border border-[#E5E1F0] bg-[#FFFFFF] px-2.5 py-1.5 text-xs text-[#171522]"
                          >
                            <option value="manual">Ручная приёмка всех пакетов</option>
                            <option value="auto_ship_safe">
                              Автовыкат только внутренних пакетов (без UI и SQL)
                            </option>
                            <option value="auto_ship_patterns">
                              Автовыкат выбранных треков по маскам пакетов
                            </option>
                            <option value="auto_ship_all">
                              Автовыкат всех зелёных пакетов проекта
                            </option>
                          </select>
                        </label>

                        {autoShipModeDraft === "auto_ship_patterns" ? (
                          <label className="block space-y-1">
                            <span className="block text-[#5C5773]">
                              Маски пакетов через запятую (например track1-*, track2-*)
                            </span>
                            <input
                              type="text"
                              value={autoShipPatternsDraft}
                              onChange={(e) => setAutoShipPatternsDraft(e.target.value)}
                              placeholder="track1-*, track2-*"
                              className="font-mono-tabular w-full rounded-lg border border-[#E5E1F0] bg-[#FFFFFF] px-2.5 py-1.5 text-xs text-[#171522]"
                            />
                          </label>
                        ) : null}
                      </div>

                      <div className="flex flex-wrap items-center justify-between gap-3">
                        <label className="inline-flex items-center gap-2 text-[#171522]">
                          <input
                            type="checkbox"
                            checked={autoShipExpandDraft}
                            onChange={(e) => setAutoShipExpandDraft(e.target.checked)}
                            className="rounded border-[#E5E1F0]"
                          />
                          <span>
                            Автоматически накатывать безопасные expand-миграции БД (с бэкапом перед
                            накатом, пакеты с destructive_gate всегда ждут ручного подтверждения)
                          </span>
                        </label>

                        <button
                          type="button"
                          disabled={savingAutoShip}
                          onClick={() => void handleSaveAutoShipPolicy()}
                          className="rounded-lg bg-[#7D30EF] px-3.5 py-1.5 text-xs font-medium text-[#FFFFFF] transition-colors hover:bg-[#5B1BC4] disabled:opacity-50"
                        >
                          {savingAutoShip ? "Сохранение..." : "Сохранить режим"}
                        </button>
                      </div>
                    </div>
                  ) : null}
                </div>
              ) : null}
            </section>

            {/* 2. Provider Pools & Quotas + Runners */}
            <section
              aria-label="Пулы моделей, квоты и раннеры"
              className="rounded-2xl border border-[#E5E1F0] bg-[#FFFFFF] p-5"
            >
              <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[#E5E1F0] pb-3">
                <div>
                  <h2 className="text-sm font-semibold text-[#171522]">Пулы моделей и квоты</h2>
                  <p className="text-xs text-[#5C5773]">
                    Состояние квот по каждому пулу, раннеры ({onlineRunnersCount} онлайн) и
                    управление авто-переключением
                  </p>
                </div>
                <button
                  type="button"
                  disabled={probingAll}
                  onClick={handleProbeAllProviders}
                  className="rounded-xl border border-[#E5E1F0] bg-[#F8F7FC] px-3.5 py-2 text-xs font-medium text-[#171522] transition-colors hover:border-[#7D30EF] disabled:opacity-50"
                >
                  {probingAll ? "Отправка..." : "Перепроверить квоты"}
                </button>
              </div>

              {overview.providers.length === 0 ? (
                <p className="mt-4 text-xs text-[#5C5773]">
                  Провайдеры появятся после первого опроса квот раннером
                </p>
              ) : (
                <div className="mt-4 grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
                  {overview.providers.map((pool) => {
                    const cooldownText = formatCooldownRemaining(pool.cooldown_until, nowMs);
                    const isDisabled = pool.status === "disabled";
                    return (
                      <div
                        key={pool.pool_id}
                        data-provider-pool={pool.pool_id}
                        className="flex min-w-0 flex-col justify-between overflow-hidden rounded-xl border border-[#E5E1F0] bg-[#F8F7FC] p-4"
                      >
                        <div>
                          <div className="flex items-start justify-between gap-2">
                            <div className="min-w-0">
                              <p className="font-mono-tabular truncate text-sm font-medium text-[#171522]">
                                {pool.pool_id}
                              </p>
                              <p className="text-xs text-[#5C5773]">
                                {pool.family} · {pool.adapter}
                              </p>
                            </div>
                            <span
                              data-provider-status={pool.status}
                              className={`shrink-0 rounded border px-2 py-0.5 text-[11px] font-medium ${getProviderBadgeClasses(
                                pool.status
                              )}`}
                            >
                              {PROVIDER_STATUS_LABELS_RU[pool.status]}
                            </span>
                          </div>

                          <div className="mt-3 grid grid-cols-2 gap-2 text-xs">
                            <div className="rounded-lg border border-[#E5E1F0] bg-[#FFFFFF] px-2.5 py-1.5">
                              <span className="block text-[11px] text-[#87829E]">Окно 5ч</span>
                              <span className="font-mono-tabular text-sm font-medium text-[#171522]">
                                {pool.remaining_5h_pct != null ? `${pool.remaining_5h_pct}%` : "-"}
                              </span>
                            </div>
                            <div className="rounded-lg border border-[#E5E1F0] bg-[#FFFFFF] px-2.5 py-1.5">
                              <span className="block text-[11px] text-[#87829E]">Неделя</span>
                              <span className="font-mono-tabular text-sm font-medium text-[#171522]">
                                {pool.remaining_weekly_pct != null
                                  ? `${pool.remaining_weekly_pct}%`
                                  : "-"}
                              </span>
                            </div>
                          </div>

                          {cooldownText ? (
                            <p className="mt-2 font-mono-tabular text-xs text-[#8A5A00]">
                              Сброс через: {cooldownText}
                            </p>
                          ) : null}
                        </div>

                        <div className="mt-3 flex items-center justify-between border-t border-[#E5E1F0] pt-3">
                          <span className="font-mono-tabular text-[11px] text-[#87829E]">
                            Проба: {formatTimeShort(pool.last_probe_at)}
                          </span>
                          <button
                            type="button"
                            disabled={busyPoolId === pool.pool_id}
                            onClick={() => handleToggleProvider(pool.pool_id)}
                            className="rounded-lg border border-[#E5E1F0] bg-[#FFFFFF] px-2.5 py-1 text-xs font-medium text-[#171522] transition-colors hover:border-[#7D30EF] disabled:opacity-50"
                          >
                            {isDisabled ? "Вкл" : "Выкл"}
                          </button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </section>

            {/* 3. Self-Improve Incidents */}
            <section
              aria-label="Инциденты Self-Improve"
              className="rounded-2xl border border-[#E5E1F0] bg-[#FFFFFF] p-5"
            >
              <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[#E5E1F0] pb-3">
                <div>
                  <h2 className="text-sm font-semibold text-[#171522]">
                    Системные инциденты (Self-Improve): {overview.incidents_count}
                  </h2>
                  <p className="text-xs text-[#5C5773]">
                    Повторяющиеся сбои парсеров и квот, дедуплицированные по сигнатуре
                  </p>
                </div>
                <button
                  type="button"
                  disabled={loadingIncidents}
                  onClick={() => void refreshIncidents()}
                  className="rounded-xl border border-[#E5E1F0] bg-[#F8F7FC] px-3 py-1.5 text-xs font-medium text-[#171522] transition-colors hover:border-[#7D30EF] disabled:opacity-50"
                >
                  {loadingIncidents ? "Обновление..." : "Обновить"}
                </button>
              </div>

              {incidents.length === 0 ? (
                <p className="py-6 text-center text-sm text-[#5C5773]">
                  Зарегистрированных инцидентов пока нет
                </p>
              ) : (
                <div className="mt-4 overflow-x-auto rounded-xl border border-[#E5E1F0]">
                  <table className="w-full border-collapse text-left text-xs">
                    <thead>
                      <tr className="border-b border-[#E5E1F0] bg-[#F8F7FC] text-[#5C5773]">
                        <th className="px-3 py-2 font-medium">Сигнатура</th>
                        <th className="px-3 py-2 font-medium">Категория</th>
                        <th className="px-3 py-2 font-medium">Повторы</th>
                        <th className="px-3 py-2 font-medium">Статус</th>
                        <th className="px-3 py-2 font-medium">Фикс-пакет</th>
                        <th className="px-3 py-2 font-medium">Последний раз</th>
                        <th className="px-3 py-2 text-right font-medium">Действие</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-[#E5E1F0]">
                      {incidents.map((inc) => (
                        <tr key={inc.id} data-incident-id={inc.id} className="bg-[#FFFFFF]">
                          <td className="font-mono-tabular max-w-[280px] truncate px-3 py-2.5 text-[#171522]">
                            {inc.signature}
                          </td>
                          <td className="font-mono-tabular px-3 py-2.5 text-[#5C5773]">
                            {inc.category}
                          </td>
                          <td className="font-mono-tabular px-3 py-2.5 font-medium text-[#171522]">
                            {inc.occurrences}
                          </td>
                          <td className="px-3 py-2.5">
                            <span
                              className={`inline-flex rounded border px-1.5 py-0.5 text-[11px] font-medium ${getIncidentBadgeClasses(
                                inc.status
                              )}`}
                            >
                              {INCIDENT_STATUS_LABELS_RU[inc.status]}
                            </span>
                          </td>
                          <td className="px-3 py-2.5">
                            {inc.fix_package_id ? (
                              <button
                                type="button"
                                onClick={() => handleJumpToFixPackage(inc.fix_package_id!)}
                                className="font-mono-tabular text-[#5B1BC4] underline hover:text-[#171522]"
                              >
                                {inc.fix_package_key ?? inc.fix_package_id.slice(0, 8)}
                              </button>
                            ) : (
                              <span className="text-[#87829E]">-</span>
                            )}
                          </td>
                          <td className="font-mono-tabular px-3 py-2.5 text-[#87829E]">
                            {formatTimeShort(inc.last_seen_at)}
                          </td>
                          <td className="px-3 py-2.5 text-right">
                            {inc.status !== "ignored" && inc.status !== "applied" ? (
                              <button
                                type="button"
                                disabled={busyIncidentId === inc.id}
                                onClick={() => void handleIgnoreIncident(inc.id)}
                                className="rounded-lg border border-[#E5E1F0] bg-[#FFFFFF] px-2.5 py-1 text-xs font-medium text-[#171522] transition-colors hover:border-[#7D30EF] disabled:opacity-50"
                              >
                                {busyIncidentId === inc.id ? "..." : "Игнорировать"}
                              </button>
                            ) : (
                              <span className="text-[#87829E]">-</span>
                            )}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </section>

            {/* 4. Live Project Events Log */}
            <section
              aria-label="Лента событий проекта"
              className="rounded-2xl border border-[#E5E1F0] bg-[#FFFFFF] p-5"
            >
              <div className="flex items-center justify-between border-b border-[#E5E1F0] pb-2">
                <h3 className="text-sm font-semibold text-[#171522]">
                  Лента событий проекта ({selectedProject?.name ?? "-"})
                </h3>
                <span className="font-mono-tabular text-xs text-[#87829E]">
                  {events.length} записей
                </span>
              </div>
              <div className="mt-3 max-h-[380px] space-y-2 overflow-y-auto pr-1">
                {events.length === 0 ? (
                  <p className="py-4 text-center text-xs text-[#87829E]">
                    Событий по проекту пока нет
                  </p>
                ) : (
                  [...events].reverse().map((ev) => (
                    <div
                      key={ev.seq}
                      data-event-seq={ev.seq}
                      className="rounded-xl border border-[#E5E1F0] bg-[#F8F7FC] px-3 py-2 text-xs"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-mono-tabular font-medium text-[#171522]">
                          #{ev.seq} · {ev.event_type}
                        </span>
                        <span className="font-mono-tabular text-[11px] text-[#87829E]">
                          {formatTimeShort(ev.created_at)}
                        </span>
                      </div>
                      <p className="mt-1 break-words text-[#5C5773]">{ev.message}</p>
                    </div>
                  ))
                )}
              </div>
            </section>
          </div>
        ) : (
          <>
            {/* Live Work Animation Banner */}
            <LiveConveyorBanner
              activeRuns={overview.active_runs}
              nowMs={nowMs}
              onSelectRunPackage={(projId, pkgId) => {
                setActiveTab("board");
                selectCardAndScroll(projId, pkgId);
              }}
            />

            {/* UNIFIED URGENT DECISIONS BLOCK: Every question has Recommendation + Free-Text Answer Field */}
            {totalUrgentDecisionsCount > 0 ? (
              <section
                aria-label="Нужно твоё решение сейчас"
                className="rounded-2xl border border-[#EDE0B5] bg-[#FBF3DB]/55 p-4 sm:p-5"
              >
                <h2 className="text-sm font-semibold text-[#171522]">
                  Нужно твоё решение сейчас ({totalUrgentDecisionsCount})
                </h2>
                <p className="mt-0.5 text-xs text-[#5C5773]">
                  По каждому вопросу можно принять рекомендацию в 1 клик или написать свой ответ
                  свободным текстом
                </p>

                <div className="mt-3 space-y-3">
                  {/* 1. Blocking-now External Gates */}
                  {blockingNowGates.map((gate) => (
                    <AdminGateCard
                      key={gate.id}
                      gate={gate}
                      noteValue={gateNotes[gate.id] ?? ""}
                      onNoteChange={(next) =>
                        setGateNotes((prev) => ({ ...prev, [gate.id]: next }))
                      }
                      onSubmit={() => void handleSatisfyGate(gate, false)}
                      onAcceptRecommendation={() => void handleSatisfyGate(gate, true)}
                      isBusy={busyGateId === gate.id}
                    />
                  ))}

                  {/* 2. Run-level Owner Questions / Decisions (each with recommendation + free-text answer!) */}
                  {ownerActionItems.map((item) => {
                    const isSelected =
                      selectedProject?.id === item.project.id &&
                      selectedPackage?.id === item.pkg.id;
                    const run = item.pkg.latest_run;
                    const runId = run?.id ?? item.pkg.id;
                    const isBusyRun = busyRunDecisionId === runId;
                    const replyText = runReplyNotes[runId] ?? "";
                    const stageUrl = resolveAdminStageUrl(
                      run?.stage_url,
                      run?.premerge_verdict_json?.check_path ?? null
                    );
                    const runActions = getAvailableRunActions(run, {
                      projectSlug: item.project.slug,
                      packageKey: item.pkg.key
                    });
                    const openQs = run?.open_questions ?? [];

                    return (
                      <div
                        key={item.pkg.id}
                        className={`rounded-xl border bg-[#FFFFFF] p-4 text-xs transition-colors ${
                          isSelected ? "border-[#7D30EF]" : "border-[#E5E1F0]"
                        }`}
                      >
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <span className="text-xs font-medium text-[#5C5773]">
                            {item.project.name} ·{" "}
                            <span className="font-mono-tabular">{item.pkg.key}</span>
                          </span>
                          <span
                            className={`rounded-md border px-2 py-0.5 text-[11px] font-medium ${getStatusBadgeClasses(
                              item.status
                            )}`}
                          >
                            {STATUS_LABELS_RU[item.status]}
                          </span>
                        </div>

                        <p className="mt-1.5 text-sm font-semibold text-[#171522]">
                          {item.pkg.title}
                        </p>
                        <p className="mt-1 text-xs text-[#5C5773]">{item.hint}</p>

                        {openQs.length > 0 ? (
                          <ol className="mt-2 list-decimal space-y-1 rounded-lg border border-[#EDE0B5] bg-[#FBF3DB]/40 py-2 pr-3 pl-7 text-xs text-[#171522]">
                            {openQs.map((q, idx) => (
                              <li key={`${idx}-${q.slice(0, 20)}`}>{q}</li>
                            ))}
                          </ol>
                        ) : null}

                        {/* Recommended 1-click actions */}
                        <div className="mt-3 flex flex-wrap items-center gap-2">
                          {run && runActions.canApproveProtected ? (
                            <button
                              type="button"
                              disabled={isBusyRun}
                              onClick={() =>
                                void handleQuickRunDecision(
                                  run.id,
                                  "approve_protected_paths",
                                  { expected_commit_sha: run.head_commit_sha },
                                  "Рекомендация принята: защищённые пути одобрены"
                                )
                              }
                              className="rounded-lg bg-[#7D30EF] px-3.5 py-1.5 text-xs font-medium text-[#FFFFFF] hover:bg-[#5B1BC4] disabled:opacity-50"
                            >
                              Рекомендация: одобрить защищённые пути
                            </button>
                          ) : null}

                          {run && runActions.canApproveExpand ? (
                            <button
                              type="button"
                              disabled={isBusyRun}
                              onClick={() =>
                                void handleQuickRunDecision(
                                  run.id,
                                  "apply_expand_migrations",
                                  {},
                                  "Рекомендация принята: безопасные миграции разрешены"
                                )
                              }
                              className="rounded-lg bg-[#7D30EF] px-3.5 py-1.5 text-xs font-medium text-[#FFFFFF] hover:bg-[#5B1BC4] disabled:opacity-50"
                            >
                              Рекомендация: разрешить миграции и выкат
                            </button>
                          ) : null}

                          {run && runActions.canShip ? (
                            <button
                              type="button"
                              disabled={isBusyRun}
                              onClick={() =>
                                void handleQuickRunDecision(
                                  run.id,
                                  "ship",
                                  { expected_commit_sha: run.head_commit_sha },
                                  "Пакет отправлен на выкат в прод"
                                )
                              }
                              className="rounded-lg bg-[#7D30EF] px-3.5 py-1.5 text-xs font-medium text-[#FFFFFF] hover:bg-[#5B1BC4] disabled:opacity-50"
                            >
                              Рекомендация: выкатить в прод
                            </button>
                          ) : null}

                          {run && runActions.canResume && !runActions.canApproveProtected ? (
                            <button
                              type="button"
                              disabled={isBusyRun}
                              onClick={() =>
                                void handleQuickRunDecision(
                                  run.id,
                                  "resume",
                                  {},
                                  "Запуск возобновлён"
                                )
                              }
                              className="rounded-lg bg-[#7D30EF] px-3.5 py-1.5 text-xs font-medium text-[#FFFFFF] hover:bg-[#5B1BC4] disabled:opacity-50"
                            >
                              Рекомендация: возобновить работу
                            </button>
                          ) : null}

                          <button
                            type="button"
                            onClick={() => selectCardAndScroll(item.project.id, item.pkg.id)}
                            className="rounded-lg border border-[#E5E1F0] bg-[#F8F7FC] px-3 py-1.5 text-xs font-medium text-[#171522] hover:border-[#7D30EF]"
                          >
                            {isSelected ? "Подробности открыты ниже" : "Открыть детали и чек-лист"}
                          </button>

                          {stageUrl ? (
                            <a
                              href={stageUrl}
                              target="_blank"
                              rel="noreferrer"
                              className="rounded-lg border border-[#E5E1F0] bg-[#FFFFFF] px-3 py-1.5 text-xs font-medium text-[#171522] hover:border-[#7D30EF]"
                            >
                              Открыть стенд
                            </a>
                          ) : null}
                        </div>

                        {/* Free-text answer field on every run question */}
                        {run ? (
                          <div className="mt-3 rounded-xl border border-[#E5E1F0] bg-[#F8F7FC] p-2.5">
                            <label className="block text-[11px] font-semibold text-[#171522]">
                              Свой ответ свободным текстом:
                            </label>
                            <div className="mt-1.5 flex flex-col gap-2 sm:flex-row sm:items-start">
                              <textarea
                                rows={2}
                                data-free-text-answer="true"
                                value={replyText}
                                onChange={(e) =>
                                  setRunReplyNotes((prev) => ({
                                    ...prev,
                                    [runId]: e.target.value
                                  }))
                                }
                                placeholder="Напишите своими словами ответ агенту, правки или особые условия продолжения"
                                className="w-full flex-1 rounded-lg border border-[#E5E1F0] bg-[#FFFFFF] px-3 py-2 text-base sm:text-xs text-[#171522] placeholder-[#87829E] outline-none focus:border-[#7D30EF]"
                              />
                              <button
                                type="button"
                                disabled={isBusyRun || replyText.trim().length === 0}
                                onClick={() =>
                                  void handleQuickRunDecision(
                                    run.id,
                                    resolveRunFreeTextAction(item.status),
                                    { comment: replyText.trim() },
                                    "Ваш ответ передан агенту"
                                  )
                                }
                                className="shrink-0 rounded-lg bg-[#171522] px-3.5 py-2 text-xs font-medium text-[#FFFFFF] hover:bg-[#2F2B42] disabled:opacity-40"
                              >
                                {isBusyRun ? "Отправка..." : "Отправить свой ответ"}
                              </button>
                            </div>
                          </div>
                        ) : null}
                      </div>
                    );
                  })}
                </div>
              </section>
            ) : null}

            {/* MAIN FIRST SCREEN: KANBAN TOP-10 (or separate Backlog Tab) */}
            {activeTab === "backlog" ? (
              <BacklogPlansView
                key={backlogInitialFilter}
                backlogCards={backlogCards}
                allShippedCards={allShippedCards}
                initialFilterMode={backlogInitialFilter}
                top10Count={top10Cards.length}
                busyMovePackageId={busyMovePackageId}
                onSelectCard={(projId, pkgId) => selectCardAndScroll(projId, pkgId)}
                onPromoteToTop10={(pkgId, mode) => handleReorderPosition(pkgId, mode)}
                onMoveColumn={handleMoveColumn}
                onBackToKanban={() => {
                  setBacklogInitialFilter("all");
                  setActiveTab("board");
                }}
              />
            ) : (
              <section
                aria-label="Главный Канбан планов"
                className="rounded-2xl border border-[#E5E1F0] bg-[#FFFFFF] p-4 sm:p-5"
              >
                <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[#E5E1F0] pb-4">
                  <div className="flex flex-wrap items-center gap-1.5">
                    {overview.projects.length > 1 ? (
                      <button
                        type="button"
                        onClick={() => setProjectFilterId("all")}
                        className={`rounded-xl border px-3.5 py-1.5 text-xs font-medium transition-colors ${
                          projectFilterId === "all"
                            ? "border-[#7D30EF] bg-[#7D30EF] text-[#FFFFFF]"
                            : "border-[#E5E1F0] bg-[#F8F7FC] text-[#171522] hover:border-[#7D30EF]"
                        }`}
                      >
                        <span>Все проекты</span>
                        <span
                          className={`font-mono-tabular ml-1.5 ${
                            projectFilterId === "all" ? "text-[#EBE1FF]" : "text-[#87829E]"
                          }`}
                        >
                          {overview.projects.reduce((sum, p) => sum + p.packages.length, 0)}
                        </span>
                      </button>
                    ) : null}

                    {overview.projects.map((proj) => {
                      const isFiltered =
                        overview.projects.length === 1 || projectFilterId === proj.id;
                      return (
                        <button
                          key={proj.id}
                          type="button"
                          onClick={() => {
                            setSelectedProjectId(proj.id);
                            if (overview.projects.length > 1) {
                              setProjectFilterId((prev) => (prev === proj.id ? "all" : proj.id));
                            }
                          }}
                          className={`rounded-xl border px-3.5 py-1.5 text-xs font-medium transition-colors ${
                            isFiltered
                              ? "border-[#7D30EF] bg-[#F5F0FF] text-[#5B1BC4]"
                              : "border-[#E5E1F0] bg-[#FFFFFF] text-[#171522] hover:border-[#7D30EF]"
                          }`}
                        >
                          <span>{proj.name}</span>
                          <span className="font-mono-tabular ml-1.5 text-[#87829E]">
                            {proj.packages.length}
                          </span>
                        </button>
                      );
                    })}
                  </div>

                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={() => setActiveTab("backlog")}
                      className="rounded-xl border border-[#E5E1F0] bg-[#F8F7FC] px-3 py-1.5 text-xs font-medium text-[#171522] transition-colors hover:border-[#7D30EF]"
                    >
                      Все остальные планы ({backlogCards.length})
                    </button>
                  </div>
                </div>

                <Top10KanbanView
                  cards={top10Cards}
                  recentShippedCards={recentShippedCards}
                  totalShippedCount={totalShippedCount}
                  backlogCount={backlogCards.length}
                  showProjectBadge={overview.projects.length > 1 && projectFilterId === "all"}
                  selectedPackageId={selectedPackage?.id ?? null}
                  busyMovePackageId={busyMovePackageId}
                  nowMs={nowMs}
                  onSelectCard={selectCardAndScroll}
                  onReorderPosition={handleReorderPosition}
                  onReorderList={handleReorderList}
                  onMoveColumn={handleMoveColumn}
                  onOpenBacklogTab={() => {
                    setBacklogInitialFilter("all");
                    setActiveTab("backlog");
                  }}
                  onOpenShippedArchive={() => {
                    setBacklogInitialFilter("shipped");
                    setActiveTab("backlog");
                  }}
                  onDragActiveChange={handleDragActiveChange}
                />
              </section>
            )}

            {/* Selected Plan Outcome Editor + Full Inspection Desk */}
            {selectedProject && selectedPackage ? (
              <div className="space-y-3">
                <div className="rounded-2xl border border-[#D7C6FC] bg-[#FFFFFF] px-4 py-3.5 sm:px-5">
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div className="min-w-0 flex-1">
                      <span className="text-[11px] font-semibold text-[#5B1BC4]">
                        Что мы получим по итогу выполнения плана «{selectedPackage.title}»:
                      </span>
                      {editingSummaryPkgId === selectedPackage.id ? (
                        <div className="mt-2 space-y-2">
                          <textarea
                            rows={2}
                            value={summaryDraft}
                            onChange={(e) => setSummaryDraft(e.target.value)}
                            placeholder="Опишите простыми словами конечный результат для бизнеса и пользователей"
                            className="w-full rounded-xl border border-[#D7C6FC] bg-[#F8F7FC] px-3 py-2 text-xs text-[#171522] outline-none focus:border-[#7D30EF] focus:bg-[#FFFFFF]"
                          />
                          <div className="flex items-center gap-2">
                            <button
                              type="button"
                              disabled={busyMovePackageId === selectedPackage.id}
                              onClick={() => void handleSaveOutcomeSummary(selectedPackage.id)}
                              className="rounded-lg bg-[#7D30EF] px-3 py-1.5 text-xs font-medium text-[#FFFFFF] hover:bg-[#5B1BC4] disabled:opacity-50"
                            >
                              Сохранить итог
                            </button>
                            <button
                              type="button"
                              onClick={() => setEditingSummaryPkgId(null)}
                              className="rounded-lg border border-[#E5E1F0] bg-[#FFFFFF] px-3 py-1.5 text-xs font-medium text-[#5C5773] hover:border-[#7D30EF]"
                            >
                              Отмена
                            </button>
                          </div>
                        </div>
                      ) : (
                        <p className="mt-1 text-sm leading-relaxed text-[#171522]">
                          {resolvePlanOutcomeText(selectedPackage)}
                        </p>
                      )}
                    </div>

                    {editingSummaryPkgId !== selectedPackage.id ? (
                      <div className="flex shrink-0 flex-wrap items-center gap-2">
                        <button
                          type="button"
                          disabled={busyMovePackageId === selectedPackage.id}
                          onClick={() => void handleReorderPosition(selectedPackage.id, "max")}
                          className="rounded-lg border border-[#D7C6FC] bg-[#F5F0FF] px-3 py-1.5 text-xs font-medium text-[#5B1BC4] transition-colors hover:bg-[#7D30EF] hover:text-[#FFFFFF] disabled:opacity-40"
                        >
                          Макс. приоритет
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            setEditingSummaryPkgId(selectedPackage.id);
                            setSummaryDraft(selectedPackage.outcome_summary ?? "");
                          }}
                          className="rounded-lg border border-[#E5E1F0] bg-[#FFFFFF] px-3 py-1.5 text-xs font-medium text-[#5C5773] transition-colors hover:border-[#7D30EF] hover:text-[#171522]"
                        >
                          Изменить описание итога
                        </button>
                      </div>
                    ) : null}
                  </div>
                </div>

                <AdminRunDetail
                  pkg={selectedPackage}
                  projectName={selectedProject.name}
                  projectSlug={selectedProject.slug}
                  csrfToken={csrfToken}
                  onActionCompleted={async () => {
                    await refreshOverview({ force: true });
                    if (selectedProject) {
                      await fetchNewEvents(selectedProject.id, false);
                    }
                    notifyLiveSyncMutation();
                  }}
                  onAuthExpired={handleAuthExpired}
                />
              </div>
            ) : null}

            {/* Calm collapsed future forks downstream in the queue */}
            {futureGates.length > 0 ? (
              <details
                data-future-gates-section
                className="rounded-2xl border border-[#E5E1F0] bg-[#FFFFFF]"
              >
                <summary className="cursor-pointer list-none px-4 py-3.5 sm:px-5 sm:py-4">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="text-sm font-medium text-[#171522]">
                      Будущие развилки дальше по очереди ({futureGates.length}) - сейчас отвечать не
                      нужно
                    </span>
                    <span className="text-xs text-[#5B1BC4]">Раскрыть заранее</span>
                  </div>
                  <p className="mt-1 text-xs leading-relaxed text-[#5C5773]">
                    Очередь ещё не дошла до этих пакетов. Когда придёт их черёд, вопрос сам
                    поднимется наверх и придёт в Telegram. При желании можно выбрать готовый вариант
                    заранее.
                  </p>
                </summary>
                <div className="space-y-2.5 border-t border-[#E5E1F0] bg-[#F8F7FC]/70 p-4 sm:p-5">
                  {futureGates.map((gate) => (
                    <AdminGateCard
                      key={gate.id}
                      gate={gate}
                      noteValue={gateNotes[gate.id] ?? ""}
                      onNoteChange={(next) =>
                        setGateNotes((prev) => ({ ...prev, [gate.id]: next }))
                      }
                      onSubmit={() => void handleSatisfyGate(gate, false)}
                      onAcceptRecommendation={() => void handleSatisfyGate(gate, true)}
                      isBusy={busyGateId === gate.id}
                    />
                  ))}
                </div>
              </details>
            ) : null}
          </>
        )}
      </main>
    </div>
  );
}
