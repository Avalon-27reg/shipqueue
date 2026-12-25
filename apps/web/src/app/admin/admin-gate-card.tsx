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
  };
  noteValue: string;
  onNoteChange: (next: string) => void;
  onSubmit: () => void;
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
    badgeClasses = "border-[#E5E2DC] bg-[#F4F2EE] text-[#6B6862]";
  } else if (blockingNow) {
    badgeLabel = "Держит старт пакета сейчас";
    badgeClasses = "border-[#EDE0B5] bg-[#FBF3DB] text-[#8A5A00]";
  } else {
    badgeLabel =
      waitingOnKeys.length > 0
        ? `Понадобится позже (после: ${waitingOnKeys.join(", ")})`
        : "Понадобится позже";
    badgeClasses = "border-[#E5E2DC] bg-[#F4F2EE] text-[#6B6862]";
  }

  const submitLabel = isBusy
    ? "Сохранение..."
    : trimmedNote.length > 0
      ? "Сохранить выбранное решение"
      : defaultDecision
        ? "Принять рекомендацию"
        : "Сохранить и закрыть гейт";

  const showEditor = canMutate && (gate.status === "pending" || isEditing);

  return (
    <div
      data-external-gate-id={gate.id}
      className="rounded-lg border border-[#E5E2DC] bg-[#FFFFFF] px-4 py-3 text-xs"
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0 flex-1">
          <p className="text-sm font-medium text-[#1A1918]">{gate.label}</p>
          {gate.package_key ? (
            <p className="mt-0.5 text-xs text-[#6B6862]">
              Пакет <span className="font-mono-tabular">{gate.package_key}</span>
              {gate.package_title ? ` - ${gate.package_title}` : ""}
            </p>
          ) : null}
        </div>
        <span className={`shrink-0 rounded border px-2 py-0.5 text-[11px] font-medium ${badgeClasses}`}>
          {badgeLabel}
        </span>
      </div>

      {description ? (
        <p className="mt-2 text-xs leading-relaxed text-[#6B6862]">
          <span className="font-medium text-[#1A1918]">Зачем это нужно: </span>
          {description}
        </p>
      ) : null}

      {gate.status === "satisfied" && (!canMutate || !isEditing) ? (
        <div className="mt-2 flex flex-wrap items-center justify-between gap-2">
          <p className="text-xs text-[#6B6862]">
            Решение:{" "}
            <span className="text-[#1A1918]">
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
              className="rounded-md border border-[#E5E2DC] bg-[#FAF9F7] px-2.5 py-1 text-xs font-medium text-[#1A1918] transition-colors hover:border-[#1A1918]"
            >
              Изменить решение
            </button>
          ) : null}
        </div>
      ) : null}

      {showEditor ? (
        <div className="mt-2.5 space-y-2.5">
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
                    className={`rounded-md border px-2.5 py-1.5 text-left text-xs transition-colors ${
                      isSelected
                        ? "border-[#1A1918] bg-[#FAF9F7] font-medium text-[#1A1918]"
                        : "border-[#E5E2DC] bg-[#FFFFFF] text-[#1A1918] hover:border-[#8C8880]"
                    }`}
                  >
                    {opt}
                  </button>
                );
              })}
            </div>
          ) : null}

          {defaultDecision ? (
            <p className="text-xs text-[#6B6862]">
              <span className="font-medium text-[#1A1918]">По умолчанию: </span>
              {defaultDecision}
            </p>
          ) : null}

          <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
            <input
              type="text"
              aria-label="Решение / параметры для агента (необязательно)"
              placeholder="Решение / параметры для агента (необязательно)"
              value={noteValue}
              onChange={(e) => onNoteChange(e.target.value)}
              className="w-full flex-1 rounded-md border border-[#E5E2DC] bg-[#FAF9F7] px-3 py-2 text-base sm:text-xs text-[#1A1918] outline-none focus:border-[#1A1918]"
            />
            <div className="flex shrink-0 items-center gap-2">
              <button
                type="button"
                disabled={isBusy}
                onClick={onSubmit}
                className="rounded-md bg-[#1A1918] px-3.5 py-2 text-xs font-medium text-[#FFFFFF] transition-colors hover:bg-[#33312E] disabled:opacity-50"
              >
                {submitLabel}
              </button>
              {isEditing && onCancelEdit ? (
                <button
                  type="button"
                  disabled={isBusy}
                  onClick={onCancelEdit}
                  className="rounded-md border border-[#E5E2DC] bg-[#FFFFFF] px-3 py-2 text-xs font-medium text-[#1A1918] transition-colors hover:border-[#1A1918] disabled:opacity-50"
                >
                  Отмена
                </button>
              ) : null}
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}
