"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import {
  isPackageCoveredByFullAutoShip,
  type AutoShipPolicyMode,
  type ProjectAutoShipPolicy,
  type PublicRunEventDto
} from "@shipqueue/contracts";
import type { AdminExternalGateDto, AdminOverviewResponseDto } from "../../lib/admin-service";
import type { AdminIncidentListItemDto } from "../../lib/self-improve-service";
import {
  collectOwnerActionItems,
  formatCooldownRemaining,
  formatTimeShort,
  getIncidentBadgeClasses,
  getProviderBadgeClasses,
  getStatusBadgeClasses,
  INCIDENT_STATUS_LABELS_RU,
  KANBAN_COLUMNS,
  PROVIDER_STATUS_LABELS_RU,
  resolveAdminStageUrl,
  selectDefaultPackageForOwner,
  STATUS_LABELS_RU
} from "./admin-format";
import { AdminGateCard, isAdminGateBlockingNow } from "./admin-gate-card";
import { AdminRunDetail } from "./admin-run-detail";

interface AdminDashboardClientProps {
  initialOverview: AdminOverviewResponseDto;
  initialCsrfToken: string;
}

const POLL_INTERVAL_MS = 3_000;
const MAX_LOCAL_EVENTS = 250;

export function AdminDashboardClient({
  initialOverview,
  initialCsrfToken
}: AdminDashboardClientProps) {
  const router = useRouter();
  const [overview, setOverview] = useState<AdminOverviewResponseDto>(initialOverview);
  const [csrfToken, setCsrfToken] = useState<string>(initialCsrfToken);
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
  const [activeTab, setActiveTab] = useState<"board" | "incidents">("board");
  const [showKanban, setShowKanban] = useState(false);
  const [incidents, setIncidents] = useState<AdminIncidentListItemDto[]>([]);
  const [loadingIncidents, setLoadingIncidents] = useState(false);
  const [busyIncidentId, setBusyIncidentId] = useState<string | null>(null);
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
      const data = (await res.json()) as { promoted_run_ids?: string[] };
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

  function selectOwnerItem(projectId: string, packageId: string) {
    setSelectedProjectId(projectId);
    setSelectedPackageId(packageId);
    setActiveTab("board");
  }

  return (
    <div className="min-h-screen bg-[#FAF9F7] text-[#1A1918]">
      {/* Top Bar */}
      <header className="border-b border-[#E5E2DC] bg-[#FAF9F7]/95 sm:sticky sm:top-0 sm:z-20 sm:backdrop-blur-sm">
        <div className="mx-auto flex max-w-[1280px] flex-wrap items-center justify-between gap-3 px-4 sm:px-6 py-3.5 sm:gap-4">
          <div className="flex items-center gap-3">
            <span className="text-base font-semibold tracking-[-0.02em] text-[#1A1918]">
              ShipQueue
            </span>
            <span className="text-sm text-[#8C8880]">/</span>
            <span className="text-sm text-[#6B6862]">Доска владельца</span>
          </div>

          <div className="flex flex-wrap items-center gap-2 text-xs sm:gap-3">
            <div className="flex items-center gap-2 rounded-md border border-[#E5E2DC] bg-[#FFFFFF] px-3 py-1.5">
              <span
                className={`inline-block h-2 w-2 rounded-full ${
                  onlineRunnersCount > 0 ? "bg-[#2E5A32]" : "bg-[#9F2F2D]"
                }`}
              />
              <span className="text-[#6B6862]">Раннер:</span>
              <span className="font-mono-tabular font-medium text-[#1A1918]">
                {onlineRunnersCount > 0 ? "онлайн" : "офлайн"}
              </span>
            </div>

            <button
              type="button"
              data-action="toggle-queue-pause"
              disabled={togglingQueuePause}
              onClick={() => void handleToggleQueuePause()}
              className={`rounded-md border px-3 py-1.5 text-xs font-medium transition-colors disabled:opacity-50 ${
                queuePaused.paused
                  ? "border-[#8A5A00] bg-[#FBF3DB] text-[#8A5A00] hover:border-[#1A1918]"
                  : "border-[#E5E2DC] bg-[#FFFFFF] text-[#1A1918] hover:border-[#1A1918]"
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
              data-tab="incidents"
              onClick={() => setActiveTab((t) => (t === "incidents" ? "board" : "incidents"))}
              className={`flex items-center gap-1.5 rounded-md border px-3 py-1.5 transition-colors ${
                activeTab === "incidents"
                  ? "border-[#1A1918] bg-[#1A1918] text-[#FFFFFF]"
                  : "border-[#E5E2DC] bg-[#FFFFFF] text-[#1A1918] hover:border-[#1A1918]"
              }`}
            >
              <span className={activeTab === "incidents" ? "text-[#D4CFC6]" : "text-[#6B6862]"}>
                Инциденты:
              </span>
              <span className="font-mono-tabular font-medium">{overview.incidents_count}</span>
            </button>

            <span className="font-mono-tabular hidden text-[#8C8880] sm:inline">
              {formatTimeShort(overview.server_time)}
            </span>

            <button
              type="button"
              onClick={handleLogout}
              className="rounded-md border border-[#E5E2DC] bg-[#FFFFFF] px-3 py-1.5 text-xs font-medium text-[#1A1918] transition-colors hover:border-[#1A1918]"
            >
              Выйти
            </button>
          </div>
        </div>
      </header>

      <main className="mx-auto max-w-[1280px] space-y-6 px-4 sm:px-6 py-5 sm:py-6">
        {queuePaused.paused ? (
          <div
            role="status"
            data-queue-paused-banner
            className="rounded-lg border border-[#EDE0B5] bg-[#FBF3DB] px-4 py-3 text-sm text-[#8A5A00]"
          >
            <p className="font-medium">
              Конвейер стоит на глобальной паузе - новые пакеты не берутся в работу, пока вы не
              снимете паузу
            </p>
            {queuePaused.reason ? (
              <p className="mt-1 text-xs text-[#6B6862]">Причина: {queuePaused.reason}</p>
            ) : null}
          </div>
        ) : null}
        {bannerError ? (
          <div
            role="alert"
            className="rounded-lg border border-[#F0C8CA] bg-[#FDEBEC] px-4 py-2.5 text-sm text-[#9F2F2D]"
          >
            {bannerError}
          </div>
        ) : null}
        {bannerInfo ? (
          <div
            role="status"
            className="rounded-lg border border-[#CFE1CD] bg-[#EDF3EC] px-4 py-2.5 text-sm text-[#2E5A32]"
          >
            {bannerInfo}
          </div>
        ) : null}

        {activeTab === "incidents" ? (
          <section
            aria-label="Инциденты Self-Improve"
            className="rounded-xl border border-[#E5E2DC] bg-[#FFFFFF] p-5"
          >
            <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[#E5E2DC] pb-3">
              <div>
                <h2 className="text-sm font-medium text-[#1A1918]">
                  Системные инциденты (Self-Improve)
                </h2>
                <p className="text-xs text-[#6B6862]">
                  Повторяющиеся сбои парсеров и квот, дедуплицированные по сигнатуре
                </p>
              </div>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => setActiveTab("board")}
                  className="rounded-md border border-[#E5E2DC] bg-[#FFFFFF] px-3 py-1.5 text-xs font-medium text-[#1A1918] hover:border-[#1A1918]"
                >
                  Назад к доске
                </button>
                <button
                  type="button"
                  disabled={loadingIncidents}
                  onClick={() => void refreshIncidents()}
                  className="rounded-md border border-[#E5E2DC] bg-[#FAF9F7] px-3 py-1.5 text-xs font-medium text-[#1A1918] transition-colors hover:border-[#1A1918] disabled:opacity-50"
                >
                  {loadingIncidents ? "Обновление..." : "Обновить"}
                </button>
              </div>
            </div>

            {incidents.length === 0 ? (
              <p className="py-8 text-center text-sm text-[#6B6862]">
                Зарегистрированных инцидентов пока нет.
              </p>
            ) : (
              <div className="mt-4 overflow-x-auto rounded-lg border border-[#E5E2DC]">
                <table className="w-full border-collapse text-left text-xs">
                  <thead>
                    <tr className="border-b border-[#E5E2DC] bg-[#FAF9F7] text-[#6B6862]">
                      <th className="px-3 py-2 font-medium">Сигнатура</th>
                      <th className="px-3 py-2 font-medium">Категория</th>
                      <th className="px-3 py-2 font-medium">Повторы</th>
                      <th className="px-3 py-2 font-medium">Статус</th>
                      <th className="px-3 py-2 font-medium">Фикс-пакет</th>
                      <th className="px-3 py-2 font-medium">Последний раз</th>
                      <th className="px-3 py-2 text-right font-medium">Действие</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#E5E2DC]">
                    {incidents.map((inc) => (
                      <tr key={inc.id} data-incident-id={inc.id} className="bg-[#FFFFFF]">
                        <td className="font-mono-tabular max-w-[280px] truncate px-3 py-2.5 text-[#1A1918]">
                          {inc.signature}
                        </td>
                        <td className="font-mono-tabular px-3 py-2.5 text-[#6B6862]">
                          {inc.category}
                        </td>
                        <td className="font-mono-tabular px-3 py-2.5 font-medium text-[#1A1918]">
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
                              className="font-mono-tabular text-[#1F5B88] underline hover:text-[#1A1918]"
                            >
                              {inc.fix_package_key ?? inc.fix_package_id.slice(0, 8)}
                            </button>
                          ) : (
                            <span className="text-[#8C8880]">—</span>
                          )}
                        </td>
                        <td className="font-mono-tabular px-3 py-2.5 text-[#8C8880]">
                          {formatTimeShort(inc.last_seen_at)}
                        </td>
                        <td className="px-3 py-2.5 text-right">
                          {inc.status !== "ignored" && inc.status !== "applied" ? (
                            <button
                              type="button"
                              disabled={busyIncidentId === inc.id}
                              onClick={() => void handleIgnoreIncident(inc.id)}
                              className="rounded border border-[#E5E2DC] bg-[#FFFFFF] px-2.5 py-1 text-xs font-medium text-[#1A1918] transition-colors hover:border-[#1A1918] disabled:opacity-50"
                            >
                              {busyIncidentId === inc.id ? "..." : "Игнорировать"}
                            </button>
                          ) : (
                            <span className="text-[#8C8880]">—</span>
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
            {/* 1. FIRST SCREEN: What needs the owner's decision right now */}
            <section
              aria-label="Ждёт твоего решения"
              className="rounded-xl border border-[#E5E2DC] bg-[#FFFFFF] p-5"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h1 className="text-base font-medium tracking-[-0.01em] text-[#1A1918]">
                    Ждёт твоего решения ({ownerActionItems.length})
                  </h1>
                  <p className="mt-0.5 text-xs text-[#6B6862]">
                    {ownerActionItems.length > 0
                      ? "Нажми на пакет, чтобы открыть чек-лист проверки и кнопки «В прод» / «Есть правки»"
                      : "Сейчас ничего не ждёт твоего решения - конвейер работает автономно"}
                  </p>
                </div>
                {overview.active_runs.length > 0 ? (
                  <span className="font-mono-tabular rounded-md border border-[#E5E2DC] bg-[#FAF9F7] px-2.5 py-1 text-xs text-[#6B6862]">
                    В работе потоков: {overview.active_runs.length}
                  </span>
                ) : null}
              </div>

              {ownerActionItems.length > 0 ? (
                <div className="mt-4 grid gap-3 sm:grid-cols-2">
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
                        className={`rounded-lg border p-4 transition-colors ${
                          isSelected
                            ? "border-[#1A1918] bg-[#FAF9F7]"
                            : "border-[#E5E2DC] bg-[#FFFFFF] hover:border-[#8C8880]"
                        }`}
                      >
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <span className="text-xs font-medium text-[#6B6862]">
                            {item.project.name} ·{" "}
                            <span className="font-mono-tabular">{item.pkg.key}</span>
                          </span>
                          <span
                            className={`rounded border px-2 py-0.5 text-[11px] font-medium ${getStatusBadgeClasses(
                              item.status
                            )}`}
                          >
                            {STATUS_LABELS_RU[item.status]}
                          </span>
                        </div>
                        <p className="mt-1.5 text-sm font-medium text-[#1A1918]">
                          {item.pkg.title}
                        </p>
                        <p className="mt-1 text-xs text-[#6B6862]">{item.hint}</p>
                        <div className="mt-3 flex flex-wrap items-center gap-2">
                          <button
                            type="button"
                            onClick={() => selectOwnerItem(item.project.id, item.pkg.id)}
                            className={`rounded-md px-3 py-1.5 text-xs font-medium transition-colors ${
                              isSelected
                                ? "bg-[#1A1918] text-[#FFFFFF]"
                                : "border border-[#1A1918] bg-[#FFFFFF] text-[#1A1918] hover:bg-[#1A1918] hover:text-[#FFFFFF]"
                            }`}
                          >
                            {isSelected ? "Открыто ниже" : "Открыть чек-лист"}
                          </button>
                          {stageUrl ? (
                            <a
                              href={stageUrl}
                              target="_blank"
                              rel="noreferrer"
                              className="rounded-md border border-[#E5E2DC] bg-[#FFFFFF] px-3 py-1.5 text-xs font-medium text-[#1A1918] transition-colors hover:border-[#1A1918]"
                            >
                              Открыть стенд
                            </a>
                          ) : null}
                        </div>
                      </div>
                    );
                  })}
                </div>
              ) : null}
            </section>

            {/* Blocking-now External Gates for selected project */}
            {selectedProject && blockingNowGates.length > 0 ? (
              <section
                aria-label="Нужно твоё решение сейчас"
                className="rounded-xl border border-[#EDE0B5] bg-[#FBF3DB]/55 p-4 sm:p-5"
              >
                <h2 className="text-sm font-medium text-[#1A1918]">
                  Нужно твоё решение сейчас ({blockingNowGates.length})
                </h2>
                <p className="mt-0.5 text-xs text-[#6B6862]">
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

            {/* 2. SELECTED PACKAGE DESK (Acceptance Checklist + Decisions right here!) */}
            {selectedProject && selectedPackage ? (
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
            ) : null}

            {/* Calm collapsed future forks downstream in the queue */}
            {selectedProject && futureGates.length > 0 ? (
              <details
                data-future-gates-section
                className="rounded-xl border border-[#E5E2DC] bg-[#FFFFFF]"
              >
                <summary className="cursor-pointer list-none px-4 py-3.5 sm:px-5 sm:py-4">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="text-sm font-medium text-[#1A1918]">
                      Будущие развилки дальше по очереди ({futureGates.length}) - сейчас отвечать не
                      нужно
                    </span>
                    <span className="text-xs text-[#6B6862]">Раскрыть заранее</span>
                  </div>
                  <p className="mt-1 text-xs leading-relaxed text-[#6B6862]">
                    Очередь ещё не дошла до этих пакетов. Когда придёт их черёд, вопрос сам
                    поднимется наверх и придёт в Telegram. При желании можно выбрать готовый вариант
                    заранее.
                  </p>
                </summary>
                <div className="space-y-2.5 border-t border-[#E5E2DC] bg-[#FAF9F7]/50 p-4 sm:p-5">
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

            {/* 3. PROJECTS & PACKAGES LIST (Compact by default; Kanban available on click) */}
            <section
              aria-label="Проекты и пакеты"
              className="rounded-xl border border-[#E5E2DC] bg-[#FFFFFF] p-5"
            >
              <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[#E5E2DC] pb-4">
                <div className="flex flex-wrap items-center gap-2">
                  {overview.projects.map((proj) => {
                    const isSelected = selectedProject?.id === proj.id;
                    return (
                      <button
                        key={proj.id}
                        type="button"
                        onClick={() => setSelectedProjectId(proj.id)}
                        className={`rounded-md border px-3.5 py-1.5 text-xs transition-colors ${
                          isSelected
                            ? "border-[#1A1918] bg-[#1A1918] font-medium text-[#FFFFFF]"
                            : "border-[#E5E2DC] bg-[#FFFFFF] text-[#1A1918] hover:border-[#1A1918]"
                        }`}
                      >
                        <span>{proj.name}</span>
                        <span
                          className={`font-mono-tabular ml-2 ${
                            isSelected ? "text-[#D4CFC6]" : "text-[#8C8880]"
                          }`}
                        >
                          {proj.packages.length}
                        </span>
                      </button>
                    );
                  })}
                </div>

                <button
                  type="button"
                  onClick={() => setShowKanban((v) => !v)}
                  className="rounded-md border border-[#E5E2DC] bg-[#FAF9F7] px-3 py-1.5 text-xs font-medium text-[#1A1918] transition-colors hover:border-[#1A1918]"
                >
                  {showKanban ? "Показать списком" : "Показать канбан"}
                </button>
              </div>

              {selectedProject ? (
                <div
                  data-project-autoship-panel={selectedProject.slug}
                  className="mt-3 rounded-lg border border-[#E5E2DC] bg-[#FAF9F7] px-4 py-3"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="text-xs text-[#6B6862]">
                      <span className="font-medium text-[#1A1918]">Режим выката в прод: </span>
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
                          <span className="font-mono-tabular text-[#1A1918]">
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
                      className="rounded border border-[#E5E2DC] bg-[#FFFFFF] px-2.5 py-1 text-xs font-medium text-[#1A1918] transition-colors hover:border-[#1A1918]"
                    >
                      {editingAutoShip ? "Скрыть настройки" : "Настроить автовыкат"}
                    </button>
                  </div>

                  {editingAutoShip ? (
                    <div className="mt-3 space-y-3 border-t border-[#E5E2DC] pt-3 text-xs">
                      <div className="grid gap-3 sm:grid-cols-2">
                        <label className="block space-y-1">
                          <span className="block text-[#6B6862]">Режим при зелёных проверках</span>
                          <select
                            value={autoShipModeDraft}
                            onChange={(e) =>
                              setAutoShipModeDraft(e.target.value as AutoShipPolicyMode)
                            }
                            className="w-full rounded-md border border-[#E5E2DC] bg-[#FFFFFF] px-2.5 py-1.5 text-xs text-[#1A1918]"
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
                            <span className="block text-[#6B6862]">
                              Маски пакетов через запятую (например track1-*, track2-*)
                            </span>
                            <input
                              type="text"
                              value={autoShipPatternsDraft}
                              onChange={(e) => setAutoShipPatternsDraft(e.target.value)}
                              placeholder="track1-*, track2-*"
                              className="font-mono-tabular w-full rounded-md border border-[#E5E2DC] bg-[#FFFFFF] px-2.5 py-1.5 text-xs text-[#1A1918]"
                            />
                          </label>
                        ) : null}
                      </div>

                      <div className="flex flex-wrap items-center justify-between gap-3">
                        <label className="inline-flex items-center gap-2 text-[#1A1918]">
                          <input
                            type="checkbox"
                            checked={autoShipExpandDraft}
                            onChange={(e) => setAutoShipExpandDraft(e.target.checked)}
                            className="rounded border-[#E5E2DC]"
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
                          className="rounded-md bg-[#1A1918] px-3 py-1.5 text-xs font-medium text-[#FFFFFF] transition-colors hover:bg-[#33312E] disabled:opacity-50"
                        >
                          {savingAutoShip ? "Сохранение..." : "Сохранить режим"}
                        </button>
                      </div>
                    </div>
                  ) : null}
                </div>
              ) : null}

              {selectedProject ? (
                selectedProject.packages.length === 0 ? (
                  <p className="py-6 text-center text-xs text-[#8C8880]">
                    В этом проекте пока нет пакетов.
                  </p>
                ) : !showKanban ? (
                  <div className="mt-4 divide-y divide-[#E5E2DC] rounded-lg border border-[#E5E2DC]">
                    {selectedProject.packages.map((pkg) => {
                      const status = pkg.latest_run?.status ?? pkg.status;
                      const isSelected = selectedPackage?.id === pkg.id;
                      return (
                        <button
                          key={pkg.id}
                          type="button"
                          data-package-key={pkg.key}
                          data-package-status={status}
                          onClick={() => setSelectedPackageId(pkg.id)}
                          className={`flex w-full flex-wrap items-center justify-between gap-3 px-4 py-3 text-left transition-colors ${
                            isSelected ? "bg-[#FAF9F7]" : "bg-[#FFFFFF] hover:bg-[#FAF9F7]/60"
                          }`}
                        >
                          <div className="min-w-0 flex-1">
                            <div className="flex flex-wrap items-center gap-2">
                              <span className="font-mono-tabular text-xs text-[#6B6862]">
                                {pkg.key}
                              </span>
                              <span className="text-sm font-medium text-[#1A1918]">
                                {pkg.title}
                              </span>
                              {pkg.destructive_gate ? (
                                <span className="rounded border border-[#EDE0B5] bg-[#FBF3DB] px-1.5 py-0.5 text-[11px] font-medium text-[#8A5A00]">
                                  Ручной гейт
                                </span>
                              ) : isPackageCoveredByFullAutoShip(
                                  pkg.key,
                                  selectedProjectPolicy,
                                  pkg.destructive_gate
                                ).covered ? (
                                <span className="rounded border border-[#CFE3D0] bg-[#EEF5EE] px-1.5 py-0.5 text-[11px] font-medium text-[#2E5A32]">
                                  Автовыкат
                                </span>
                              ) : null}
                            </div>
                          </div>
                          <span
                            className={`whitespace-nowrap rounded border px-2 py-0.5 text-xs font-medium ${getStatusBadgeClasses(
                              status
                            )}`}
                          >
                            {STATUS_LABELS_RU[status]}
                          </span>
                        </button>
                      );
                    })}
                  </div>
                ) : (
                  <div className="mt-4 grid gap-3 md:grid-cols-2 lg:grid-cols-4 xl:grid-cols-7">
                    {KANBAN_COLUMNS.map((col) => {
                      const items = selectedProject.packages.filter((pkg) => {
                        const st = pkg.latest_run?.status ?? pkg.status;
                        return col.statuses.includes(st);
                      });

                      return (
                        <div
                          key={col.id}
                          data-kanban-col={col.id}
                          className="flex min-h-[140px] flex-col rounded-lg border border-[#E5E2DC] bg-[#FAF9F7]/40 p-3"
                        >
                          <div className="flex items-center justify-between border-b border-[#E5E2DC] pb-2">
                            <h3 className="text-xs font-medium text-[#1A1918]">{col.label}</h3>
                            <span className="font-mono-tabular text-xs text-[#8C8880]">
                              {items.length}
                            </span>
                          </div>
                          <div className="mt-2.5 flex-1 space-y-2">
                            {items.length === 0 ? (
                              <p className="py-4 text-center text-xs text-[#8C8880]">Пусто</p>
                            ) : (
                              items.map((pkg) => {
                                const status = pkg.latest_run?.status ?? pkg.status;
                                const isSelected = selectedPackage?.id === pkg.id;
                                return (
                                  <button
                                    key={pkg.id}
                                    type="button"
                                    data-package-key={pkg.key}
                                    data-package-status={status}
                                    onClick={() => setSelectedPackageId(pkg.id)}
                                    className={`block w-full rounded-lg border p-3 text-left transition-colors ${
                                      isSelected
                                        ? "border-[#1A1918] bg-[#FAF9F7]"
                                        : "border-[#E5E2DC] bg-[#FFFFFF] hover:border-[#8C8880]"
                                    }`}
                                  >
                                    <span className="font-mono-tabular block text-[11px] text-[#6B6862]">
                                      {pkg.key}
                                    </span>
                                    <p className="mt-1 line-clamp-2 text-xs font-medium text-[#1A1918]">
                                      {pkg.title}
                                    </p>
                                  </button>
                                );
                              })
                            )}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )
              ) : null}
            </section>

            {/* 4. COLLAPSED INFRASTRUCTURE: Provider pools, quotas, active runs, live events */}
            <details className="rounded-xl border border-[#E5E2DC] bg-[#FFFFFF]">
              <summary className="flex cursor-pointer list-none flex-wrap items-center justify-between gap-3 px-5 py-4 text-sm font-medium text-[#1A1918]">
                <span>Инфраструктура: пулы моделей, квоты и лог событий</span>
                <span className="font-mono-tabular text-xs font-normal text-[#6B6862]">
                  Пулов: {overview.providers.length} · Потоков: {overview.active_runs.length} ·
                  Событий: {events.length}
                </span>
              </summary>

              <div className="space-y-6 border-t border-[#E5E2DC] p-5">
                {/* Provider Pools & Quotas */}
                <div>
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <div>
                      <h2 className="text-sm font-medium text-[#1A1918]">Пулы моделей и квоты</h2>
                      <p className="text-xs text-[#6B6862]">
                        Состояние квот по каждому пулу и управление авто-переключением
                      </p>
                    </div>
                    <button
                      type="button"
                      disabled={probingAll}
                      onClick={handleProbeAllProviders}
                      className="rounded-md border border-[#E5E2DC] bg-[#FAF9F7] px-3.5 py-2 text-xs font-medium text-[#1A1918] transition-colors hover:border-[#1A1918] disabled:opacity-50"
                    >
                      {probingAll ? "Отправка..." : "Перепроверить квоты"}
                    </button>
                  </div>

                  {overview.providers.length === 0 ? (
                    <p className="mt-3 text-xs text-[#6B6862]">
                      Провайдеры появятся после первого опроса квот раннером.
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
                            className="flex min-w-0 flex-col justify-between overflow-hidden rounded-lg border border-[#E5E2DC] bg-[#FAF9F7]/60 p-4"
                          >
                            <div>
                              <div className="flex items-start justify-between gap-2">
                                <div className="min-w-0">
                                  <p className="font-mono-tabular truncate text-sm font-medium text-[#1A1918]">
                                    {pool.pool_id}
                                  </p>
                                  <p className="text-xs text-[#6B6862]">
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
                                <div className="rounded border border-[#E5E2DC] bg-[#FFFFFF] px-2.5 py-1.5">
                                  <span className="block text-[11px] text-[#8C8880]">Окно 5ч</span>
                                  <span className="font-mono-tabular text-sm font-medium text-[#1A1918]">
                                    {pool.remaining_5h_pct != null
                                      ? `${pool.remaining_5h_pct}%`
                                      : "—"}
                                  </span>
                                </div>
                                <div className="rounded border border-[#E5E2DC] bg-[#FFFFFF] px-2.5 py-1.5">
                                  <span className="block text-[11px] text-[#8C8880]">Неделя</span>
                                  <span className="font-mono-tabular text-sm font-medium text-[#1A1918]">
                                    {pool.remaining_weekly_pct != null
                                      ? `${pool.remaining_weekly_pct}%`
                                      : "—"}
                                  </span>
                                </div>
                              </div>

                              {cooldownText ? (
                                <p className="mt-2 font-mono-tabular text-xs text-[#8A5A00]">
                                  Сброс через: {cooldownText}
                                </p>
                              ) : null}
                            </div>

                            <div className="mt-3 flex items-center justify-between border-t border-[#E5E2DC] pt-3">
                              <span className="font-mono-tabular text-[11px] text-[#8C8880]">
                                Проба: {formatTimeShort(pool.last_probe_at)}
                              </span>
                              <button
                                type="button"
                                disabled={busyPoolId === pool.pool_id}
                                onClick={() => handleToggleProvider(pool.pool_id)}
                                className="rounded border border-[#E5E2DC] bg-[#FFFFFF] px-2.5 py-1 text-xs font-medium text-[#1A1918] transition-colors hover:border-[#1A1918] disabled:opacity-50"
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

                {/* Live Project Events Feed */}
                <div>
                  <div className="flex items-center justify-between border-b border-[#E5E2DC] pb-2">
                    <h3 className="text-sm font-medium text-[#1A1918]">
                      Лента событий проекта ({selectedProject?.name ?? "—"})
                    </h3>
                    <span className="font-mono-tabular text-xs text-[#8C8880]">
                      {events.length} записей
                    </span>
                  </div>
                  <div className="mt-3 max-h-[340px] space-y-2 overflow-y-auto pr-1">
                    {events.length === 0 ? (
                      <p className="py-4 text-center text-xs text-[#8C8880]">
                        Событий по проекту пока нет.
                      </p>
                    ) : (
                      [...events].reverse().map((ev) => (
                        <div
                          key={ev.seq}
                          data-event-seq={ev.seq}
                          className="rounded-lg border border-[#E5E2DC] bg-[#FAF9F7]/65 px-3 py-2 text-xs"
                        >
                          <div className="flex items-center justify-between gap-2">
                            <span className="font-mono-tabular font-medium text-[#1A1918]">
                              #{ev.seq} · {ev.event_type}
                            </span>
                            <span className="font-mono-tabular text-[11px] text-[#8C8880]">
                              {formatTimeShort(ev.created_at)}
                            </span>
                          </div>
                          <p className="mt-1 break-words text-[#6B6862]">{ev.message}</p>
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
