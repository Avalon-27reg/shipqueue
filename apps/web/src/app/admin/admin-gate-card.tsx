"use client";

import type { PackageRunStatus } from "@shipqueue/contracts";
import type { AdminExternalGateDto } from "../../lib/admin-service";

export const IMMUTABLE_GATE_STATUSES = new Set<PackageRunStatus>([
  "SHIPPED",
  "SHIPPING",
  "DEPLOY_UNKNOWN",
  "SHIP_LOCK_BUSY",
  "CANCELLED",
  "FAILED"
]);

export function isAdminGateBlockingNow(gate: AdminExternalGateDto): boolean {
  const waitingOnKeys = gate.waiting_on_keys ?? [];
  return gate.is_blocking_now ?? (gate.status === "pending" && waitingOnKeys.length === 0);
}

export interface AdminGateCardProps {
  gate: AdminExternalGateDto & {
    package_key?: string;
    package_title?: string;
    project_name?: string;
  };
  noteValue: string;
  onNoteChange: (next: string) => void;
  onSubmit: () => void;
  onAcceptRecommendation?: () => void;
  isBusy: boolean;
  canMutate?: boolean;
  allowEditSatisfied?: boolean;
  isEditing?: boolean;
  onStartEdit?: () => void;
  onCancelEdit?: () => void;
}

export function AdminGateCard({
  gate,
  noteValue,
  onNoteChange,
  onSubmit,
  onAcceptRecommendation,
  isBusy,
  canMutate = true,
  allowEditSatisfied = false,
  isEditing = false,
  onStartEdit,
  onCancelEdit
}: AdminGateCardProps) {
  const waitingOnKeys = gate.waiting_on_keys ?? [];
  const blockingNow = canMutate && isAdminGateBlockingNow(gate);
  const description = gate.description?.trim() || "";
  const defaultDecision = gate.default_decision?.trim() || "";
  const options = (gate.options ?? []).map((opt) => opt.trim()).filter(Boolean);
  const trimmedNote = noteValue.trim();

  let badgeLabel: string;
  let badgeClasses: string;
  if (gate.status === "satisfied") {
    badgeLabel = "Решение принято";
    badgeClasses = "border-[#CFE1CD] bg-[#EDF3EC] text-[#2E5A32]";
  } else if (!canMutate) {
    badgeLabel = "Не закрыт";
    badgeClasses = "border-[#E5E1F0] bg-[#F2F0F9] text-[#5C5773]";
  } else if (blockingNow) {
    badgeLabel = "Держит старт пакета сейчас";
    badgeClasses = "border-[#EDE0B5] bg-[#FBF3DB] text-[#8A5A00]";
  } else {
    badgeLabel =
      waitingOnKeys.length > 0
        ? `Понадобится позже (после: ${waitingOnKeys.join(", ")})`
        : "Понадобится позже";
    badgeClasses = "border-[#E5E1F0] bg-[#F2F0F9] text-[#5C5773]";
  }

  const freeTextSubmitLabel = isBusy
    ? "Сохранение..."
    : trimmedNote.length > 0
      ? "Сохранить выбранное решение"
      : defaultDecision
        ? "Отправить свой ответ"
        : "Сохранить и закрыть гейт";

  const showEditor = canMutate && (gate.status === "pending" || isEditing);

  return (
    <div
      data-external-gate-id={gate.id}
      className="rounded-xl border border-[#E5E1F0] bg-[#FFFFFF] px-4 py-3.5 text-xs"
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0 flex-1">
          <p className="text-sm font-semibold text-[#171522]">{gate.label}</p>
          {gate.package_key ? (
            <p className="mt-0.5 text-xs text-[#5C5773]">
              {gate.project_name ? `${gate.project_name} · ` : ""}Пакет{" "}
              <span className="font-mono-tabular">{gate.package_key}</span>
              {gate.package_title ? ` - ${gate.package_title}` : ""}
            </p>
          ) : null}
        </div>
        <span className={`shrink-0 rounded-md border px-2 py-0.5 text-[11px] font-medium ${badgeClasses}`}>
          {badgeLabel}
        </span>
      </div>

      {description ? (
        <p className="mt-2 text-xs leading-relaxed text-[#5C5773]">
          <span className="font-medium text-[#171522]">Зачем это нужно: </span>
          {description}
        </p>
      ) : null}

      {gate.status === "satisfied" && (!canMutate || !isEditing) ? (
        <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2">
          <p className="text-xs text-[#5C5773]">
            Решение:{" "}
            <span className="font-medium text-[#171522]">
              {gate.resolution_note && gate.resolution_note.trim().length > 0
                ? gate.resolution_note
                : "Подтверждено без комментария"}
            </span>
          </p>
          {canMutate && allowEditSatisfied && onStartEdit ? (
            <button
              type="button"
              data-action="edit-gate-decision"
              onClick={onStartEdit}
              className="rounded-lg border border-[#E5E1F0] bg-[#F8F7FC] px-2.5 py-1 text-xs font-medium text-[#171522] transition-colors hover:border-[#7D30EF]"
            >
              Изменить решение
            </button>
          ) : null}
        </div>
      ) : null}

      {showEditor ? (
        <div className="mt-3 space-y-3">
          {/* 1. Recommendation block + 1-click accept */}
          {defaultDecision ? (
            <div className="flex flex-wrap items-center justify-between gap-2.5 rounded-xl border border-[#D7C6FC] bg-[#F5F0FF]/80 px-3 py-2.5">
              <p className="min-w-0 flex-1 text-xs leading-relaxed text-[#464159]">
                <span className="font-semibold text-[#5B1BC4]">По умолчанию: </span>
                {defaultDecision}
              </p>
              <button
                type="button"
                disabled={isBusy}
                onClick={() => {
                  if (onAcceptRecommendation) {
                    onAcceptRecommendation();
                  } else {
                    onNoteChange("");
                    onSubmit();
                  }
                }}
                className="shrink-0 rounded-lg bg-[#7D30EF] px-3.5 py-1.5 text-xs font-medium text-[#FFFFFF] transition-colors hover:bg-[#5B1BC4] disabled:opacity-50"
              >
                {isBusy && trimmedNote.length === 0 ? "Сохранение..." : "Принять рекомендацию"}
              </button>
            </div>
          ) : null}

          {/* 2. Ready preset options (if any) */}
          {options.length > 0 ? (
            <div
              className="flex flex-wrap gap-1.5"
              role="group"
              aria-label="Готовые варианты решения"
            >
              {options.map((opt) => {
                const isSelected = trimmedNote === opt;
                return (
                  <button
                    key={opt}
                    type="button"
                    data-gate-option={opt}
                    onClick={() => onNoteChange(isSelected ? "" : opt)}
                    className={`rounded-lg border px-2.5 py-1.5 text-left text-xs transition-colors ${
                      isSelected
                        ? "border-[#1A1918] bg-[#FAF9F7] font-medium text-[#1A1918]"
                        : "border-[#E5E1F0] bg-[#FFFFFF] text-[#171522] hover:border-[#7D30EF]"
                    }`}
                  >
                    {opt}
                  </button>
                );
              })}
            </div>
          ) : null}

          {/* 3. Always-visible Free-Text Answer block */}
          <div className="rounded-xl border border-[#E5E1F0] bg-[#F8F7FC] p-2.5">
            <label className="block text-[11px] font-semibold text-[#171522]">
              Свой ответ свободным текстом:
            </label>
            <div className="mt-1.5 flex flex-col gap-2 sm:flex-row sm:items-start">
              <textarea
                rows={2}
                data-free-text-answer="true"
                aria-label="Решение / параметры для агента (необязательно)"
                placeholder="Решение / параметры для агента (необязательно) - напишите своими словами ваше решение, условие или ограничение"
                value={noteValue}
                onChange={(e) => onNoteChange(e.target.value)}
                className="w-full flex-1 rounded-lg border border-[#E5E1F0] bg-[#FFFFFF] px-3 py-2 text-base sm:text-xs text-[#171522] placeholder-[#87829E] outline-none focus:border-[#7D30EF]"
              />
              <div className="flex shrink-0 items-center gap-2">
                <button
                  type="button"
                  disabled={isBusy || (Boolean(defaultDecision) && trimmedNote.length === 0)}
                  onClick={onSubmit}
                  className="rounded-lg bg-[#171522] px-3.5 py-2 text-xs font-medium text-[#FFFFFF] transition-colors hover:bg-[#2F2B42] disabled:opacity-40"
                >
                  {freeTextSubmitLabel}
                </button>
                {isEditing && onCancelEdit ? (
                  <button
                    type="button"
                    disabled={isBusy}
                    onClick={onCancelEdit}
                    className="rounded-lg border border-[#E5E1F0] bg-[#FFFFFF] px-3 py-2 text-xs font-medium text-[#171522] transition-colors hover:border-[#7D30EF] disabled:opacity-50"
                  >
                    Отмена
                  </button>
                ) : null}
              </div>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}
