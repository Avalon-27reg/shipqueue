"use client";

import { useEffect, useMemo, useState } from "react";
import {
  MANUAL_PACKAGE_TRANSITIONS,
  type PackageRunStatus,
  type PremergeVerdict,
  type PublicRunArtifactDto
} from "@shipqueue/contracts";
import type { AdminExternalGateDto, AdminPackageItemDto } from "../../lib/admin-service";
import { AdminGateCard, IMMUTABLE_GATE_STATUSES } from "./admin-gate-card";
import {
  buildChecklistRevisionComment,
  deriveChecklistSteps,
  formatBytes,
  formatDurationMs,
  formatShortSha,
  formatTimeShort,
  formatTokenCount,
  getAvailableRunActions,
  getStatusBadgeClasses,
  resolveAdminStageUrl,
  STATUS_LABELS_RU,
  type ChecklistItemState,
  type ChecklistReviewItem
} from "./admin-format";

interface PendingDestructiveConfirm {
  runId: string;
  commitSha: string;
  confirmNonce: string;
  expiresAt: string;
}

interface AdminRunDetailProps {
  pkg: AdminPackageItemDto;
  projectName?: string;
  projectSlug: string;
  csrfToken: string;
  initialActionError?: string | null;
  initialActionSuccess?: string | null;
  initialPendingManualConfirm?: PackageRunStatus | null;
  onActionCompleted: () => Promise<void>;
  onAuthExpired: () => void;
}

function verdictBadgeClasses(status: string): string {
  if (status === "pass") return "bg-[#EDF3EC] text-[#2E5A32] border-[#CFE1CD]";
  if (status === "fail") return "bg-[#FDEBEC] text-[#9F2F2D] border-[#F0C8CA]";
  return "bg-[#FBF3DB] text-[#8A5A00] border-[#EDE0B5]";
}

function verdictLabel(status: string): string {
  if (status === "pass") return "Проходит";
  if (status === "fail") return "Не проходит";
  return "Не проверено";
}

function renderVerdictRows(verdict: PremergeVerdict) {
  return [
    { key: "regression", title: "Регрессия", item: verdict.regression },
    { key: "side_effects", title: "Побочные эффекты", item: verdict.side_effects },
    { key: "think_ahead", title: "На шаг вперёд", item: verdict.think_ahead },
    { key: "compatibility", title: "Совместимость", item: verdict.compatibility }
  ];
}

export function AdminRunDetail({
  pkg,
  projectName,
  projectSlug,
  csrfToken,
  initialActionError = null,
  initialActionSuccess = null,
  initialPendingManualConfirm = null,
  onActionCompleted,
  onAuthExpired
}: AdminRunDetailProps) {
  const run = pkg.latest_run;
  const verdict = run?.premerge_verdict_json ?? null;
  const checklistSteps = useMemo(
    () => deriveChecklistSteps(verdict, pkg.title),
    [verdict, pkg.title]
  );

  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(initialActionError);
  const [actionSuccess, setActionSuccess] = useState<string | null>(initialActionSuccess);
  const [stepStates, setStepStates] = useState<Record<number, ChecklistItemState>>({});
  const [stepNotes, setStepNotes] = useState<Record<number, string>>({});
  const [generalRevisionNote, setGeneralRevisionNote] = useState("");
  const [ownerInputReply, setOwnerInputReply] = useState("");
  const [detailGateNotes, setDetailGateNotes] = useState<Record<string, string>>({});
  const [editingGateIds, setEditingGateIds] = useState<Record<string, boolean>>({});
  const [busyDetailGateId, setBusyDetailGateId] = useState<string | null>(null);
  const [pendingConfirm, setPendingConfirm] = useState<PendingDestructiveConfirm | null>(null);
  const [lightboxArtifact, setLightboxArtifact] = useState<PublicRunArtifactDto | null>(null);
  const [inlinePlanDraft, setInlinePlanDraft] = useState<string>(pkg.inline_plan_md ?? "");
  const [busyManualStatus, setBusyManualStatus] = useState<PackageRunStatus | null>(null);
  const [pendingManualConfirm, setPendingManualConfirm] = useState<PackageRunStatus | null>(
    initialPendingManualConfirm
  );

  useEffect(() => {
    setInlinePlanDraft(pkg.inline_plan_md ?? "");
  }, [pkg.id, pkg.inline_plan_md]);

  useEffect(() => {
    setPendingManualConfirm(null);
  }, [pkg.id, pkg.status]);

  useEffect(() => {
    setActionError(null);
    setActionSuccess(null);
    setPendingConfirm(null);
    setStepStates({});
    setStepNotes({});
    setGeneralRevisionNote("");
  }, [pkg.id, run?.id, run?.head_commit_sha]);

  useEffect(() => {
    setOwnerInputReply("");
  }, [pkg.id, run?.id]);

  useEffect(() => {
    setEditingGateIds({});
    setDetailGateNotes({});
  }, [pkg.id, run?.id]);

  const openQuestions = useMemo(() => run?.open_questions ?? [], [run?.open_questions]);
  const savedOwnerInput = useMemo(() => {
    const cp = run?.checkpoints.find((c) => c.step_key === "owner_input");
    return typeof cp?.payload_json?.response === "string" ? cp.payload_json.response.trim() : "";
  }, [run?.checkpoints]);

  const canMutateGates =
    !IMMUTABLE_GATE_STATUSES.has(run?.status ?? pkg.status) &&
    !IMMUTABLE_GATE_STATUSES.has(pkg.status);

  async function handleSatisfyPackageGate(
    gate: AdminExternalGateDto,
    isEditingExisting = false
  ) {
    if (busyDetailGateId) return;
    setBusyDetailGateId(gate.id);
    setActionError(null);
    setActionSuccess(null);
    const note = (detailGateNotes[gate.id] ?? "").trim();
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
              : isEditingExisting
                ? { resolution_note: null }
                : {})
        })
      });
      if (res.status === 401) {
        onAuthExpired();
        return;
      }
      const data = (await res.json().catch(() => ({}))) as { error?: string };
      if (!res.ok) {
        setActionError(data.error ?? `Не удалось закрыть гейт (${res.status})`);
        return;
      }
      setDetailGateNotes((prev) => {
        const copy = { ...prev };
        delete copy[gate.id];
        return copy;
      });
      setEditingGateIds((prev) => {
        const copy = { ...prev };
        delete copy[gate.id];
        return copy;
      });
      setActionSuccess("Решение по внешнему гейту сохранено");
      await onActionCompleted();
    } catch {
      setActionError("Ошибка сети при закрытии внешнего гейта");
    } finally {
      setBusyDetailGateId(null);
    }
  }

  const checklistReviewItems: ChecklistReviewItem[] = useMemo(
    () =>
      checklistSteps.map((step, idx) => ({
        title: step.title,
        path: step.path ?? null,
        state: stepStates[idx] ?? "pending",
        note: stepNotes[idx] ?? ""
      })),
    [checklistSteps, stepStates, stepNotes]
  );

  const issueCount = useMemo(
    () => checklistReviewItems.filter((item) => item.state === "issue").length,
    [checklistReviewItems]
  );
  const okCount = useMemo(
    () => checklistReviewItems.filter((item) => item.state === "ok").length,
    [checklistReviewItems]
  );
  const compiledRevisionComment = useMemo(
    () => buildChecklistRevisionComment(checklistReviewItems, generalRevisionNote),
    [checklistReviewItems, generalRevisionNote]
  );

  async function submitDecision(
    action: string,
    extra: Record<string, unknown> = {},
    successText?: string
  ) {
    if (!run || busyAction) return;
    setBusyAction(action);
    setActionError(null);
    setActionSuccess(null);

    try {
      const res = await fetch("/api/admin/runs/decide", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-csrf-token": csrfToken
        },
        body: JSON.stringify({
          run_id: run.id,
          action,
          idempotency_key: `admin-ui-${run.id}-${action}-${Date.now()}`,
          ...extra
        })
      });

      if (res.status === 401) {
        onAuthExpired();
        return;
      }

      const data = (await res.json().catch(() => ({}))) as {
        code?: string;
        error?: string;
        confirm_nonce?: string;
        expires_at?: string;
      };

      if (
        res.status === 409 &&
        data.code === "DESTRUCTIVE_CONFIRMATION_REQUIRED" &&
        data.confirm_nonce
      ) {
        setPendingConfirm({
          runId: run.id,
          commitSha: String(extra.expected_commit_sha ?? run.head_commit_sha ?? ""),
          confirmNonce: data.confirm_nonce,
          expiresAt: data.expires_at ?? ""
        });
        setActionError(
          "Пакет помечен как необратимое изменение. Подтвердите выкат вторым шагом ниже."
        );
        return;
      }

      if (!res.ok) {
        setActionError(data.error ?? `Ошибка действия (${res.status})`);
        return;
      }

      setPendingConfirm(null);
      if (action === "request_revision") {
        setStepStates({});
        setStepNotes({});
        setGeneralRevisionNote("");
      }
      if (action === "submit_owner_input") setOwnerInputReply("");
      setActionSuccess(successText ?? "Решение применено");
      await onActionCompleted();
    } catch {
      setActionError("Ошибка сети при отправке решения");
    } finally {
      setBusyAction(null);
    }
  }

  const {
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
  } = getAvailableRunActions(run, { projectSlug, packageKey: pkg.key });

  const primaryStageUrl = resolveAdminStageUrl(run?.stage_url, verdict?.check_path ?? null);
  const passedVerdictCount = verdict
    ? renderVerdictRows(verdict).filter((r) => r.item.status === "pass").length
    : 0;
  const manualTargets = !run ? MANUAL_PACKAGE_TRANSITIONS[pkg.status] : [];

  function manualTransitionLabel(status: PackageRunStatus): string {
    switch (status) {
      case "QUEUED":
        return "В очередь";
      case "EXECUTING":
        return "В работу";
      case "SHIPPED":
        return "Сделано (выкачено)";
      case "PAUSED":
        return "На паузу";
      case "CANCELLED":
        return "Отменить пакет";
      default:
        return STATUS_LABELS_RU[status];
    }
  }

  async function submitManualStatus(toStatus: PackageRunStatus) {
    if (busyManualStatus) return;
    setBusyManualStatus(toStatus);
    setActionError(null);
    setActionSuccess(null);
    try {
      const payload: Record<string, unknown> = {
        to_status: toStatus
      };
      if (pkg.status === "DRAFT" && toStatus === "QUEUED") {
        payload.inline_plan_md = inlinePlanDraft;
      }

      const res = await fetch(
        `/api/admin/packages/${encodeURIComponent(pkg.id)}/manual-status`,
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
        setActionError(data.error ?? `Не удалось сменить статус (${res.status})`);
        return;
      }

      setPendingManualConfirm(null);
      setActionSuccess(`Статус пакета обновлён: ${STATUS_LABELS_RU[toStatus]}`);
      await onActionCompleted();
    } catch {
      setActionError("Ошибка сети при ручном переходе пакета");
    } finally {
      setBusyManualStatus(null);
    }
  }

  return (
    <section
      id="owner-package-desk"
      aria-label="Детали выбранного пакета"
      className="rounded-xl border border-[#E5E2DC] bg-[#FFFFFF] p-4 sm:p-6"
    >
      {/* Header */}
      <div className="flex flex-wrap items-start justify-between gap-4 border-b border-[#E5E2DC] pb-4">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            {projectName ? (
              <span className="text-xs font-medium text-[#6B6862]">{projectName}</span>
            ) : null}
            <span className="font-mono-tabular rounded border border-[#E5E2DC] bg-[#FAF9F7] px-2 py-0.5 text-xs text-[#6B6862]">
              {pkg.key}
            </span>
            <span
              className={`inline-flex items-center rounded-md border px-2 py-0.5 text-xs font-medium ${getStatusBadgeClasses(
                run?.status ?? pkg.status
              )}`}
            >
              {STATUS_LABELS_RU[run?.status ?? pkg.status]}
            </span>
            {pkg.destructive_gate ? (
              <span className="inline-flex items-center rounded-md border border-[#F0C8CA] bg-[#FDEBEC] px-2 py-0.5 text-xs font-medium text-[#9F2F2D]">
                Необратимые изменения
              </span>
            ) : null}
            {run?.has_contract_migration ? (
              <span className="inline-flex items-center rounded-md border border-[#F0C8CA] bg-[#FDEBEC] px-2 py-0.5 text-xs font-medium text-[#9F2F2D]">
                Contract-миграция (ручной runbook)
              </span>
            ) : null}
          </div>
          <h3 className="mt-2 text-lg font-medium tracking-[-0.01em] text-[#1A1918]">
            {pkg.title}
          </h3>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {primaryStageUrl ? (
            <a
              href={primaryStageUrl}
              target="_blank"
              rel="noreferrer"
              className="inline-flex items-center gap-1.5 rounded-md border border-[#1A1918] bg-[#FFFFFF] px-3.5 py-2 text-xs font-medium text-[#1A1918] transition-colors hover:bg-[#FAF9F7]"
            >
              Открыть стенд
            </a>
          ) : null}
          {run?.head_commit_sha ? (
            <span className="font-mono-tabular rounded-md border border-[#E5E2DC] bg-[#FAF9F7] px-2.5 py-2 text-xs text-[#6B6862]">
              {formatShortSha(run.head_commit_sha)}
            </span>
          ) : null}
        </div>
      </div>

      {pkg.external_gates.length > 0 ? (
        <div
          data-package-external-gates
          className="mt-4 space-y-2.5 rounded-lg border border-[#E5E2DC] bg-[#FAF9F7]/70 p-3.5"
        >
          <h4 className="text-xs font-medium text-[#1A1918]">
            Вопросы и внешние гейты пакета ({pkg.external_gates.length})
          </h4>
          <div className="space-y-2">
            {pkg.external_gates.map((gate) => {
              const isEditing = Boolean(editingGateIds[gate.id]);
              return (
                <AdminGateCard
                  key={gate.id}
                  gate={gate}
                  noteValue={detailGateNotes[gate.id] ?? ""}
                  onNoteChange={(next) =>
                    setDetailGateNotes((prev) => ({ ...prev, [gate.id]: next }))
                  }
                  onSubmit={() =>
                    void handleSatisfyPackageGate(gate, gate.status === "satisfied")
                  }
                  isBusy={busyDetailGateId === gate.id}
                  canMutate={canMutateGates}
                  allowEditSatisfied={canMutateGates}
                  isEditing={isEditing}
                  onStartEdit={() => {
                    setDetailGateNotes((prev) => ({
                      ...prev,
                      [gate.id]: gate.resolution_note ?? ""
                    }));
                    setEditingGateIds((prev) => ({ ...prev, [gate.id]: true }));
                  }}
                  onCancelEdit={() => {
                    setEditingGateIds((prev) => {
                      const copy = { ...prev };
                      delete copy[gate.id];
                      return copy;
                    });
                    setDetailGateNotes((prev) => {
                      const copy = { ...prev };
                      delete copy[gate.id];
                      return copy;
                    });
                  }}
                />
              );
            })}
          </div>
        </div>
      ) : null}

      {/* Action feedback banners (shown for both active runs and QUEUED packages without run) */}
      {actionError ? (
        <div
          role="alert"
          className="mt-4 rounded-lg border border-[#F0C8CA] bg-[#FDEBEC] px-4 py-3 text-xs text-[#9F2F2D]"
        >
          {actionError}
        </div>
      ) : null}
      {actionSuccess ? (
        <div
          role="status"
          className="mt-4 rounded-lg border border-[#CFE1CD] bg-[#EDF3EC] px-4 py-3 text-xs text-[#2E5A32]"
        >
          {actionSuccess}
        </div>
      ) : null}

      {!run ? (
        <div className="mt-4 space-y-4">
          <p className="text-sm text-[#6B6862]">
            Запуск по этому пакету ещё не стартовал. Пакет ожидает в очереди.
          </p>

          {manualTargets.length > 0 ? (
            <div
              data-manual-package-controls="true"
              className="space-y-3 rounded-lg border border-[#E5E2DC] bg-[#FAF9F7] p-4"
            >
              <div>
                <h4 className="text-xs font-medium text-[#1A1918]">
                  Ручное управление статусом пакета
                </h4>
                <p className="mt-0.5 text-xs text-[#6B6862]">
                  Доступные переходы без активного запуска раннера.
                </p>
              </div>

              {pkg.status === "DRAFT" ? (
                <div>
                  <label
                    htmlFor="manual-inline-plan-md"
                    className="block text-xs font-medium text-[#1A1918]"
                  >
                    План пакета (inline_plan_md, перед постановкой DRAFT → QUEUED)
                  </label>
                  <textarea
                    id="manual-inline-plan-md"
                    rows={5}
                    value={inlinePlanDraft}
                    onChange={(e) => setInlinePlanDraft(e.target.value)}
                    placeholder="# План&#10;- [ ] Фаза 1. Реализация"
                    className="font-mono-tabular mt-1.5 w-full rounded-md border border-[#E5E2DC] bg-[#FFFFFF] px-3 py-2 text-xs text-[#1A1918] outline-none focus:border-[#1A1918]"
                  />
                </div>
              ) : null}

              <div className="flex flex-wrap items-center gap-2">
                {manualTargets.map((targetStatus) => (
                  <button
                    key={targetStatus}
                    type="button"
                    data-manual-transition={targetStatus}
                    disabled={busyManualStatus !== null}
                    onClick={() => {
                      if (targetStatus === "CANCELLED" || targetStatus === "SHIPPED") {
                        setPendingManualConfirm(targetStatus);
                      } else {
                        void submitManualStatus(targetStatus);
                      }
                    }}
                    className={
                      targetStatus === "CANCELLED"
                        ? "rounded-md border border-[#F0C8CA] bg-[#FFFFFF] px-3 py-2 text-xs font-medium text-[#9F2F2D] transition-colors hover:bg-[#FDEBEC] disabled:opacity-50"
                        : targetStatus === "QUEUED" || targetStatus === "SHIPPED"
                          ? "rounded-md bg-[#1A1918] px-3.5 py-2 text-xs font-medium text-[#FFFFFF] transition-colors hover:bg-[#33312E] disabled:opacity-50"
                          : "rounded-md border border-[#E5E2DC] bg-[#FFFFFF] px-3 py-2 text-xs font-medium text-[#1A1918] transition-colors hover:border-[#1A1918] disabled:opacity-50"
                    }
                  >
                    {busyManualStatus === targetStatus
                      ? "Сохранение..."
                      : manualTransitionLabel(targetStatus)}
                  </button>
                ))}
              </div>

              {pendingManualConfirm && manualTargets.includes(pendingManualConfirm) ? (
                <div
                  data-confirm-manual-transition={pendingManualConfirm}
                  className={`flex flex-wrap items-center justify-between gap-2 rounded-md border px-3.5 py-2.5 text-xs ${
                    pendingManualConfirm === "CANCELLED"
                      ? "border-[#F0C8CA] bg-[#FDEBEC] text-[#9F2F2D]"
                      : "border-[#CFE1CD] bg-[#EDF3EC] text-[#2E5A32]"
                  }`}
                >
                  <span>
                    {pendingManualConfirm === "CANCELLED"
                      ? "Отменить пакет? Привязанные обращения портала будут отвязаны от очереди."
                      : "Отметить пакет сделанным? Привязанные обращения закроются и отправят уведомления подписчикам."}
                  </span>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      disabled={busyManualStatus !== null}
                      onClick={() => void submitManualStatus(pendingManualConfirm)}
                      className={`rounded-md px-3 py-1.5 font-medium text-[#FFFFFF] disabled:opacity-50 ${
                        pendingManualConfirm === "CANCELLED"
                          ? "bg-[#9F2F2D] hover:bg-[#7F2321]"
                          : "bg-[#2E5A32] hover:bg-[#234526]"
                      }`}
                    >
                      {pendingManualConfirm === "CANCELLED"
                        ? "Подтвердить отмену пакета"
                        : "Подтвердить выкат (Сделано)"}
                    </button>
                    <button
                      type="button"
                      onClick={() => setPendingManualConfirm(null)}
                      className="rounded-md border border-[#E5E2DC] bg-[#FFFFFF] px-3 py-1.5 text-[#6B6862]"
                    >
                      Отмена
                    </button>
                  </div>
                </div>
              ) : null}
            </div>
          ) : null}
        </div>
      ) : (
        <div className="mt-5 space-y-6">
          {/* 1. Interactive Acceptance Checklist & Human Summary */}
          {verdict?.human_summary || checklistSteps.length > 0 ? (
            <div className="space-y-4">
              {verdict?.human_summary && (verdict.check_steps?.length ?? 0) > 0 ? (
                <div className="rounded-lg border border-[#E5E2DC] bg-[#FAF9F7] p-4">
                  <p className="text-xs font-medium text-[#6B6862]">Что изменилось</p>
                  <p className="mt-1.5 text-sm leading-relaxed text-[#1A1918]">
                    {verdict.human_summary}
                  </p>
                </div>
              ) : null}

              {checklistSteps.length > 0 ? (
                <div className="space-y-3" data-acceptance-checklist>
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <h4 className="text-sm font-medium text-[#1A1918]">Чек-лист приёмки</h4>
                    <span className="font-mono-tabular text-xs text-[#6B6862]">
                      Проверено: {okCount}/{checklistSteps.length}
                      {issueCount > 0 ? ` · Замечаний: ${issueCount}` : ""}
                    </span>
                  </div>

                  <div className="divide-y divide-[#E5E2DC] rounded-lg border border-[#E5E2DC] bg-[#FFFFFF]">
                    {checklistSteps.map((step, idx) => {
                      const state = stepStates[idx] ?? "pending";
                      const note = stepNotes[idx] ?? "";
                      const stepUrl = resolveAdminStageUrl(run.stage_url, step.path ?? null);

                      return (
                        <div key={`${step.title}-${idx}`} className="p-4">
                          <div className="flex flex-wrap items-start justify-between gap-3">
                            <div className="min-w-0 flex-1">
                              <div className="flex flex-wrap items-center gap-2">
                                <span className="font-mono-tabular text-xs text-[#8C8880]">
                                  {String(idx + 1).padStart(2, "0")}
                                </span>
                                <span className="text-sm font-medium text-[#1A1918]">
                                  {step.title}
                                </span>
                                {step.path ? (
                                  <span className="font-mono-tabular text-xs text-[#8C8880]">
                                    {step.path}
                                  </span>
                                ) : null}
                              </div>
                              <p className="mt-2 text-xs leading-relaxed text-[#1A1918]">
                                <span className="font-medium text-[#6B6862]">Что сделать: </span>
                                {step.instruction}
                              </p>
                              <p className="mt-1 text-xs leading-relaxed text-[#6B6862]">
                                <span className="font-medium text-[#6B6862]">Ожидается: </span>
                                {step.expected}
                              </p>
                            </div>

                            <div className="flex flex-wrap items-center gap-2">
                              {stepUrl ? (
                                <a
                                  href={stepUrl}
                                  target="_blank"
                                  rel="noreferrer"
                                  className="rounded-md border border-[#E5E2DC] bg-[#FAF9F7] px-2.5 py-1.5 text-xs font-medium text-[#1A1918] transition-colors hover:border-[#1A1918]"
                                >
                                  Открыть экран
                                </a>
                              ) : null}
                              {canRequestRevision ? (
                                <>
                                  <button
                                    type="button"
                                    onClick={() =>
                                      setStepStates((prev) => ({
                                        ...prev,
                                        [idx]: prev[idx] === "ok" ? "pending" : "ok"
                                      }))
                                    }
                                    className={`rounded-md border px-2.5 py-1.5 text-xs font-medium transition-colors ${
                                      state === "ok"
                                        ? "border-[#CFE1CD] bg-[#EDF3EC] text-[#2E5A32]"
                                        : "border-[#E5E2DC] bg-[#FFFFFF] text-[#1A1918] hover:border-[#1A1918]"
                                    }`}
                                  >
                                    ОК
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() =>
                                      setStepStates((prev) => ({
                                        ...prev,
                                        [idx]: prev[idx] === "issue" ? "pending" : "issue"
                                      }))
                                    }
                                    className={`rounded-md border px-2.5 py-1.5 text-xs font-medium transition-colors ${
                                      state === "issue"
                                        ? "border-[#F0C8CA] bg-[#FDEBEC] text-[#9F2F2D]"
                                        : "border-[#E5E2DC] bg-[#FFFFFF] text-[#1A1918] hover:border-[#9F2F2D]"
                                    }`}
                                  >
                                    Есть проблема
                                  </button>
                                </>
                              ) : null}
                            </div>
                          </div>

                          {state === "issue" && canRequestRevision ? (
                            <div className="mt-3">
                              <textarea
                                rows={2}
                                value={note}
                                onChange={(e) =>
                                  setStepNotes((prev) => ({ ...prev, [idx]: e.target.value }))
                                }
                                placeholder="Опишите, что работает не так - этот пункт автоматически уйдёт агенту в правки"
                                className="w-full rounded-md border border-[#F0C8CA] bg-[#FAF9F7] px-3 py-2 text-base sm:text-xs text-[#1A1918] outline-none focus:border-[#9F2F2D]"
                              />
                            </div>
                          ) : null}
                        </div>
                      );
                    })}
                  </div>
                </div>
              ) : null}
            </div>
          ) : null}

          {/* 2. Owner Decision Bar (right after checklist, zero buried scroll) */}
          <div className="rounded-lg border border-[#E5E2DC] bg-[#FAF9F7]/70 p-4">
            <h4 className="text-sm font-medium text-[#1A1918]">Решение владельца</h4>

            {/* 2-step confirmation panel for destructive_gate */}
            {pendingConfirm && pendingConfirm.runId === run.id ? (
              <div className="mt-3 rounded-lg border border-[#F0C8CA] bg-[#FDEBEC] p-4">
                <p className="text-xs font-medium text-[#9F2F2D]">
                  Подтверждение необратимого выката в прод (шаг 2 из 2)
                </p>
                <p className="mt-1 font-mono-tabular text-xs text-[#6B6862]">
                  Коммит: {formatShortSha(pendingConfirm.commitSha)} · Код действует до{" "}
                  {formatTimeShort(pendingConfirm.expiresAt)}
                </p>
                <div className="mt-3 flex flex-wrap gap-2">
                  <button
                    type="button"
                    disabled={busyAction !== null}
                    onClick={() =>
                      submitDecision(
                        "ship",
                        {
                          expected_commit_sha: pendingConfirm.commitSha,
                          confirm_nonce: pendingConfirm.confirmNonce
                        },
                        "Выкат в прод подтверждён"
                      )
                    }
                    className="rounded-md bg-[#9F2F2D] px-3.5 py-2 text-xs font-medium text-[#FFFFFF] transition-colors hover:bg-[#7F2321] disabled:opacity-50"
                  >
                    Подтвердить выкат в прод
                  </button>
                  <button
                    type="button"
                    disabled={busyAction !== null}
                    onClick={() => setPendingConfirm(null)}
                    className="rounded-md border border-[#E5E2DC] bg-[#FFFFFF] px-3.5 py-2 text-xs font-medium text-[#1A1918] transition-colors hover:bg-[#FAF9F7]"
                  >
                    Отмена
                  </button>
                </div>
              </div>
            ) : null}

            {/* Owner input box */}
            {canSubmitOwnerInput ? (
              <div className="mt-3 rounded-lg border border-[#EDE0B5] bg-[#FBF3DB]/60 p-3.5">
                {openQuestions.length > 0 ? (
                  <div className="mb-3" data-audit-open-questions>
                    <p className="text-xs font-medium text-[#1A1918]">Вопросы аудита:</p>
                    <ol className="mt-1.5 list-decimal space-y-1 pl-5 text-xs leading-relaxed text-[#1A1918]">
                      {openQuestions.map((q, qIdx) => (
                        <li key={`${qIdx}-${q.slice(0, 24)}`}>{q}</li>
                      ))}
                    </ol>
                  </div>
                ) : null}
                {savedOwnerInput ? (
                  <div className="mb-3 rounded border border-[#E5E2DC] bg-[#FFFFFF] px-3 py-2 text-xs">
                    <span className="font-medium text-[#6B6862]">Предыдущий ответ владельца: </span>
                    <span className="text-[#1A1918]">{savedOwnerInput}</span>
                  </div>
                ) : null}
                <label
                  htmlFor="owner-input-textarea"
                  className="block text-xs font-medium text-[#1A1918]"
                >
                  Ответ владельца на вопросы аудита
                </label>
                <textarea
                  id="owner-input-textarea"
                  rows={3}
                  value={ownerInputReply}
                  onChange={(e) => setOwnerInputReply(e.target.value)}
                  placeholder="Укажите решение или уточнение для продолжения аудита"
                  className="mt-1.5 w-full rounded-md border border-[#E5E2DC] bg-[#FFFFFF] px-3 py-2 text-base sm:text-xs text-[#1A1918] outline-none focus:border-[#1A1918]"
                />
                <button
                  type="button"
                  disabled={busyAction !== null || !ownerInputReply.trim()}
                  onClick={() =>
                    submitDecision(
                      "submit_owner_input",
                      { comment: ownerInputReply.trim() },
                      "Ответ передан в аудит"
                    )
                  }
                  className="mt-2 rounded-md bg-[#1A1918] px-3.5 py-2 text-xs font-medium text-[#FFFFFF] transition-colors hover:bg-[#33312E] disabled:opacity-50"
                >
                  Ответить
                </button>
              </div>
            ) : savedOwnerInput ? (
              <div
                data-saved-owner-input
                className="mt-3 rounded-lg border border-[#E5E2DC] bg-[#FFFFFF] px-3.5 py-2.5 text-xs"
              >
                <span className="font-medium text-[#6B6862]">Сохранённый ответ владельца: </span>
                <span className="text-[#1A1918]">{savedOwnerInput}</span>
              </div>
            ) : null}

            {/* General revision note (combines with checklist issues automatically) */}
            {canRequestRevision ? (
              <div className="mt-3">
                <label
                  htmlFor="revision-comment-textarea"
                  className="block text-xs text-[#6B6862]"
                >
                  Общий комментарий к правкам (необязательно, объединяется с пунктами чек-листа)
                </label>
                <input
                  id="revision-comment-textarea"
                  type="text"
                  value={generalRevisionNote}
                  onChange={(e) => setGeneralRevisionNote(e.target.value)}
                  placeholder="Если нашли что поправить помимо пунктов выше, напишите сюда"
                  className="mt-1.5 w-full rounded-md border border-[#E5E2DC] bg-[#FFFFFF] px-3 py-2 text-base sm:text-xs text-[#1A1918] outline-none focus:border-[#1A1918]"
                />
              </div>
            ) : null}

            <div className="mt-4 flex flex-wrap items-center gap-2">
              {canShip ? (
                <button
                  type="button"
                  disabled={busyAction !== null}
                  onClick={() =>
                    submitDecision(
                      "ship",
                      { expected_commit_sha: run.head_commit_sha },
                      "Выкат в прод поставлен в работу"
                    )
                  }
                  className="rounded-md bg-[#1A1918] px-4 py-2 text-xs font-medium text-[#FFFFFF] transition-colors hover:bg-[#33312E] disabled:opacity-50"
                >
                  В прод
                </button>
              ) : null}

              {canRequestRevision ? (
                <button
                  type="button"
                  disabled={busyAction !== null || !compiledRevisionComment}
                  onClick={() =>
                    submitDecision(
                      "request_revision",
                      { comment: compiledRevisionComment },
                      "Правки по чек-листу отправлены агенту в работу"
                    )
                  }
                  className="rounded-md border border-[#1A1918] bg-[#FFFFFF] px-3.5 py-2 text-xs font-medium text-[#1A1918] transition-colors hover:bg-[#1A1918] hover:text-[#FFFFFF] disabled:border-[#E5E2DC] disabled:text-[#8C8880] disabled:hover:bg-[#FFFFFF]"
                >
                  {issueCount > 0
                    ? `Отправить правки в работу (${issueCount})`
                    : "Отправить правки в работу"}
                </button>
              ) : null}

              {canApproveExpand ? (
                <button
                  type="button"
                  disabled={busyAction !== null}
                  onClick={() =>
                    submitDecision("apply_expand_migrations", {}, "Expand-миграции разрешены")
                  }
                  className="rounded-md bg-[#1A1918] px-3.5 py-2 text-xs font-medium text-[#FFFFFF] transition-colors hover:bg-[#33312E] disabled:opacity-50"
                >
                  Разрешить expand-миграции
                </button>
              ) : null}

              {canApproveProtected ? (
                <button
                  type="button"
                  disabled={busyAction !== null}
                  onClick={() =>
                    submitDecision(
                      "approve_protected_paths",
                      { expected_commit_sha: run.head_commit_sha },
                      "Защищённые пути одобрены"
                    )
                  }
                  className="rounded-md bg-[#1A1918] px-3.5 py-2 text-xs font-medium text-[#FFFFFF] transition-colors hover:bg-[#33312E] disabled:opacity-50"
                >
                  Одобрить защищённые файлы
                </button>
              ) : null}

              {canResume ? (
                <button
                  type="button"
                  disabled={busyAction !== null}
                  onClick={() => submitDecision("resume", {}, "Запуск возобновлён")}
                  className="rounded-md bg-[#1A1918] px-3.5 py-2 text-xs font-medium text-[#FFFFFF] transition-colors hover:bg-[#33312E] disabled:opacity-50"
                >
                  Возобновить
                </button>
              ) : null}

              {canRetry ? (
                <button
                  type="button"
                  disabled={busyAction !== null}
                  onClick={() => submitDecision("retry", {}, "Запуск возвращён в повтор")}
                  className="rounded-md border border-[#E5E2DC] bg-[#FFFFFF] px-3 py-2 text-xs font-medium text-[#1A1918] transition-colors hover:border-[#1A1918] disabled:opacity-50"
                >
                  Повторить шаг
                </button>
              ) : null}

              {canRescope ? (
                <button
                  type="button"
                  disabled={busyAction !== null}
                  onClick={() =>
                    submitDecision("rescope_restart", {}, "Создана новая попытка с переаудитом")
                  }
                  className="rounded-md border border-[#E5E2DC] bg-[#FFFFFF] px-3 py-2 text-xs font-medium text-[#1A1918] transition-colors hover:border-[#1A1918] disabled:opacity-50"
                >
                  Перезапуск с переаудитом
                </button>
              ) : null}

              {canMarkShipped ? (
                <button
                  type="button"
                  disabled={busyAction !== null}
                  onClick={() =>
                    submitDecision("mark_shipped", {}, "Запуск отмечен выкаченным в прод")
                  }
                  className="rounded-md bg-[#1A1918] px-3.5 py-2 text-xs font-medium text-[#FFFFFF] transition-colors hover:bg-[#33312E] disabled:opacity-50"
                >
                  Отметить выкаченным в прод
                </button>
              ) : null}

              {canRollback ? (
                <button
                  type="button"
                  disabled={busyAction !== null}
                  onClick={() => submitDecision("rollback", {}, "Зафиксирован откат")}
                  className="rounded-md border border-[#F0C8CA] bg-[#FDEBEC] px-3 py-2 text-xs font-medium text-[#9F2F2D] transition-colors hover:border-[#9F2F2D] disabled:opacity-50"
                >
                  Откатить
                </button>
              ) : null}

              {canPause ? (
                <button
                  type="button"
                  disabled={busyAction !== null}
                  onClick={() => submitDecision("pause", {}, "Запуск поставлен на паузу")}
                  className="rounded-md border border-[#E5E2DC] bg-[#FFFFFF] px-3 py-2 text-xs font-medium text-[#1A1918] transition-colors hover:border-[#1A1918] disabled:opacity-50"
                >
                  Пауза
                </button>
              ) : null}

              {canCancel ? (
                <button
                  type="button"
                  disabled={busyAction !== null}
                  onClick={() => submitDecision("cancel", {}, "Запуск отменён")}
                  className="rounded-md border border-[#F0C8CA] bg-[#FFFFFF] px-3 py-2 text-xs font-medium text-[#9F2F2D] transition-colors hover:bg-[#FDEBEC] disabled:opacity-50"
                >
                  Отменить
                </button>
              ) : null}
            </div>
          </div>

          {/* 3. Screenshots (only when attached) */}
          {run.artifacts.length > 0 ? (
            <div>
              <h4 className="text-xs font-medium text-[#6B6862]">Скриншоты стенда</h4>
              <div className="mt-2 grid gap-3 sm:grid-cols-2">
                {run.artifacts.map((art) => (
                  <div
                    key={art.id}
                    className="overflow-hidden rounded-lg border border-[#E5E2DC] bg-[#FFFFFF]"
                  >
                    <button
                      type="button"
                      onClick={() => setLightboxArtifact(art)}
                      className="block w-full text-left focus:outline-none focus:ring-2 focus:ring-[#1A1918]"
                    >
                      <div className="flex items-center justify-between border-b border-[#E5E2DC] px-3 py-2 text-xs text-[#6B6862]">
                        <span>
                          {art.kind === "screenshot_desktop" ? "Десктоп" : "Мобильная версия"}
                        </span>
                        <span className="font-mono-tabular">
                          {formatBytes(art.size_bytes)} · {formatTimeShort(art.created_at)}
                        </span>
                      </div>
                      <img
                        src={`/api/admin/artifacts/${art.id}`}
                        alt={
                          art.kind === "screenshot_desktop"
                            ? "Скриншот стенда (десктоп)"
                            : "Скриншот стенда (мобильный)"
                        }
                        data-artifact-id={art.id}
                        className="max-h-56 w-full bg-[#FAF9F7] object-contain p-2"
                      />
                    </button>
                  </div>
                ))}
              </div>
            </div>
          ) : null}

          {/* 4. Collapsed Technical Details (PREMERGE evidence + Phase timeline + metadata) */}
          <details className="rounded-lg border border-[#E5E2DC] bg-[#FAF9F7]/50">
            <summary className="flex cursor-pointer list-none flex-wrap items-center justify-between gap-2 px-4 py-3 text-xs font-medium text-[#1A1918]">
              <span>Технические детали: PREMERGE и таймлайн фаз</span>
              <span className="font-mono-tabular text-[#6B6862]">
                {verdict
                  ? `PREMERGE ${passedVerdictCount}/4 · Планка ${verdict.floor_guard.status.toUpperCase()} · `
                  : ""}
                Фаз: {run.phases.length} · Попытка #{run.attempt_no}
              </span>
            </summary>

            <div className="space-y-5 border-t border-[#E5E2DC] p-4">
              <dl className="grid grid-cols-2 gap-x-6 gap-y-2 text-xs sm:grid-cols-4">
                <div>
                  <dt className="text-[#8C8880]">План</dt>
                  <dd className="font-mono-tabular truncate text-[#1A1918]">{pkg.plan_path}</dd>
                </div>
                <div>
                  <dt className="text-[#8C8880]">Попытка / правки</dt>
                  <dd className="font-mono-tabular text-[#1A1918]">
                    #{run.attempt_no} / rev {run.revision_no}
                  </dd>
                </div>
                <div>
                  <dt className="text-[#8C8880]">Пул / модель</dt>
                  <dd className="font-mono-tabular text-[#1A1918]">
                    {run.active_pool_id ?? "—"}
                    {run.active_model ? ` · ${run.active_model}` : ""}
                  </dd>
                </div>
                <div>
                  <dt className="text-[#8C8880]">Коммит стенда</dt>
                  <dd className="font-mono-tabular text-[#1A1918]">
                    {formatShortSha(run.stage_verified_sha ?? run.head_commit_sha)}
                  </dd>
                </div>
              </dl>

              {verdict ? (
                <div className="grid gap-2 sm:grid-cols-2">
                  {renderVerdictRows(verdict).map((row) => (
                    <div
                      key={row.key}
                      className="rounded-md border border-[#E5E2DC] bg-[#FFFFFF] p-3"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-xs font-medium text-[#1A1918]">{row.title}</span>
                        <span
                          className={`rounded border px-1.5 py-0.5 text-[11px] font-medium ${verdictBadgeClasses(
                            row.item.status
                          )}`}
                        >
                          {verdictLabel(row.item.status)}
                        </span>
                      </div>
                      <p className="mt-1.5 text-xs leading-relaxed text-[#6B6862]">
                        {row.item.evidence}
                      </p>
                    </div>
                  ))}
                  <div className="rounded-md border border-[#E5E2DC] bg-[#FFFFFF] p-3 sm:col-span-2">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-xs font-medium text-[#1A1918]">
                        Планка качества (floor_guard)
                      </span>
                      <span
                        className={`rounded border px-1.5 py-0.5 text-[11px] font-medium ${verdictBadgeClasses(
                          verdict.floor_guard.status
                        )}`}
                      >
                        {verdictLabel(verdict.floor_guard.status)} · exit{" "}
                        {verdict.floor_guard.exit_code}
                      </span>
                    </div>
                    {verdict.floor_guard.notes?.length ? (
                      <p className="mt-1 text-xs text-[#6B6862]">
                        {verdict.floor_guard.notes.join("; ")}
                      </p>
                    ) : null}
                  </div>
                </div>
              ) : null}

              {run.phases.length > 0 ? (
                <div className="overflow-x-auto rounded-lg border border-[#E5E2DC] bg-[#FFFFFF]">
                  <table className="w-full border-collapse text-left text-xs">
                    <thead>
                      <tr className="border-b border-[#E5E2DC] bg-[#FAF9F7] text-[#6B6862]">
                        <th className="px-3 py-2 font-medium">№</th>
                        <th className="px-3 py-2 font-medium">Фаза</th>
                        <th className="px-3 py-2 font-medium">Статус</th>
                        <th className="px-3 py-2 font-medium">Модель</th>
                        <th className="px-3 py-2 text-right font-medium">Время</th>
                        <th className="px-3 py-2 text-right font-medium">Вход. токены</th>
                        <th className="px-3 py-2 text-right font-medium">Выход. токены</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-[#E5E2DC]">
                      {run.phases.map((phase) => (
                        <tr key={phase.id} className="bg-[#FFFFFF]">
                          <td className="font-mono-tabular px-3 py-2 text-[#6B6862]">
                            {phase.phase_index}
                          </td>
                          <td className="px-3 py-2 text-[#1A1918]">{phase.title}</td>
                          <td className="px-3 py-2 text-[#6B6862]">{phase.status}</td>
                          <td className="font-mono-tabular px-3 py-2 text-[#6B6862]">
                            {phase.executor_model ?? "—"}
                          </td>
                          <td className="font-mono-tabular px-3 py-2 text-right text-[#1A1918]">
                            {formatDurationMs(phase.duration_ms)}
                          </td>
                          <td className="font-mono-tabular px-3 py-2 text-right text-[#1A1918]">
                            {formatTokenCount(phase.input_tokens)}
                          </td>
                          <td className="font-mono-tabular px-3 py-2 text-right text-[#1A1918]">
                            {formatTokenCount(phase.output_tokens)}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              ) : null}
            </div>
          </details>
        </div>
      )}

      {/* Lightbox modal for full-size PNG screenshot */}
      {lightboxArtifact ? (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Просмотр скриншота"
          onClick={() => setLightboxArtifact(null)}
          className="fixed inset-0 z-50 flex items-center justify-center bg-[#1A1918]/75 p-6"
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="max-h-[90vh] max-w-5xl overflow-auto rounded-xl border border-[#E5E2DC] bg-[#FFFFFF] p-4"
          >
            <div className="mb-3 flex items-center justify-between gap-4">
              <span className="text-sm font-medium text-[#1A1918]">
                {lightboxArtifact.kind === "screenshot_desktop"
                  ? "Скриншот стенда (десктоп)"
                  : "Скриншот стенда (мобильный)"}
              </span>
              <button
                type="button"
                onClick={() => setLightboxArtifact(null)}
                className="rounded-md border border-[#E5E2DC] px-2.5 py-1 text-xs text-[#1A1918] hover:border-[#1A1918]"
              >
                Закрыть
              </button>
            </div>
            <img
              src={`/api/admin/artifacts/${lightboxArtifact.id}`}
              alt="Увеличенный скриншот стенда"
              className="max-h-[78vh] w-auto rounded border border-[#E5E2DC]"
            />
          </div>
        </div>
      ) : null}
    </section>
  );
}
