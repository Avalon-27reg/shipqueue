"use client";

import { useEffect, useMemo, useState } from "react";
import {
  isPackageCoveredByFullAutoShip,
  type PackageRunStatus,
  type ProjectAutoShipPolicy
} from "@shipqueue/contracts";
import type {
  AdminActiveRunSummaryDto,
  AdminPackageItemDto,
  AdminProjectOverviewDto
} from "../../lib/admin-service";
import type { KanbanColumnId } from "../../lib/package-move-service";
import {
  getStatusBadgeClasses,
  KANBAN_COLUMNS,
  STATUS_LABELS_RU
} from "./admin-format";

export const TOP_KANBAN_LIMIT = 10;
export const RECENT_SHIPPED_KANBAN_LIMIT = 5;

const LIVE_WORKING_STATUSES = new Set<PackageRunStatus>([
  "AUDITING",
  "EXECUTING",
  "VERIFYING",
  "PREMERGE",
  "READY_FOR_STAGING",
  "STAGING",
  "SHIPPING",
  "REVISION_QUEUED"
]);

const LIVE_STAGE_VERBS_RU: Partial<Record<PackageRunStatus, string>> = {
  AUDITING: "Аудирует план и зависимости",
  EXECUTING: "Пишет код и модульные тесты",
  REVISION_QUEUED: "Готовит правки по замечаниям",
  VERIFYING: "Гоняет сборку, линтер и тесты",
  PREMERGE: "Проводит премерж-проверку 4 пунктов",
  READY_FOR_STAGING: "Ожидает окно тестового стенда",
  STAGING: "Выкатывает и проверяет на стенде",
  SHIPPING: "Выкатывает релиз в прод"
};

export interface FlattenedBoardCard {
  pkg: AdminPackageItemDto;
  project: AdminProjectOverviewDto;
  effectiveStatus: PackageRunStatus;
  isLiveWorking: boolean;
  autoShipCovered: boolean;
}

export function resolvePlanOutcomeText(pkg: AdminPackageItemDto): string {
  const explicit = pkg.outcome_summary?.trim();
  if (explicit) return explicit;
  const verdictSummary = pkg.latest_run?.premerge_verdict_json?.human_summary?.trim();
  if (verdictSummary) return verdictSummary;
  return `Готовый и проверенный результат по задаче «${pkg.title}»`;
}

export function formatLiveElapsed(updatedAtIso: string, nowMs: number): string {
  const started = Date.parse(updatedAtIso);
  if (Number.isNaN(started)) return "в работе";
  const diffSec = Math.max(1, Math.floor((nowMs - started) / 1000));
  if (diffSec < 60) return `${diffSec} с`;
  const min = Math.floor(diffSec / 60);
  const sec = diffSec % 60;
  if (min < 60) return `${min} м ${String(sec).padStart(2, "0")} с`;
  const hrs = Math.floor(min / 60);
  const remMin = min % 60;
  return `${hrs} ч ${remMin} м`;
}

function resolveShippedTimestampMs(pkg: AdminPackageItemDto): number {
  const candidates = [
    pkg.shipped_at,
    pkg.latest_run?.updated_at,
    pkg.updated_at,
    pkg.created_at
  ];
  for (const raw of candidates) {
    if (!raw) continue;
    const parsed = Date.parse(raw);
    if (!Number.isNaN(parsed)) return parsed;
  }
  return 0;
}

export function partitionPlansForBoard(
  projects: readonly AdminProjectOverviewDto[],
  projectFilterId: string
): {
  top10: FlattenedBoardCard[];
  backlog: FlattenedBoardCard[];
  recentShipped: FlattenedBoardCard[];
  allShipped: FlattenedBoardCard[];
  totalShippedCount: number;
} {
  const sourceProjects =
    projectFilterId === "all"
      ? projects
      : projects.filter((p) => p.id === projectFilterId);

  const allCards: FlattenedBoardCard[] = [];
  for (const project of sourceProjects) {
    const policy: ProjectAutoShipPolicy = project.auto_ship_policy ?? {
      mode: "manual",
      package_patterns: [],
      auto_approve_expand_migrations: false
    };
    for (const pkg of project.packages) {
      const effectiveStatus = pkg.latest_run?.status ?? pkg.status;
      const isLiveWorking = LIVE_WORKING_STATUSES.has(effectiveStatus);
      const autoShipCovered = isPackageCoveredByFullAutoShip(
        pkg.key,
        policy,
        pkg.destructive_gate
      ).covered;
      allCards.push({
        pkg,
        project,
        effectiveStatus,
        isLiveWorking,
        autoShipCovered
      });
    }
  }

  const activeNonShipped = allCards
    .filter((c) => c.effectiveStatus !== "SHIPPED" && c.effectiveStatus !== "CANCELLED")
    .sort((a, b) => {
      if (b.pkg.priority_score !== a.pkg.priority_score) {
        return b.pkg.priority_score - a.pkg.priority_score;
      }
      if (a.isLiveWorking !== b.isLiveWorking) {
        return a.isLiveWorking ? -1 : 1;
      }
      const createdDiff = Date.parse(a.pkg.created_at) - Date.parse(b.pkg.created_at);
      if (!Number.isNaN(createdDiff) && createdDiff !== 0) return createdDiff;
      return a.pkg.key.localeCompare(b.pkg.key);
    });

  const allShipped = allCards
    .filter((c) => c.effectiveStatus === "SHIPPED")
    .sort((a, b) => {
      const timeDiff = resolveShippedTimestampMs(b.pkg) - resolveShippedTimestampMs(a.pkg);
      if (timeDiff !== 0) return timeDiff;
      return a.pkg.key.localeCompare(b.pkg.key);
    });

  const cancelled = allCards.filter((c) => c.effectiveStatus === "CANCELLED");

  const top10 = activeNonShipped.slice(0, TOP_KANBAN_LIMIT);
  const recentShipped = allShipped.slice(0, RECENT_SHIPPED_KANBAN_LIMIT);
  const backlog = [
    ...activeNonShipped.slice(TOP_KANBAN_LIMIT),
    ...allShipped.slice(RECENT_SHIPPED_KANBAN_LIMIT),
    ...cancelled
  ];

  return {
    top10,
    backlog,
    recentShipped,
    allShipped,
    totalShippedCount: allShipped.length
  };
}

export function LiveConveyorBanner({
  activeRuns,
  nowMs,
  onSelectRunPackage
}: {
  activeRuns: readonly AdminActiveRunSummaryDto[];
  nowMs: number;
  onSelectRunPackage: (projectId: string, packageId: string) => void;
}) {
  if (activeRuns.length === 0) return null;

  return (
    <section
      data-live-work-banner="true"
      aria-label="Живая работа конвейера"
      className="relative overflow-hidden rounded-2xl border border-[#D7C6FC] bg-[#FFFFFF] shadow-[0_4px_20px_rgba(125,48,239,0.06)]"
    >
      {/* Animated Top-Top Conveyor Light Track */}
      <div className="relative h-[3px] w-full overflow-hidden bg-[#EBE1FF]">
        <div className="sq-conveyor-beam h-full w-1/3 rounded-full bg-gradient-to-r from-transparent via-[#7D30EF] to-transparent" />
      </div>

      <div className="px-4 py-3.5 sm:px-5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2.5">
            <span className="inline-flex h-6 items-end gap-[2.5px] rounded-md bg-[#F5F0FF] px-2 py-1.5">
              <span className="sq-eq-bar h-3 w-[2.5px] rounded-full bg-[#7D30EF]" />
              <span className="sq-eq-bar sq-eq-bar-2 h-3 w-[2.5px] rounded-full bg-[#7D30EF]" />
              <span className="sq-eq-bar sq-eq-bar-3 h-3 w-[2.5px] rounded-full bg-[#7D30EF]" />
            </span>
            <div>
              <p className="text-xs font-semibold text-[#171522]">
                Конвейер в работе · активных потоков: {activeRuns.length}
              </p>
              <p className="text-[11px] text-[#5C5773]">
                Автоматическое обновление стадий и телеметрии в реальном времени без перезагрузки
              </p>
            </div>
          </div>

          <span className="rounded-full border border-[#D7C6FC] bg-[#F5F0FF] px-2.5 py-0.5 text-[11px] font-medium text-[#5B1BC4]">
            Автономный режим
          </span>
        </div>

        <div className="mt-3 grid gap-2.5 sm:grid-cols-2">
          {activeRuns.map((run) => {
            const verb = LIVE_STAGE_VERBS_RU[run.status] ?? STATUS_LABELS_RU[run.status];
            return (
              <button
                key={run.run_id}
                type="button"
                onClick={() => onSelectRunPackage(run.project_id, run.package_id)}
                className="flex items-center justify-between gap-3 rounded-xl border border-[#E5E1F0] bg-[#F8F7FC] px-3.5 py-2.5 text-left transition-colors hover:border-[#7D30EF] hover:bg-[#F5F0FF]/55"
              >
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-2">
                    <span className="sq-live-dot inline-block h-2 w-2 shrink-0 rounded-full bg-[#7D30EF]" />
                    <span className="truncate text-xs font-semibold text-[#171522]">
                      {run.package_title}
                    </span>
                  </div>
                  <p className="mt-0.5 truncate text-[11px] text-[#5C5773]">
                    <span className="font-medium text-[#5B1BC4]">{run.project_name}</span>
                    {" · "}
                    <span>{verb}</span>
                    {run.active_model ? (
                      <>
                        {" · "}
                        <span className="font-mono-tabular text-[#5C5773]">{run.active_model}</span>
                      </>
                    ) : null}
                  </p>
                </div>

                <span className="font-mono-tabular shrink-0 rounded-md border border-[#E5E1F0] bg-[#FFFFFF] px-2 py-1 text-[11px] font-medium text-[#171522]">
                  {formatLiveElapsed(run.updated_at, nowMs)}
                </span>
              </button>
            );
          })}
        </div>
      </div>
    </section>
  );
}

interface Top10KanbanViewProps {
  cards: readonly FlattenedBoardCard[];
  recentShippedCards?: readonly FlattenedBoardCard[];
  totalShippedCount?: number;
  backlogCount: number;
  showProjectBadge: boolean;
  selectedPackageId: string | null;
  busyMovePackageId: string | null;
  nowMs: number;
  onSelectCard: (projectId: string, packageId: string) => void;
  onReorderPosition: (
    packageId: string,
    position: "max" | "top10" | "up" | "down" | "bottom"
  ) => Promise<void>;
  onReorderList: (draggedPackageId: string, orderedIds: string[]) => Promise<void>;
  onMoveColumn: (packageId: string, targetColumn: KanbanColumnId) => Promise<void>;
  onOpenBacklogTab: () => void;
  onOpenShippedArchive?: () => void;
  onDragActiveChange?: (isDragging: boolean) => void;
}

export function Top10KanbanView({
  cards,
  recentShippedCards,
  totalShippedCount,
  backlogCount,
  showProjectBadge,
  selectedPackageId,
  busyMovePackageId,
  nowMs,
  onSelectCard,
  onReorderPosition,
  onReorderList,
  onMoveColumn,
  onOpenBacklogTab,
  onOpenShippedArchive,
  onDragActiveChange
}: Top10KanbanViewProps) {
  const [draggedId, setDraggedId] = useState<string | null>(null);
  const [dragOverColId, setDragOverColId] = useState<string | null>(null);
  const [dragOverCardId, setDragOverCardId] = useState<string | null>(null);

  useEffect(() => {
    onDragActiveChange?.(draggedId !== null);
  }, [draggedId, onDragActiveChange]);

  const rankByPkgId = useMemo(() => {
    const map = new Map<string, number>();
    cards.forEach((c, i) => map.set(c.pkg.id, i + 1));
    return map;
  }, [cards]);

  function findColumnForStatus(status: PackageRunStatus): string {
    const found = KANBAN_COLUMNS.find((c) => c.statuses.includes(status));
    return found?.id ?? "queue";
  }

  async function handleDropOnCard(targetPkgId: string, targetColId: KanbanColumnId) {
    const sourceId = draggedId;
    setDraggedId(null);
    setDragOverColId(null);
    setDragOverCardId(null);
    if (!sourceId || sourceId === targetPkgId) return;

    const sourceCard = cards.find((c) => c.pkg.id === sourceId);
    if (!sourceCard) return;
    const sourceColId = findColumnForStatus(sourceCard.effectiveStatus);

    const currentOrder = cards.map((c) => c.pkg.id);
    const fromIdx = currentOrder.indexOf(sourceId);
    const toIdx = currentOrder.indexOf(targetPkgId);
    if (fromIdx !== -1 && toIdx !== -1) {
      const nextOrder = [...currentOrder];
      nextOrder.splice(fromIdx, 1);
      nextOrder.splice(toIdx, 0, sourceId);
      await onReorderList(sourceId, nextOrder);
    }

    if (sourceColId !== targetColId) {
      await onMoveColumn(sourceId, targetColId);
    }
  }

  async function handleDropOnColumn(targetColId: KanbanColumnId) {
    const sourceId = draggedId;
    setDraggedId(null);
    setDragOverColId(null);
    setDragOverCardId(null);
    if (!sourceId) return;

    const sourceCard = cards.find((c) => c.pkg.id === sourceId);
    if (!sourceCard) return;
    const sourceColId = findColumnForStatus(sourceCard.effectiveStatus);
    if (sourceColId === targetColId) return;

    await onMoveColumn(sourceId, targetColId);
  }

  return (
    <div data-kanban-board="top10" className="mt-4">
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2 text-xs text-[#5C5773]">
        <p>
          Показаны первые <span className="font-mono-tabular font-semibold text-[#171522]">{cards.length}</span>{" "}
          приоритетных планов (лимит главной доски - {TOP_KANBAN_LIMIT}). Перетаскивайте карточки
          мышью или стрелками <span className="font-mono-tabular">↑ ↓</span>, чтобы менять порядок
          работы и паузу
        </p>
        {backlogCount > 0 ? (
          <button
            type="button"
            onClick={onOpenBacklogTab}
            className="rounded-lg border border-[#D7C6FC] bg-[#F5F0FF] px-3 py-1 text-xs font-medium text-[#5B1BC4] transition-colors hover:border-[#7D30EF] hover:bg-[#EBE1FF]"
          >
            Остальные планы ({backlogCount}) →
          </button>
        ) : null}
      </div>

      {cards.length === 0 && (recentShippedCards?.length ?? 0) === 0 ? (
        <div className="rounded-xl border border-dashed border-[#CFC9E2] bg-[#F8F7FC] py-10 text-center text-sm text-[#5C5773]">
          На главной доске пока нет активных планов
        </div>
      ) : (
        <div className="grid gap-3 md:grid-cols-2 lg:grid-cols-4 xl:grid-cols-7">
          {KANBAN_COLUMNS.map((col) => {
            const colId = col.id as KanbanColumnId;
            const isShippedCol = col.id === "shipped";
            const colCards = isShippedCol
              ? recentShippedCards ?? cards.filter((c) => col.statuses.includes(c.effectiveStatus))
              : cards.filter((c) => col.statuses.includes(c.effectiveStatus));
            const columnBadgeCount = isShippedCol
              ? totalShippedCount ?? colCards.length
              : colCards.length;
            const isDropTarget = dragOverColId === col.id;

            return (
              <div
                key={col.id}
                data-kanban-col={col.id}
                onDragOver={(e) => {
                  e.preventDefault();
                  if (dragOverColId !== col.id) setDragOverColId(col.id);
                }}
                onDragLeave={() => {
                  if (dragOverColId === col.id) setDragOverColId(null);
                }}
                onDrop={(e) => {
                  e.preventDefault();
                  void handleDropOnColumn(colId);
                }}
                className={`flex min-h-[240px] flex-col rounded-2xl border p-2.5 transition-colors ${
                  isDropTarget
                    ? "border-[#7D30EF] bg-[#F5F0FF]/70"
                    : "border-[#E5E1F0] bg-[#F8F7FC]/85"
                }`}
              >
                <div className="flex items-center justify-between border-b border-[#E5E1F0] px-1 pb-2">
                  <h3 className="text-xs font-semibold text-[#171522]">{col.label}</h3>
                  <span
                    className={`font-mono-tabular rounded-md px-1.5 py-0.5 text-[11px] font-medium ${
                      isShippedCol && columnBadgeCount > 0
                        ? "bg-[#EDF3EC] text-[#2E5A32]"
                        : columnBadgeCount > 0
                          ? "bg-[#EBE1FF] text-[#5B1BC4]"
                          : "bg-[#FFFFFF] text-[#87829E]"
                    }`}
                  >
                    {columnBadgeCount}
                  </span>
                </div>

                <div className="mt-2.5 flex-1 space-y-2.5">
                  {colCards.length === 0 ? (
                    <div className="flex h-20 items-center justify-center rounded-xl border border-dashed border-[#E5E1F0] px-2 text-center text-[11px] text-[#87829E]">
                      {isShippedCol ? "Пока нет выкаченных планов" : "Перетащите карточку сюда"}
                    </div>
                  ) : (
                    colCards.map((card) => {
                      const { pkg, project, effectiveStatus, isLiveWorking, autoShipCovered } = card;
                      const rank = rankByPkgId.get(pkg.id);
                      const isShippedCard = effectiveStatus === "SHIPPED";
                      const isSelected = selectedPackageId === pkg.id;
                      const isBusy = busyMovePackageId === pkg.id;
                      const isDragOverCard = dragOverCardId === pkg.id;
                      const outcomeText = resolvePlanOutcomeText(pkg);
                      const phases = pkg.latest_run?.phases ?? [];
                      const completedPhases = phases.filter(
                        (ph) => ph.status === "completed" || ph.status === "done" || Boolean(ph.commit_sha)
                      ).length;
                      const activeVerb =
                        LIVE_STAGE_VERBS_RU[effectiveStatus] ?? STATUS_LABELS_RU[effectiveStatus];
                      const openGatesCount = pkg.external_gates.filter(
                        (g) => g.status === "pending"
                      ).length;

                      const cardInner = (
                        <div
                          className={`rounded-xl border p-3 transition-[border-color,background-color,transform,opacity] duration-150 ${
                            isLiveWorking
                              ? "sq-live-card-inner border-transparent"
                              : isSelected
                                ? "border-[#7D30EF] bg-[#FFFFFF] shadow-[0_4px_14px_rgba(125,48,239,0.10)]"
                                : isDragOverCard
                                  ? "border-[#7D30EF] bg-[#F5F0FF]/50"
                                  : "border-[#E5E1F0] bg-[#FFFFFF] hover:border-[#B79CFA]"
                          } ${draggedId === pkg.id ? "opacity-55 scale-[0.99]" : ""}`}
                        >
                          {/* Top row: Rank #1..#10 (or Shipped badge) + Project + Move Controls */}
                          <div className="flex items-center justify-between gap-1.5">
                            <div className="flex min-w-0 items-center gap-1.5">
                              {isShippedCard ? (
                                <span className="font-mono-tabular shrink-0 rounded-md border border-[#CFE1CD] bg-[#EDF3EC] px-1.5 py-0.5 text-[10.5px] font-semibold text-[#2E5A32]">
                                  PROD
                                </span>
                              ) : (
                                <span
                                  className={`font-mono-tabular shrink-0 rounded-md border px-1.5 py-0.5 text-[10.5px] font-semibold ${
                                    (rank ?? 1) <= 3
                                      ? "border-[#D7C6FC] bg-[#F5F0FF] text-[#5B1BC4]"
                                      : "border-[#E5E1F0] bg-[#F8F7FC] text-[#5C5773]"
                                  }`}
                                >
                                  #{rank ?? 1}
                                </span>
                              )}
                              {showProjectBadge ? (
                                <span className="truncate rounded bg-[#F2F0F9] px-1.5 py-0.5 text-[10.5px] font-medium text-[#5C5773]">
                                  {project.name}
                                </span>
                              ) : null}
                            </div>

                            {!isShippedCard ? (
                              <div
                                className="flex shrink-0 items-center gap-0.5"
                                onClick={(e) => e.stopPropagation()}
                              >
                                <button
                                  type="button"
                                  title="Поднять выше по приоритету"
                                  aria-label="Поднять план выше"
                                  disabled={isBusy || rank === 1}
                                  onClick={() => void onReorderPosition(pkg.id, "up")}
                                  className="rounded border border-[#E5E1F0] bg-[#FFFFFF] px-1.5 py-0.5 text-[11px] font-medium text-[#5C5773] transition-colors hover:border-[#7D30EF] hover:text-[#7D30EF] disabled:opacity-35"
                                >
                                  ↑
                                </button>
                                <button
                                  type="button"
                                  title="Опустить ниже по приоритету"
                                  aria-label="Опустить план ниже"
                                  disabled={isBusy}
                                  onClick={() => void onReorderPosition(pkg.id, "down")}
                                  className="rounded border border-[#E5E1F0] bg-[#FFFFFF] px-1.5 py-0.5 text-[11px] font-medium text-[#5C5773] transition-colors hover:border-[#7D30EF] hover:text-[#7D30EF] disabled:opacity-35"
                                >
                                  ↓
                                </button>
                                {(rank ?? 1) > 1 ? (
                                  <button
                                    type="button"
                                    title="Поставить максимальный приоритет (#1)"
                                    aria-label="Максимальный приоритет"
                                    disabled={isBusy}
                                    onClick={() => void onReorderPosition(pkg.id, "max")}
                                    className="rounded border border-[#D7C6FC] bg-[#F5F0FF] px-1.5 py-0.5 text-[10px] font-semibold text-[#5B1BC4] transition-colors hover:bg-[#7D30EF] hover:text-[#FFFFFF] disabled:opacity-35"
                                  >
                                    Топ
                                  </button>
                                ) : null}
                              </div>
                            ) : null}
                          </div>

                          {/* Title + Key */}
                          <button
                            type="button"
                            onClick={() => onSelectCard(project.id, pkg.id)}
                            className="mt-2 block w-full text-left"
                          >
                            <p className="text-xs font-semibold leading-snug text-[#171522]">
                              {pkg.title}
                            </p>
                            <span className="font-mono-tabular mt-0.5 block truncate text-[10.5px] text-[#87829E]">
                              {pkg.key} · приор. {pkg.priority_score}
                            </span>
                          </button>

                          {/* Outcome Summary ("Что получим по итогу") */}
                          <div
                            onClick={() => onSelectCard(project.id, pkg.id)}
                            className="mt-2 cursor-pointer rounded-lg border-l-2 border-[#7D30EF] bg-[#F8F7FC] px-2.5 py-1.5"
                          >
                            <span className="block text-[10px] font-semibold text-[#5B1BC4]">
                              Что получим по итогу:
                            </span>
                            <p className="mt-0.5 line-clamp-3 text-[11px] leading-snug text-[#464159]">
                              {outcomeText}
                            </p>
                          </div>

                          {/* Live Work Animation block on active cards */}
                          {isLiveWorking ? (
                            <div className="mt-2.5 rounded-lg border border-[#D7C6FC] bg-[#F5F0FF]/85 px-2.5 py-2">
                              <div className="flex items-center justify-between gap-1.5">
                                <div className="flex min-w-0 items-center gap-1.5">
                                  <span className="inline-flex h-3.5 items-end gap-[2px]">
                                    <span className="sq-eq-bar h-2.5 w-[2px] rounded-full bg-[#7D30EF]" />
                                    <span className="sq-eq-bar sq-eq-bar-2 h-2.5 w-[2px] rounded-full bg-[#7D30EF]" />
                                    <span className="sq-eq-bar sq-eq-bar-3 h-2.5 w-[2px] rounded-full bg-[#7D30EF]" />
                                  </span>
                                  <span className="truncate text-[10.5px] font-medium text-[#5B1BC4]">
                                    {activeVerb}
                                  </span>
                                </div>
                                {pkg.latest_run?.updated_at ? (
                                  <span className="font-mono-tabular shrink-0 text-[10px] font-medium text-[#5B1BC4]">
                                    {formatLiveElapsed(pkg.latest_run.updated_at, nowMs)}
                                  </span>
                                ) : null}
                              </div>

                              <div className="relative mt-1.5 h-1.5 w-full overflow-hidden rounded-full bg-[#E3D5FC]">
                                <div
                                  className="h-full rounded-full bg-[#7D30EF]"
                                  style={{
                                    width:
                                      phases.length > 0
                                        ? `${Math.min(100, Math.max(22, Math.round(((completedPhases + 0.5) / phases.length) * 100)))}%`
                                        : "55%"
                                  }}
                                />
                                <div className="sq-phase-shimmer absolute inset-y-0 left-0 w-1/2 bg-gradient-to-r from-transparent via-white/55 to-transparent" />
                              </div>

                              {phases.length > 0 || pkg.latest_run?.active_model ? (
                                <div className="mt-1 flex items-center justify-between gap-1 text-[10px] text-[#5C5773]">
                                  {phases.length > 0 ? (
                                    <span className="font-mono-tabular">
                                      Фаза {Math.min(phases.length, completedPhases + 1)}/{phases.length}
                                    </span>
                                  ) : (
                                    <span>Активный шаг</span>
                                  )}
                                  {pkg.latest_run?.active_model ? (
                                    <span className="font-mono-tabular truncate">
                                      {pkg.latest_run.active_model}
                                    </span>
                                  ) : null}
                                </div>
                              ) : null}
                            </div>
                          ) : null}

                          {/* Badges & Quick Pause/Queue toggle */}
                          <div className="mt-2.5 flex flex-wrap items-center justify-between gap-1.5">
                            <div className="flex flex-wrap items-center gap-1">
                              <span
                                className={`rounded border px-1.5 py-0.5 text-[10.5px] font-medium ${getStatusBadgeClasses(
                                  effectiveStatus
                                )}`}
                              >
                                {STATUS_LABELS_RU[effectiveStatus]}
                              </span>

                              {pkg.destructive_gate ? (
                                <span className="rounded border border-[#EDE0B5] bg-[#FBF3DB] px-1.5 py-0.5 text-[10px] font-medium text-[#8A5A00]">
                                  Ручной гейт
                                </span>
                              ) : autoShipCovered ? (
                                <span className="rounded border border-[#CFE3D0] bg-[#EEF5EE] px-1.5 py-0.5 text-[10px] font-medium text-[#2E5A32]">
                                  Автовыкат
                                </span>
                              ) : null}

                              {openGatesCount > 0 ? (
                                <span className="rounded border border-[#EDE0B5] bg-[#FBF3DB] px-1.5 py-0.5 text-[10px] font-medium text-[#8A5A00]">
                                  Гейт: {openGatesCount}
                                </span>
                              ) : null}
                            </div>

                            <div onClick={(e) => e.stopPropagation()}>
                              {effectiveStatus === "QUEUED" ? (
                                <button
                                  type="button"
                                  disabled={isBusy}
                                  onClick={() => void onMoveColumn(pkg.id, "attention")}
                                  className="rounded border border-[#E5E1F0] bg-[#F8F7FC] px-1.5 py-0.5 text-[10px] font-medium text-[#5C5773] transition-colors hover:border-[#7D30EF] hover:text-[#171522] disabled:opacity-40"
                                >
                                  На паузу
                                </button>
                              ) : effectiveStatus === "PAUSED" || effectiveStatus === "DRAFT" ? (
                                <button
                                  type="button"
                                  disabled={isBusy}
                                  onClick={() => void onMoveColumn(pkg.id, "queue")}
                                  className="rounded border border-[#D7C6FC] bg-[#F5F0FF] px-1.5 py-0.5 text-[10px] font-medium text-[#5B1BC4] transition-colors hover:bg-[#7D30EF] hover:text-[#FFFFFF] disabled:opacity-40"
                                >
                                  В очередь
                                </button>
                              ) : null}
                            </div>
                          </div>
                        </div>
                      );

                      return (
                        <div
                          key={pkg.id}
                          draggable={!isShippedCard}
                          data-kanban-card-key={!isShippedCard ? pkg.key : undefined}
                          data-shipped-card-key={isShippedCard ? pkg.key : undefined}
                          data-package-key={pkg.key}
                          data-package-status={effectiveStatus}
                          data-live-card={isLiveWorking ? "true" : undefined}
                          onDragStart={
                            !isShippedCard
                              ? (e) => {
                                  setDraggedId(pkg.id);
                                  e.dataTransfer.effectAllowed = "move";
                                  e.dataTransfer.setData("text/plain", pkg.id);
                                }
                              : undefined
                          }
                          onDragEnd={
                            !isShippedCard
                              ? () => {
                                  setDraggedId(null);
                                  setDragOverColId(null);
                                  setDragOverCardId(null);
                                }
                              : undefined
                          }
                          onDragOver={
                            !isShippedCard
                              ? (e) => {
                                  e.preventDefault();
                                  e.stopPropagation();
                                  if (dragOverCardId !== pkg.id) setDragOverCardId(pkg.id);
                                }
                              : undefined
                          }
                          onDrop={
                            !isShippedCard
                              ? (e) => {
                                  e.preventDefault();
                                  e.stopPropagation();
                                  void handleDropOnCard(pkg.id, colId);
                                }
                              : undefined
                          }
                          className={`${
                            isShippedCard ? "cursor-pointer" : "cursor-grab active:cursor-grabbing"
                          } ${isLiveWorking ? "sq-live-card" : ""}`}
                        >
                          {isLiveWorking ? <div className="sq-live-card-ring" /> : null}
                          {cardInner}
                        </div>
                      );
                    })
                  )}

                  {isShippedCol && columnBadgeCount > colCards.length ? (
                    <button
                      type="button"
                      onClick={() => (onOpenShippedArchive ?? onOpenBacklogTab)()}
                      className="w-full rounded-xl border border-[#CFE1CD] bg-[#EDF3EC]/75 px-2.5 py-1.5 text-center text-[11px] font-medium text-[#2E5A32] transition-colors hover:bg-[#EDF3EC]"
                    >
                      Все в проде ({columnBadgeCount}) →
                    </button>
                  ) : null}
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

interface BacklogPlansViewProps {
  backlogCards: readonly FlattenedBoardCard[];
  allShippedCards?: readonly FlattenedBoardCard[];
  initialFilterMode?: "all" | "queued" | "shipped" | "cancelled";
  top10Count: number;
  busyMovePackageId: string | null;
  onSelectCard: (projectId: string, packageId: string) => void;
  onPromoteToTop10: (packageId: string, mode: "top10" | "max") => Promise<void>;
  onMoveColumn: (packageId: string, targetColumn: KanbanColumnId) => Promise<void>;
  onBackToKanban: () => void;
}

export function BacklogPlansView({
  backlogCards,
  allShippedCards,
  initialFilterMode = "all",
  top10Count,
  busyMovePackageId,
  onSelectCard,
  onPromoteToTop10,
  onMoveColumn,
  onBackToKanban
}: BacklogPlansViewProps) {
  const [query, setQuery] = useState("");
  const [filterMode, setFilterMode] = useState<"all" | "queued" | "shipped" | "cancelled">(
    initialFilterMode
  );

  useEffect(() => {
    setFilterMode(initialFilterMode);
  }, [initialFilterMode]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    const sourceCards =
      filterMode === "shipped" && allShippedCards ? allShippedCards : backlogCards;
    return sourceCards.filter((c) => {
      if (filterMode === "queued" && (c.effectiveStatus === "SHIPPED" || c.effectiveStatus === "CANCELLED")) {
        return false;
      }
      if (filterMode === "shipped" && c.effectiveStatus !== "SHIPPED") return false;
      if (filterMode === "cancelled" && c.effectiveStatus !== "CANCELLED") return false;
      if (!q) return true;
      const outcome = resolvePlanOutcomeText(c.pkg).toLowerCase();
      return (
        c.pkg.title.toLowerCase().includes(q) ||
        c.pkg.key.toLowerCase().includes(q) ||
        c.project.name.toLowerCase().includes(q) ||
        outcome.includes(q)
      );
    });
  }, [backlogCards, allShippedCards, query, filterMode]);

  return (
    <section
      data-backlog-view="true"
      aria-label="Остальные планы и архив"
      className="rounded-2xl border border-[#E5E1F0] bg-[#FFFFFF] p-5"
    >
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[#E5E1F0] pb-4">
        <div>
          <h2 className="text-base font-semibold text-[#171522]">
            Остальные планы вне Топ-{TOP_KANBAN_LIMIT} ({backlogCards.length})
          </h2>
          <p className="mt-0.5 text-xs text-[#5C5773]">
            На главном канбане сейчас {top10Count} планов. Любой план отсюда можно поднять в Топ-10
            или поставить первым в работу одной кнопкой
          </p>
        </div>

        <button
          type="button"
          onClick={onBackToKanban}
          className="rounded-xl border border-[#D7C6FC] bg-[#F5F0FF] px-3.5 py-1.5 text-xs font-medium text-[#5B1BC4] transition-colors hover:bg-[#7D30EF] hover:text-[#FFFFFF]"
        >
          ← На главный Канбан (Топ-10)
        </button>
      </div>

      <div className="mt-4 flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-1.5 text-xs">
          {(
            [
              ["all", "Все"],
              ["queued", "Ожидают очереди"],
              ["shipped", "Выкачены в прод"],
              ["cancelled", "Отменённые"]
            ] as const
          ).map(([id, label]) => (
            <button
              key={id}
              type="button"
              onClick={() => setFilterMode(id)}
              className={`rounded-lg border px-3 py-1.5 font-medium transition-colors ${
                filterMode === id
                  ? "border-[#7D30EF] bg-[#7D30EF] text-[#FFFFFF]"
                  : "border-[#E5E1F0] bg-[#F8F7FC] text-[#5C5773] hover:border-[#7D30EF]"
              }`}
            >
              {label}
            </button>
          ))}
        </div>

        <input
          type="search"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="Поиск плана или итогового результата"
          className="w-full max-w-xs rounded-xl border border-[#E5E1F0] bg-[#F8F7FC] px-3 py-1.5 text-xs text-[#171522] placeholder-[#87829E] outline-none focus:border-[#7D30EF] focus:bg-[#FFFFFF]"
        />
      </div>

      {filtered.length === 0 ? (
        <p className="py-10 text-center text-sm text-[#5C5773]">
          По выбранному фильтру дополнительных планов нет
        </p>
      ) : (
        <div className="mt-4 divide-y divide-[#E5E1F0] rounded-xl border border-[#E5E1F0]">
          {filtered.map((card, idx) => {
            const { pkg, project, effectiveStatus } = card;
            const isBusy = busyMovePackageId === pkg.id;
            const outcomeText = resolvePlanOutcomeText(pkg);
            const canPromote =
              effectiveStatus !== "SHIPPED" && effectiveStatus !== "CANCELLED";

            return (
              <div
                key={pkg.id}
                data-backlog-package-key={pkg.key}
                className="flex flex-wrap items-start justify-between gap-4 bg-[#FFFFFF] p-4 transition-colors hover:bg-[#F8F7FC]/75"
              >
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-mono-tabular rounded bg-[#F2F0F9] px-1.5 py-0.5 text-[11px] font-medium text-[#5C5773]">
                      #{TOP_KANBAN_LIMIT + idx + 1}
                    </span>
                    <span className="rounded bg-[#F5F0FF] px-2 py-0.5 text-[11px] font-medium text-[#5B1BC4]">
                      {project.name}
                    </span>
                    <span className="font-mono-tabular text-xs text-[#87829E]">
                      {pkg.key} · приор. {pkg.priority_score}
                    </span>
                    <span
                      className={`rounded border px-2 py-0.5 text-[11px] font-medium ${getStatusBadgeClasses(
                        effectiveStatus
                      )}`}
                    >
                      {STATUS_LABELS_RU[effectiveStatus]}
                    </span>
                  </div>

                  <button
                    type="button"
                    onClick={() => onSelectCard(project.id, pkg.id)}
                    className="mt-1.5 block text-left text-sm font-semibold text-[#171522] hover:text-[#7D30EF]"
                  >
                    {pkg.title}
                  </button>

                  <div className="mt-2 rounded-lg border-l-2 border-[#7D30EF] bg-[#F8F7FC] px-3 py-1.5">
                    <span className="text-[11px] font-semibold text-[#5B1BC4]">
                      Что получим по итогу:{" "}
                    </span>
                    <span className="text-xs text-[#464159]">{outcomeText}</span>
                  </div>
                </div>

                <div className="flex shrink-0 flex-wrap items-center gap-2">
                  {canPromote ? (
                    <>
                      <button
                        type="button"
                        disabled={isBusy}
                        onClick={() => void onPromoteToTop10(pkg.id, "top10")}
                        className="rounded-lg border border-[#D7C6FC] bg-[#F5F0FF] px-3 py-1.5 text-xs font-medium text-[#5B1BC4] transition-colors hover:bg-[#7D30EF] hover:text-[#FFFFFF] disabled:opacity-40"
                      >
                        В Топ-10
                      </button>
                      <button
                        type="button"
                        disabled={isBusy}
                        onClick={() => void onPromoteToTop10(pkg.id, "max")}
                        className="rounded-lg bg-[#7D30EF] px-3 py-1.5 text-xs font-medium text-[#FFFFFF] transition-colors hover:bg-[#5B1BC4] disabled:opacity-40"
                      >
                        Макс. приоритет
                      </button>
                    </>
                  ) : null}

                  {effectiveStatus === "QUEUED" ? (
                    <button
                      type="button"
                      disabled={isBusy}
                      onClick={() => void onMoveColumn(pkg.id, "attention")}
                      className="rounded-lg border border-[#E5E1F0] bg-[#FFFFFF] px-2.5 py-1.5 text-xs font-medium text-[#5C5773] hover:border-[#7D30EF]"
                    >
                      На паузу
                    </button>
                  ) : effectiveStatus === "PAUSED" ? (
                    <button
                      type="button"
                      disabled={isBusy}
                      onClick={() => void onMoveColumn(pkg.id, "queue")}
                      className="rounded-lg border border-[#E5E1F0] bg-[#FFFFFF] px-2.5 py-1.5 text-xs font-medium text-[#5B1BC4] hover:border-[#7D30EF]"
                    >
                      В очередь
                    </button>
                  ) : null}

                  <button
                    type="button"
                    onClick={() => onSelectCard(project.id, pkg.id)}
                    className="rounded-lg border border-[#E5E1F0] bg-[#FFFFFF] px-2.5 py-1.5 text-xs font-medium text-[#171522] hover:border-[#7D30EF]"
                  >
                    Открыть
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}
