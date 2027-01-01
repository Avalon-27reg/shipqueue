"use client";

import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type ClipboardEvent,
  type FormEvent
} from "react";
import {
  detectPersonalData,
  maskPersonalData,
  MAX_PORTAL_ATTACHMENT_BYTES,
  MAX_PORTAL_ATTACHMENTS_PER_ITEM,
  MAX_PORTAL_BODY_LENGTH,
  MAX_PORTAL_TITLE_LENGTH,
  sanitizeSourceScreen,
  sanitizeSourceVersion,
  type PiiKind,
  type PortalItemKind,
  type PortalItemSeverity,
  type PublicPortalItemDto
} from "@shipqueue/contracts";

const ALLOWED_IMAGE_MIMES = new Set(["image/png", "image/jpeg", "image/webp"]);
const MAX_CLIENT_CANVAS_EDGE = 2048;

const PII_KIND_LABELS_RU: Record<PiiKind, string> = {
  phone: "номер телефона",
  email: "адрес email",
  snils: "СНИЛС",
  passport: "паспортные данные"
};

const SEVERITY_OPTIONS: Array<{
  value: PortalItemSeverity;
  label: string;
  hint: string;
}> = [
  { value: "blocker", label: "Блокер", hint: "Невозможно продолжить работу" },
  { value: "normal", label: "Обычный", hint: "Мешает, но есть обходной путь" },
  { value: "minor", label: "Мелочь", hint: "Косметика или небольшое неудобство" }
];

export interface PortalDraftMaskResult {
  title: string;
  body: string;
  hasPii: boolean;
  kinds: PiiKind[];
}

export function applyPiiMaskToDraft(draft: {
  title: string;
  body: string;
}): PortalDraftMaskResult {
  const maskedTitle = maskPersonalData(draft.title);
  const maskedBody = maskPersonalData(draft.body);
  const kinds = Array.from(new Set([...maskedTitle.kinds, ...maskedBody.kinds]));
  return {
    title: maskedTitle.masked,
    body: maskedBody.masked,
    hasPii: maskedTitle.hasPii || maskedBody.hasPii,
    kinds
  };
}

interface DraftStoragePayload {
  kind: PortalItemKind;
  title: string;
  body: string;
  severity: PortalItemSeverity;
  sourceScreen: string;
  sourceVersion: string;
}

export function mergePortalDraftWithSaved(
  current: DraftStoragePayload,
  saved: Partial<DraftStoragePayload> | null,
  options: {
    explicitType?: boolean;
    explicitFrom?: boolean;
    explicitVersion?: boolean;
  } = {}
): DraftStoragePayload {
  if (!saved) return current;
  return {
    kind:
      !options.explicitType && (saved.kind === "bug" || saved.kind === "idea")
        ? saved.kind
        : current.kind,
    title:
      !current.title && typeof saved.title === "string" && saved.title.length > 0
        ? saved.title
        : current.title,
    body:
      !current.body && typeof saved.body === "string" && saved.body.length > 0
        ? saved.body
        : current.body,
    severity:
      saved.severity === "blocker" || saved.severity === "normal" || saved.severity === "minor"
        ? saved.severity
        : current.severity,
    sourceScreen:
      !options.explicitFrom && !current.sourceScreen && typeof saved.sourceScreen === "string"
        ? saved.sourceScreen
        : current.sourceScreen,
    sourceVersion:
      !options.explicitVersion &&
      !current.sourceVersion &&
      typeof saved.sourceVersion === "string"
        ? saved.sourceVersion
        : current.sourceVersion
  };
}

function getDraftStorageKey(slug: string): string {
  return `sq_portal_draft_${slug}`;
}

function loadDraftFromSession(slug: string): Partial<DraftStoragePayload> | null {
  if (typeof window === "undefined" || !window.sessionStorage) return null;
  try {
    const raw = window.sessionStorage.getItem(getDraftStorageKey(slug));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<DraftStoragePayload>;
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

function saveDraftToSession(slug: string, draft: DraftStoragePayload): void {
  if (typeof window === "undefined" || !window.sessionStorage) return;
  try {
    window.sessionStorage.setItem(getDraftStorageKey(slug), JSON.stringify(draft));
  } catch {
    // Ignore storage quota or private-mode errors
  }
}

function clearDraftFromSession(slug: string): void {
  if (typeof window === "undefined" || !window.sessionStorage) return;
  try {
    window.sessionStorage.removeItem(getDraftStorageKey(slug));
  } catch {
    // Ignore private-mode errors
  }
}

function formatSizeKb(bytes: number): string {
  if (bytes < 1024 * 1024) {
    return `${Math.max(1, Math.round(bytes / 1024))} КБ`;
  }
  return `${(bytes / (1024 * 1024)).toFixed(1)} МБ`;
}

async function maybeCompressImageFile(file: File): Promise<File> {
  if (file.size <= MAX_PORTAL_ATTACHMENT_BYTES) {
    return file;
  }
  if (typeof document === "undefined" || typeof createImageBitmap !== "function") {
    return file;
  }

  let bitmap: ImageBitmap | null = null;
  try {
    bitmap = await createImageBitmap(file);
    const scale = Math.min(
      1,
      MAX_CLIENT_CANVAS_EDGE / Math.max(bitmap.width, bitmap.height, 1)
    );
    const width = Math.max(1, Math.round(bitmap.width * scale));
    const height = Math.max(1, Math.round(bitmap.height * scale));
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext("2d");
    if (!ctx) return file;
    ctx.fillStyle = "#FFFFFF";
    ctx.fillRect(0, 0, width, height);
    ctx.drawImage(bitmap, 0, 0, width, height);

    const qualities = [0.85, 0.72, 0.58];
    for (const quality of qualities) {
      const blob = await new Promise<Blob | null>((resolve) => {
        canvas.toBlob(resolve, "image/jpeg", quality);
      });
      if (blob && blob.size <= MAX_PORTAL_ATTACHMENT_BYTES) {
        const baseName = file.name.replace(/\.[^.]+$/, "") || "screenshot";
        return new File([blob], `${baseName}.jpg`, { type: "image/jpeg" });
      }
    }
    return file;
  } catch {
    return file;
  } finally {
    bitmap?.close();
  }
}

export function resolvePortalSubmitHttpError(
  status: number,
  data?: { code?: string; error?: string } | null
): { message: string; isAttachmentQuotaExceeded: boolean } {
  if (status === 401) {
    return {
      message: "Сессия портала истекла. Обновите страницу или войдите заново.",
      isAttachmentQuotaExceeded: false
    };
  }
  if (status === 415) {
    return {
      message: "Неподдерживаемый формат изображения. Используйте PNG, JPEG или WebP.",
      isAttachmentQuotaExceeded: false
    };
  }
  if (status === 413) {
    return {
      message: "Превышен допустимый размер вложений (максимум 3 МБ на файл).",
      isAttachmentQuotaExceeded: false
    };
  }
  if (status === 429) {
    if (data?.code === "PORTAL_ATTACHMENT_QUOTA_EXCEEDED") {
      return {
        message:
          "Хранилище скриншотов на портале заполнено. Удалите вложения и отправьте текст обращения без скриншотов.",
        isAttachmentQuotaExceeded: true
      };
    }
    return {
      message: "Слишком много отправок подряд. Попробуйте чуть позже.",
      isAttachmentQuotaExceeded: false
    };
  }
  return {
    message: data?.error ?? "Не удалось отправить обращение.",
    isAttachmentQuotaExceeded: false
  };
}

export interface PortalSubmitModalProps {
  slug: string;
  isOpen: boolean;
  initialType?: PortalItemKind | null;
  initialFrom?: string | null;
  initialVersion?: string | null;
  initialTitle?: string;
  initialBody?: string;
  initialSeverity?: PortalItemSeverity;
  initialErrorResponse?: { status: number; code?: string; error?: string } | null;
  onClose: () => void;
  onSubmitted: (item: PublicPortalItemDto, attachmentsDroppedQuota: boolean) => void;
}

export function PortalSubmitModal({
  slug,
  isOpen,
  initialType = null,
  initialFrom = null,
  initialVersion = null,
  initialTitle = "",
  initialBody = "",
  initialSeverity = "normal",
  initialErrorResponse = null,
  onClose,
  onSubmitted
}: PortalSubmitModalProps) {
  const safeInitialFrom = sanitizeSourceScreen(initialFrom) ?? "";
  const safeInitialVersion = sanitizeSourceVersion(initialVersion) ?? "";
  const initialResolvedError = initialErrorResponse
    ? resolvePortalSubmitHttpError(initialErrorResponse.status, initialErrorResponse)
    : null;

  const [kind, setKind] = useState<PortalItemKind>(initialType ?? "bug");
  const [title, setTitle] = useState<string>(initialTitle);
  const [body, setBody] = useState<string>(initialBody);
  const [severity, setSeverity] = useState<PortalItemSeverity>(initialSeverity);
  const [sourceScreen, setSourceScreen] = useState<string>(safeInitialFrom);
  const [sourceVersion, setSourceVersion] = useState<string>(safeInitialVersion);
  const [files, setFiles] = useState<File[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(initialResolvedError?.message ?? null);
  const [attachmentQuotaExceeded, setAttachmentQuotaExceeded] = useState<boolean>(
    initialResolvedError?.isAttachmentQuotaExceeded ?? false
  );
  const [serverPiiKinds, setServerPiiKinds] = useState<PiiKind[]>([]);
  const [draftHydrated, setDraftHydrated] = useState(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (!isOpen) {
      setDraftHydrated(false);
      return;
    }
    const saved = loadDraftFromSession(slug);
    const merged = mergePortalDraftWithSaved(
      {
        kind: initialType ?? kind,
        title: initialTitle || title,
        body: initialBody || body,
        severity,
        sourceScreen: safeInitialFrom || sourceScreen,
        sourceVersion: safeInitialVersion || sourceVersion
      },
      saved,
      {
        explicitType: Boolean(initialType),
        explicitFrom: Boolean(safeInitialFrom),
        explicitVersion: Boolean(safeInitialVersion)
      }
    );
    setKind(merged.kind);
    setTitle(merged.title);
    setBody(merged.body);
    setSeverity(merged.severity);
    setSourceScreen(merged.sourceScreen);
    setSourceVersion(merged.sourceVersion);
    setDraftHydrated(true);
    // Hydrate once per modal open so saved sessionStorage drafts are never overwritten before load
  }, [isOpen, slug, initialType, initialTitle, initialBody, safeInitialFrom, safeInitialVersion]);

  useEffect(() => {
    if (!isOpen || !draftHydrated) return;
    saveDraftToSession(slug, {
      kind,
      title,
      body,
      severity,
      sourceScreen,
      sourceVersion
    });
  }, [isOpen, draftHydrated, slug, kind, title, body, severity, sourceScreen, sourceVersion]);

  useEffect(() => {
    if (!isOpen || typeof window === "undefined") return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [isOpen, onClose]);

  const livePii = useMemo(() => {
    const t = detectPersonalData(title);
    const b = detectPersonalData(body);
    const kinds = Array.from(new Set([...t.kinds, ...b.kinds, ...serverPiiKinds]));
    return {
      hasPii: t.hasPii || b.hasPii || serverPiiKinds.length > 0,
      kinds
    };
  }, [title, body, serverPiiKinds]);

  if (!isOpen) return null;

  async function addCandidateFiles(incoming: File[]) {
    if (incoming.length === 0) return;
    setError(null);
    setAttachmentQuotaExceeded(false);
    const next: File[] = [...files];

    for (const rawFile of incoming) {
      if (next.length >= MAX_PORTAL_ATTACHMENTS_PER_ITEM) {
        setError(`Можно прикрепить не более ${MAX_PORTAL_ATTACHMENTS_PER_ITEM} скриншотов.`);
        break;
      }
      if (rawFile.type && !ALLOWED_IMAGE_MIMES.has(rawFile.type.toLowerCase())) {
        setError("Поддерживаются только изображения PNG, JPEG и WebP.");
        continue;
      }
      const processed = await maybeCompressImageFile(rawFile);
      if (processed.size > MAX_PORTAL_ATTACHMENT_BYTES) {
        setError("Файл превышает 3 МБ даже после сжатия. Уменьшите изображение и попробуйте снова.");
        continue;
      }
      next.push(processed);
    }

    setFiles(next);
  }

  function handleFileChange(event: ChangeEvent<HTMLInputElement>) {
    const selected = event.target.files ? Array.from(event.target.files) : [];
    void addCandidateFiles(selected);
    event.target.value = "";
  }

  function handlePaste(event: ClipboardEvent<HTMLDivElement>) {
    const items = event.clipboardData?.items;
    if (!items) return;
    const pastedFiles: File[] = [];
    for (let i = 0; i < items.length; i += 1) {
      const item = items[i];
      if (item && item.kind === "file") {
        const f = item.getAsFile();
        if (f) pastedFiles.push(f);
      }
    }
    if (pastedFiles.length > 0) {
      event.preventDefault();
      void addCandidateFiles(pastedFiles);
    }
  }

  async function submitPayload(payloadTitle: string, payloadBody: string) {
    const trimmedTitle = payloadTitle.trim();
    const trimmedBody = payloadBody.trim();
    if (!trimmedTitle || !trimmedBody) {
      setError("Заполните заголовок и описание обращения.");
      return;
    }

    setBusy(true);
    setError(null);
    setAttachmentQuotaExceeded(false);
    setServerPiiKinds([]);

    try {
      let response: Response;
      const safeScreen = sanitizeSourceScreen(sourceScreen);
      const safeVer = sanitizeSourceVersion(sourceVersion);

      if (files.length > 0) {
        const form = new FormData();
        form.set("kind", kind);
        form.set("title", trimmedTitle);
        form.set("body", trimmedBody);
        if (kind === "bug") {
          form.set("severity", severity);
        }
        if (safeScreen) form.set("source_screen", safeScreen);
        if (safeVer) form.set("source_version", safeVer);
        for (const file of files) {
          form.append("files", file, file.name || "screenshot.png");
        }
        response = await fetch(`/api/portal/${encodeURIComponent(slug)}/items`, {
          method: "POST",
          headers: { "x-requested-with": "ShipQueuePortal" },
          body: form
        });
      } else {
        response = await fetch(`/api/portal/${encodeURIComponent(slug)}/items`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-requested-with": "ShipQueuePortal"
          },
          body: JSON.stringify({
            kind,
            title: trimmedTitle,
            body: trimmedBody,
            ...(kind === "bug" ? { severity } : {}),
            ...(safeScreen ? { source_screen: safeScreen } : {}),
            ...(safeVer ? { source_version: safeVer } : {})
          })
        });
      }

      const data = (await response.json().catch(() => ({}))) as {
        code?: string;
        error?: string;
        kinds?: PiiKind[];
        item?: PublicPortalItemDto;
        attachments_dropped_quota?: boolean;
      };

      if (response.status === 400 && data.code === "PII_DETECTED") {
        setServerPiiKinds(Array.isArray(data.kinds) ? data.kinds : []);
        setError(
          "В тексте обнаружены персональные данные. Удалите их вручную или нажмите «Замаскировать данные и отправить»."
        );
        return;
      }

      if (!response.ok || !data.item) {
        const resolved = resolvePortalSubmitHttpError(response.status, data);
        setError(resolved.message);
        setAttachmentQuotaExceeded(resolved.isAttachmentQuotaExceeded);
        return;
      }

      clearDraftFromSession(slug);
      setTitle("");
      setBody("");
      setFiles([]);
      setServerPiiKinds([]);
      onSubmitted(data.item, Boolean(data.attachments_dropped_quota));
      onClose();
    } catch {
      setError("Ошибка сети при отправке. Черновик сохранён, попробуйте ещё раз.");
    } finally {
      setBusy(false);
    }
  }

  function handleFormSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    if (livePii.hasPii) {
      setError(
        "В тексте обнаружены персональные данные. Удалите их или нажмите «Замаскировать данные и отправить»."
      );
      return;
    }
    void submitPayload(title, body);
  }

  function handleMaskAndSubmit() {
    if (busy) return;
    const masked = applyPiiMaskToDraft({ title, body });
    setTitle(masked.title);
    setBody(masked.body);
    setServerPiiKinds([]);
    void submitPayload(masked.title, masked.body);
  }

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="portal-submit-modal-title"
      onClick={onClose}
      onPaste={handlePaste}
      className="fixed inset-0 z-50 flex items-end justify-center bg-[#171522]/55 p-0 sm:items-center sm:p-4"
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="max-h-[92vh] w-full max-w-xl overflow-y-auto rounded-t-2xl border border-[#E5E1F0] bg-[#FFFFFF] p-5 shadow-xl sm:rounded-2xl sm:p-6"
      >
        <div className="flex items-start justify-between gap-3 border-b border-[#E5E1F0] pb-4">
          <div>
            <h2
              id="portal-submit-modal-title"
              className="text-base font-semibold tracking-[-0.01em] text-[#171522]"
            >
              Сообщить о баге или предложить идею
            </h2>
            <p className="mt-0.5 text-xs text-[#5C5773]">
              Баги видны только владельцу проекта. Идеи публикуются после быстрого разбора.
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Закрыть форму"
            className="min-h-[44px] min-w-[44px] rounded-xl border border-[#E5E1F0] bg-[#F8F7FC] px-3 text-xs font-medium text-[#5C5773] transition-colors hover:border-[#7D30EF] hover:text-[#171522]"
          >
            Закрыть
          </button>
        </div>

        <form onSubmit={handleFormSubmit} className="mt-4 space-y-4">
          {/* Kind switcher */}
          <div className="grid grid-cols-2 gap-2" role="radiogroup" aria-label="Тип обращения">
            <button
              type="button"
              role="radio"
              aria-checked={kind === "bug"}
              onClick={() => setKind("bug")}
              className={`min-h-[44px] rounded-xl border px-3.5 py-2.5 text-sm font-medium transition-colors ${
                kind === "bug"
                  ? "border-[#7D30EF] bg-[#F5F0FF] text-[#5B1BC4]"
                  : "border-[#E5E1F0] bg-[#FFFFFF] text-[#5C5773] hover:border-[#CFC9E2]"
              }`}
            >
              Сообщить о баге
            </button>
            <button
              type="button"
              role="radio"
              aria-checked={kind === "idea"}
              onClick={() => setKind("idea")}
              className={`min-h-[44px] rounded-xl border px-3.5 py-2.5 text-sm font-medium transition-colors ${
                kind === "idea"
                  ? "border-[#7D30EF] bg-[#F5F0FF] text-[#5B1BC4]"
                  : "border-[#E5E1F0] bg-[#FFFFFF] text-[#5C5773] hover:border-[#CFC9E2]"
              }`}
            >
              Предложить идею
            </button>
          </div>

          {/* Severity radio buttons for bugs */}
          {kind === "bug" ? (
            <fieldset className="space-y-2">
              <legend className="text-xs font-medium text-[#171522]">Критичность бага</legend>
              <div className="grid gap-2 sm:grid-cols-3">
                {SEVERITY_OPTIONS.map((opt) => {
                  const selected = severity === opt.value;
                  return (
                    <label
                      key={opt.value}
                      className={`flex min-h-[44px] cursor-pointer items-start gap-2.5 rounded-xl border p-3 transition-colors ${
                        selected
                          ? "border-[#7D30EF] bg-[#F5F0FF]"
                          : "border-[#E5E1F0] bg-[#F8F7FC] hover:border-[#CFC9E2]"
                      }`}
                    >
                      <input
                        type="radio"
                        name="portal-bug-severity"
                        value={opt.value}
                        checked={selected}
                        onChange={() => setSeverity(opt.value)}
                        className="mt-0.5 accent-[#7D30EF]"
                      />
                      <span className="leading-snug">
                        <span className="block text-xs font-semibold text-[#171522]">
                          {opt.label}
                        </span>
                        <span className="block text-[11px] text-[#5C5773]">{opt.hint}</span>
                      </span>
                    </label>
                  );
                })}
              </div>
            </fieldset>
          ) : null}

          {/* Title */}
          <div>
            <div className="flex items-center justify-between gap-2">
              <label
                htmlFor="portal-item-title"
                className="text-xs font-medium text-[#171522]"
              >
                Краткий заголовок
              </label>
              <span className="font-mono-tabular text-[11px] text-[#87829E]">
                {title.length}/{MAX_PORTAL_TITLE_LENGTH}
              </span>
            </div>
            <input
              id="portal-item-title"
              type="text"
              required
              maxLength={MAX_PORTAL_TITLE_LENGTH}
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder={
                kind === "bug"
                  ? "Например: Не сохраняется фильтр при обновлении страницы"
                  : "Например: Добавить выгрузку отчёта в Excel"
              }
              className="mt-1.5 min-h-[44px] w-full rounded-xl border border-[#E5E1F0] bg-[#FFFFFF] px-3.5 py-2 text-base text-[#171522] outline-none focus:border-[#7D30EF] sm:text-sm"
            />
          </div>

          {/* Body */}
          <div>
            <div className="flex items-center justify-between gap-2">
              <label
                htmlFor="portal-item-body"
                className="text-xs font-medium text-[#171522]"
              >
                Подробное описание
              </label>
              <span className="font-mono-tabular text-[11px] text-[#87829E]">
                {body.length}/{MAX_PORTAL_BODY_LENGTH}
              </span>
            </div>
            <textarea
              id="portal-item-body"
              required
              rows={4}
              maxLength={MAX_PORTAL_BODY_LENGTH}
              value={body}
              onChange={(e) => setBody(e.target.value)}
              placeholder={
                kind === "bug"
                  ? "Опишите шаги воспроизведения, что произошло и что ожидалось. Можно вставить скриншот через Ctrl+V."
                  : "Расскажите, какую задачу решит эта идея и кому она поможет."
              }
              className="mt-1.5 w-full rounded-xl border border-[#E5E1F0] bg-[#FFFFFF] px-3.5 py-2.5 text-base text-[#171522] outline-none focus:border-[#7D30EF] sm:text-sm"
            />
          </div>

          {/* Auto-filled context from ?from= and ?v= */}
          <div className="grid gap-3 sm:grid-cols-2">
            <div>
              <label
                htmlFor="portal-source-screen"
                className="block text-xs font-medium text-[#5C5773]"
              >
                Экран / раздел (необязательно)
              </label>
              <input
                id="portal-source-screen"
                type="text"
                maxLength={120}
                value={sourceScreen}
                onChange={(e) => setSourceScreen(e.target.value)}
                placeholder="/deals"
                className="font-mono-tabular mt-1 min-h-[44px] w-full rounded-xl border border-[#E5E1F0] bg-[#F8F7FC] px-3 py-2 text-sm text-[#171522] outline-none focus:border-[#7D30EF] focus:bg-[#FFFFFF]"
              />
            </div>
            <div>
              <label
                htmlFor="portal-source-version"
                className="block text-xs font-medium text-[#5C5773]"
              >
                Версия приложения (необязательно)
              </label>
              <input
                id="portal-source-version"
                type="text"
                maxLength={64}
                value={sourceVersion}
                onChange={(e) => setSourceVersion(e.target.value)}
                placeholder="v12"
                className="font-mono-tabular mt-1 min-h-[44px] w-full rounded-xl border border-[#E5E1F0] bg-[#F8F7FC] px-3 py-2 text-sm text-[#171522] outline-none focus:border-[#7D30EF] focus:bg-[#FFFFFF]"
              />
            </div>
          </div>

          {/* Screenshots uploader */}
          <div className="rounded-xl border border-dashed border-[#CFC9E2] bg-[#F8F7FC] p-3.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="text-xs text-[#5C5773]">
                <span className="font-medium text-[#171522]">
                  Скриншоты ({files.length}/{MAX_PORTAL_ATTACHMENTS_PER_ITEM})
                </span>{" "}
                · PNG, JPEG, WebP до 3 МБ · вставьте через Ctrl+V или выберите файл. Метаданные
                EXIF/GPS очищаются автоматически.
              </div>
              <button
                type="button"
                disabled={files.length >= MAX_PORTAL_ATTACHMENTS_PER_ITEM}
                onClick={() => fileInputRef.current?.click()}
                className="min-h-[44px] rounded-xl border border-[#E5E1F0] bg-[#FFFFFF] px-3.5 py-2 text-xs font-medium text-[#171522] transition-colors hover:border-[#7D30EF] disabled:opacity-50"
              >
                Выбрать файл
              </button>
              <input
                ref={fileInputRef}
                type="file"
                accept="image/png,image/jpeg,image/webp"
                multiple
                onChange={handleFileChange}
                className="hidden"
              />
            </div>

            {files.length > 0 ? (
              <ul className="mt-3 space-y-2">
                {files.map((file, idx) => (
                  <li
                    key={`${file.name}-${idx}`}
                    className="flex items-center justify-between gap-2 rounded-lg border border-[#E5E1F0] bg-[#FFFFFF] px-3 py-2 text-xs"
                  >
                    <span className="truncate text-[#171522]">
                      {file.name || `screenshot-${idx + 1}.png`}{" "}
                      <span className="font-mono-tabular text-[#87829E]">
                        ({formatSizeKb(file.size)})
                      </span>
                    </span>
                    <button
                      type="button"
                      onClick={() =>
                        setFiles((prev) => {
                          const next = prev.filter((_, i) => i !== idx);
                          if (next.length === 0 && attachmentQuotaExceeded) {
                            setAttachmentQuotaExceeded(false);
                            setError(null);
                          }
                          return next;
                        })
                      }
                      className="min-h-[44px] rounded-lg px-2.5 text-xs font-medium text-[#9F2F2D] hover:bg-[#FDEBEC]"
                    >
                      Удалить
                    </button>
                  </li>
                ))}
              </ul>
            ) : null}
          </div>

          {/* PII notice & 1-click mask action */}
          <div className="rounded-xl border border-[#E5E1F0] bg-[#F8F7FC] px-3.5 py-2.5 text-[11.5px] leading-relaxed text-[#5C5773]">
            Не указывайте в обращении ФИО клиентов, телефоны, email, СНИЛС или паспортные данные.
          </div>

          {livePii.hasPii ? (
            <div
              role="alert"
              data-pii-warning="true"
              className="rounded-xl border border-[#EDE0B5] bg-[#FBF3DB] p-4 text-xs text-[#8A5A00]"
            >
              <p className="font-semibold text-[#171522]">
                Обнаружены персональные данные:{" "}
                {livePii.kinds.map((k) => PII_KIND_LABELS_RU[k]).join(", ")}
              </p>
              <p className="mt-1 text-[#5C5773]">
                По правилам приватности сырые контакты и документы не сохраняются. Вы можете
                заменить их на безопасные заглушки в один клик.
              </p>
              <button
                type="button"
                disabled={busy}
                onClick={handleMaskAndSubmit}
                className="mt-3 min-h-[44px] rounded-xl bg-[#7D30EF] px-4 py-2 text-xs font-medium text-[#FFFFFF] transition-colors hover:bg-[#5B1BC4] disabled:opacity-50"
              >
                {busy ? "Отправка..." : "Замаскировать данные и отправить"}
              </button>
            </div>
          ) : null}

          {error ? (
            <div
              role="alert"
              className="rounded-xl border border-[#F0C8CA] bg-[#FDEBEC] px-4 py-3 text-xs text-[#9F2F2D]"
            >
              <p>{error}</p>
              {attachmentQuotaExceeded ? (
                <div className="mt-2.5 flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    data-clear-attachments-quota="true"
                    disabled={busy}
                    onClick={() => {
                      setFiles([]);
                      setAttachmentQuotaExceeded(false);
                      setError(null);
                    }}
                    className="min-h-[44px] rounded-xl border border-[#D99A9E] bg-[#FFFFFF] px-3.5 py-2 text-xs font-medium text-[#9F2F2D] transition-colors hover:bg-[#FCE2E4] disabled:opacity-50"
                  >
                    Удалить вложения в 1 клик
                  </button>
                </div>
              ) : null}
            </div>
          ) : null}

          <div className="flex flex-wrap items-center justify-end gap-2 border-t border-[#E5E1F0] pt-4">
            <button
              type="button"
              onClick={onClose}
              className="min-h-[44px] rounded-xl border border-[#E5E1F0] bg-[#FFFFFF] px-4 py-2 text-sm font-medium text-[#5C5773] transition-colors hover:border-[#7D30EF] hover:text-[#171522]"
            >
              Отмена
            </button>
            <button
              type="submit"
              disabled={busy || livePii.hasPii || !title.trim() || !body.trim()}
              className="min-h-[44px] rounded-xl bg-[#7D30EF] px-5 py-2 text-sm font-medium text-[#FFFFFF] transition-colors hover:bg-[#5B1BC4] disabled:opacity-50"
            >
              {busy ? "Отправка..." : kind === "bug" ? "Отправить баг" : "Отправить идею"}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
