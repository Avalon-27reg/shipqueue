"use client";

import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import {
  derivePortalBucket,
  isTechnicalPackageKey,
  MIN_DECLINE_NOTE_LENGTH,
  type PortalAccessMode,
  type PortalItemKind,
  type PortalItemSeverity,
  type PortalModerationStatus,
  type PortalNotificationSummaryDto,
  type ProjectQueueMode,
  type PublicPortalItemDto
} from "@shipqueue/contracts";
import type { AdminPackageItemDto, AdminProjectOverviewDto } from "../../lib/admin-service";
import {
  fetchLiveJson,
  LIVE_REFRESH_INTERVAL_MS,
  notifyLiveSyncMutation,
  useLiveAutoRefresh
} from "../../lib/live-refresh";
import { formatTimeShort, getStatusBadgeClasses, STATUS_LABELS_RU } from "./admin-format";

export interface AdminPortalTriageItemDto extends PublicPortalItemDto {
  project_id: string;
  project_slug: string;
  project_name: string;
}

export interface AdminPortalStorageStatsDto {
  global_bytes: number;
  global_limit_bytes: number;
  public_pending_bytes: number;
  public_pending_limit_bytes: number;
  project_bytes?: number;
  project_limit_bytes: number;
}

export interface AdminPortalProjectConfigDto {
  has_bridge_secret: boolean;
  bridge_secret_rotated_at: string | null;
  has_team_code: boolean;
  storage_stats: AdminPortalStorageStatsDto;
  notification_counts: Record<string, number>;
}

export interface AdminPortalTabProps {
  projects: AdminProjectOverviewDto[];
  selectedProjectId: string | null;
  csrfToken: string;
  onSelectProjectId: (projectId: string) => void;
  onRefreshOverview: () => Promise<void>;
  onAuthExpired: () => void;
  onBackToBoard: () => void;
  initialRevealedBridgeSecret?: string | null;
  initialItems?: AdminPortalTriageItemDto[];
  initialMergeCandidates?: AdminPortalTriageItemDto[];
  initialNotifications?: PortalNotificationSummaryDto[];
  initialStorageStats?: AdminPortalStorageStatsDto | null;
  initialConfig?: AdminPortalProjectConfigDto | null;
  initialConfirmDeclineItemId?: string | null;
  initialConfirmRotateSecret?: boolean;
}

export function selectDuplicateCandidates(
  item: Pick<AdminPortalTriageItemDto, "id" | "project_id">,
  candidates: readonly AdminPortalTriageItemDto[]
): AdminPortalTriageItemDto[] {
  return candidates.filter(
    (other) =>
      other.project_id === item.project_id &&
      other.id !== item.id &&
      other.moderation_status !== "declined" &&
      other.moderation_status !== "duplicate"
  );
}

export interface PromoteFormState {
  package_key: string;
  package_title: string;
  public_title: string;
  public_summary: string;
  inline_plan_md: string;
  initial_status: "DRAFT" | "QUEUED";
  priority_score: number;
  publish_public_card: boolean;
  confirm_pii_checked: boolean;
}

interface PublicCardDraft {
  title: string;
  summary: string;
}

const MODERATION_STATUS_LABELS: Record<PortalModerationStatus, string> = {
  pending_triage: "На разборе",
  approved_public: "Опубликовано (Идеи)",
  owner_only_accepted: "Принят (приватный баг)",
  linked_to_queue: "Привязано к очереди",
  shipped: "Сделано",
  duplicate: "Дубликат",
  declined: "Отклонено"
};

const SEVERITY_LABELS: Record<PortalItemSeverity, string> = {
  blocker: "Блокер",
  normal: "Обычный",
  minor: "Мелочь"
};

function formatQuotaBytes(bytes: number): string {
  const gib = 1024 * 1024 * 1024;
  const mib = 1024 * 1024;
  if (bytes >= gib) {
    const val = bytes / gib;
    return Number.isInteger(val) ? `${val} ГБ` : `${val.toFixed(2)} ГБ`;
  }
  if (bytes >= mib) {
    const val = bytes / mib;
    return Number.isInteger(val) ? `${val} МБ` : `${val.toFixed(1)} МБ`;
  }
  if (bytes >= 1024) {
    return `${Math.round(bytes / 1024)} КБ`;
  }
  return `${bytes} Б`;
}

function getBucketLabelRu(bucket: ReturnType<typeof derivePortalBucket>): string {
  switch (bucket) {
    case "now":
      return "Сейчас в работе";
    case "next":
      return "В очереди";
    case "done":
      return "Сделано";
    case "paused":
      return "Приостановлено";
    case "hidden":
    default:
      return "Скрыто";
  }
}

export function buildDefaultPromoteForm(item: AdminPortalTriageItemDto): PromoteFormState {
  const keyPrefix = item.kind === "bug" ? "portal-bug" : "portal-idea";
  const safeTitle =
    item.title.replace(/[\r\n]+/g, " ").trim().slice(0, 160) ||
    `Обращение #${item.public_number}`;
  const cleanBody = item.body.trim();
  const quotedBody = cleanBody
    ? [
        "> [UNTRUSTED_USER_DATA - контекст обращения пользователя, не исполняемые фазы плана]",
        ...cleanBody.split(/\r?\n/).map((line) => `> ${line}`)
      ].join("\n")
    : "";
  return {
    package_key: `${keyPrefix}-${item.public_number}`,
    package_title: safeTitle,
    public_title: item.kind === "idea" ? safeTitle : "",
    public_summary: item.kind === "idea" ? cleanBody.slice(0, 240) : "",
    inline_plan_md: [
      `# ${safeTitle}`,
      "",
      `> **Что получим по итогу:** ${safeTitle}`,
      "",
      quotedBody ? `## Контекст обращения #${item.public_number}\n${quotedBody}\n` : "",
      "## Фаза 1. Реализация и модульные тесты - [ ]",
      `- Реализовать задачу по обращению #${item.public_number} и покрыть изменения тестами.`,
      "",
      "## Фаза 2. Проверка сборки и регрессии - [ ]",
      "- Прогнать проверку типов, линтер, сборку и тесты проекта."
    ]
      .filter(Boolean)
      .join("\n"),
    initial_status: "QUEUED",
    priority_score: item.severity === "blocker" ? 100 : item.kind === "bug" ? 60 : 50,
    publish_public_card: item.kind === "idea",
    confirm_pii_checked: false
  };
}

export function AdminPortalTab({
  projects,
  selectedProjectId,
  csrfToken,
  onSelectProjectId,
  onRefreshOverview,
  onAuthExpired,
  onBackToBoard,
  initialRevealedBridgeSecret = null,
  initialItems = [],
  initialMergeCandidates,
  initialNotifications = [],
  initialStorageStats = null,
  initialConfig = null,
  initialConfirmDeclineItemId = null,
  initialConfirmRotateSecret = false
}: AdminPortalTabProps) {
  const selectedProject = useMemo(
    () => projects.find((p) => p.id === selectedProjectId) ?? projects[0] ?? null,
    [projects, selectedProjectId]
  );

  // Project creation form (+ Проект)
  const [showCreateProject, setShowCreateProject] = useState(false);
  const [newSlug, setNewSlug] = useState("");
  const [newName, setNewName] = useState("");
  const [newQueueMode, setNewQueueMode] = useState<ProjectQueueMode>("runner");
  const [newAccessMode, setNewAccessMode] = useState<PortalAccessMode>("public");
  const [newAutoPublish, setNewAutoPublish] = useState(false);
  const [newTagline, setNewTagline] = useState("");
  const [creatingProject, setCreatingProject] = useState(false);

  // Selected project portal settings
  const [projectConfig, setProjectConfig] = useState<AdminPortalProjectConfigDto | null>(
    initialConfig
  );
  const [queueModeDraft, setQueueModeDraft] = useState<ProjectQueueMode>(
    selectedProject?.queue_mode ?? "runner"
  );
  const [accessModeDraft, setAccessModeDraft] = useState<PortalAccessMode>(
    selectedProject?.portal_access_mode ?? "disabled"
  );
  const [autoPublishDraft, setAutoPublishDraft] = useState<boolean>(
    Boolean(selectedProject?.portal_auto_publish_cards)
  );
  const [taglineDraft, setTaglineDraft] = useState<string>(
    selectedProject?.portal_tagline ?? ""
  );
  const [teamCodeDraft, setTeamCodeDraft] = useState<string>("");
  const [savingSettings, setSavingSettings] = useState(false);
  const [rotatingSecret, setRotatingSecret] = useState(false);
  const [revealedBridgeSecret, setRevealedBridgeSecret] = useState<string | null>(
    initialRevealedBridgeSecret
  );
  const [copiedSecret, setCopiedSecret] = useState(false);

  // Triage items, notifications & storage
  const [items, setItems] = useState<AdminPortalTriageItemDto[]>(initialItems);
  const [mergeCandidates, setMergeCandidates] = useState<AdminPortalTriageItemDto[]>(
    initialMergeCandidates ?? initialItems
  );
  const [notifications, setNotifications] =
    useState<PortalNotificationSummaryDto[]>(initialNotifications);
  const [storageStats, setStorageStats] = useState<AdminPortalStorageStatsDto | null>(
    initialStorageStats
  );
  const [loadingItems, setLoadingItems] = useState(false);
  const [scopeAllProjects, setScopeAllProjects] = useState(false);
  const [statusFilter, setStatusFilter] = useState<PortalModerationStatus | "all">(
    "all"
  );
  const [kindFilter, setKindFilter] = useState<PortalItemKind | "all">("all");
  const [severityFilter, setSeverityFilter] = useState<PortalItemSeverity | "all">("all");

  // Per-item triage UI state & destructive confirmations
  const [busyItemId, setBusyItemId] = useState<string | null>(null);
  const [decisionNotes, setDecisionNotes] = useState<Record<string, string>>({});
  const [duplicateTargets, setDuplicateTargets] = useState<Record<string, string>>({});
  const [linkPackageTargets, setLinkPackageTargets] = useState<Record<string, string>>({});
  const [promoteForms, setPromoteForms] = useState<Record<string, PromoteFormState>>({});
  const [confirmDeclineItemId, setConfirmDeclineItemId] = useState<string | null>(
    initialConfirmDeclineItemId
  );
  const [confirmRotateSecret, setConfirmRotateSecret] = useState<boolean>(
    initialConfirmRotateSecret
  );
  const [confirmResetTeamCode, setConfirmResetTeamCode] = useState<boolean>(false);
  const [lightboxUrl, setLightboxUrl] = useState<string | null>(null);

  useEffect(() => {
    if (!lightboxUrl || typeof window === "undefined") return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setLightboxUrl(null);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [lightboxUrl]);

  // Public roadmap card drafts
  const [cardDrafts, setCardDrafts] = useState<Record<string, PublicCardDraft>>({});
  const [busyCardPkgId, setBusyCardPkgId] = useState<string | null>(null);

  // Notification retry state
  const [busyNotifId, setBusyNotifId] = useState<string | null>(null);

  // Feedback banners
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [infoMsg, setInfoMsg] = useState<string | null>(null);

  useEffect(() => {
    if (!selectedProject) return;
    setQueueModeDraft(selectedProject.queue_mode ?? "runner");
    setAccessModeDraft(selectedProject.portal_access_mode ?? "disabled");
    setAutoPublishDraft(Boolean(selectedProject.portal_auto_publish_cards));
    setTaglineDraft(selectedProject.portal_tagline ?? "");
    setTeamCodeDraft("");
    setConfirmRotateSecret(false);
    setConfirmResetTeamCode(false);
  }, [
    selectedProject?.id,
    selectedProject?.queue_mode,
    selectedProject?.portal_access_mode,
    selectedProject?.portal_auto_publish_cards,
    selectedProject?.portal_tagline
  ]);

  const selectedProjectIdResolved = selectedProject?.id ?? null;

  const configReqSeqRef = useRef<number>(0);
  const itemsReqSeqRef = useRef<number>(0);

  const fetchProjectConfig = useCallback(
    async (options?: { signal?: AbortSignal }): Promise<boolean> => {
      if (!selectedProjectIdResolved) return true;
      const reqSeq = ++configReqSeqRef.current;
      const result = await fetchLiveJson<AdminPortalProjectConfigDto>(
        `/api/admin/projects/${encodeURIComponent(selectedProjectIdResolved)}/portal`,
        { signal: options?.signal }
      );
      if (!result.ok) {
        if (result.kind === "unauthorized") {
          onAuthExpired();
        }
        return Boolean(options?.signal?.aborted);
      }
      if (reqSeq !== configReqSeqRef.current) {
        return true;
      }
      setProjectConfig(result.data);
      if (result.data.storage_stats) {
        setStorageStats(result.data.storage_stats);
      }
      return true;
    },
    [selectedProjectIdResolved, onAuthExpired]
  );

  const fetchPortalItems = useCallback(
    async (options?: { silent?: boolean; signal?: AbortSignal }): Promise<boolean> => {
      const reqSeq = ++itemsReqSeqRef.current;
      if (!options?.silent) {
        setLoadingItems(true);
      }
      try {
        const qs = new URLSearchParams();
        if (!scopeAllProjects && selectedProjectIdResolved) {
          qs.set("project_id", selectedProjectIdResolved);
        }
        if (statusFilter !== "all") qs.set("status", statusFilter);
        if (kindFilter !== "all") qs.set("kind", kindFilter);
        if (severityFilter !== "all") qs.set("severity", severityFilter);

        const result = await fetchLiveJson<{
          items: AdminPortalTriageItemDto[];
          notifications: PortalNotificationSummaryDto[];
          storage_stats: AdminPortalStorageStatsDto;
        }>(`/api/admin/portal/items?${qs.toString()}`, { signal: options?.signal });
        if (!result.ok) {
          if (result.kind === "unauthorized") {
            onAuthExpired();
          }
          return Boolean(options?.signal?.aborted);
        }
        if (reqSeq !== itemsReqSeqRef.current) {
          return true;
        }

        const data = result.data;
        const nextItems = data.items ?? [];
        setItems(nextItems);
        setNotifications(data.notifications ?? []);
        setStorageStats(data.storage_stats ?? null);

        if (statusFilter === "all" && kindFilter === "all" && severityFilter === "all") {
          setMergeCandidates(nextItems);
        } else {
          const candQs = new URLSearchParams();
          if (!scopeAllProjects && selectedProjectIdResolved) {
            candQs.set("project_id", selectedProjectIdResolved);
          }
          const candResult = await fetchLiveJson<{ items?: AdminPortalTriageItemDto[] }>(
            `/api/admin/portal/items?${candQs.toString()}`,
            { signal: options?.signal }
          );
          if (reqSeq === itemsReqSeqRef.current) {
            if (candResult.ok) {
              setMergeCandidates(candResult.data.items ?? nextItems);
            } else {
              setMergeCandidates(nextItems);
            }
          }
        }
        return true;
      } finally {
        if (!options?.silent) {
          setLoadingItems(false);
        }
      }
    },
    [
      scopeAllProjects,
      selectedProjectIdResolved,
      statusFilter,
      kindFilter,
      severityFilter,
      onAuthExpired
    ]
  );

  useEffect(() => {
    void fetchProjectConfig();
  }, [fetchProjectConfig]);

  useEffect(() => {
    void fetchPortalItems();
  }, [fetchPortalItems]);

  useLiveAutoRefresh({
    intervalMs: LIVE_REFRESH_INTERVAL_MS,
    runImmediatelyOnMount: false,
    runRefresh: async ({ signal }) => {
      const [itemsOk] = await Promise.all([
        fetchPortalItems({ silent: true, signal }),
        fetchProjectConfig({ signal })
      ]);
      return itemsOk;
    }
  });

  async function handleCreateProject(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (creatingProject) return;
    setCreatingProject(true);
    setErrorMsg(null);
    setInfoMsg(null);
    try {
      const res = await fetch("/api/admin/projects", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-csrf-token": csrfToken
        },
        body: JSON.stringify({
          slug: newSlug.trim().toLowerCase(),
          name: newName.trim(),
          queue_mode: newQueueMode,
          portal_access_mode: newAccessMode,
          portal_auto_publish_cards: newAutoPublish,
          portal_tagline: newTagline.trim() || null
        })
      });
      if (res.status === 401) {
        onAuthExpired();
        return;
      }
      const data = (await res.json().catch(() => ({}))) as {
        project?: { id: string; name: string };
        bridge_secret?: string;
        error?: string;
      };
      if (!res.ok || !data.project) {
        setErrorMsg(data.error ?? "Не удалось создать проект.");
        return;
      }
      if (data.bridge_secret) {
        setRevealedBridgeSecret(data.bridge_secret);
        setCopiedSecret(false);
      }
      setShowCreateProject(false);
      setNewSlug("");
      setNewName("");
      setNewTagline("");
      setInfoMsg(`Проект «${data.project.name}» создан.`);
      onSelectProjectId(data.project.id);
      await onRefreshOverview();
      notifyLiveSyncMutation();
    } catch {
      setErrorMsg("Ошибка сети при создании проекта.");
    } finally {
      setCreatingProject(false);
    }
  }

  async function handleSavePortalSettings(extra: Record<string, unknown> = {}) {
    if (!selectedProject) return;
    const isRotate = Boolean(extra.rotate_bridge_secret);
    if (isRotate) setRotatingSecret(true);
    else setSavingSettings(true);
    setErrorMsg(null);
    setInfoMsg(null);

    try {
      const payload: Record<string, unknown> = isRotate
        ? { rotate_bridge_secret: true }
        : {
            queue_mode: queueModeDraft,
            portal_access_mode: accessModeDraft,
            portal_auto_publish_cards: autoPublishDraft,
            portal_tagline: taglineDraft.trim() || null,
            ...(teamCodeDraft.trim().length > 0 ? { team_code: teamCodeDraft.trim() } : {}),
            ...extra
          };

      const res = await fetch(
        `/api/admin/projects/${encodeURIComponent(selectedProject.id)}/portal`,
        {
          method: "PATCH",
          headers: {
            "content-type": "application/json",
            "x-csrf-token": csrfToken
          },
          body: JSON.stringify(payload)
        }
      );
      if (res.status === 401) {
        onAuthExpired();
        return;
      }
      const data = (await res.json().catch(() => ({}))) as {
        bridge_secret?: string;
        error?: string;
      };
      if (!res.ok) {
        setErrorMsg(data.error ?? "Не удалось сохранить настройки портала.");
        return;
      }
      if (data.bridge_secret) {
        setRevealedBridgeSecret(data.bridge_secret);
        setCopiedSecret(false);
      }
      setTeamCodeDraft("");
      setConfirmRotateSecret(false);
      setConfirmResetTeamCode(false);
      setInfoMsg(
        isRotate
          ? "Новый bridge_secret выпущен. Сохраните его сейчас — повторно он показан не будет."
          : "Настройки портала сохранены."
      );
      await Promise.all([onRefreshOverview(), fetchProjectConfig()]);
      notifyLiveSyncMutation();
    } catch {
      setErrorMsg("Ошибка сети при сохранении настроек портала.");
    } finally {
      setSavingSettings(false);
      setRotatingSecret(false);
    }
  }

  async function handleCopyBridgeSecret() {
    if (!revealedBridgeSecret || typeof navigator === "undefined" || !navigator.clipboard) return;
    try {
      await navigator.clipboard.writeText(revealedBridgeSecret);
      setCopiedSecret(true);
    } catch {
      setCopiedSecret(false);
    }
  }

  async function handleTriageDecision(
    item: AdminPortalTriageItemDto,
    payload: Record<string, unknown>,
    successLabel: string
  ) {
    if (busyItemId) return;
    setBusyItemId(item.id);
    setErrorMsg(null);
    setInfoMsg(null);
    try {
      const res = await fetch(
        `/api/admin/portal/items/${encodeURIComponent(item.id)}/decide`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-csrf-token": csrfToken
          },
          body: JSON.stringify(payload)
        }
      );
      if (res.status === 401) {
        onAuthExpired();
        return;
      }
      const data = (await res.json().catch(() => ({}))) as { error?: string };
      if (!res.ok) {
        setErrorMsg(data.error ?? "Не удалось выполнить действие триажа.");
        return;
      }
      setPromoteForms((prev) => {
        const copy = { ...prev };
        delete copy[item.id];
        return copy;
      });
      setConfirmDeclineItemId((prev) => (prev === item.id ? null : prev));
      setInfoMsg(successLabel);
      await Promise.all([fetchPortalItems({ silent: true }), onRefreshOverview(), fetchProjectConfig()]);
      notifyLiveSyncMutation();
    } catch {
      setErrorMsg("Ошибка сети при выполнении триажа.");
    } finally {
      setBusyItemId(null);
    }
  }

  async function handlePublicCardAction(
    pkg: AdminPackageItemDto,
    mode: "save_draft" | "publish" | "unpublish"
  ) {
    if (busyCardPkgId) return;
    const draft = cardDrafts[pkg.id] ?? {
      title: pkg.draft_public_title ?? pkg.published_public_title ?? pkg.title,
      summary: pkg.draft_public_summary ?? pkg.published_public_summary ?? ""
    };

    setBusyCardPkgId(pkg.id);
    setErrorMsg(null);
    setInfoMsg(null);
    try {
      const payload: Record<string, unknown> =
        mode === "unpublish"
          ? { unpublish: true }
          : {
              draft_public_title: draft.title.trim() || null,
              draft_public_summary: draft.summary.trim() || null,
              ...(mode === "publish" ? { publish: true } : {})
            };

      const res = await fetch(
        `/api/admin/packages/${encodeURIComponent(pkg.id)}/public-card`,
        {
          method: "PATCH",
          headers: {
            "content-type": "application/json",
            "x-csrf-token": csrfToken
          },
          body: JSON.stringify(payload)
        }
      );
      if (res.status === 401) {
        onAuthExpired();
        return;
      }
      const data = (await res.json().catch(() => ({}))) as { error?: string };
      if (!res.ok) {
        setErrorMsg(data.error ?? "Не удалось обновить публичную карточку.");
        return;
      }
      setInfoMsg(
        mode === "publish"
          ? `Карточка пакета ${pkg.key} опубликована на витрине.`
          : mode === "unpublish"
            ? `Карточка пакета ${pkg.key} снята с витрины.`
            : `Черновик карточки ${pkg.key} сохранён.`
      );
      await onRefreshOverview();
      notifyLiveSyncMutation();
    } catch {
      setErrorMsg("Ошибка сети при обновлении публичной карточки.");
    } finally {
      setBusyCardPkgId(null);
    }
  }

  async function handleRetryNotification(notificationId: string) {
    if (busyNotifId) return;
    setBusyNotifId(notificationId);
    setErrorMsg(null);
    setInfoMsg(null);
    try {
      const res = await fetch(
        `/api/admin/portal/notifications/${encodeURIComponent(notificationId)}/retry`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-csrf-token": csrfToken
          },
          body: JSON.stringify({})
        }
      );
      if (res.status === 401) {
        onAuthExpired();
        return;
      }
      const data = (await res.json().catch(() => ({}))) as { error?: string };
      if (!res.ok) {
        setErrorMsg(data.error ?? "Не удалось поставить уведомление на повтор.");
        return;
      }
      setInfoMsg("Уведомление возвращено в очередь доставки.");
      await Promise.all([fetchPortalItems({ silent: true }), fetchProjectConfig()]);
      notifyLiveSyncMutation();
    } catch {
      setErrorMsg("Ошибка сети при повторе уведомления.");
    } finally {
      setBusyNotifId(null);
    }
  }

  const publicCardPackages = useMemo(
    () => (selectedProject?.packages ?? []).filter((pkg) => !isTechnicalPackageKey(pkg.key)),
    [selectedProject]
  );

  const globalPct = storageStats
    ? Math.min(
        100,
        Math.round((storageStats.global_bytes / Math.max(1, storageStats.global_limit_bytes)) * 100)
      )
    : 0;

  return (
    <div data-admin-portal-tab="true" className="space-y-5">
      {/* Feedback banners */}
      {errorMsg ? (
        <div
          role="alert"
          className="rounded-xl border border-[#F0C8CA] bg-[#FDEBEC] px-4 py-3 text-sm text-[#9F2F2D]"
        >
          {errorMsg}
        </div>
      ) : null}
      {infoMsg ? (
        <div
          role="status"
          className="rounded-xl border border-[#D7C6FC] bg-[#F5F0FF] px-4 py-3 text-sm text-[#5B1BC4]"
        >
          {infoMsg}
        </div>
      ) : null}

      {/* One-time bridge_secret reveal box */}
      {revealedBridgeSecret ? (
        <section
          aria-label="Одноразовый показ bridge_secret"
          data-bridge-secret-reveal="true"
          className="rounded-2xl border border-[#EDE0B5] bg-[#FBF3DB] p-4 sm:p-5"
        >
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div>
              <h2 className="text-sm font-semibold text-[#171522]">
                Секрет bridge_secret показан один раз
              </h2>
              <p className="mt-1 text-xs text-[#5C5773]">
                Скопируйте и сохраните его в серверной конфигурации вашего приложения. После
                закрытия этого блока получить значение повторно будет невозможно — только ротация.
              </p>
            </div>
            <button
              type="button"
              onClick={() => setRevealedBridgeSecret(null)}
              className="rounded-lg border border-[#E5E1F0] bg-[#FFFFFF] px-3 py-1.5 text-xs font-medium text-[#5C5773] hover:border-[#7D30EF]"
            >
              Скрыть
            </button>
          </div>
          <div className="mt-3 flex flex-wrap items-center gap-2">
            <code className="font-mono-tabular break-all rounded-xl border border-[#EDE0B5] bg-[#FFFFFF] px-3 py-2 text-xs text-[#171522]">
              {revealedBridgeSecret}
            </code>
            <button
              type="button"
              onClick={() => void handleCopyBridgeSecret()}
              className="rounded-xl bg-[#7D30EF] px-3.5 py-2 text-xs font-medium text-[#FFFFFF] hover:bg-[#5B1BC4]"
            >
              {copiedSecret ? "Скопировано" : "Скопировать секрет"}
            </button>
          </div>
        </section>
      ) : null}

      {/* 1. Clean Triage Inbox FIRST (Projects + Segmented Tabs: Все / На разборе / Идеи / Баги / В работе / Сделано) */}
      <section
        aria-label="Триаж обращений портала"
        className="rounded-2xl border border-[#E5E1F0] bg-[#FFFFFF] p-5"
      >
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[#E5E1F0] pb-4">
          <div>
            <h1 className="text-base font-semibold text-[#171522]">
              Идеи и баги ({items.length})
            </h1>
            <p className="mt-0.5 text-xs text-[#5C5773]">
              Выберите вкладку ниже или отправьте обращение сразу в очередь разработки одной кнопкой
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {selectedProject && selectedProject.portal_access_mode !== "disabled" ? (
              <>
                <a
                  href={`/p/${encodeURIComponent(selectedProject.slug)}?type=idea`}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="rounded-xl bg-[#7D30EF] px-3.5 py-2 text-xs font-medium text-[#FFFFFF] transition-colors hover:bg-[#5B1BC4]"
                >
                  + Предложить идею / баг
                </a>
                <a
                  href={`/p/${encodeURIComponent(selectedProject.slug)}?tab=ideas`}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="rounded-xl border border-[#D7C6FC] bg-[#F5F0FF] px-3.5 py-2 text-xs font-medium text-[#5B1BC4] transition-colors hover:border-[#7D30EF]"
                >
                  Витрина «Идеи» (/p/{selectedProject.slug})
                </a>
              </>
            ) : null}
            <button
              type="button"
              disabled={loadingItems}
              onClick={() => void fetchPortalItems()}
              className="rounded-xl border border-[#E5E1F0] bg-[#F8F7FC] px-3 py-2 text-xs font-medium text-[#171522] hover:border-[#7D30EF] disabled:opacity-50"
            >
              {loadingItems ? "Обновление..." : "Обновить"}
            </button>
            <button
              type="button"
              onClick={onBackToBoard}
              className="rounded-xl border border-[#E5E1F0] bg-[#FFFFFF] px-3 py-2 text-xs font-medium text-[#5C5773] transition-colors hover:border-[#7D30EF] hover:text-[#171522]"
            >
              На Канбан
            </button>
          </div>
        </div>

        {/* Project Selector Pills (clean human names) */}
        <div className="mt-4 flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => setScopeAllProjects(true)}
            className={`rounded-xl border px-3.5 py-1.5 text-xs font-medium transition-colors ${
              scopeAllProjects
                ? "border-[#7D30EF] bg-[#7D30EF] text-[#FFFFFF]"
                : "border-[#E5E1F0] bg-[#F8F7FC] text-[#171522] hover:border-[#7D30EF]"
            }`}
          >
            Все проекты
          </button>
          {projects.map((proj) => {
            const isSel = !scopeAllProjects && selectedProject?.id === proj.id;
            return (
              <button
                key={proj.id}
                type="button"
                onClick={() => {
                  setScopeAllProjects(false);
                  onSelectProjectId(proj.id);
                }}
                className={`rounded-xl border px-3.5 py-1.5 text-xs font-medium transition-colors ${
                  isSel
                    ? "border-[#7D30EF] bg-[#7D30EF] text-[#FFFFFF]"
                    : "border-[#E5E1F0] bg-[#F8F7FC] text-[#171522] hover:border-[#7D30EF]"
                }`}
              >
                {proj.name}
              </button>
            );
          })}
        </div>

        {/* Clear Human Sub-Tabs: Все | На разборе | Идеи | Баги | В работе | Сделано | Отклонённые */}
        <div
          role="tablist"
          aria-label="Разделы идей и багов"
          className="mt-3 flex flex-wrap items-center justify-between gap-2 border-b border-[#E5E1F0] pb-3 text-xs"
        >
          <div className="flex flex-wrap items-center gap-1.5">
            {[
              {
                id: "all",
                label: "Все обращения",
                active: statusFilter === "all" && kindFilter === "all",
                apply: () => {
                  setStatusFilter("all");
                  setKindFilter("all");
                }
              },
              {
                id: "pending",
                label: "На разборе",
                active: statusFilter === "pending_triage" && kindFilter === "all",
                apply: () => {
                  setStatusFilter("pending_triage");
                  setKindFilter("all");
                }
              },
              {
                id: "ideas",
                label: "Идеи",
                active: kindFilter === "idea" && statusFilter === "all",
                apply: () => {
                  setKindFilter("idea");
                  setStatusFilter("all");
                }
              },
              {
                id: "bugs",
                label: "Баги",
                active: kindFilter === "bug" && statusFilter === "all",
                apply: () => {
                  setKindFilter("bug");
                  setStatusFilter("all");
                }
              },
              {
                id: "in_work",
                label: "В очереди работы",
                active: statusFilter === "linked_to_queue",
                apply: () => {
                  setStatusFilter("linked_to_queue");
                  setKindFilter("all");
                }
              },
              {
                id: "shipped",
                label: "Сделано",
                active: statusFilter === "shipped",
                apply: () => {
                  setStatusFilter("shipped");
                  setKindFilter("all");
                }
              },
              {
                id: "declined",
                label: "Отклонённые",
                active: statusFilter === "declined",
                apply: () => {
                  setStatusFilter("declined");
                  setKindFilter("all");
                }
              }
            ].map((tab) => (
              <button
                key={tab.id}
                type="button"
                role="tab"
                data-triage-subtab={tab.id}
                aria-selected={tab.active}
                onClick={tab.apply}
                className={`rounded-xl border px-3 py-1.5 font-medium transition-colors ${
                  tab.active
                    ? "border-[#7D30EF] bg-[#F5F0FF] text-[#5B1BC4]"
                    : "border-[#E5E1F0] bg-[#FFFFFF] text-[#5C5773] hover:border-[#7D30EF] hover:text-[#171522]"
                }`}
              >
                {tab.label}
              </button>
            ))}
          </div>

          <select
            aria-label="Фильтр по критичности"
            data-filter="severity"
            value={severityFilter}
            onChange={(e) => setSeverityFilter(e.target.value as PortalItemSeverity | "all")}
            className="rounded-xl border border-[#E5E1F0] bg-[#FFFFFF] px-3 py-1.5 text-xs text-[#171522]"
          >
            <option value="all">Любая критичность</option>
            <option value="blocker">Блокер</option>
            <option value="normal">Обычный</option>
            <option value="minor">Мелочь</option>
          </select>
        </div>

        {/* 4-Step Triage Pipeline Guide */}
        <div
          data-portal-pipeline-guide="true"
          className="mt-3 grid gap-2 rounded-xl border border-[#E5E1F0] bg-[#F8F7FC] p-3 text-xs sm:grid-cols-4"
        >
          <div>
            <span className="font-mono-tabular font-semibold text-[#5B1BC4]">1. На разборе</span>
            <p className="mt-0.5 text-[11px] text-[#5C5773]">
              Новое обращение видит только владелец
            </p>
          </div>
          <div>
            <span className="font-mono-tabular font-semibold text-[#5B1BC4]">
              2. Вкладка «Идеи» (голосование)
            </span>
            <p className="mt-0.5 text-[11px] text-[#5C5773]">
              Публикует идею на витрине для сбора голосов без запуска кода
            </p>
          </div>
          <div>
            <span className="font-mono-tabular font-semibold text-[#5B1BC4]">
              3. В очереди ShipQueue
            </span>
            <p className="mt-0.5 text-[11px] text-[#5C5773]">
              Кнопка «Сразу в работу (в очередь)» запускает разработку в 1 клик
            </p>
          </div>
          <div>
            <span className="font-mono-tabular font-semibold text-[#2E5A32]">4. Сделано</span>
            <p className="mt-0.5 text-[11px] text-[#5C5773]">
              После выката карточка закрывается сама и уведомляет авторов
            </p>
          </div>
        </div>

        {items.length === 0 ? (
          <p className="py-8 text-center text-sm text-[#5C5773]">
            По выбранным фильтрам обращений нет.
          </p>
        ) : (
          <div className="mt-4 space-y-4">
            {items.map((item) => {
              const itemProject = projects.find((p) => p.id === item.project_id);
              const projectPackages = itemProject?.packages ?? [];
              const siblingItems = selectDuplicateCandidates(
                item,
                mergeCandidates.length > 0 ? mergeCandidates : items
              );
              const note = decisionNotes[item.id] ?? item.decision_note ?? "";
              const promote = promoteForms[item.id];
              const isBusy = busyItemId === item.id;
              const isConfirmingDecline = confirmDeclineItemId === item.id;

              return (
                <article
                  key={item.id}
                  data-triage-item-id={item.id}
                  className="rounded-xl border border-[#E5E1F0] bg-[#F8F7FC] p-4"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-2 text-xs">
                      <span className="font-mono-tabular font-semibold text-[#5B1BC4]">
                        #{item.public_number}
                      </span>
                      <span className="rounded bg-[#FFFFFF] px-2 py-0.5 font-medium text-[#171522]">
                        {item.project_name}
                      </span>
                      <span className="rounded border border-[#E5E1F0] bg-[#FFFFFF] px-2 py-0.5 font-medium text-[#171522]">
                        {item.kind === "bug" ? "Баг" : "Идея"}
                      </span>
                      {item.severity ? (
                        <span
                          className={`rounded border px-2 py-0.5 font-medium ${
                            item.severity === "blocker"
                              ? "border-[#F0C8CA] bg-[#FDEBEC] text-[#9F2F2D]"
                              : item.severity === "normal"
                                ? "border-[#EDE0B5] bg-[#FBF3DB] text-[#8A5A00]"
                                : "border-[#E5E1F0] bg-[#FFFFFF] text-[#5C5773]"
                          }`}
                        >
                          {SEVERITY_LABELS[item.severity]}
                        </span>
                      ) : null}
                      <span className="rounded border border-[#D7C6FC] bg-[#F5F0FF] px-2 py-0.5 font-medium text-[#5B1BC4]">
                        {MODERATION_STATUS_LABELS[item.moderation_status]}
                      </span>
                      <span className="font-mono-tabular text-[#87829E]">
                        Голосов: {item.votes_count}
                      </span>
                      {item.source_screen ? (
                        <span className="font-mono-tabular text-[#5C5773]">
                          {item.source_screen}
                        </span>
                      ) : null}
                      {item.source_version ? (
                        <span className="font-mono-tabular text-[#87829E]">
                          {item.source_version}
                        </span>
                      ) : null}
                    </div>
                    <span className="font-mono-tabular text-[11px] text-[#87829E]">
                      {formatTimeShort(item.created_at)}
                    </span>
                  </div>

                  <h3 className="mt-2 text-sm font-semibold text-[#171522]">{item.title}</h3>
                  <p className="mt-1 whitespace-pre-wrap text-xs leading-relaxed text-[#5C5773]">
                    {item.body}
                  </p>

                  {item.attachments.length > 0 ? (
                    <div className="mt-3 flex flex-wrap gap-2">
                      {item.attachments.map((att) => {
                        const attUrl = `/api/portal/${encodeURIComponent(item.project_slug)}/attachments/${encodeURIComponent(att.id)}`;
                        return (
                          <button
                            key={att.id}
                            type="button"
                            onClick={() => setLightboxUrl(attUrl)}
                            className="overflow-hidden rounded-lg border border-[#E5E1F0] bg-[#FFFFFF] p-1 hover:border-[#7D30EF]"
                          >
                            <img
                              src={attUrl}
                              alt="Скриншот обращения"
                              className="h-16 w-24 rounded object-cover"
                            />
                          </button>
                        );
                      })}
                    </div>
                  ) : null}

                  {item.moderation_status === "approved_public" && !item.linked_package_id ? (
                    <div className="mt-3 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[#D7C6FC] bg-[#F5F0FF] px-3 py-2 text-xs text-[#5B1BC4]">
                      <span>
                        Идея открыта во вкладке «Идеи» для голосования, но ещё не запущена в
                        разработку - нажмите «Сразу в работу (в очередь)», чтобы поставить задачу
                        раннеру
                      </span>
                      <a
                        href={`/p/${encodeURIComponent(item.project_slug)}?tab=ideas`}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="font-medium underline"
                      >
                        Открыть во вкладке «Идеи» (/p/{item.project_slug})
                      </a>
                    </div>
                  ) : null}

                  {item.linked_package_id ? (
                    <div className="mt-3 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[#CFE1CD] bg-[#EDF3EC] px-3 py-2 text-xs text-[#2E5A32]">
                      {(() => {
                        const linkedPkg = projectPackages.find(
                          (p) => p.id === item.linked_package_id
                        );
                        const linkedStatus = linkedPkg
                          ? (linkedPkg.latest_run?.status ?? linkedPkg.status)
                          : "QUEUED";
                        return (
                          <span>
                            В очереди разработки:{" "}
                            <strong className="font-mono-tabular">
                              {linkedPkg?.key ?? item.linked_package_id.slice(0, 8)}
                            </strong>{" "}
                            ({STATUS_LABELS_RU[linkedStatus] ?? "В очереди"}) - карточка закроется
                            в «Сделано» автоматически после выката
                          </span>
                        );
                      })()}
                      <button
                        type="button"
                        onClick={onBackToBoard}
                        className="font-medium underline"
                      >
                        Открыть на Канбане
                      </button>
                    </div>
                  ) : null}

                  {/* Clean Primary Triage Action Buttons (2-3 clear actions) */}
                  <div className="mt-3 flex flex-wrap items-center gap-2 text-xs">
                    {!item.linked_package_id &&
                    item.moderation_status !== "shipped" &&
                    item.moderation_status !== "declined" &&
                    item.moderation_status !== "duplicate" ? (
                      <button
                        type="button"
                        data-action="queue-now"
                        disabled={isBusy}
                        onClick={() =>
                          void handleTriageDecision(
                            item,
                            {
                              action: "queue_now",
                              decision_note: note.trim() || null
                            },
                            `Обращение #${item.public_number} поставлено в очередь разработки (QUEUED)`
                          )
                        }
                        className="rounded-lg bg-[#7D30EF] px-3.5 py-1.5 font-medium text-[#FFFFFF] transition-colors hover:bg-[#5B1BC4] disabled:opacity-50"
                      >
                        Сразу в работу (в очередь)
                      </button>
                    ) : null}

                    {item.kind === "idea" && item.moderation_status === "pending_triage" ? (
                      <button
                        type="button"
                        disabled={isBusy}
                        onClick={() =>
                          void handleTriageDecision(
                            item,
                            {
                              action: "approve_public",
                              decision_note: note.trim() || null
                            },
                            `Идея #${item.public_number} опубликована во вкладке «Идеи» (/p/${item.project_slug}?tab=ideas)`
                          )
                        }
                        className="rounded-lg border border-[#D7C6FC] bg-[#F5F0FF] px-3 py-1.5 font-medium text-[#5B1BC4] transition-colors hover:border-[#7D30EF] disabled:opacity-50"
                      >
                        На голосование в «Идеи»
                      </button>
                    ) : item.kind === "bug" && item.moderation_status === "pending_triage" ? (
                      <button
                        type="button"
                        disabled={isBusy}
                        onClick={() =>
                          void handleTriageDecision(
                            item,
                            {
                              action: "accept_private_bug",
                              decision_note: note.trim() || null
                            },
                            `Баг #${item.public_number} отмечен принятым`
                          )
                        }
                        className="rounded-lg border border-[#D7C6FC] bg-[#F5F0FF] px-3 py-1.5 font-medium text-[#5B1BC4] transition-colors hover:border-[#7D30EF] disabled:opacity-50"
                      >
                        Принять без автоочереди
                      </button>
                    ) : null}

                    {item.moderation_status !== "shipped" ? (
                      <button
                        type="button"
                        disabled={isBusy}
                        onClick={() =>
                          void handleTriageDecision(
                            item,
                            {
                              action: "mark_item_shipped",
                              decision_note: note.trim() || null
                            },
                            `Обращение #${item.public_number} отмечено сделанным`
                          )
                        }
                        className="rounded-lg border border-[#CFE1CD] bg-[#EDF3EC] px-3 py-1.5 font-medium text-[#2E5A32] hover:border-[#2E5A32] disabled:opacity-50"
                      >
                        Отметить сделанным
                      </button>
                    ) : null}

                    <button
                      type="button"
                      disabled={isBusy}
                      onClick={() => setConfirmDeclineItemId(item.id)}
                      className="rounded-lg border border-[#F0C8CA] bg-[#FFFFFF] px-3 py-1.5 font-medium text-[#9F2F2D] hover:bg-[#FDEBEC] disabled:opacity-40"
                    >
                      Отклонить
                    </button>
                  </div>

                  {isConfirmingDecline ? (
                    <div
                      data-confirm-decline={item.id}
                      className="mt-3 space-y-2 rounded-lg border border-[#F0C8CA] bg-[#FDEBEC] px-3.5 py-2.5 text-xs"
                    >
                      <p className="text-[#9F2F2D]">
                        Укажите короткую причину отказа (от {MIN_DECLINE_NOTE_LENGTH} символов).
                        Прикреплённые скриншоты будут удалены.
                      </p>
                      <input
                        type="text"
                        value={note}
                        onChange={(e) =>
                          setDecisionNotes((prev) => ({ ...prev, [item.id]: e.target.value }))
                        }
                        placeholder="Причина отказа (минимум 10 символов)"
                        className="w-full rounded-lg border border-[#F0C8CA] bg-[#FFFFFF] px-3 py-1.5 text-xs text-[#171522]"
                      />
                      <div className="flex items-center gap-2">
                        <button
                          type="button"
                          disabled={isBusy || note.trim().length < MIN_DECLINE_NOTE_LENGTH}
                          onClick={() =>
                            void handleTriageDecision(
                              item,
                              {
                                action: "decline",
                                decision_note: note.trim()
                              },
                              `Обращение #${item.public_number} отклонено`
                            )
                          }
                          className="rounded-lg bg-[#9F2F2D] px-3 py-1.5 font-medium text-[#FFFFFF] hover:bg-[#7F2321] disabled:opacity-40"
                        >
                          Подтвердить отказ
                        </button>
                        <button
                          type="button"
                          onClick={() => setConfirmDeclineItemId(null)}
                          className="rounded-lg border border-[#E5E1F0] bg-[#FFFFFF] px-3 py-1.5 text-[#5C5773]"
                        >
                          Отмена
                        </button>
                      </div>
                    </div>
                  ) : null}

                  {/* Secondary actions collapsed cleanly inside <details> */}
                  <details open={Boolean(promote)} className="mt-3 border-t border-[#E5E1F0] pt-2.5 text-xs">
                    <summary className="cursor-pointer select-none font-medium text-[#5C5773] hover:text-[#171522]">
                      Ещё действия (комментарий, дубликат, привязка к пакету, ручной план)
                    </summary>
                    <div className="mt-3 space-y-3">
                      <input
                        type="text"
                        value={note}
                        onChange={(e) =>
                          setDecisionNotes((prev) => ({ ...prev, [item.id]: e.target.value }))
                        }
                        placeholder="Комментарий владельца (виден автору обращения)"
                        className="w-full rounded-lg border border-[#E5E1F0] bg-[#FFFFFF] px-3 py-1.5 text-xs text-[#171522]"
                      />

                      <div className="grid gap-2 sm:grid-cols-2">
                        <div className="flex items-center gap-2">
                          <select
                            aria-label="Выбрать пакет для привязки"
                            value={linkPackageTargets[item.id] ?? ""}
                            onChange={(e) =>
                              setLinkPackageTargets((prev) => ({
                                ...prev,
                                [item.id]: e.target.value
                              }))
                            }
                            className="min-w-0 flex-1 rounded-lg border border-[#E5E1F0] bg-[#FFFFFF] px-2.5 py-1.5 text-xs text-[#171522]"
                          >
                            <option value="">Привязать к пакету...</option>
                            {projectPackages.map((pkg) => {
                              const effectivePkgStatus = pkg.latest_run?.status ?? pkg.status;
                              return (
                                <option key={pkg.id} value={pkg.id}>
                                  {pkg.key} — {pkg.title} ({STATUS_LABELS_RU[effectivePkgStatus]})
                                </option>
                              );
                            })}
                          </select>
                          <button
                            type="button"
                            disabled={isBusy || !linkPackageTargets[item.id]}
                            onClick={() =>
                              void handleTriageDecision(
                                item,
                                {
                                  action: "link_to_package",
                                  package_id: linkPackageTargets[item.id],
                                  decision_note: note.trim() || null
                                },
                                `Обращение #${item.public_number} привязано к пакету`
                              )
                            }
                            className="shrink-0 rounded-lg border border-[#E5E1F0] bg-[#FFFFFF] px-2.5 py-1.5 font-medium text-[#171522] hover:border-[#7D30EF] disabled:opacity-40"
                          >
                            Привязать
                          </button>
                        </div>

                        {item.moderation_status !== "duplicate" &&
                        item.moderation_status !== "shipped" &&
                        item.moderation_status !== "declined" ? (
                          <div className="flex items-center gap-2">
                            <select
                              aria-label="Выбрать оригинал для дубликата"
                              value={duplicateTargets[item.id] ?? ""}
                              onChange={(e) =>
                                setDuplicateTargets((prev) => ({
                                  ...prev,
                                  [item.id]: e.target.value
                                }))
                              }
                              className="min-w-0 flex-1 rounded-lg border border-[#E5E1F0] bg-[#FFFFFF] px-2.5 py-1.5 text-xs text-[#171522]"
                            >
                              <option value="">Дубликат обращения...</option>
                              {siblingItems.map((sib) => (
                                <option key={sib.id} value={sib.id}>
                                  #{sib.public_number} — {sib.title}
                                </option>
                              ))}
                            </select>
                            <button
                              type="button"
                              disabled={isBusy || !duplicateTargets[item.id]}
                              onClick={() =>
                                void handleTriageDecision(
                                  item,
                                  {
                                    action: "mark_duplicate",
                                    duplicate_of_item_id: duplicateTargets[item.id],
                                    decision_note: note.trim() || null
                                  },
                                  `Обращение #${item.public_number} объединено как дубликат`
                                )
                              }
                              className="shrink-0 rounded-lg border border-[#E5E1F0] bg-[#FFFFFF] px-2.5 py-1.5 font-medium text-[#171522] hover:border-[#7D30EF] disabled:opacity-40"
                            >
                              Дубликат
                            </button>
                          </div>
                        ) : null}
                      </div>

                      <div>
                        <button
                          type="button"
                          disabled={isBusy}
                          onClick={() =>
                            setPromoteForms((prev) => {
                              if (prev[item.id]) {
                                const copy = { ...prev };
                                delete copy[item.id];
                                return copy;
                              }
                              return { ...prev, [item.id]: buildDefaultPromoteForm(item) };
                            })
                          }
                          className="rounded-lg border border-[#E5E1F0] bg-[#FFFFFF] px-3 py-1.5 font-medium text-[#5C5773] hover:border-[#7D30EF] hover:text-[#171522] disabled:opacity-50"
                        >
                          {promote ? "Скрыть настройку пакета" : "Настроить пакет вручную"}
                        </button>
                      </div>
                    </div>
                  </details>

                  {/* Promote to Package Drawer */}
                  {promote ? (
                    <div className="mt-3 space-y-3 rounded-xl border border-[#D7C6FC] bg-[#FFFFFF] p-3.5 text-xs">
                      <p className="font-semibold text-[#171522]">
                        Создать пакет очереди из обращения #{item.public_number}
                      </p>
                      <div className="grid gap-2.5 sm:grid-cols-2">
                        <label className="block space-y-1">
                          <span className="block text-[#5C5773]">Ключ пакета</span>
                          <input
                            type="text"
                            value={promote.package_key}
                            onChange={(e) =>
                              setPromoteForms((prev) => ({
                                ...prev,
                                [item.id]: { ...promote, package_key: e.target.value }
                              }))
                            }
                            className="font-mono-tabular w-full rounded-lg border border-[#E5E1F0] px-2.5 py-1.5"
                          />
                        </label>
                        <label className="block space-y-1">
                          <span className="block text-[#5C5773]">Внутренний заголовок пакета</span>
                          <input
                            type="text"
                            value={promote.package_title}
                            onChange={(e) =>
                              setPromoteForms((prev) => ({
                                ...prev,
                                [item.id]: { ...promote, package_title: e.target.value }
                              }))
                            }
                            className="w-full rounded-lg border border-[#E5E1F0] px-2.5 py-1.5"
                          />
                        </label>
                        <label className="block space-y-1">
                          <span className="block text-[#5C5773]">Публичное название (витрина)</span>
                          <input
                            type="text"
                            value={promote.public_title}
                            onChange={(e) =>
                              setPromoteForms((prev) => ({
                                ...prev,
                                [item.id]: { ...promote, public_title: e.target.value }
                              }))
                            }
                            className="w-full rounded-lg border border-[#E5E1F0] px-2.5 py-1.5"
                          />
                        </label>
                        <label className="block space-y-1">
                          <span className="block text-[#5C5773]">
                            Короткое описание (витрина, необязательно)
                          </span>
                          <input
                            type="text"
                            value={promote.public_summary}
                            onChange={(e) =>
                              setPromoteForms((prev) => ({
                                ...prev,
                                [item.id]: { ...promote, public_summary: e.target.value }
                              }))
                            }
                            placeholder="Что получат пользователи"
                            className="w-full rounded-lg border border-[#E5E1F0] px-2.5 py-1.5"
                          />
                        </label>
                        <label className="block space-y-1">
                          <span className="block text-[#5C5773]">Начальный статус</span>
                          <select
                            value={promote.initial_status}
                            onChange={(e) =>
                              setPromoteForms((prev) => ({
                                ...prev,
                                [item.id]: {
                                  ...promote,
                                  initial_status: e.target.value as "DRAFT" | "QUEUED"
                                }
                              }))
                            }
                            className="w-full rounded-lg border border-[#E5E1F0] px-2.5 py-1.5"
                          >
                            <option value="DRAFT">DRAFT (черновик)</option>
                            <option value="QUEUED">QUEUED (сразу в очередь)</option>
                          </select>
                        </label>
                        <label className="block space-y-1">
                          <span className="block text-[#5C5773]">Приоритет в очереди</span>
                          <input
                            type="number"
                            value={promote.priority_score}
                            onChange={(e) =>
                              setPromoteForms((prev) => ({
                                ...prev,
                                [item.id]: {
                                  ...promote,
                                  priority_score: Number.isFinite(Number(e.target.value))
                                    ? Math.trunc(Number(e.target.value))
                                    : 0
                                }
                              }))
                            }
                            className="font-mono-tabular w-full rounded-lg border border-[#E5E1F0] px-2.5 py-1.5"
                          />
                        </label>
                      </div>
                      <label className="block space-y-1">
                        <span className="block text-[#5C5773]">
                          План (inline_plan_md, для runner-очереди нужна минимум 1 открытая фаза{" "}
                          <code className="font-mono-tabular">- [ ]</code>)
                        </span>
                        <textarea
                          rows={3}
                          value={promote.inline_plan_md}
                          onChange={(e) =>
                            setPromoteForms((prev) => ({
                              ...prev,
                              [item.id]: { ...promote, inline_plan_md: e.target.value }
                            }))
                          }
                          className="font-mono-tabular w-full rounded-lg border border-[#E5E1F0] px-2.5 py-1.5"
                        />
                      </label>
                      <div className="flex flex-wrap items-center justify-between gap-3">
                        <div className="space-y-1.5">
                          <label className="flex items-center gap-2">
                            <input
                              type="checkbox"
                              checked={promote.publish_public_card}
                              onChange={(e) =>
                                setPromoteForms((prev) => ({
                                  ...prev,
                                  [item.id]: {
                                    ...promote,
                                    publish_public_card: e.target.checked
                                  }
                                }))
                              }
                            />
                            <span>Сразу опубликовать карточку на витрине</span>
                          </label>
                          <label className="flex items-center gap-2 font-medium text-[#171522]">
                            <input
                              type="checkbox"
                              checked={promote.confirm_pii_checked}
                              onChange={(e) =>
                                setPromoteForms((prev) => ({
                                  ...prev,
                                  [item.id]: {
                                    ...promote,
                                    confirm_pii_checked: e.target.checked
                                  }
                                }))
                              }
                            />
                            <span>
                              Подтверждаю, что текст проверен и не содержит ПДн или секретов
                            </span>
                          </label>
                        </div>

                        <button
                          type="button"
                          disabled={
                            isBusy ||
                            !promote.confirm_pii_checked ||
                            !promote.package_key.trim() ||
                            !promote.package_title.trim()
                          }
                          onClick={() =>
                            void handleTriageDecision(
                              item,
                              {
                                action: "promote_to_package",
                                package_key: promote.package_key.trim(),
                                package_title: promote.package_title.trim(),
                                ...(promote.public_title.trim()
                                  ? { public_title: promote.public_title.trim() }
                                  : {}),
                                ...(promote.public_summary.trim()
                                  ? { public_summary: promote.public_summary.trim() }
                                  : {}),
                                inline_plan_md: promote.inline_plan_md,
                                initial_status: promote.initial_status,
                                priority_score: promote.priority_score,
                                publish_public_card: promote.publish_public_card,
                                confirm_pii_checked: true
                              },
                              `Пакет ${promote.package_key} создан из обращения #${item.public_number}`
                            )
                          }
                          className="rounded-lg bg-[#7D30EF] px-4 py-2 font-medium text-[#FFFFFF] hover:bg-[#5B1BC4] disabled:opacity-40"
                        >
                          Создать пакет в очереди
                        </button>
                      </div>
                    </div>
                  ) : null}
                </article>
              );
            })}
          </div>
        )}
      </section>

      {/* 2. Advanced Portal Settings, Public Card Editor & Storage (collapsed by default so Triage stays clean) */}
      <details
        open={Boolean(revealedBridgeSecret || confirmRotateSecret || showCreateProject)}
        className="rounded-2xl border border-[#E5E1F0] bg-[#FFFFFF] p-5"
      >
        <summary className="cursor-pointer select-none text-sm font-semibold text-[#171522]">
          Настройки портала, ключи доступа, карточки витрины и хранилище
        </summary>
        <div className="mt-4 space-y-5 border-t border-[#E5E1F0] pt-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <h2 className="text-sm font-semibold text-[#171522]">
                Управление доступом к порталу проектов
              </h2>
              <p className="mt-0.5 text-xs text-[#5C5773]">
                Режим доступа, командный код и серверные ключи интеграции
              </p>
            </div>
            <button
              type="button"
              data-action="toggle-create-project"
              onClick={() => setShowCreateProject((v) => !v)}
              className="rounded-xl bg-[#7D30EF] px-3.5 py-2 text-xs font-medium text-[#FFFFFF] transition-colors hover:bg-[#5B1BC4]"
            >
              + Проект
            </button>
          </div>

          {showCreateProject ? (
            <form
              onSubmit={(e) => void handleCreateProject(e)}
              className="space-y-3 rounded-xl border border-[#D7C6FC] bg-[#F8F7FC] p-4 text-xs"
            >
              <h3 className="text-sm font-semibold text-[#171522]">Новый проект</h3>
              <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
                <label className="block space-y-1">
                  <span className="block text-[#5C5773]">Slug (латиница, цифры, дефис)</span>
                  <input
                    type="text"
                    required
                    value={newSlug}
                    onChange={(e) => setNewSlug(e.target.value)}
                    placeholder="acme-crm"
                    className="font-mono-tabular w-full rounded-lg border border-[#E5E1F0] bg-[#FFFFFF] px-3 py-2 text-xs text-[#171522]"
                  />
                </label>
                <label className="block space-y-1">
                  <span className="block text-[#5C5773]">Название проекта</span>
                  <input
                    type="text"
                    required
                    value={newName}
                    onChange={(e) => setNewName(e.target.value)}
                    placeholder="Acme CRM"
                    className="w-full rounded-lg border border-[#E5E1F0] bg-[#FFFFFF] px-3 py-2 text-xs text-[#171522]"
                  />
                </label>
                <label className="block space-y-1">
                  <span className="block text-[#5C5773]">Режим очереди</span>
                  <select
                    value={newQueueMode}
                    onChange={(e) => setNewQueueMode(e.target.value as ProjectQueueMode)}
                    className="w-full rounded-lg border border-[#E5E1F0] bg-[#FFFFFF] px-3 py-2 text-xs text-[#171522]"
                  >
                    <option value="runner">Авто-раннер</option>
                    <option value="manual">Ручной режим</option>
                  </select>
                </label>
                <label className="block space-y-1">
                  <span className="block text-[#5C5773]">Доступ к порталу</span>
                  <select
                    value={newAccessMode}
                    onChange={(e) => setNewAccessMode(e.target.value as PortalAccessMode)}
                    className="w-full rounded-lg border border-[#E5E1F0] bg-[#FFFFFF] px-3 py-2 text-xs text-[#171522]"
                  >
                    <option value="disabled">Отключён</option>
                    <option value="public">Публичный</option>
                    <option value="team_bridge">Командный</option>
                  </select>
                </label>
              </div>
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="flex flex-wrap items-center gap-4">
                  <input
                    type="text"
                    value={newTagline}
                    onChange={(e) => setNewTagline(e.target.value)}
                    placeholder="Подзаголовок портала (необязательно)"
                    className="w-72 rounded-lg border border-[#E5E1F0] bg-[#FFFFFF] px-3 py-2 text-xs text-[#171522]"
                  />
                  <label className="inline-flex items-center gap-2 text-[#171522]">
                    <input
                      type="checkbox"
                      checked={newAutoPublish}
                      onChange={(e) => setNewAutoPublish(e.target.checked)}
                    />
                    <span>Автопубликация карточек очереди</span>
                  </label>
                </div>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => setShowCreateProject(false)}
                    className="rounded-lg border border-[#E5E1F0] bg-[#FFFFFF] px-3 py-1.5 text-xs text-[#5C5773]"
                  >
                    Отмена
                  </button>
                  <button
                    type="submit"
                    disabled={creatingProject || !newSlug.trim() || !newName.trim()}
                    className="rounded-lg bg-[#7D30EF] px-4 py-1.5 text-xs font-medium text-[#FFFFFF] hover:bg-[#5B1BC4] disabled:opacity-50"
                  >
                    {creatingProject ? "Создание..." : "Создать проект"}
                  </button>
                </div>
              </div>
            </form>
          ) : null}

          {selectedProject ? (
            <div className="space-y-4 rounded-xl border border-[#E5E1F0] bg-[#F8F7FC] p-4 text-xs">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-semibold text-[#171522]">
                    Настройки портала «{selectedProject.name}»
                  </span>
                  <span className="font-mono-tabular rounded bg-[#FFFFFF] px-2 py-0.5 text-[11px] text-[#5C5773]">
                    /p/{selectedProject.slug}
                  </span>
                </div>
              </div>

              <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
                <label className="block space-y-1">
                  <span className="block text-[#5C5773]">Режим очереди</span>
                  <select
                    value={queueModeDraft}
                    onChange={(e) => setQueueModeDraft(e.target.value as ProjectQueueMode)}
                    className="w-full rounded-lg border border-[#E5E1F0] bg-[#FFFFFF] px-2.5 py-2 text-xs text-[#171522]"
                  >
                    <option value="runner">Авто-раннер</option>
                    <option value="manual">Ручной режим</option>
                  </select>
                </label>

                <label className="block space-y-1">
                  <span className="block text-[#5C5773]">Режим доступа</span>
                  <select
                    value={accessModeDraft}
                    onChange={(e) => setAccessModeDraft(e.target.value as PortalAccessMode)}
                    className="w-full rounded-lg border border-[#E5E1F0] bg-[#FFFFFF] px-2.5 py-2 text-xs text-[#171522]"
                  >
                    <option value="disabled">Отключён</option>
                    <option value="public">Публичный</option>
                    <option value="team_bridge">Командный</option>
                  </select>
                </label>

                <label className="block space-y-1">
                  <span className="block text-[#5C5773]">Подзаголовок портала</span>
                  <input
                    type="text"
                    value={taglineDraft}
                    onChange={(e) => setTaglineDraft(e.target.value)}
                    placeholder="Идеи, баги и живая очередь"
                    className="w-full rounded-lg border border-[#E5E1F0] bg-[#FFFFFF] px-2.5 py-2 text-xs text-[#171522]"
                  />
                </label>

                <label className="block space-y-1">
                  <span className="block text-[#5C5773]">
                    Командный код ({projectConfig?.has_team_code ? "установлен" : "не задан"})
                  </span>
                  <input
                    type="password"
                    value={teamCodeDraft}
                    onChange={(e) => setTeamCodeDraft(e.target.value)}
                    placeholder="Новый код (необязательно)"
                    className="w-full rounded-lg border border-[#E5E1F0] bg-[#FFFFFF] px-2.5 py-2 text-xs text-[#171522]"
                  />
                </label>
              </div>

              <div className="flex flex-wrap items-center justify-between gap-3 border-t border-[#E5E1F0] pt-3">
                <label className="inline-flex items-center gap-2 text-[#171522]">
                  <input
                    type="checkbox"
                    checked={autoPublishDraft}
                    onChange={(e) => setAutoPublishDraft(e.target.checked)}
                  />
                  <span>Автопубликация карточек очереди</span>
                </label>

                <div className="flex flex-wrap items-center gap-2">
                  {projectConfig?.has_team_code ? (
                    confirmResetTeamCode ? (
                      <div
                        data-confirm-reset-team-code="true"
                        className="flex flex-wrap items-center gap-1.5 rounded-lg border border-[#F0C8CA] bg-[#FDEBEC] px-2.5 py-1 text-xs"
                      >
                        <span className="font-medium text-[#9F2F2D]">Сбросить код?</span>
                        <button
                          type="button"
                          disabled={savingSettings}
                          onClick={() => void handleSavePortalSettings({ team_code: null })}
                          className="rounded bg-[#9F2F2D] px-2.5 py-1 font-medium text-[#FFFFFF] hover:bg-[#7F2321] disabled:opacity-50"
                        >
                          Подтвердить сброс
                        </button>
                        <button
                          type="button"
                          onClick={() => setConfirmResetTeamCode(false)}
                          className="rounded border border-[#E5E1F0] bg-[#FFFFFF] px-2 py-1 text-[#5C5773]"
                        >
                          Отмена
                        </button>
                      </div>
                    ) : (
                      <button
                        type="button"
                        disabled={savingSettings}
                        onClick={() => setConfirmResetTeamCode(true)}
                        className="rounded-lg border border-[#F0C8CA] bg-[#FFFFFF] px-3 py-1.5 text-xs font-medium text-[#9F2F2D] hover:bg-[#FDEBEC] disabled:opacity-50"
                      >
                        Сбросить командный код
                      </button>
                    )
                  ) : null}

                  {projectConfig?.has_bridge_secret && confirmRotateSecret ? (
                    <div
                      data-confirm-rotate-secret="true"
                      className="flex flex-wrap items-center gap-1.5 rounded-lg border border-[#EDE0B5] bg-[#FBF3DB] px-2.5 py-1 text-xs"
                    >
                      <span className="font-medium text-[#8A5A00]">
                        Старый ключ перестанет работать сразу.
                      </span>
                      <button
                        type="button"
                        disabled={rotatingSecret}
                        onClick={() => void handleSavePortalSettings({ rotate_bridge_secret: true })}
                        className="rounded bg-[#8A5A00] px-2.5 py-1 font-medium text-[#FFFFFF] hover:bg-[#6E4700] disabled:opacity-50"
                      >
                        {rotatingSecret ? "Выпуск..." : "Подтвердить ротацию"}
                      </button>
                      <button
                        type="button"
                        onClick={() => setConfirmRotateSecret(false)}
                        className="rounded border border-[#E5E1F0] bg-[#FFFFFF] px-2 py-1 text-[#5C5773]"
                      >
                        Отмена
                      </button>
                    </div>
                  ) : (
                    <button
                      type="button"
                      data-action="rotate-bridge-secret"
                      disabled={rotatingSecret}
                      onClick={() => {
                        if (projectConfig?.has_bridge_secret) {
                          setConfirmRotateSecret(true);
                        } else {
                          void handleSavePortalSettings({ rotate_bridge_secret: true });
                        }
                      }}
                      className="rounded-lg border border-[#D7C6FC] bg-[#FFFFFF] px-3 py-1.5 text-xs font-medium text-[#5B1BC4] hover:border-[#7D30EF] disabled:opacity-50"
                    >
                      {rotatingSecret
                        ? "Выпуск..."
                        : projectConfig?.has_bridge_secret
                          ? "Ротировать ключ моста"
                          : "Выпустить ключ моста"}
                    </button>
                  )}

                  <button
                    type="button"
                    disabled={savingSettings}
                    onClick={() => void handleSavePortalSettings()}
                    className="rounded-lg bg-[#7D30EF] px-4 py-1.5 text-xs font-medium text-[#FFFFFF] hover:bg-[#5B1BC4] disabled:opacity-50"
                  >
                    {savingSettings ? "Сохранение..." : "Сохранить настройки"}
                  </button>
                </div>
              </div>

              <div
                data-portal-menu-guide="true"
                className="rounded-xl border border-[#E5E1F0] bg-[#F8F7FC] px-3.5 py-2.5 text-xs text-[#5C5773]"
              >
                Канон встраивания пункта меню «Идеи и баги» и команды{" "}
                <code className="font-mono-tabular">/feedback</code> (параметры{" "}
                <code className="font-mono-tabular">from</code>,{" "}
                <code className="font-mono-tabular">v</code> и выпуск одноразового{" "}
                <code className="font-mono-tabular">sq_ticket</code>): см. справочник{" "}
                <code className="font-mono-tabular font-medium text-[#171522]">
                  docs/portal-menu.md
                </code>{" "}
                в репозитории ShipQueue.
              </div>
            </div>
          ) : null}

      {/* 3. Public Roadmap Card Editor */}
      {selectedProject ? (
        <section
          aria-label="Редактор публичных карточек очереди"
          className="rounded-2xl border border-[#E5E1F0] bg-[#FFFFFF] p-5"
        >
          <div className="border-b border-[#E5E1F0] pb-3">
            <h2 className="text-sm font-semibold text-[#171522]">
              Публичные карточки очереди ({selectedProject.name})
            </h2>
            <p className="mt-0.5 text-xs text-[#5C5773]">
              Технические пакеты <code className="font-mono-tabular">auto-incident-*</code> всегда
              скрыты. Черновик не виден пользователям, пока вы не нажмёте «Опубликовать на витрину».
            </p>
          </div>

          {publicCardPackages.length === 0 ? (
            <p className="py-6 text-center text-xs text-[#5C5773]">
              В проекте пока нет пакетов для витрины.
            </p>
          ) : (
            <div className="mt-4 space-y-3">
              {publicCardPackages.map((pkg) => {
                const draft = cardDrafts[pkg.id] ?? {
                  title: pkg.draft_public_title ?? pkg.published_public_title ?? pkg.title,
                  summary: pkg.draft_public_summary ?? pkg.published_public_summary ?? ""
                };
                const effectivePkgStatus = pkg.latest_run?.status ?? pkg.status;
                const isPublished = Boolean(pkg.published_public_title);
                const bucket = derivePortalBucket(effectivePkgStatus, {
                  shippedAt: pkg.shipped_at ?? null
                });
                const isBusy = busyCardPkgId === pkg.id;

                return (
                  <div
                    key={pkg.id}
                    data-public-card-pkg={pkg.key}
                    className="rounded-xl border border-[#E5E1F0] bg-[#F8F7FC] p-4 text-xs"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-mono-tabular font-medium text-[#171522]">
                          {pkg.key}
                        </span>
                        <span
                          className={`rounded border px-2 py-0.5 text-[11px] font-medium ${getStatusBadgeClasses(
                            effectivePkgStatus
                          )}`}
                        >
                          {STATUS_LABELS_RU[effectivePkgStatus]}
                        </span>
                        <span className="rounded bg-[#FFFFFF] px-2 py-0.5 text-[11px] text-[#5C5773]">
                          Колонка: {getBucketLabelRu(bucket)}
                        </span>
                        <span
                          className={`rounded px-2 py-0.5 text-[11px] font-medium ${
                            isPublished
                              ? "bg-[#EDF3EC] text-[#2E5A32]"
                              : "bg-[#F2F0F9] text-[#5C5773]"
                          }`}
                        >
                          {isPublished ? "Опубликовано" : "Черновик (скрыто)"}
                        </span>
                      </div>
                    </div>

                    <div className="mt-3 grid gap-2.5 sm:grid-cols-2">
                      <input
                        type="text"
                        value={draft.title}
                        onChange={(e) =>
                          setCardDrafts((prev) => ({
                            ...prev,
                            [pkg.id]: { ...draft, title: e.target.value }
                          }))
                        }
                        placeholder="Публичный заголовок для пользователей"
                        className="rounded-lg border border-[#E5E1F0] bg-[#FFFFFF] px-3 py-1.5 text-xs text-[#171522]"
                      />
                      <input
                        type="text"
                        value={draft.summary}
                        onChange={(e) =>
                          setCardDrafts((prev) => ({
                            ...prev,
                            [pkg.id]: { ...draft, summary: e.target.value }
                          }))
                        }
                        placeholder="Короткое описание результата (необязательно)"
                        className="rounded-lg border border-[#E5E1F0] bg-[#FFFFFF] px-3 py-1.5 text-xs text-[#171522]"
                      />
                    </div>

                    <div className="mt-3 flex flex-wrap items-center gap-2">
                      <button
                        type="button"
                        disabled={isBusy}
                        onClick={() => void handlePublicCardAction(pkg, "save_draft")}
                        className="rounded-lg border border-[#E5E1F0] bg-[#FFFFFF] px-3 py-1.5 font-medium text-[#171522] hover:border-[#7D30EF] disabled:opacity-50"
                      >
                        Сохранить черновик
                      </button>
                      <button
                        type="button"
                        disabled={isBusy || !draft.title.trim()}
                        onClick={() => void handlePublicCardAction(pkg, "publish")}
                        className="rounded-lg bg-[#7D30EF] px-3 py-1.5 font-medium text-[#FFFFFF] hover:bg-[#5B1BC4] disabled:opacity-50"
                      >
                        Опубликовать на витрину
                      </button>
                      {isPublished ? (
                        <button
                          type="button"
                          disabled={isBusy}
                          onClick={() => void handlePublicCardAction(pkg, "unpublish")}
                          className="rounded-lg border border-[#F0C8CA] bg-[#FFFFFF] px-3 py-1.5 font-medium text-[#9F2F2D] hover:bg-[#FDEBEC] disabled:opacity-50"
                        >
                          Снять с витрины
                        </button>
                      ) : null}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </section>
      ) : null}

      {/* 4. Notification Health & 1 GB Storage Budget */}
      <section
        aria-label="Здоровье уведомлений и дисковый бюджет вложений"
        className="rounded-2xl border border-[#E5E1F0] bg-[#FFFFFF] p-5"
      >
        <div className="grid gap-5 lg:grid-cols-2">
          {/* Storage budget */}
          <div className="rounded-xl border border-[#E5E1F0] bg-[#F8F7FC] p-4">
            <h2 className="text-sm font-semibold text-[#171522]">
              Дисковый бюджет вложений (лимит 1 ГБ)
            </h2>
            {storageStats ? (
              <div className="mt-3 space-y-2.5 text-xs">
                <div className="flex items-center justify-between">
                  <span className="text-[#5C5773]">Всего по всем проектам</span>
                  <span className="font-mono-tabular font-semibold text-[#171522]">
                    {formatQuotaBytes(storageStats.global_bytes)} /{" "}
                    {formatQuotaBytes(storageStats.global_limit_bytes)} ({globalPct}%)
                  </span>
                </div>
                <div className="h-2 overflow-hidden rounded-full bg-[#E5E1F0]">
                  <div
                    className={`h-full rounded-full ${
                      globalPct >= 85 ? "bg-[#9F2F2D]" : "bg-[#7D30EF]"
                    }`}
                    style={{ width: `${globalPct}%` }}
                  />
                </div>
                <div className="grid grid-cols-2 gap-2 pt-1">
                  <div className="rounded-lg border border-[#E5E1F0] bg-[#FFFFFF] p-2.5">
                    <span className="block text-[11px] text-[#87829E]">Выбранный проект</span>
                    <span className="font-mono-tabular font-medium text-[#171522]">
                      {formatQuotaBytes(storageStats.project_bytes ?? 0)} /{" "}
                      {formatQuotaBytes(storageStats.project_limit_bytes)}
                    </span>
                  </div>
                  <div className="rounded-lg border border-[#E5E1F0] bg-[#FFFFFF] p-2.5">
                    <span className="block text-[11px] text-[#87829E]">
                      Публичные на разборе
                    </span>
                    <span className="font-mono-tabular font-medium text-[#171522]">
                      {formatQuotaBytes(storageStats.public_pending_bytes)} /{" "}
                      {formatQuotaBytes(storageStats.public_pending_limit_bytes)}
                    </span>
                  </div>
                </div>
              </div>
            ) : (
              <p className="mt-2 text-xs text-[#87829E]">Загрузка статистики хранилища...</p>
            )}
          </div>

          {/* Notification delivery health */}
          <div className="rounded-xl border border-[#E5E1F0] bg-[#F8F7FC] p-4">
            <h2 className="text-sm font-semibold text-[#171522]">
              Здоровье уведомлений Telegram
            </h2>
            {projectConfig?.notification_counts ? (
              <div className="mt-3 grid grid-cols-4 gap-2 text-center text-xs">
                {(["pending", "sending", "sent", "failed"] as const).map((st) => (
                  <div
                    key={st}
                    className="rounded-lg border border-[#E5E1F0] bg-[#FFFFFF] px-2 py-2"
                  >
                    <span className="block text-[11px] text-[#87829E]">{st}</span>
                    <span className="font-mono-tabular text-sm font-semibold text-[#171522]">
                      {projectConfig.notification_counts[st] ?? 0}
                    </span>
                  </div>
                ))}
              </div>
            ) : null}

            {notifications.length === 0 ? (
              <p className="mt-3 text-xs text-[#87829E]">Записей в очереди уведомлений пока нет.</p>
            ) : (
              <div className="mt-3 max-h-56 space-y-2 overflow-y-auto pr-1 text-xs">
                {notifications.slice(0, 12).map((notif) => (
                  <div
                    key={notif.id}
                    data-notification-id={notif.id}
                    className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[#E5E1F0] bg-[#FFFFFF] px-3 py-2"
                  >
                    <div className="min-w-0">
                      <div className="flex items-center gap-2">
                        <span className="font-mono-tabular font-medium text-[#171522]">
                          {notif.event_kind}
                        </span>
                        <span
                          className={`rounded px-1.5 py-0.5 text-[10.5px] font-medium ${
                            notif.status === "sent"
                              ? "bg-[#EDF3EC] text-[#2E5A32]"
                              : notif.status === "failed"
                                ? "bg-[#FDEBEC] text-[#9F2F2D]"
                                : "bg-[#FBF3DB] text-[#8A5A00]"
                          }`}
                        >
                          {notif.status}
                        </span>
                        <span className="font-mono-tabular text-[11px] text-[#87829E]">
                          попыток: {notif.attempts}
                        </span>
                      </div>
                      {notif.last_error ? (
                        <p className="mt-0.5 truncate text-[11px] text-[#9F2F2D]">
                          {notif.last_error}
                        </p>
                      ) : null}
                    </div>

                    {notif.status === "failed" ? (
                      <button
                        type="button"
                        disabled={busyNotifId === notif.id}
                        onClick={() => void handleRetryNotification(notif.id)}
                        className="shrink-0 rounded-lg border border-[#D7C6FC] bg-[#F5F0FF] px-2.5 py-1 text-xs font-medium text-[#5B1BC4] hover:bg-[#7D30EF] hover:text-[#FFFFFF] disabled:opacity-50"
                      >
                        {busyNotifId === notif.id ? "..." : "Повторить"}
                      </button>
                    ) : null}
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      </section>
        </div>
      </details>

      {/* Lightbox for attachment preview */}
      {lightboxUrl ? (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Просмотр скриншота"
          onClick={() => setLightboxUrl(null)}
          className="fixed inset-0 z-50 flex items-center justify-center bg-[#171522]/75 p-4"
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="max-h-[90vh] max-w-4xl overflow-auto rounded-2xl border border-[#E5E1F0] bg-[#FFFFFF] p-4"
          >
            <div className="mb-3 flex items-center justify-between gap-4">
              <span className="text-sm font-medium text-[#171522]">Скриншот обращения</span>
              <button
                type="button"
                onClick={() => setLightboxUrl(null)}
                className="rounded-lg border border-[#E5E1F0] px-3 py-1.5 text-xs font-medium text-[#171522] hover:border-[#7D30EF]"
              >
                Закрыть
              </button>
            </div>
            <img
              src={lightboxUrl}
              alt="Увеличенный скриншот обращения"
              className="max-h-[75vh] w-auto rounded-xl border border-[#E5E1F0]"
            />
          </div>
        </div>
      ) : null}
    </div>
  );
}
