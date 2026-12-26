"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  PortalItemKind,
  PortalItemSeverity,
  PortalModerationStatus,
  PublicPortalAttachmentDto,
  PublicPortalItemDto,
  PublicPortalProjectDto,
  PublicRoadmapCardDto
} from "@shipqueue/contracts";
import {
  fetchLiveJson,
  notifyLiveSyncMutation,
  PORTAL_LIVE_REFRESH_INTERVAL_MS,
  useLiveAutoRefresh
} from "../../../lib/live-refresh";
import { PortalSubmitModal } from "./portal-submit-modal";
import { ThemeToggle } from "../../../components/theme-toggle";

export type PortalViewTab = "roadmap" | "ideas" | "mine";

export interface PortalRoadmapPayload {
  project: PublicPortalProjectDto;
  buckets: {
    now: PublicRoadmapCardDto[];
    next: PublicRoadmapCardDto[];
    done: PublicRoadmapCardDto[];
    paused: PublicRoadmapCardDto[];
  };
  total_cards: number;
}

export interface PortalInitialQuery {
  type?: PortalItemKind | null;
  from?: string | null;
  v?: string | null;
}

export interface PortalClientProps {
  initialRoadmap: PortalRoadmapPayload;
  initialIdeas: PublicPortalItemDto[];
  initialMyItems: PublicPortalItemDto[];
  initialQuery?: PortalInitialQuery;
  initialTab?: PortalViewTab;
  viewerRoleLabel?: string | null;
}

function firstParam(value: string | string[] | undefined): string | null {
  if (typeof value === "string") return value;
  if (Array.isArray(value) && typeof value[0] === "string") return value[0];
  return null;
}

export function buildPortalBridgeRedirectUrl(
  slug: string,
  searchParams: Record<string, string | string[] | undefined>
): string {
  const next = new URLSearchParams();
  const ticket = firstParam(searchParams.sq_ticket)?.trim();
  if (ticket) next.set("sq_ticket", ticket);
  const type = firstParam(searchParams.type)?.trim();
  if (type === "bug" || type === "idea") next.set("type", type);
  const from = firstParam(searchParams.from)?.trim();
  if (from) next.set("from", from);
  const v = firstParam(searchParams.v)?.trim();
  if (v) next.set("v", v);
  const qs = next.toString();
  return `/api/portal/${encodeURIComponent(slug)}/bridge${qs ? `?${qs}` : ""}`;
}

export function shouldShowRoadmapTab(
  project: Pick<PublicPortalProjectDto, "queue_mode">,
  totalCards: number
): boolean {
  if (project.queue_mode === "manual" && totalCards === 0) {
    return false;
  }
  return true;
}

export function formatPortalDate(iso: string | null | undefined): string {
  if (!iso) return "";
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return "";
  try {
    return new Intl.DateTimeFormat("ru-RU", {
      day: "numeric",
      month: "short",
      year: "numeric"
    }).format(new Date(ts));
  } catch {
    return iso.slice(0, 10);
  }
}

const MODERATION_LABELS_RU: Record<PortalModerationStatus, string> = {
  pending_triage: "На разборе",
  approved_public: "Открыта к голосованию",
  owner_only_accepted: "Принято в работу",
  linked_to_queue: "В очереди разработки",
  shipped: "Сделано",
  duplicate: "Объединено с дубликатом",
  declined: "Отклонено"
};

const SEVERITY_LABELS_RU: Record<PortalItemSeverity, string> = {
  blocker: "Блокер",
  normal: "Обычный",
  minor: "Мелочь"
};

function getModerationBadgeClasses(status: PortalModerationStatus): string {
  switch (status) {
    case "shipped":
      return "border-[#CFE1CD] bg-[#EDF3EC] text-[#2E5A32]";
    case "linked_to_queue":
    case "owner_only_accepted":
      return "border-[#D7C6FC] bg-[#F5F0FF] text-[#5B1BC4]";
    case "approved_public":
      return "border-[#E5E1F0] bg-[#F8F7FC] text-[#171522]";
    case "declined":
      return "border-[#F0C8CA] bg-[#FDEBEC] text-[#9F2F2D]";
    case "duplicate":
      return "border-[#E5E1F0] bg-[#F2F0F9] text-[#5C5773]";
    case "pending_triage":
    default:
      return "border-[#EDE0B5] bg-[#FBF3DB] text-[#8A5A00]";
  }
}

function getSeverityBadgeClasses(severity: PortalItemSeverity): string {
  switch (severity) {
    case "blocker":
      return "border-[#F0C8CA] bg-[#FDEBEC] text-[#9F2F2D]";
    case "normal":
      return "border-[#EDE0B5] bg-[#FBF3DB] text-[#8A5A00]";
    case "minor":
    default:
      return "border-[#E5E1F0] bg-[#F8F7FC] text-[#5C5773]";
  }
}

export function PortalClient({
  initialRoadmap,
  initialIdeas,
  initialMyItems,
  initialQuery,
  initialTab,
  viewerRoleLabel = null
}: PortalClientProps) {
  const [roadmap, setRoadmap] = useState<PortalRoadmapPayload>(initialRoadmap);
  const [ideas, setIdeas] = useState<PublicPortalItemDto[]>(initialIdeas);
  const [myItems, setMyItems] = useState<PublicPortalItemDto[]>(initialMyItems);
  const [ideaSort, setIdeaSort] = useState<"votes" | "newest">("votes");
  const [loadingIdeas, setLoadingIdeas] = useState(false);
  const [busyVoteId, setBusyVoteId] = useState<string | null>(null);
  const [loggingOut, setLoggingOut] = useState(false);
  const [bannerInfo, setBannerInfo] = useState<string | null>(null);
  const [bannerError, setBannerError] = useState<string | null>(null);
  const [modalOpen, setModalOpen] = useState<boolean>(
    Boolean(initialQuery?.type === "bug" || initialQuery?.type === "idea")
  );
  const [modalInitialType, setModalInitialType] = useState<PortalItemKind | null>(
    initialQuery?.type ?? null
  );
  const [lightboxAttachment, setLightboxAttachment] = useState<PublicPortalAttachmentDto | null>(
    null
  );
  const [telegramLink, setTelegramLink] = useState<{
    command: string;
    expires_at: string;
    already_linked: boolean;
  } | null>(null);
  const [loadingTelegramLink, setLoadingTelegramLink] = useState(false);
  const [copiedCommand, setCopiedCommand] = useState(false);

  useEffect(() => {
    if (!lightboxAttachment || typeof window === "undefined") return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setLightboxAttachment(null);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [lightboxAttachment]);

  const project = roadmap.project;
  const showRoadmap = shouldShowRoadmapTab(project, roadmap.total_cards);

  const resolvedDefaultTab: PortalViewTab = useMemo(() => {
    if (initialTab) {
      if (initialTab === "roadmap" && !showRoadmap) return "ideas";
      return initialTab;
    }
    return showRoadmap ? "roadmap" : "ideas";
  }, [initialTab, showRoadmap]);

  const [activeTab, setActiveTab] = useState<PortalViewTab>(resolvedDefaultTab);

  const ideaSortRef = useRef<"votes" | "newest">(ideaSort);
  ideaSortRef.current = ideaSort;

  const ideasReqSeqRef = useRef<number>(0);
  const myItemsReqSeqRef = useRef<number>(0);
  const roadmapReqSeqRef = useRef<number>(0);

  const refreshIdeas = useCallback(
    async (
      sort: "votes" | "newest",
      options?: { silent?: boolean; signal?: AbortSignal }
    ): Promise<boolean> => {
      const reqSeq = ++ideasReqSeqRef.current;
      if (!options?.silent) {
        setLoadingIdeas(true);
      }
      try {
        const result = await fetchLiveJson<{ items: PublicPortalItemDto[] }>(
          `/api/portal/${encodeURIComponent(project.slug)}/items?tab=ideas&sort=${sort}`,
          { signal: options?.signal }
        );
        if (!result.ok) {
          if (result.kind === "unauthorized") {
            setBannerError("Сессия портала истекла. Обновите страницу для повторного входа.");
          }
          return Boolean(options?.signal?.aborted);
        }
        if (reqSeq === ideasReqSeqRef.current) {
          setIdeas(result.data.items ?? []);
        }
        return true;
      } finally {
        if (!options?.silent) {
          setLoadingIdeas(false);
        }
      }
    },
    [project.slug]
  );

  const refreshMyItems = useCallback(
    async (options?: { signal?: AbortSignal }): Promise<boolean> => {
      const reqSeq = ++myItemsReqSeqRef.current;
      const result = await fetchLiveJson<{ items: PublicPortalItemDto[] }>(
        `/api/portal/${encodeURIComponent(project.slug)}/items?tab=mine`,
        { signal: options?.signal }
      );
      if (!result.ok) {
        if (result.kind === "unauthorized") {
          setBannerError("Сессия портала истекла. Обновите страницу для повторного входа.");
        }
        return Boolean(options?.signal?.aborted);
      }
      if (reqSeq === myItemsReqSeqRef.current) {
        setMyItems(result.data.items ?? []);
      }
      return true;
    },
    [project.slug]
  );

  const refreshRoadmap = useCallback(
    async (options?: { signal?: AbortSignal }): Promise<boolean> => {
      const reqSeq = ++roadmapReqSeqRef.current;
      const result = await fetchLiveJson<PortalRoadmapPayload>(
        `/api/portal/${encodeURIComponent(project.slug)}/roadmap`,
        { signal: options?.signal }
      );
      if (!result.ok) {
        if (result.kind === "unauthorized") {
          setBannerError("Сессия портала истекла. Обновите страницу для повторного входа.");
        }
        return Boolean(options?.signal?.aborted);
      }
      if (reqSeq === roadmapReqSeqRef.current) {
        setRoadmap(result.data);
      }
      return true;
    },
    [project.slug]
  );

  const { liveState, triggerRefresh } = useLiveAutoRefresh({
    intervalMs: PORTAL_LIVE_REFRESH_INTERVAL_MS,
    runImmediatelyOnMount: true,
    runRefresh: async ({ signal }) => {
      const [roadmapOk, ideasOk] = await Promise.all([
        refreshRoadmap({ signal }),
        refreshIdeas(ideaSortRef.current, { silent: true, signal }),
        refreshMyItems({ signal })
      ]);
      return roadmapOk || ideasOk;
    }
  });

  async function handleSortChange(nextSort: "votes" | "newest") {
    setIdeaSort(nextSort);
    await refreshIdeas(nextSort);
  }

  async function handleVote(item: PublicPortalItemDto) {
    if (busyVoteId) return;
    setBusyVoteId(item.id);
    setBannerError(null);
    try {
      const res = await fetch(
        `/api/portal/${encodeURIComponent(project.slug)}/items/${encodeURIComponent(item.id)}/vote`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-requested-with": "ShipQueuePortal"
          },
          body: JSON.stringify({ action: "toggle" })
        }
      );
      if (!res.ok) {
        if (res.status === 401) {
          setBannerError("Сессия портала истекла. Обновите страницу для повторного входа.");
          return;
        }
        const body = (await res.json().catch(() => ({}))) as { error?: string };
        setBannerError(body.error ?? "Не удалось обновить голос.");
        return;
      }
      const data = (await res.json()) as {
        item_id: string;
        votes_count: number;
        viewer_has_voted: boolean;
      };
      setIdeas((prev) =>
        prev.map((entry) =>
          entry.id === data.item_id
            ? {
                ...entry,
                votes_count: data.votes_count,
                viewer_has_voted: data.viewer_has_voted
              }
            : entry
        )
      );
      setMyItems((prev) =>
        prev.map((entry) =>
          entry.id === data.item_id
            ? {
                ...entry,
                votes_count: data.votes_count,
                viewer_has_voted: data.viewer_has_voted
              }
            : entry
        )
      );
      notifyLiveSyncMutation();
    } catch {
      setBannerError("Ошибка сети при голосовании.");
    } finally {
      setBusyVoteId(null);
    }
  }

  async function handleGenerateTelegramLink() {
    if (loadingTelegramLink) return;
    setLoadingTelegramLink(true);
    setBannerError(null);
    setCopiedCommand(false);
    try {
      const res = await fetch(
        `/api/portal/${encodeURIComponent(project.slug)}/subscriptions/link-token`,
        {
          method: "POST",
          headers: { "x-requested-with": "ShipQueuePortal" }
        }
      );
      if (!res.ok) {
        if (res.status === 401) {
          setBannerError("Сессия портала истекла. Обновите страницу для повторного входа.");
          return;
        }
        const body = (await res.json().catch(() => ({}))) as { error?: string };
        setBannerError(body.error ?? "Не удалось выпустить токен подписки Telegram.");
        return;
      }
      const data = (await res.json()) as {
        command: string;
        expires_at: string;
        already_linked: boolean;
      };
      setTelegramLink(data);
    } catch {
      setBannerError("Ошибка сети при выпуске ссылки Telegram.");
    } finally {
      setLoadingTelegramLink(false);
    }
  }

  async function handleCopyTelegramCommand() {
    if (!telegramLink?.command || typeof navigator === "undefined" || !navigator.clipboard) return;
    try {
      await navigator.clipboard.writeText(telegramLink.command);
      setCopiedCommand(true);
    } catch {
      setCopiedCommand(false);
    }
  }

  async function handleLogout() {
    if (loggingOut) return;
    setLoggingOut(true);
    try {
      await fetch(`/api/portal/${encodeURIComponent(project.slug)}/logout`, {
        method: "POST",
        headers: { "x-requested-with": "ShipQueuePortal" }
      });
      if (typeof window !== "undefined") {
        window.location.reload();
      }
    } finally {
      setLoggingOut(false);
    }
  }

  function openSubmitModal(preferredType: PortalItemKind | null = null) {
    setModalInitialType(preferredType);
    setModalOpen(true);
  }

  function handleSubmitted(item: PublicPortalItemDto, attachmentsDroppedQuota: boolean) {
    setMyItems((prev) => [item, ...prev.filter((i) => i.id !== item.id)]);
    setActiveTab("mine");
    setBannerError(null);
    setBannerInfo(
      attachmentsDroppedQuota
        ? `Обращение #${item.public_number} сохранено. Скриншоты не добавлены из-за заполненного лимита хранилища.`
        : `Обращение #${item.public_number} отправлено. Вы можете отслеживать его статус в разделе «Мои обращения».`
    );
    void Promise.all([refreshMyItems(), refreshIdeas(ideaSort, { silent: true }), refreshRoadmap()]);
    notifyLiveSyncMutation();
  }

  const effectiveTab: PortalViewTab =
    activeTab === "roadmap" && !showRoadmap ? "ideas" : activeTab;

  return (
    <div className="min-h-screen bg-[#F8F7FC] text-[#171522]">
      {/* Editorial Header */}
      <header className="border-b border-[#E5E1F0] bg-[#FFFFFF]">
        <div className="mx-auto flex max-w-5xl flex-wrap items-center justify-between gap-4 px-4 py-5 sm:px-6">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h1 className="text-xl font-semibold tracking-[-0.02em] text-[#171522]">
                {project.name}
              </h1>
              {viewerRoleLabel ? (
                <span className="rounded-lg border border-[#D7C6FC] bg-[#F5F0FF] px-2 py-0.5 text-[11px] font-medium text-[#5B1BC4]">
                  {viewerRoleLabel}
                </span>
              ) : null}
            </div>
            {project.portal_tagline ? (
              <p className="mt-1 text-sm text-[#5C5773]">{project.portal_tagline}</p>
            ) : null}
          </div>

          <div className="flex flex-wrap items-center gap-2.5">
            <ThemeToggle />

            <button
              type="button"
              onClick={() => openSubmitModal("idea")}
              className="min-h-[44px] rounded-xl bg-[#7D30EF] px-4 py-2.5 text-sm font-medium text-[#FFFFFF] transition-colors hover:bg-[#5B1BC4]"
            >
              + Предложить идею
            </button>

            <button
              type="button"
              onClick={() => openSubmitModal("bug")}
              className="min-h-[44px] rounded-xl border border-[#D7C6FC] bg-[#F5F0FF] px-4 py-2.5 text-sm font-medium text-[#5B1BC4] transition-colors hover:border-[#7D30EF]"
            >
              Сообщить о баге
            </button>

            {project.portal_access_mode === "team_bridge" ? (
              <button
                type="button"
                disabled={loggingOut}
                onClick={() => void handleLogout()}
                className="min-h-[44px] rounded-xl border border-[#E5E1F0] bg-[#FFFFFF] px-4 py-2.5 text-sm font-medium text-[#5C5773] transition-colors hover:border-[#7D30EF] hover:text-[#171522] disabled:opacity-50"
              >
                {loggingOut ? "Выход..." : "Выход"}
              </button>
            ) : null}
          </div>
        </div>

        {/* Navigation Tabs */}
        <div className="mx-auto max-w-5xl px-4 sm:px-6">
          <div className="flex flex-wrap items-center justify-between gap-2 pb-3">
            <nav aria-label="Разделы портала" className="flex flex-wrap gap-2">
              {showRoadmap ? (
                <button
                  type="button"
                  data-portal-tab="roadmap"
                  onClick={() => {
                    setActiveTab("roadmap");
                    void refreshRoadmap();
                  }}
                  className={`min-h-[44px] rounded-xl border px-4 py-2 text-sm font-medium transition-colors ${
                    effectiveTab === "roadmap"
                      ? "border-[#7D30EF] bg-[#F5F0FF] text-[#5B1BC4]"
                      : "border-[#E5E1F0] bg-[#FFFFFF] text-[#5C5773] hover:border-[#CFC9E2] hover:text-[#171522]"
                  }`}
                >
                  Живая очередь
                  <span className="font-mono-tabular ml-2 text-xs text-[#87829E]">
                    {roadmap.total_cards}
                  </span>
                </button>
              ) : null}

              <button
                type="button"
                data-portal-tab="ideas"
                onClick={() => {
                  setActiveTab("ideas");
                  void refreshIdeas(ideaSort, { silent: true });
                }}
                className={`min-h-[44px] rounded-xl border px-4 py-2 text-sm font-medium transition-colors ${
                  effectiveTab === "ideas"
                    ? "border-[#7D30EF] bg-[#F5F0FF] text-[#5B1BC4]"
                    : "border-[#E5E1F0] bg-[#FFFFFF] text-[#5C5773] hover:border-[#CFC9E2] hover:text-[#171522]"
                }`}
              >
                Идеи
                <span className="font-mono-tabular ml-2 text-xs text-[#87829E]">
                  {ideas.length}
                </span>
              </button>

              <button
                type="button"
                data-portal-tab="mine"
                onClick={() => {
                  setActiveTab("mine");
                  void refreshMyItems();
                }}
                className={`min-h-[44px] rounded-xl border px-4 py-2 text-sm font-medium transition-colors ${
                  effectiveTab === "mine"
                    ? "border-[#7D30EF] bg-[#F5F0FF] text-[#5B1BC4]"
                    : "border-[#E5E1F0] bg-[#FFFFFF] text-[#5C5773] hover:border-[#CFC9E2] hover:text-[#171522]"
                }`}
              >
                Мои обращения
                <span className="font-mono-tabular ml-2 text-xs text-[#87829E]">
                  {myItems.length}
                </span>
              </button>
            </nav>

            <button
              type="button"
              data-portal-live-sync="true"
              data-portal-live-sync-state={liveState.status}
              onClick={() => void triggerRefresh("manual")}
              title={
                liveState.status === "reconnecting"
                  ? "Восстановление связи с сервером — нажмите, чтобы обновить сейчас"
                  : "Автообновление активно — нажмите, чтобы обновить сейчас"
              }
              className={`inline-flex min-h-[44px] items-center gap-2 rounded-xl border px-3.5 py-2 text-xs font-medium transition-colors ${
                liveState.status === "reconnecting"
                  ? "border-[#EDE0B5] bg-[#FBF3DB] text-[#8A5A00] hover:border-[#7D30EF]"
                  : "border-[#E5E1F0] bg-[#F8F7FC] text-[#5C5773] hover:border-[#7D30EF] hover:text-[#171522]"
              }`}
            >
              <span
                className={`inline-block h-2 w-2 rounded-full ${
                  liveState.status === "reconnecting"
                    ? "bg-[#8A5A00]"
                    : "sq-live-dot bg-[#16A34A]"
                }`}
              />
              <span>
                {liveState.status === "reconnecting" ? "Переподключение..." : "Автообновление"}
              </span>
            </button>
          </div>
        </div>
      </header>

      <main className="mx-auto max-w-5xl space-y-6 px-4 py-6 sm:px-6 sm:py-8">
        {bannerInfo ? (
          <div
            role="status"
            className="rounded-xl border border-[#D7C6FC] bg-[#F5F0FF] px-4 py-3 text-sm text-[#5B1BC4]"
          >
            {bannerInfo}
          </div>
        ) : null}

        {bannerError ? (
          <div
            role="alert"
            className="rounded-xl border border-[#F0C8CA] bg-[#FDEBEC] px-4 py-3 text-sm text-[#9F2F2D]"
          >
            {bannerError}
          </div>
        ) : null}

        {/* TAB 1: LIVE ROADMAP */}
        {effectiveTab === "roadmap" ? (
          <section aria-label="Живая очередь разработки" className="space-y-6">
            {roadmap.total_cards === 0 ? (
              <div className="rounded-2xl border border-[#E5E1F0] bg-[#FFFFFF] px-6 py-12 text-center">
                <h2 className="text-base font-semibold text-[#171522]">
                  Опубликованных карточек в очереди пока нет
                </h2>
                <p className="mx-auto mt-2 max-w-md text-sm text-[#5C5773]">
                  Когда команда возьмёт задачи в работу и опубликует их на витрине, они появятся
                  здесь с актуальным статусом.
                </p>
                <button
                  type="button"
                  onClick={() => openSubmitModal("idea")}
                  className="mt-5 min-h-[44px] rounded-xl bg-[#7D30EF] px-5 py-2.5 text-sm font-medium text-[#FFFFFF] transition-colors hover:bg-[#5B1BC4]"
                >
                  Предложить первую идею
                </button>
              </div>
            ) : (
              <>
                <div className="grid gap-5 lg:grid-cols-3">
                  {/* Column: Now */}
                  <div
                    data-roadmap-column="now"
                    className="rounded-2xl border border-[#D7C6FC] bg-[#FFFFFF] p-4"
                  >
                    <div className="flex items-center justify-between border-b border-[#E5E1F0] pb-3">
                      <h2 className="text-sm font-semibold text-[#5B1BC4]">Сейчас в работе</h2>
                      <span className="font-mono-tabular rounded-lg bg-[#F5F0FF] px-2 py-0.5 text-xs font-medium text-[#5B1BC4]">
                        {roadmap.buckets.now.length}
                      </span>
                    </div>
                    <div className="mt-3 space-y-3">
                      {roadmap.buckets.now.length === 0 ? (
                        <p className="py-4 text-xs text-[#87829E]">Сейчас активных задач нет.</p>
                      ) : (
                        roadmap.buckets.now.map((card) => (
                          <article
                            key={card.id}
                            className="rounded-xl border border-[#E5E1F0] bg-[#F8F7FC] p-3.5"
                          >
                            <h3 className="text-sm font-semibold text-[#171522]">{card.title}</h3>
                            {card.summary ? (
                              <p className="mt-1.5 whitespace-pre-wrap text-xs leading-relaxed text-[#5C5773]">
                                {card.summary}
                              </p>
                            ) : null}
                            {card.linked_items_count > 0 ? (
                              <p className="mt-2 text-[11px] text-[#87829E]">
                                Связано обращений: {card.linked_items_count}
                              </p>
                            ) : null}
                          </article>
                        ))
                      )}
                    </div>
                  </div>

                  {/* Column: Next */}
                  <div
                    data-roadmap-column="next"
                    className="rounded-2xl border border-[#E5E1F0] bg-[#FFFFFF] p-4"
                  >
                    <div className="flex items-center justify-between border-b border-[#E5E1F0] pb-3">
                      <h2 className="text-sm font-semibold text-[#171522]">В очереди</h2>
                      <span className="font-mono-tabular rounded-lg bg-[#F2F0F9] px-2 py-0.5 text-xs font-medium text-[#5C5773]">
                        {roadmap.buckets.next.length}
                      </span>
                    </div>
                    <div className="mt-3 space-y-3">
                      {roadmap.buckets.next.length === 0 ? (
                        <p className="py-4 text-xs text-[#87829E]">Очередь пуста.</p>
                      ) : (
                        roadmap.buckets.next.map((card) => (
                          <article
                            key={card.id}
                            className="rounded-xl border border-[#E5E1F0] bg-[#F8F7FC] p-3.5"
                          >
                            <div className="flex flex-wrap items-center gap-2">
                              {card.queue_position != null ? (
                                <span className="font-mono-tabular rounded-md border border-[#E5E1F0] bg-[#FFFFFF] px-1.5 py-0.5 text-[11px] font-semibold text-[#5B1BC4]">
                                  #{card.queue_position}
                                </span>
                              ) : null}
                              {card.waiting_on_dependency ? (
                                <span className="rounded-md border border-[#E5E1F0] bg-[#F2F0F9] px-2 py-0.5 text-[11px] font-medium text-[#5C5773]">
                                  ждёт связанную задачу
                                </span>
                              ) : null}
                            </div>
                            <h3 className="mt-2 text-sm font-semibold text-[#171522]">
                              {card.title}
                            </h3>
                            {card.summary ? (
                              <p className="mt-1.5 whitespace-pre-wrap text-xs leading-relaxed text-[#5C5773]">
                                {card.summary}
                              </p>
                            ) : null}
                          </article>
                        ))
                      )}
                    </div>
                  </div>

                  {/* Column: Done */}
                  <div
                    data-roadmap-column="done"
                    className="rounded-2xl border border-[#E5E1F0] bg-[#FFFFFF] p-4"
                  >
                    <div className="flex items-center justify-between border-b border-[#E5E1F0] pb-3">
                      <h2 className="text-sm font-semibold text-[#2E5A32]">Сделано</h2>
                      <span className="font-mono-tabular rounded-lg bg-[#EDF3EC] px-2 py-0.5 text-xs font-medium text-[#2E5A32]">
                        {roadmap.buckets.done.length}
                      </span>
                    </div>
                    <div className="mt-3 space-y-3">
                      {roadmap.buckets.done.length === 0 ? (
                        <p className="py-4 text-xs text-[#87829E]">
                          Выполненные задачи появятся здесь после выката.
                        </p>
                      ) : (
                        roadmap.buckets.done.map((card) => (
                          <article
                            key={card.id}
                            className="rounded-xl border border-[#CFE1CD] bg-[#EDF3EC]/40 p-3.5"
                          >
                            <div className="flex flex-wrap items-center justify-between gap-2">
                              <h3 className="text-sm font-semibold text-[#171522]">{card.title}</h3>
                              {card.shipped_at ? (
                                <span className="font-mono-tabular text-[11px] text-[#2E5A32]">
                                  {formatPortalDate(card.shipped_at)}
                                </span>
                              ) : null}
                            </div>
                            {card.summary ? (
                              <p className="mt-1.5 whitespace-pre-wrap text-xs leading-relaxed text-[#5C5773]">
                                {card.summary}
                              </p>
                            ) : null}
                          </article>
                        ))
                      )}
                    </div>
                  </div>
                </div>

                {/* Collapsible Paused block */}
                {roadmap.buckets.paused.length > 0 ? (
                  <details
                    data-roadmap-paused="true"
                    className="rounded-2xl border border-[#E5E1F0] bg-[#FFFFFF]"
                  >
                    <summary className="flex min-h-[44px] cursor-pointer list-none items-center justify-between gap-3 px-5 py-3.5 text-sm font-medium text-[#5C5773]">
                      <span>Приостановлено ({roadmap.buckets.paused.length})</span>
                      <span className="text-xs text-[#87829E]">Показать / скрыть</span>
                    </summary>
                    <div className="grid gap-3 border-t border-[#E5E1F0] p-4 sm:grid-cols-2">
                      {roadmap.buckets.paused.map((card) => (
                        <article
                          key={card.id}
                          className="rounded-xl border border-[#E5E1F0] bg-[#F8F7FC] p-3.5"
                        >
                          <h3 className="text-sm font-medium text-[#171522]">{card.title}</h3>
                          {card.summary ? (
                            <p className="mt-1 whitespace-pre-wrap text-xs text-[#5C5773]">
                              {card.summary}
                            </p>
                          ) : null}
                        </article>
                      ))}
                    </div>
                  </details>
                ) : null}
              </>
            )}
          </section>
        ) : null}

        {/* TAB 2: IDEAS */}
        {effectiveTab === "ideas" ? (
          <section aria-label="Идеи пользователей" className="space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  disabled={loadingIdeas}
                  onClick={() => void handleSortChange("votes")}
                  className={`min-h-[44px] rounded-xl border px-3.5 py-2 text-xs font-medium transition-colors ${
                    ideaSort === "votes"
                      ? "border-[#7D30EF] bg-[#F5F0FF] text-[#5B1BC4]"
                      : "border-[#E5E1F0] bg-[#FFFFFF] text-[#5C5773] hover:border-[#CFC9E2]"
                  }`}
                >
                  По поддержке
                </button>
                <button
                  type="button"
                  disabled={loadingIdeas}
                  onClick={() => void handleSortChange("newest")}
                  className={`min-h-[44px] rounded-xl border px-3.5 py-2 text-xs font-medium transition-colors ${
                    ideaSort === "newest"
                      ? "border-[#7D30EF] bg-[#F5F0FF] text-[#5B1BC4]"
                      : "border-[#E5E1F0] bg-[#FFFFFF] text-[#5C5773] hover:border-[#CFC9E2]"
                  }`}
                >
                  Новые
                </button>
              </div>

              <button
                type="button"
                onClick={() => openSubmitModal("idea")}
                className="min-h-[44px] rounded-xl border border-[#D7C6FC] bg-[#F5F0FF] px-4 py-2 text-xs font-medium text-[#5B1BC4] transition-colors hover:bg-[#7D30EF] hover:text-[#FFFFFF]"
              >
                Предложить идею
              </button>
            </div>

            {ideas.length === 0 ? (
              <div className="rounded-2xl border border-[#E5E1F0] bg-[#FFFFFF] px-6 py-12 text-center">
                <h2 className="text-base font-semibold text-[#171522]">
                  Опубликованных идей пока нет
                </h2>
                <p className="mx-auto mt-2 max-w-md text-sm text-[#5C5773]">
                  Поделитесь предложением по улучшению продукта — после одобрения за него смогут
                  проголосовать другие пользователи.
                </p>
                <button
                  type="button"
                  onClick={() => openSubmitModal("idea")}
                  className="mt-5 min-h-[44px] rounded-xl bg-[#7D30EF] px-5 py-2.5 text-sm font-medium text-[#FFFFFF] transition-colors hover:bg-[#5B1BC4]"
                >
                  Предложить первую идею
                </button>
              </div>
            ) : (
              <div className="space-y-3">
                {ideas.map((item) => {
                  const canVote =
                    item.moderation_status === "approved_public" ||
                    item.moderation_status === "linked_to_queue";
                  return (
                    <article
                      key={item.id}
                      data-portal-idea-id={item.id}
                      className="flex flex-col justify-between gap-4 rounded-2xl border border-[#E5E1F0] bg-[#FFFFFF] p-4 sm:flex-row sm:items-start sm:p-5"
                    >
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="font-mono-tabular text-xs font-medium text-[#87829E]">
                            #{item.public_number}
                          </span>
                          <span
                            className={`inline-flex rounded-md border px-2 py-0.5 text-[11px] font-medium ${getModerationBadgeClasses(
                              item.moderation_status
                            )}`}
                          >
                            {MODERATION_LABELS_RU[item.moderation_status]}
                          </span>
                          {item.linked_package_id ? (
                            <span className="inline-flex rounded-md border border-[#D7C6FC] bg-[#F5F0FF] px-2 py-0.5 text-[11px] font-medium text-[#5B1BC4]">
                              Привязано к очереди
                            </span>
                          ) : null}
                          <span className="font-mono-tabular text-[11px] text-[#87829E]">
                            {formatPortalDate(item.created_at)}
                          </span>
                        </div>

                        <h3 className="mt-2 text-base font-semibold text-[#171522]">
                          {item.title}
                        </h3>
                        <p className="mt-1.5 whitespace-pre-wrap text-sm leading-relaxed text-[#5C5773]">
                          {item.body}
                        </p>

                        {item.decision_note ? (
                          <div className="mt-3 rounded-xl border border-[#E5E1F0] bg-[#F8F7FC] px-3.5 py-2.5 text-xs">
                            <span className="font-semibold text-[#171522]">Ответ владельца: </span>
                            <span className="whitespace-pre-wrap text-[#5C5773]">
                              {item.decision_note}
                            </span>
                          </div>
                        ) : null}
                      </div>

                      <div className="shrink-0">
                        <button
                          type="button"
                          disabled={!canVote || busyVoteId === item.id}
                          onClick={() => void handleVote(item)}
                          className={`flex min-h-[44px] min-w-[128px] items-center justify-center gap-2 rounded-xl border px-4 py-2 text-sm font-medium transition-colors disabled:opacity-50 ${
                            item.viewer_has_voted
                              ? "border-[#7D30EF] bg-[#7D30EF] text-[#FFFFFF]"
                              : "border-[#E5E1F0] bg-[#F8F7FC] text-[#171522] hover:border-[#7D30EF]"
                          }`}
                        >
                          <span>{item.viewer_has_voted ? "Поддержано" : "Поддержать"}</span>
                          <span className="font-mono-tabular font-semibold">
                            {item.votes_count}
                          </span>
                        </button>
                      </div>
                    </article>
                  );
                })}
              </div>
            )}
          </section>
        ) : null}

        {/* TAB 3: MY SUBMISSIONS */}
        {effectiveTab === "mine" ? (
          <section aria-label="Мои обращения" className="space-y-5">
            {/* Telegram subscription card */}
            <div className="rounded-2xl border border-[#D7C6FC] bg-[#FFFFFF] p-4 sm:p-5">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div>
                  <h2 className="text-sm font-semibold text-[#171522]">
                    Уведомления в Telegram о статусе «Сделано»
                  </h2>
                  <p className="mt-0.5 text-xs text-[#5C5773]">
                    Привяжите Telegram одноразовой командой (действует 30 минут), чтобы получать
                    уведомления о выкате ваших идей и багов.
                  </p>
                </div>
                <button
                  type="button"
                  disabled={loadingTelegramLink}
                  onClick={() => void handleGenerateTelegramLink()}
                  className="min-h-[44px] rounded-xl border border-[#7D30EF] bg-[#F5F0FF] px-4 py-2 text-xs font-medium text-[#5B1BC4] transition-colors hover:bg-[#7D30EF] hover:text-[#FFFFFF] disabled:opacity-50"
                >
                  {loadingTelegramLink ? "Выпуск токена..." : "Привязать Telegram (30 мин)"}
                </button>
              </div>

              {telegramLink ? (
                <div className="mt-4 rounded-xl border border-[#E5E1F0] bg-[#F8F7FC] p-3.5 text-xs">
                  <p className="text-[#5C5773]">
                    {telegramLink.already_linked
                      ? "Telegram уже привязан. Чтобы перепривязать другой чат, отправьте боту команду:"
                      : "Отправьте эту одноразовую команду боту ShipQueue в личные сообщения (действует 30 минут):"}
                  </p>
                  <div className="mt-2 flex flex-wrap items-center gap-2">
                    <code className="font-mono-tabular break-all rounded-lg border border-[#E5E1F0] bg-[#FFFFFF] px-3 py-2 text-xs text-[#171522]">
                      {telegramLink.command}
                    </code>
                    <button
                      type="button"
                      onClick={() => void handleCopyTelegramCommand()}
                      className="min-h-[44px] rounded-xl border border-[#E5E1F0] bg-[#FFFFFF] px-3.5 py-2 text-xs font-medium text-[#171522] hover:border-[#7D30EF]"
                    >
                      {copiedCommand ? "Скопировано" : "Скопировать команду"}
                    </button>
                  </div>
                </div>
              ) : null}
            </div>

            {myItems.length === 0 ? (
              <div className="rounded-2xl border border-[#E5E1F0] bg-[#FFFFFF] px-6 py-12 text-center">
                <h2 className="text-base font-semibold text-[#171522]">
                  Вы пока не отправляли обращений
                </h2>
                <p className="mx-auto mt-2 max-w-md text-sm text-[#5C5773]">
                  Здесь появятся все ваши отправленные баги и идеи, ответы команды и прикреплённые
                  скриншоты.
                </p>
                <button
                  type="button"
                  onClick={() => openSubmitModal("bug")}
                  className="mt-5 min-h-[44px] rounded-xl bg-[#7D30EF] px-5 py-2.5 text-sm font-medium text-[#FFFFFF] transition-colors hover:bg-[#5B1BC4]"
                >
                  Создать обращение
                </button>
              </div>
            ) : (
              <div className="space-y-3">
                {myItems.map((item) => (
                  <article
                    key={item.id}
                    data-my-item-id={item.id}
                    className="rounded-2xl border border-[#E5E1F0] bg-[#FFFFFF] p-4 sm:p-5"
                  >
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-mono-tabular text-xs font-medium text-[#87829E]">
                        #{item.public_number}
                      </span>
                      <span className="rounded-md border border-[#E5E1F0] bg-[#F8F7FC] px-2 py-0.5 text-[11px] font-medium text-[#171522]">
                        {item.kind === "bug" ? "Баг" : "Идея"}
                      </span>
                      {item.severity ? (
                        <span
                          className={`rounded-md border px-2 py-0.5 text-[11px] font-medium ${getSeverityBadgeClasses(
                            item.severity
                          )}`}
                        >
                          {SEVERITY_LABELS_RU[item.severity]}
                        </span>
                      ) : null}
                      <span
                        className={`rounded-md border px-2 py-0.5 text-[11px] font-medium ${getModerationBadgeClasses(
                          item.moderation_status
                        )}`}
                      >
                        {MODERATION_LABELS_RU[item.moderation_status]}
                      </span>
                      {item.source_screen ? (
                        <span className="font-mono-tabular text-[11px] text-[#87829E]">
                          {item.source_screen}
                        </span>
                      ) : null}
                      {item.source_version ? (
                        <span className="font-mono-tabular text-[11px] text-[#87829E]">
                          {item.source_version}
                        </span>
                      ) : null}
                    </div>

                    <h3 className="mt-2 text-base font-semibold text-[#171522]">{item.title}</h3>
                    <p className="mt-1.5 whitespace-pre-wrap text-sm leading-relaxed text-[#5C5773]">
                      {item.body}
                    </p>

                    {item.decision_note ? (
                      <div className="mt-3 rounded-xl border border-[#E5E1F0] bg-[#F8F7FC] px-3.5 py-2.5 text-xs">
                        <span className="font-semibold text-[#171522]">Комментарий команды: </span>
                        <span className="whitespace-pre-wrap text-[#5C5773]">
                          {item.decision_note}
                        </span>
                      </div>
                    ) : null}

                    {item.attachments.length > 0 ? (
                      <div className="mt-3 flex flex-wrap gap-2.5">
                        {item.attachments.map((att) => (
                          <button
                            key={att.id}
                            type="button"
                            onClick={() => setLightboxAttachment(att)}
                            className="overflow-hidden rounded-xl border border-[#E5E1F0] bg-[#F8F7FC] p-1 transition-colors hover:border-[#7D30EF]"
                          >
                            <img
                              src={`/api/portal/${encodeURIComponent(project.slug)}/attachments/${encodeURIComponent(att.id)}`}
                              alt="Прикреплённый скриншот"
                              className="h-20 w-28 rounded-lg object-cover"
                            />
                          </button>
                        ))}
                      </div>
                    ) : null}
                  </article>
                ))}
              </div>
            )}
          </section>
        ) : null}
      </main>

      {/* Submit Modal */}
      <PortalSubmitModal
        slug={project.slug}
        isOpen={modalOpen}
        initialType={modalInitialType}
        initialFrom={initialQuery?.from ?? null}
        initialVersion={initialQuery?.v ?? null}
        onClose={() => setModalOpen(false)}
        onSubmitted={handleSubmitted}
      />

      {/* Lightbox for viewer's own screenshots */}
      {lightboxAttachment ? (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Просмотр скриншота"
          onClick={() => setLightboxAttachment(null)}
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
                onClick={() => setLightboxAttachment(null)}
                className="min-h-[44px] rounded-xl border border-[#E5E1F0] px-4 py-2 text-xs font-medium text-[#171522] hover:border-[#7D30EF]"
              >
                Закрыть
              </button>
            </div>
            <img
              src={`/api/portal/${encodeURIComponent(project.slug)}/attachments/${encodeURIComponent(lightboxAttachment.id)}`}
              alt="Увеличенный скриншот обращения"
              className="max-h-[75vh] w-auto rounded-xl border border-[#E5E1F0]"
            />
          </div>
        </div>
      ) : null}
    </div>
  );
}
