"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import type {
  AutoShipPolicyMode,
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

export type AdminBoardTab = "board" | "backlog" | "incidents";

interface AdminDashboardClientProps {
  initialOverview: AdminOverviewResponseDto;
  initialCsrfToken: string;
  brandLabel?: string;
  initialTab?: AdminBoardTab;
}

const POLL_INTERVAL_MS = 3_000;
const MAX_LOCAL_EVENTS = 250;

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
  const [togglingQueuePause, setTogglingQueuePause] = useState(false);
  const [activeTab, setActiveTab] = useState<AdminBoardTab>(initialTab);
  const [incidents, setIncidents] = useState<AdminIncidentListItemDto[]>([]);
  const [loadingIncidents, setLoadingIncidents] = useState(false);
  const [busyIncidentId, setBusyIncidentId] = useState<string | null>(null);
  const [busyMovePackageId, setBusyMovePackageId] = useState<string | null>(null);
  const [editingSummaryPkgId, setEditingSummaryPkgId] = useState<string | null>(null);
  const [summaryDraft, setSummaryDraft] = useState<string>("");
  const [bannerError, setBannerError] = useState<string | null>(null);
  const [bannerInfo, setBannerInfo] = useState<string | null>(null);
  const [editingAutoShip, setEditingAutoShip] = useState(false);
  const [savingAutoShip, setSavingAutoShip] = useState(false);
  const [autoShipModeDraft, setAutoShipModeDraft] = useState<AutoShipPolicyMode>("manual");
  const [autoShipPatternsDraft, setAutoShipPatternsDraft] = useState<string>("");
  const [autoShipExpandDraft, setAutoShipExpandDraft] = useState<boolean>(true);

  const lastSeqRef = useRef<number>(0);
  const activeProjectIdRef = useRef<string | null>(selectedProjectId);

  const handleAuthExpired = useCallback(() => {
    router.replace("/admin/login");
  }, [router]);

  const refreshOverview = useCallback(async () => {
    const res = await fetch("/api/admin/overview", { cache: "no-store" });
    if (res.status === 401) {
      handleAuthExpired();
      return;
    }
    if (!res.ok) return;
    const next = (await res.json()) as AdminOverviewResponseDto;
    setOverview(next);
    setNowMs(Date.parse(next.server_time) || Date.now());
    setSelectedProjectId((prev) => {
      if (prev && next.projects.some((p) => p.id === prev)) return prev;
      return selectDefaultPackageForOwner(next.projects).projectId;
    });
  }, [handleAuthExpired]);

  const fetchNewEvents = useCallback(
    async (projectId: string, reset: boolean) => {
      const afterSeq = reset ? 0 : lastSeqRef.current;
      const res = await fetch(
        `/api/admin/events?project_id=${encodeURIComponent(projectId)}&after_seq=${afterSeq}&limit=100`,
        { cache: "no-store" }
      );
      if (res.status === 401) {
        handleAuthExpired();
        return;
      }
      if (!res.ok) return;
      const data = (await res.json()) as {
        project_id: string;
        last_seq: number;
        events: PublicRunEventDto[];
      };

      if (activeProjectIdRef.current !== projectId) return;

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
          return merged.slice(-MAX_LOCAL_EVENTS);
        });
      }
    },
    [handleAuthExpired]
  );

  useEffect(() => {
    if (csrfToken) return;
    void fetch("/api/admin/auth/me", { cache: "no-store" })
      .then((res) => (res.ok ? res.json() : null))
      .then((data: { csrf_token?: string } | null) => {
        if (data?.csrf_token) setCsrfToken(data.csrf_token);
      })
      .catch(() => undefined);
  }, [csrfToken]);

  useEffect(() => {
    activeProjectIdRef.current = selectedProjectId;
    lastSeqRef.current = 0;
    setEvents([]);
    if (!selectedProjectId) return;
    void fetchNewEvents(selectedProjectId, true);
  }, [selectedProjectId, fetchNewEvents]);

  const refreshIncidents = useCallback(async () => {
    setLoadingIncidents(true);
    try {
      const res = await fetch("/api/admin/incidents", { cache: "no-store" });
      if (res.status === 401) {
        handleAuthExpired();
        return;
      }
      if (!res.ok) return;
      const data = (await res.json()) as { incidents: AdminIncidentListItemDto[] };
      setIncidents(data.incidents ?? []);
    } finally {
      setLoadingIncidents(false);
    }
  }, [handleAuthExpired]);

  useEffect(() => {
    if (activeTab === "incidents") {
      void refreshIncidents();
    }
  }, [activeTab, refreshIncidents]);

  useEffect(() => {
    const timer = setInterval(() => {
      void refreshOverview();
      if (activeTab === "incidents") {
        void refreshIncidents();
      }
      const pid = activeProjectIdRef.current;
      if (pid) {
        void fetchNewEvents(pid, false);
      }
    }, POLL_INTERVAL_MS);
    return () => clearInterval(timer);
  }, [refreshOverview, refreshIncidents, fetchNewEvents, activeTab]);

  // Smooth 1s elapsed timer tick while streams are actively working
  useEffect(() => {
    if (overview.active_runs.length === 0) return;
    const tick = setInterval(() => {
      setNowMs((prev) => prev + 1000);
    }, 1000);
    return () => clearInterval(tick);
  }, [overview.active_runs.length]);

  const { top10: top10Cards, backlog: backlogCards } = useMemo(
    () => partitionPlansForBoard(overview.projects, projectFilterId),
    [overview.projects, projectFilterId]
  );

  const ownerActionItems = useMemo(
    () => collectOwnerActionItems(overview.projects),
    [overview.projects]
  );

  const selectedProject = useMemo(
    () => overview.projects.find((p) => p.id === selectedProjectId) ?? overview.projects[0] ?? null,
    [overview.projects, selectedProjectId]
  );

  const selectedProjectPolicy: ProjectAutoShipPolicy = useMemo(
    () =>
      selectedProject?.auto_ship_policy ?? {
        mode: "manual",
        package_patterns: [],
        auto_approve_expand_migrations: false
      },
    [selectedProject]
  );

  useEffect(() => {
    setEditingAutoShip(false);
    setAutoShipModeDraft(selectedProjectPolicy.mode);
    setAutoShipPatternsDraft(selectedProjectPolicy.package_patterns.join(", "));
    setAutoShipExpandDraft(selectedProjectPolicy.auto_approve_expand_migrations);
  }, [selectedProject?.id, selectedProjectPolicy]);

  useEffect(() => {
    if (!selectedProject) {
      setSelectedPackageId(null);
      return;
    }
    setSelectedPackageId((prev) => {
      if (prev && selectedProject.packages.some((pkg) => pkg.id === prev)) return prev;
      return selectedProject.packages[0]?.id ?? null;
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
      await refreshOverview();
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
      await refreshOverview();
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

  const blockingNowGates = useMemo(
    () => (selectedProject?.open_gates ?? []).filter(isAdminGateBlockingNow),
    [selectedProject]
  );

  const futureGates = useMemo(
    () => (selectedProject?.open_gates ?? []).filter((g) => !isAdminGateBlockingNow(g)),
    [selectedProject]
  );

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
      await refreshOverview();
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
      await refreshOverview();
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
      await refreshOverview();
    } catch {
      setBannerError("Ошибка сети при запросе проверки квот");
    } finally {
      setProbingAll(false);
    }
  }

  async function handleSatisfyGate(gate: AdminExternalGateDto) {
    setBusyGateId(gate.id);
    setBannerError(null);
    setBannerInfo(null);
    const note = (gateNotes[gate.id] ?? "").trim();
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
      setBannerInfo("Внешний гейт закрыт");
      await refreshOverview();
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
      await Promise.all([refreshIncidents(), refreshOverview()]);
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

            {/* Primary Navigation Tabs: Main Kanban Top-10 vs Backlog vs Incidents */}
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
                data-tab="incidents"
                onClick={() => setActiveTab((t) => (t === "incidents" ? "board" : "incidents"))}
                className={`flex items-center gap-1.5 rounded-xl border px-3 py-1.5 text-xs font-medium transition-colors ${
                  activeTab === "incidents"
                    ? "border-[#7D30EF] bg-[#7D30EF] text-[#FFFFFF]"
                    : "border-[#E5E1F0] bg-[#F8F7FC] text-[#171522] hover:border-[#7D30EF]"
                }`}
              >
                <span className={activeTab === "incidents" ? "text-[#EBE1FF]" : "text-[#5C5773]"}>
                  Инциденты:
                </span>
                <span className="font-mono-tabular font-semibold">{overview.incidents_count}</span>
              </button>
            </nav>
          </div>

          <div className="flex flex-wrap items-center gap-2 text-xs sm:gap-2.5">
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

            <span className="font-mono-tabular hidden text-[#87829E] lg:inline">
              {formatTimeShort(overview.server_time)}
            </span>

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

        {activeTab === "incidents" ? (
          <section
            aria-label="Инциденты Self-Improve"
            className="rounded-2xl border border-[#E5E1F0] bg-[#FFFFFF] p-5"
          >
            <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[#E5E1F0] pb-3">
              <div>
                <h2 className="text-sm font-semibold text-[#171522]">
                  Системные инциденты (Self-Improve)
                </h2>
                <p className="text-xs text-[#5C5773]">
                  Повторяющиеся сбои парсеров и квот, дедуплицированные по сигнатуре
                </p>
              </div>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => setActiveTab("board")}
                  className="rounded-xl border border-[#E5E1F0] bg-[#FFFFFF] px-3 py-1.5 text-xs font-medium text-[#171522] hover:border-[#7D30EF]"
                >
                  Назад к канбану
                </button>
                <button
                  type="button"
                  disabled={loadingIncidents}
                  onClick={() => void refreshIncidents()}
                  className="rounded-xl border border-[#E5E1F0] bg-[#F8F7FC] px-3 py-1.5 text-xs font-medium text-[#171522] transition-colors hover:border-[#7D30EF] disabled:opacity-50"
                >
                  {loadingIncidents ? "Обновление..." : "Обновить"}
                </button>
              </div>
            </div>

            {incidents.length === 0 ? (
              <p className="py-8 text-center text-sm text-[#5C5773]">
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

            {/* Compact Owner Action Alert Strip when any package awaits human confirmation */}
            {ownerActionItems.length > 0 ? (
              <section
                aria-label="Ждёт твоего решения"
                className="rounded-2xl border border-[#D7C6FC] bg-[#FFFFFF] p-4"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <h2 className="text-sm font-semibold text-[#171522]">
                      Ждёт твоего решения ({ownerActionItems.length})
                    </h2>
                    <p className="text-xs text-[#5C5773]">
                      Нажмите на карточку, чтобы открыть чек-лист стенда или подтвердить шаг ниже
                    </p>
                  </div>
                </div>
                <div className="mt-3 grid gap-2.5 sm:grid-cols-2 lg:grid-cols-3">
                  {ownerActionItems.map((item) => {
                    const isSelected =
                      selectedProject?.id === item.project.id &&
                      selectedPackage?.id === item.pkg.id;
                    const run = item.pkg.latest_run;
                    const stageUrl = resolveAdminStageUrl(
                      run?.stage_url,
                      run?.premerge_verdict_json?.check_path ?? null
                    );

                    return (
                      <div
                        key={item.pkg.id}
                        className={`rounded-xl border p-3.5 transition-colors ${
                          isSelected
                            ? "border-[#7D30EF] bg-[#F5F0FF]/55"
                            : "border-[#E5E1F0] bg-[#F8F7FC] hover:border-[#7D30EF]"
                        }`}
                      >
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <span className="text-xs font-medium text-[#5C5773]">
                            {item.project.name} ·{" "}
                            <span className="font-mono-tabular">{item.pkg.key}</span>
                          </span>
                          <span
                            className={`rounded border px-2 py-0.5 text-[10.5px] font-medium ${getStatusBadgeClasses(
                              item.status
                            )}`}
                          >
                            {STATUS_LABELS_RU[item.status]}
                          </span>
                        </div>
                        <p className="mt-1 text-xs font-semibold text-[#171522]">{item.pkg.title}</p>
                        <p className="mt-1 text-[11px] text-[#5C5773]">{item.hint}</p>
                        <div className="mt-2.5 flex flex-wrap items-center gap-2">
                          <button
                            type="button"
                            onClick={() => selectCardAndScroll(item.project.id, item.pkg.id)}
                            className={`rounded-lg px-2.5 py-1 text-xs font-medium transition-colors ${
                              isSelected
                                ? "bg-[#7D30EF] text-[#FFFFFF]"
                                : "border border-[#7D30EF] bg-[#FFFFFF] text-[#5B1BC4] hover:bg-[#7D30EF] hover:text-[#FFFFFF]"
                            }`}
                          >
                            {isSelected ? "Открыто ниже" : "Открыть решение"}
                          </button>
                          {stageUrl ? (
                            <a
                              href={stageUrl}
                              target="_blank"
                              rel="noreferrer"
                              className="rounded-lg border border-[#E5E1F0] bg-[#FFFFFF] px-2.5 py-1 text-xs font-medium text-[#171522] transition-colors hover:border-[#7D30EF]"
                            >
                              Открыть стенд
                            </a>
                          ) : null}
                        </div>
                      </div>
                    );
                  })}
                </div>
              </section>
            ) : null}

            {/* MAIN FIRST SCREEN: KANBAN TOP-10 (or separate Backlog Tab) */}
            {activeTab === "backlog" ? (
              <BacklogPlansView
                backlogCards={backlogCards}
                top10Count={top10Cards.length}
                busyMovePackageId={busyMovePackageId}
                onSelectCard={(projId, pkgId) => selectCardAndScroll(projId, pkgId)}
                onPromoteToTop10={(pkgId, mode) => handleReorderPosition(pkgId, mode)}
                onMoveColumn={handleMoveColumn}
                onBackToKanban={() => setActiveTab("board")}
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

                {selectedProject ? (
                  <div
                    data-project-autoship-panel={selectedProject.slug}
                    className="mt-3 rounded-xl border border-[#E5E1F0] bg-[#F8F7FC] px-4 py-2.5"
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
                        className="rounded-lg border border-[#E5E1F0] bg-[#FFFFFF] px-2.5 py-1 text-xs font-medium text-[#171522] transition-colors hover:border-[#7D30EF]"
                      >
                        {editingAutoShip ? "Скрыть настройки" : "Настроить автовыкат"}
                      </button>
                    </div>

                    {editingAutoShip ? (
                      <div className="mt-3 space-y-3 border-t border-[#E5E1F0] pt-3 text-xs">
                        <div className="grid gap-3 sm:grid-cols-2">
                          <label className="block space-y-1">
                            <span className="block text-[#5C5773]">
                              Режим при зелёных проверках
                            </span>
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
                              Автоматически накатывать безопасные expand-миграции БД (с бэкапом
                              перед накатом, пакеты с destructive_gate всегда ждут ручного
                              подтверждения)
                            </span>
                          </label>

                          <button
                            type="button"
                            disabled={savingAutoShip}
                            onClick={() => void handleSaveAutoShipPolicy()}
                            className="rounded-lg bg-[#7D30EF] px-3 py-1.5 text-xs font-medium text-[#FFFFFF] transition-colors hover:bg-[#5B1BC4] disabled:opacity-50"
                          >
                            {savingAutoShip ? "Сохранение..." : "Сохранить режим"}
                          </button>
                        </div>
                      </div>
                    ) : null}
                  </div>
                ) : null}

                <Top10KanbanView
                  cards={top10Cards}
                  backlogCount={backlogCards.length}
                  showProjectBadge={overview.projects.length > 1 && projectFilterId === "all"}
                  selectedPackageId={selectedPackage?.id ?? null}
                  busyMovePackageId={busyMovePackageId}
                  nowMs={nowMs}
                  onSelectCard={selectCardAndScroll}
                  onReorderPosition={handleReorderPosition}
                  onReorderList={handleReorderList}
                  onMoveColumn={handleMoveColumn}
                  onOpenBacklogTab={() => setActiveTab("backlog")}
                />
              </section>
            )}

            {/* Blocking-now External Gates for selected project */}
            {selectedProject && blockingNowGates.length > 0 ? (
              <section
                aria-label="Нужно твоё решение сейчас"
                className="rounded-2xl border border-[#EDE0B5] bg-[#FBF3DB]/55 p-4 sm:p-5"
              >
                <h2 className="text-sm font-semibold text-[#171522]">
                  Нужно твоё решение сейчас ({blockingNowGates.length})
                </h2>
                <p className="mt-0.5 text-xs text-[#5C5773]">
                  Очередь дошла до этих пакетов - выбери готовый вариант или прими рекомендацию в 1
                  клик
                </p>
                <div className="mt-3 space-y-2.5">
                  {blockingNowGates.map((gate) => (
                    <AdminGateCard
                      key={gate.id}
                      gate={gate}
                      noteValue={gateNotes[gate.id] ?? ""}
                      onNoteChange={(next) =>
                        setGateNotes((prev) => ({ ...prev, [gate.id]: next }))
                      }
                      onSubmit={() => void handleSatisfyGate(gate)}
                      isBusy={busyGateId === gate.id}
                    />
                  ))}
                </div>
              </section>
            ) : null}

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
                    await refreshOverview();
                    if (selectedProject) {
                      await fetchNewEvents(selectedProject.id, false);
                    }
                  }}
                  onAuthExpired={handleAuthExpired}
                />
              </div>
            ) : null}

            {/* Calm collapsed future forks downstream in the queue */}
            {selectedProject && futureGates.length > 0 ? (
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
                      onSubmit={() => void handleSatisfyGate(gate)}
                      isBusy={busyGateId === gate.id}
                    />
                  ))}
                </div>
              </details>
            ) : null}

            {/* Collapsed Infrastructure: Provider pools, quotas, live events */}
            <details className="rounded-2xl border border-[#E5E1F0] bg-[#FFFFFF]">
              <summary className="flex cursor-pointer list-none flex-wrap items-center justify-between gap-3 px-5 py-4 text-sm font-medium text-[#171522]">
                <span>Инфраструктура: пулы моделей, квоты и лог событий</span>
                <span className="font-mono-tabular text-xs font-normal text-[#5C5773]">
                  Пулов: {overview.providers.length} · Потоков: {overview.active_runs.length} ·
                  Событий: {events.length}
                </span>
              </summary>

              <div className="space-y-6 border-t border-[#E5E1F0] p-5">
                <div>
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <div>
                      <h2 className="text-sm font-medium text-[#171522]">Пулы моделей и квоты</h2>
                      <p className="text-xs text-[#5C5773]">
                        Состояние квот по каждому пулу и управление авто-переключением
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
                    <p className="mt-3 text-xs text-[#5C5773]">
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
                                    {pool.remaining_5h_pct != null
                                      ? `${pool.remaining_5h_pct}%`
                                      : "-"}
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
                </div>

                <div>
                  <div className="flex items-center justify-between border-b border-[#E5E1F0] pb-2">
                    <h3 className="text-sm font-medium text-[#171522]">
                      Лента событий проекта ({selectedProject?.name ?? "-"})
                    </h3>
                    <span className="font-mono-tabular text-xs text-[#87829E]">
                      {events.length} записей
                    </span>
                  </div>
                  <div className="mt-3 max-h-[340px] space-y-2 overflow-y-auto pr-1">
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
                </div>
              </div>
            </details>
          </>
        )}
      </main>
    </div>
  );
}
