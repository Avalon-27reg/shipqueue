"use client";

import { useEffect, useState } from "react";
import type { PremergeVerdict, PublicRunArtifactDto } from "@shipqueue/contracts";
import type { AdminPackageItemDto } from "../../lib/admin-service";
import {
  formatBytes,
  formatDurationMs,
  formatShortSha,
  formatTimeShort,
  formatTokenCount,
  getAvailableRunActions,
  getStatusBadgeClasses,
  STATUS_LABELS_RU
} from "./admin-format";

interface PendingDestructiveConfirm {
  runId: string;
  commitSha: string;
  confirmNonce: string;
  expiresAt: string;
}

interface AdminRunDetailProps {
  pkg: AdminPackageItemDto;
  projectSlug: string;
  csrfToken: string;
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

function isSafeHttpUrl(raw: string | null | undefined): boolean {
  if (!raw) return false;
  try {
    const parsed = new URL(raw);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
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
  projectSlug,
  csrfToken,
  onActionCompleted,
  onAuthExpired
}: AdminRunDetailProps) {
  const run = pkg.latest_run;
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [actionSuccess, setActionSuccess] = useState<string | null>(null);
  const [revisionComment, setRevisionComment] = useState("");
  const [ownerInputReply, setOwnerInputReply] = useState("");
  const [pendingConfirm, setPendingConfirm] = useState<PendingDestructiveConfirm | null>(null);
  const [lightboxArtifact, setLightboxArtifact] = useState<PublicRunArtifactDto | null>(null);

  useEffect(() => {
    setActionError(null);
    setActionSuccess(null);
    setPendingConfirm(null);
  }, [pkg.id, run?.id]);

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

      if (res.status === 409 && data.code === "DESTRUCTIVE_CONFIRMATION_REQUIRED" && data.confirm_nonce) {
        setPendingConfirm({
          runId: run.id,
          commitSha: String(extra.expected_commit_sha ?? run.head_commit_sha ?? ""),
          confirmNonce: data.confirm_nonce,
          expiresAt: data.expires_at ?? ""
        });
        setActionError(
          "Пакет помечен как необратимое изменение (destructive_gate). Подтвердите выкат вторым шагом."
        );
        return;
      }

      if (!res.ok) {
        setActionError(data.error ?? `Ошибка действия (${res.status})`);
        return;
      }

      setPendingConfirm(null);
      if (action === "request_revision") setRevisionComment("");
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

  return (
    <section
      aria-label="Детали выбранного пакета"
      className="rounded-xl border border-[#E5E2DC] bg-[#FFFFFF] p-6"
    >
      <div className="flex flex-wrap items-start justify-between gap-4 border-b border-[#E5E2DC] pb-4">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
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
          <h3 className="mt-2 text-lg font-medium text-[#1A1918]">{pkg.title}</h3>
          <p className="mt-1 font-mono-tabular text-xs text-[#6B6862]">{pkg.plan_path}</p>
        </div>

        {run ? (
          <dl className="grid grid-cols-2 gap-x-6 gap-y-1.5 text-xs sm:grid-cols-4">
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
              <dt className="text-[#8C8880]">Уровень</dt>
              <dd className="font-mono-tabular text-[#1A1918]">{run.tier ?? "standard"}</dd>
            </div>
            <div>
              <dt className="text-[#8C8880]">Коммит HEAD</dt>
              <dd className="font-mono-tabular text-[#1A1918]">
                {formatShortSha(run.head_commit_sha)}
              </dd>
            </div>
          </dl>
        ) : null}
      </div>

      {!run ? (
        <p className="mt-4 text-sm text-[#6B6862]">
          Запуск по этому пакету ещё не стартовал. Пакет ожидает в очереди.
        </p>
      ) : (
        <div className="mt-5 space-y-6">
          {/* Phase timeline */}
          <div>
            <h4 className="text-sm font-medium text-[#1A1918]">Таймлайн фаз</h4>
            {run.phases.length === 0 ? (
              <p className="mt-2 text-sm text-[#6B6862]">Фазы ещё не зафиксированы.</p>
            ) : (
              <div className="mt-2 overflow-x-auto rounded-lg border border-[#E5E2DC]">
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
            )}
          </div>

          {/* Acceptance Brief & Artifacts */}
          {run.stage_url || run.premerge_verdict_json || run.artifacts.length > 0 ? (
            <div className="rounded-lg border border-[#E5E2DC] bg-[#FAF9F7] p-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h4 className="text-sm font-medium text-[#1A1918]">
                  Бриф приёмки и проверки премержа
                </h4>
                {run.stage_url ? (
                  isSafeHttpUrl(run.stage_url) ? (
                    <a
                      href={run.stage_url}
                      target="_blank"
                      rel="noreferrer"
                      className="inline-flex items-center gap-1.5 rounded-md border border-[#E5E2DC] bg-[#FFFFFF] px-3 py-1.5 text-xs font-medium text-[#1A1918] transition-colors hover:border-[#1A1918]"
                    >
                      Открыть стенд
                      <span className="font-mono-tabular text-[#6B6862]">{run.stage_url}</span>
                    </a>
                  ) : (
                    <span className="inline-flex items-center gap-1.5 rounded-md border border-[#E5E2DC] bg-[#FFFFFF] px-3 py-1.5 font-mono-tabular text-xs text-[#6B6862]">
                      {run.stage_url}
                    </span>
                  )
                ) : null}
              </div>

              {run.stage_verified_sha ? (
                <p className="mt-2 font-mono-tabular text-xs text-[#6B6862]">
                  Проверенный коммит стенда: {formatShortSha(run.stage_verified_sha)}
                </p>
              ) : null}

              {run.premerge_verdict_json ? (
                <div className="mt-3 grid gap-2 sm:grid-cols-2">
                  {renderVerdictRows(run.premerge_verdict_json).map((row) => (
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
                      <p className="mt-1.5 text-xs text-[#6B6862]">{row.item.evidence}</p>
                    </div>
                  ))}
                  <div className="rounded-md border border-[#E5E2DC] bg-[#FFFFFF] p-3 sm:col-span-2">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-xs font-medium text-[#1A1918]">
                        Планка качества (floor_guard)
                      </span>
                      <span
                        className={`rounded border px-1.5 py-0.5 text-[11px] font-medium ${verdictBadgeClasses(
                          run.premerge_verdict_json.floor_guard.status
                        )}`}
                      >
                        {verdictLabel(run.premerge_verdict_json.floor_guard.status)} · exit{" "}
                        {run.premerge_verdict_json.floor_guard.exit_code}
                      </span>
                    </div>
                    {run.premerge_verdict_json.floor_guard.notes?.length ? (
                      <p className="mt-1 text-xs text-[#6B6862]">
                        {run.premerge_verdict_json.floor_guard.notes.join("; ")}
                      </p>
                    ) : null}
                  </div>
                </div>
              ) : null}

              {run.artifacts.length > 0 ? (
                <div className="mt-4">
                  <p className="text-xs font-medium text-[#1A1918]">Скриншоты стенда</p>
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
                            className="max-h-56 w-full object-contain bg-[#FAF9F7] p-2"
                          />
                        </button>
                      </div>
                    ))}
                  </div>
                </div>
              ) : null}
            </div>
          ) : null}

          {/* Owner Decisions */}
          <div className="border-t border-[#E5E2DC] pt-4">
            <h4 className="text-sm font-medium text-[#1A1918]">Решения владельца</h4>

            {actionError ? (
              <div
                role="alert"
                className="mt-3 rounded-lg border border-[#F0C8CA] bg-[#FDEBEC] px-3.5 py-2.5 text-xs text-[#9F2F2D]"
              >
                {actionError}
              </div>
            ) : null}
            {actionSuccess ? (
              <div
                role="status"
                className="mt-3 rounded-lg border border-[#CFE1CD] bg-[#EDF3EC] px-3.5 py-2.5 text-xs text-[#2E5A32]"
              >
                {actionSuccess}
              </div>
            ) : null}

            {/* 2-step confirmation panel for destructive_gate */}
            {pendingConfirm && pendingConfirm.runId === run.id ? (
              <div className="mt-3 rounded-lg border border-[#F0C8CA] bg-[#FDEBEC] p-4">
                <p className="text-xs font-medium text-[#9F2F2D]">
                  Подтверждение необратимого выката в прод (шаг 2 из 2)
                </p>
                <p className="mt-1 font-mono-tabular text-xs text-[#6B6862]">
                  Коммит: {formatShortSha(pendingConfirm.commitSha)} · Одноразовый код действует до{" "}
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
                  className="mt-1.5 w-full rounded-md border border-[#E5E2DC] bg-[#FFFFFF] px-3 py-2 text-xs text-[#1A1918] outline-none focus:border-[#1A1918]"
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
            ) : null}

            {/* Revision request box */}
            {canRequestRevision ? (
              <div className="mt-3 rounded-lg border border-[#E5E2DC] bg-[#FAF9F7] p-3.5">
                <label
                  htmlFor="revision-comment-textarea"
                  className="block text-xs font-medium text-[#1A1918]"
                >
                  Комментарий к правкам
                </label>
                <div className="mt-1.5 flex flex-col gap-2 sm:flex-row">
                  <input
                    id="revision-comment-textarea"
                    type="text"
                    value={revisionComment}
                    onChange={(e) => setRevisionComment(e.target.value)}
                    placeholder="Опишите, что нужно поправить на стенде"
                    className="flex-1 rounded-md border border-[#E5E2DC] bg-[#FFFFFF] px-3 py-2 text-xs text-[#1A1918] outline-none focus:border-[#1A1918]"
                  />
                  <button
                    type="button"
                    disabled={busyAction !== null || !revisionComment.trim()}
                    onClick={() =>
                      submitDecision(
                        "request_revision",
                        { comment: revisionComment.trim() },
                        "Пакет отправлен на доработку"
                      )
                    }
                    className="rounded-md border border-[#1A1918] bg-[#FFFFFF] px-3.5 py-2 text-xs font-medium text-[#1A1918] transition-colors hover:bg-[#1A1918] hover:text-[#FFFFFF] disabled:opacity-50"
                  >
                    Есть правки
                  </button>
                </div>
              </div>
            ) : null}

            <div className="mt-3 flex flex-wrap gap-2">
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
                  className="rounded-md bg-[#1A1918] px-3.5 py-2 text-xs font-medium text-[#FFFFFF] transition-colors hover:bg-[#33312E] disabled:opacity-50"
                >
                  В прод
                </button>
              ) : null}

              {canApproveExpand ? (
                <button
                  type="button"
                  disabled={busyAction !== null}
                  onClick={() =>
                    submitDecision(
                      "apply_expand_migrations",
                      {},
                      "Expand-миграции разрешены"
                    )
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
                  Одобрить защищённые пути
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

              {canResume ? (
                <button
                  type="button"
                  disabled={busyAction !== null}
                  onClick={() => submitDecision("resume", {}, "Запуск возобновлён")}
                  className="rounded-md border border-[#E5E2DC] bg-[#FFFFFF] px-3 py-2 text-xs font-medium text-[#1A1918] transition-colors hover:border-[#1A1918] disabled:opacity-50"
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
                  Повторить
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
