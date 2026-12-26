import {
  canTransition,
  isPremergeGreen,
  isSelfImprovePackage,
  type PackageRunStatus,
  type PremergeCheckStep,
  type PremergeVerdict,
  type ProviderHealthStatus,
  type SystemIncidentStatus
} from "@shipqueue/contracts";
import type { AdminPackageItemDto, AdminProjectOverviewDto } from "../../lib/admin-service";

export const INCIDENT_STATUS_LABELS_RU: Record<SystemIncidentStatus, string> = {
  open: "Открыт",
  fix_in_progress: "Фикс в работе",
  ready_for_approval: "Готов к проверке",
  applied: "Применён",
  rolled_back: "Откачен",
  ignored: "Игнорируется"
};

export function getIncidentBadgeClasses(status: SystemIncidentStatus): string {
  switch (status) {
    case "applied":
      return "bg-[#EDF3EC] text-[#2E5A32] border-[#CFE1CD]";
    case "ready_for_approval":
    case "open":
      return "bg-[#FBF3DB] text-[#8A5A00] border-[#EDE0B5]";
    case "fix_in_progress":
      return "bg-[#E8F1F8] text-[#1F5B88] border-[#C8DDF0]";
    case "rolled_back":
      return "bg-[#FDEBEC] text-[#9F2F2D] border-[#F0C8CA]";
    case "ignored":
      return "bg-[#F4F2EE] text-[#6B6862] border-[#E5E2DC]";
  }
}

export interface RunActionsInput {
  status: PackageRunStatus;
  head_commit_sha: string | null;
  stage_verified_sha: string | null;
  has_contract_migration: boolean;
  premerge_verdict_json: PremergeVerdict | null;
  approved_protected_commit_sha?: string | null;
  latest_error_reason?: string | null;
}

export interface AvailableRunActions {
  canShip: boolean;
  canRequestRevision: boolean;
  canSubmitOwnerInput: boolean;
  canApproveExpand: boolean;
  canApproveProtected: boolean;
  canPause: boolean;
  canResume: boolean;
  canRetry: boolean;
  canRescope: boolean;
  canMarkShipped: boolean;
  canRollback: boolean;
  canCancel: boolean;
}

const RESUMABLE_STATUSES = new Set<PackageRunStatus>([
  "PAUSED",
  "PAUSED_BUDGET",
  "PAUSED_RECOVERY",
  "SHIP_LOCK_BUSY",
  "BLOCKED",
  "CONFLICT_BLOCKED"
]);

const RETRYABLE_STATUSES = new Set<PackageRunStatus>([
  "FAILED",
  "BLOCKED",
  "CONFLICT_BLOCKED",
  "SHIP_LOCK_BUSY",
  "PAUSED"
]);

export interface RunActionsContext {
  projectSlug?: string;
  packageKey?: string;
}

/**
 * Computes available owner UI decision buttons strictly against state-machine
 * ALLOWED_TRANSITIONS (via canTransition) and decideRun server invariants.
 */
export function getAvailableRunActions(
  run: RunActionsInput | null,
  context?: RunActionsContext
): AvailableRunActions {
  if (!run) {
    return {
      canShip: false,
      canRequestRevision: false,
      canSubmitOwnerInput: false,
      canApproveExpand: false,
      canApproveProtected: false,
      canPause: false,
      canResume: false,
      canRetry: false,
      canRescope: false,
      canMarkShipped: false,
      canRollback: false,
      canCancel: false
    };
  }

  const s = run.status;
  const hasGreenPremerge = Boolean(
    run.premerge_verdict_json && isPremergeGreen(run.premerge_verdict_json)
  );
  const hasVerifiedStage = Boolean(
    run.head_commit_sha &&
      run.stage_verified_sha &&
      run.stage_verified_sha === run.head_commit_sha
  );

  const canShip =
    s === "AWAITING_ACCEPTANCE" &&
    canTransition(s, "SHIPPING") &&
    !run.has_contract_migration &&
    hasVerifiedStage &&
    hasGreenPremerge;

  const canRequestRevision = s === "AWAITING_ACCEPTANCE" && canTransition(s, "REVISION_QUEUED");
  const canSubmitOwnerInput = s === "AWAITING_OWNER_INPUT" && canTransition(s, "AUDITING");
  const canApproveExpand =
    s === "AWAITING_OWNER_MIGRATION" &&
    canTransition(s, "SHIPPING") &&
    !run.has_contract_migration;
  const isSelfImprove = Boolean(
    context?.projectSlug &&
      context?.packageKey &&
      isSelfImprovePackage(context.projectSlug, context.packageKey)
  );
  const isAlreadyApprovedProtected = Boolean(
    run.head_commit_sha &&
      run.approved_protected_commit_sha &&
      run.approved_protected_commit_sha === run.head_commit_sha
  );
  const matchesProtectedBlockReason =
    run.latest_error_reason === undefined
      ? true
      : typeof run.latest_error_reason === "string" &&
        /PROTECTED_PATHS_MODIFIED/i.test(run.latest_error_reason);
  const canApproveProtected =
    !isSelfImprove &&
    s === "BLOCKED" &&
    canTransition(s, "VERIFYING") &&
    Boolean(run.head_commit_sha) &&
    !isAlreadyApprovedProtected &&
    matchesProtectedBlockReason;

  const canPause = canTransition(s, "PAUSED");

  const canResume =
    RESUMABLE_STATUSES.has(s) &&
    (s === "SHIP_LOCK_BUSY"
      ? canTransition(s, "SHIPPING") && !run.has_contract_migration
      : canTransition(s, "EXECUTING") || canTransition(s, "AUDITING"));

  const canRetry =
    RETRYABLE_STATUSES.has(s) &&
    (s === "SHIP_LOCK_BUSY"
      ? canTransition(s, "SHIPPING") && !run.has_contract_migration
      : canTransition(s, "QUEUED") || canTransition(s, "EXECUTING"));

  const canRescope = s === "NEEDS_RESCOPE" && canTransition(s, "QUEUED");
  const canMarkShipped = s === "DEPLOY_UNKNOWN" && canTransition(s, "SHIPPED");
  const canRollback =
    s === "DEPLOY_UNKNOWN" && canTransition(s, "FAILED") && !run.has_contract_migration;
  const canCancel = canTransition(s, "CANCELLED");

  return {
    canShip,
    canRequestRevision,
    canSubmitOwnerInput,
    canApproveExpand,
    canApproveProtected,
    canPause,
    canResume,
    canRetry,
    canRescope,
    canMarkShipped,
    canRollback,
    canCancel
  };
}

export interface KanbanColumnDef {
  id: string;
  label: string;
  statuses: readonly PackageRunStatus[];
}

export const KANBAN_COLUMNS: readonly KanbanColumnDef[] = [
  {
    id: "queue",
    label: "Очередь",
    statuses: ["DRAFT", "QUEUED"]
  },
  {
    id: "audit",
    label: "Аудит",
    statuses: ["AUDITING", "AWAITING_OWNER_INPUT"]
  },
  {
    id: "work",
    label: "В работе",
    statuses: ["EXECUTING", "REVISION_QUEUED", "WAITING_QUOTA", "WAITING_SCOPE"]
  },
  {
    id: "verify",
    label: "Проверки / Премерж",
    statuses: ["VERIFYING", "PREMERGE"]
  },
  {
    id: "stage",
    label: "Стенд / Приёмка",
    statuses: [
      "READY_FOR_STAGING",
      "STAGING",
      "AWAITING_ACCEPTANCE",
      "AWAITING_OWNER_MIGRATION",
      "SHIPPING"
    ]
  },
  {
    id: "shipped",
    label: "В проде",
    statuses: ["SHIPPED"]
  },
  {
    id: "attention",
    label: "Пауза / Внимание",
    statuses: [
      "PAUSED",
      "PAUSED_BUDGET",
      "PAUSED_RECOVERY",
      "CONFLICT_BLOCKED",
      "NEEDS_RESCOPE",
      "SHIP_LOCK_BUSY",
      "DEPLOY_UNKNOWN",
      "BLOCKED",
      "FAILED",
      "CANCELLED"
    ]
  }
];

export const STATUS_LABELS_RU: Record<PackageRunStatus, string> = {
  DRAFT: "Черновик",
  QUEUED: "В очереди",
  AUDITING: "Аудит",
  AWAITING_OWNER_INPUT: "Ждёт ответа владельца",
  EXECUTING: "В работе",
  VERIFYING: "Проверки",
  PREMERGE: "Премерж",
  READY_FOR_STAGING: "Ждёт стенд",
  STAGING: "Выкат на стенд",
  AWAITING_ACCEPTANCE: "На приёмке",
  REVISION_QUEUED: "Очередь правок",
  AWAITING_OWNER_MIGRATION: "Ждёт миграции",
  SHIPPING: "Выкат в прод",
  SHIPPED: "В проде",
  PAUSED: "На паузе",
  PAUSED_BUDGET: "Пауза по бюджету",
  PAUSED_RECOVERY: "Восстановление",
  CONFLICT_BLOCKED: "Конфликт ветки",
  NEEDS_RESCOPE: "Нужен переаудит",
  SHIP_LOCK_BUSY: "Занят замок прода",
  DEPLOY_UNKNOWN: "Неясный статус прода",
  BLOCKED: "Заблокирован",
  FAILED: "Ошибка",
  CANCELLED: "Отменён",
  WAITING_QUOTA: "Ждёт квоту",
  WAITING_SCOPE: "Ждёт файлы"
};

export function getStatusBadgeClasses(status: PackageRunStatus): string {
  switch (status) {
    case "SHIPPED":
      return "bg-[#EDF3EC] text-[#2E5A32] border-[#CFE1CD]";
    case "AWAITING_ACCEPTANCE":
    case "AWAITING_OWNER_INPUT":
    case "AWAITING_OWNER_MIGRATION":
    case "WAITING_QUOTA":
    case "WAITING_SCOPE":
    case "SHIP_LOCK_BUSY":
      return "bg-[#FBF3DB] text-[#8A5A00] border-[#EDE0B5]";
    case "BLOCKED":
    case "FAILED":
    case "CONFLICT_BLOCKED":
    case "DEPLOY_UNKNOWN":
    case "NEEDS_RESCOPE":
      return "bg-[#FDEBEC] text-[#9F2F2D] border-[#F0C8CA]";
    case "AUDITING":
    case "EXECUTING":
    case "VERIFYING":
    case "PREMERGE":
    case "STAGING":
    case "SHIPPING":
    case "REVISION_QUEUED":
    case "READY_FOR_STAGING":
      return "bg-[#E8F1F8] text-[#1F5B88] border-[#C8DDF0]";
    default:
      return "bg-[#F4F2EE] text-[#6B6862] border-[#E5E2DC]";
  }
}

export function getProviderBadgeClasses(status: ProviderHealthStatus): string {
  switch (status) {
    case "healthy":
      return "bg-[#EDF3EC] text-[#2E5A32] border-[#CFE1CD]";
    case "cooldown":
      return "bg-[#FBF3DB] text-[#8A5A00] border-[#EDE0B5]";
    case "exhausted":
      return "bg-[#FDEBEC] text-[#9F2F2D] border-[#F0C8CA]";
    case "disabled":
      return "bg-[#F4F2EE] text-[#6B6862] border-[#E5E2DC]";
  }
}

export const PROVIDER_STATUS_LABELS_RU: Record<ProviderHealthStatus, string> = {
  healthy: "Доступен",
  cooldown: "Пауза квоты",
  exhausted: "Исчерпан",
  disabled: "Отключён"
};

export function formatDurationMs(durationMs: number | null | undefined): string {
  if (durationMs === null || durationMs === undefined) return "—";
  if (durationMs < 1000) return `${durationMs} мс`;
  const sec = durationMs / 1000;
  if (sec < 60) return `${sec.toFixed(1)} с`;
  const min = Math.floor(sec / 60);
  const remSec = Math.round(sec % 60);
  return `${min} м ${remSec} с`;
}

export function formatTokenCount(tokens: number | null | undefined): string {
  if (tokens === null || tokens === undefined) return "—";
  return tokens.toLocaleString("ru-RU");
}

export function formatShortSha(sha: string | null | undefined): string {
  if (!sha) return "—";
  return sha.slice(0, 10);
}

export function formatTimeShort(iso: string | null | undefined): string {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "—";
  return d.toLocaleTimeString("ru-RU", {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit"
  });
}

export function formatCooldownRemaining(
  cooldownUntil: string | null | undefined,
  nowMs: number
): string | null {
  if (!cooldownUntil) return null;
  const target = Date.parse(cooldownUntil);
  if (Number.isNaN(target)) return null;
  const diffSec = Math.ceil((target - nowMs) / 1000);
  if (diffSec <= 0) return "сброс сейчас";
  if (diffSec < 60) return `${diffSec} с`;
  const min = Math.floor(diffSec / 60);
  const remSec = diffSec % 60;
  if (min < 60) return `${min} м ${remSec} с`;
  const hrs = Math.floor(min / 60);
  const remMin = min % 60;
  return `${hrs} ч ${remMin} м`;
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} Б`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} КБ`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} МБ`;
}

export type ChecklistItemState = "pending" | "ok" | "issue";

export interface ChecklistReviewItem {
  title: string;
  path?: string | null;
  state: ChecklistItemState;
  note: string;
}

export interface OwnerActionItem {
  project: AdminProjectOverviewDto;
  pkg: AdminPackageItemDto;
  status: PackageRunStatus;
  priority: number;
  hint: string;
}

const OWNER_ACTION_PRIORITY: Partial<Record<PackageRunStatus, { priority: number; hint: string }>> = {
  AWAITING_ACCEPTANCE: {
    priority: 1,
    hint: "Проверь по чек-листу на стенде и выбери «В прод» или отметь правки"
  },
  AWAITING_OWNER_INPUT: {
    priority: 2,
    hint: "Аудит ждёт твоего ответа на вопрос, чтобы продолжить работу"
  },
  AWAITING_OWNER_MIGRATION: {
    priority: 3,
    hint: "Подтверди применение безопасных SQL-миграций перед выкатом"
  },
  DEPLOY_UNKNOWN: {
    priority: 4,
    hint: "Статус прод-выката неясен - проверь прод и зафиксируй итог или откат"
  },
  BLOCKED: {
    priority: 5,
    hint: "Автопроверка остановила пакет - посмотри причину или нажми «Повторить»"
  },
  CONFLICT_BLOCKED: {
    priority: 6,
    hint: "Конфликт с новыми правками в main - нужен разбор перед продолжением"
  },
  PAUSED_RECOVERY: {
    priority: 7,
    hint: "Прервано при перезапуске сервера - нажми «Возобновить» для продолжения"
  },
  PAUSED_BUDGET: {
    priority: 8,
    hint: "Остановлено по лимиту бюджета - нажми «Возобновить» для нового цикла"
  }
};

export function resolveAdminStageUrl(
  stageUrl: string | null | undefined,
  relPath?: string | null
): string | null {
  const base = (stageUrl ?? "").trim();
  if (!base) return null;
  let parsedBase: URL;
  try {
    parsedBase = new URL(base);
  } catch {
    return null;
  }
  if (parsedBase.protocol !== "http:" && parsedBase.protocol !== "https:") {
    return null;
  }
  const rel = (relPath ?? "").trim();
  if (
    !rel ||
    !rel.startsWith("/") ||
    rel.startsWith("//") ||
    rel.includes("\\") ||
    /\s/.test(rel)
  ) {
    return parsedBase.toString().replace(/\/$/, "") === parsedBase.origin
      ? base
      : parsedBase.toString();
  }
  try {
    const joined = new URL(rel, parsedBase.origin);
    if (joined.origin !== parsedBase.origin) return base;
    return joined.toString();
  } catch {
    return base;
  }
}

export function deriveChecklistSteps(
  verdict: PremergeVerdict | null | undefined,
  fallbackTitle: string
): PremergeCheckStep[] {
  if (!verdict) return [];
  if (Array.isArray(verdict.check_steps) && verdict.check_steps.length > 0) {
    return verdict.check_steps;
  }
  const summary = verdict.human_summary?.trim();
  if (summary) {
    return [
      {
        title: fallbackTitle,
        path: verdict.check_path ?? null,
        instruction: summary,
        expected: "Изменения работают как описано без ошибок на экране"
      }
    ];
  }
  return [];
}

export function buildChecklistRevisionComment(
  items: readonly ChecklistReviewItem[],
  generalNote: string
): string {
  const issues = items.filter((item) => item.state === "issue");
  const trimmedGeneral = generalNote.trim();
  if (issues.length === 0 && !trimmedGeneral) {
    return "";
  }

  const lines: string[] = [];
  if (issues.length > 0) {
    lines.push("Замечания приёмки по чек-листу:");
    issues.forEach((item, idx) => {
      const pathPart = item.path ? ` (${item.path})` : "";
      const note =
        item.note.trim() || "Требуется доработка (отмечено как проблема на приёмке)";
      lines.push(`${idx + 1}. [${item.title}]${pathPart}: ${note}`);
    });
  }
  if (trimmedGeneral) {
    if (lines.length > 0) lines.push("");
    lines.push(`Общий комментарий: ${trimmedGeneral}`);
  }
  return lines.join("\n");
}

export function collectOwnerActionItems(
  projects: readonly AdminProjectOverviewDto[]
): OwnerActionItem[] {
  const items: OwnerActionItem[] = [];
  for (const project of projects) {
    for (const pkg of project.packages) {
      const status = pkg.latest_run?.status ?? pkg.status;
      if (status === "WAITING_QUOTA" && (pkg.latest_run?.resume_at ?? null) === null) {
        items.push({
          project,
          pkg,
          status,
          priority: 9,
          hint: "Ожидание квоты без времени автосброса - проверь баланс и состояние пулов моделей"
        });
        continue;
      }
      const meta = OWNER_ACTION_PRIORITY[status];
      if (!meta) continue;
      items.push({
        project,
        pkg,
        status,
        priority: meta.priority,
        hint: meta.hint
      });
    }
  }
  return items.sort((a, b) => a.priority - b.priority);
}

export function selectDefaultPackageForOwner(
  projects: readonly AdminProjectOverviewDto[]
): { projectId: string | null; packageId: string | null } {
  const waiting = collectOwnerActionItems(projects);
  if (waiting.length > 0) {
    return {
      projectId: waiting[0]!.project.id,
      packageId: waiting[0]!.pkg.id
    };
  }
  const firstProj = projects[0] ?? null;
  return {
    projectId: firstProj?.id ?? null,
    packageId: firstProj?.packages[0]?.id ?? null
  };
}
