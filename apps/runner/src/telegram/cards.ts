import {
  isSelfImprovePackage,
  type PublicPackageDto,
  type PublicProjectDto,
  type PublicRunDto
} from "@shipqueue/contracts";
import type { AcceptanceBrief } from "../deploy/stage-adapter.js";
import { SecretRedactor } from "../security/redactor.js";
import type { InlineKeyboardButton, InlineKeyboardMarkup } from "./client.js";

export type CallbackOp =
  | "sh" // ship (AWAITING_ACCEPTANCE -> SHIPPING)
  | "cs" // confirm_ship (2nd step destructive_gate with nonce)
  | "rv" // start revision draft collection
  | "rs" // submit revision draft to work
  | "ps" // pause
  | "cn" // cancel
  | "mg" // apply_expand_migrations
  | "rm" // resume / retry step
  | "rl" // release_staging
  | "ap" // approve_protected_paths (bound to head_commit_sha)
  | "rr" // rescope_restart (from NEEDS_RESCOPE)
  | "ck" // check prod status (DEPLOY_UNKNOWN)
  | "rb" // rollback image (DEPLOY_UNKNOWN)
  | "ms" // mark_shipped (DEPLOY_UNKNOWN)
  | "gt" // satisfy external gate without text
  | "gr" // prompt text reply & satisfy external gate
  | "oi" // bind text reply to specific AWAITING_OWNER_INPUT run_id
  | "cx" // cancel active text reply mode in chat
  | "qp" // global queue pause
  | "qr" // global queue resume
  | "gl" // list open external gates
  | "pl" // list pending owner decisions
  | "st"; // show mobile queue status summary

export const NIL_CALLBACK_UUID = "00000000-0000-0000-0000-000000000000";

export interface CallbackPayload {
  op: CallbackOp;
  id: string; // run_id or gate_id UUID (or NIL_CALLBACK_UUID for id-less ops)
  sha?: string; // head_commit_sha (encoded as 12-char prefix to fit Telegram's 64-byte limit)
  nonce?: string; // 16-char confirmation nonce for destructive_gate
}

export interface CallbackPayloadInput {
  op: CallbackOp;
  id?: string;
  sha?: string;
  nonce?: string;
}

export interface RenderedTelegramCard {
  text: string;
  replyMarkup: InlineKeyboardMarkup;
}

const VALID_OPS = new Set<CallbackOp>([
  "sh",
  "cs",
  "rv",
  "rs",
  "ps",
  "cn",
  "mg",
  "rm",
  "rl",
  "ap",
  "rr",
  "ck",
  "rb",
  "ms",
  "gt",
  "gr",
  "oi",
  "cx",
  "qp",
  "qr",
  "gl",
  "pl",
  "st"
]);

const IDLESS_OPS = new Set<CallbackOp>(["cx", "qp", "qr", "gl", "pl", "st"]);

function compactUuid(uuid: string): string {
  const cleaned = uuid.replace(/-/g, "").toLowerCase();
  if (!/^[0-9a-f]{32}$/.test(cleaned)) {
    throw new Error(`Invalid UUID for Telegram callback_data: ${uuid}`);
  }
  return cleaned;
}

function expandUuid(hex32: string): string | null {
  if (!/^[0-9a-f]{32}$/i.test(hex32)) return null;
  const h = hex32.toLowerCase();
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

/**
 * Encodes callback payload strictly within Telegram's 64-byte callback_data limit.
 * Max length: sq:cs:<32-hex>:<16-hex> = 55 bytes.
 */
export function encodeCallbackData(payload: CallbackPayloadInput): string {
  let encoded: string;
  if (IDLESS_OPS.has(payload.op) && !payload.id) {
    encoded = `sq:${payload.op}`;
  } else {
    const compactId = compactUuid(payload.id ?? "");
    if (payload.op === "cs") {
      const nonce = (payload.nonce ?? "").trim();
      if (!/^[0-9a-f]{8,20}$/i.test(nonce)) {
        throw new Error("Invalid nonce for confirm_ship callback_data");
      }
      encoded = `sq:cs:${compactId}:${nonce}`;
    } else if (payload.op === "sh" || payload.op === "ap") {
      const shaPrefix = (payload.sha ?? "").trim().toLowerCase().slice(0, 12);
      if (!/^[0-9a-f]{7,12}$/.test(shaPrefix)) {
        throw new Error(`Valid commit SHA required for ${payload.op} callback_data`);
      }
      encoded = `sq:${payload.op}:${compactId}:${shaPrefix}`;
    } else {
      encoded = `sq:${payload.op}:${compactId}`;
    }
  }

  if (Buffer.byteLength(encoded, "utf8") > 64) {
    throw new Error(`Encoded Telegram callback_data exceeds 64 bytes: ${encoded.length}`);
  }
  return encoded;
}

export function decodeCallbackData(raw: string | undefined | null): CallbackPayload | null {
  if (!raw) return null;
  const parts = raw.trim().split(":");
  if (parts.length < 2 || parts.length > 4 || parts[0] !== "sq") {
    return null;
  }
  const op = parts[1] as CallbackOp;
  if (!VALID_OPS.has(op)) {
    return null;
  }
  if (parts.length === 2) {
    if (!IDLESS_OPS.has(op)) return null;
    return { op, id: NIL_CALLBACK_UUID };
  }
  const id = expandUuid(parts[2] ?? "");
  if (!id) {
    return null;
  }
  if (op === "cs") {
    const nonce = parts[3] ?? "";
    if (!/^[0-9a-f]{8,20}$/i.test(nonce)) return null;
    return { op, id, nonce };
  }
  if (op === "sh" || op === "ap") {
    const sha = parts[3] ?? "";
    if (!/^[0-9a-f]{7,12}$/i.test(sha)) return null;
    return { op, id, sha: sha.toLowerCase() };
  }
  if (parts.length !== 3) {
    return null;
  }
  return { op, id };
}

export interface CardRunBundle {
  run: PublicRunDto;
  package: PublicPackageDto;
  project: PublicProjectDto;
}

/**
 * 1. AWAITING_OWNER_INPUT card
 */
export function buildOwnerInputCard(
  input: CardRunBundle & { openQuestions: readonly string[] },
  redactor: SecretRedactor = new SecretRedactor()
): RenderedTelegramCard {
  const questions =
    input.openQuestions.length > 0
      ? input.openQuestions.map((q, idx) => `${idx + 1}. ${q}`).join("\n")
      : "Требуется уточнение владельца по плану.";

  const text = redactor.redactString(
    [
      `[${input.project.name}] Нужен ответ владельца - ${input.package.key}: ${input.package.title}`,
      "",
      "Вопросы аудита:",
      questions,
      "",
      "Отправьте ответ текстовым сообщением в этот чат - аудит запустится повторно."
    ].join("\n")
  );

  return {
    text,
    replyMarkup: {
      inline_keyboard: [
        [
          {
            text: "Ответить на вопросы",
            callback_data: encodeCallbackData({ op: "oi", id: input.run.id })
          }
        ],
        [
          { text: "Пауза", callback_data: encodeCallbackData({ op: "ps", id: input.run.id }) },
          { text: "Отменить", callback_data: encodeCallbackData({ op: "cn", id: input.run.id }) }
        ]
      ]
    }
  };
}

/**
 * 2a. AWAITING_ACCEPTANCE card (Acceptance Brief + buttons bound to run_id + head_commit_sha)
 */
export function buildAcceptanceCard(
  input: CardRunBundle & { brief: AcceptanceBrief },
  redactor: SecretRedactor = new SecretRedactor()
): RenderedTelegramCard {
  const commitSha = input.run.head_commit_sha ?? input.brief.stageVerifiedSha;
  const rows: InlineKeyboardButton[][] = [
    [
      {
        text: "В прод",
        callback_data: encodeCallbackData({ op: "sh", id: input.run.id, sha: commitSha })
      },
      {
        text: "Есть правки",
        callback_data: encodeCallbackData({ op: "rv", id: input.run.id })
      }
    ],
    [
      { text: "Пауза", callback_data: encodeCallbackData({ op: "ps", id: input.run.id }) },
      { text: "Отменить", callback_data: encodeCallbackData({ op: "cn", id: input.run.id }) }
    ]
  ];

  return {
    text: redactor.redactString(input.brief.text),
    replyMarkup: { inline_keyboard: rows }
  };
}

/**
 * 2b. 2-step confirmation card for destructive_gate = true
 */
export function buildDestructiveConfirmCard(
  input: CardRunBundle & { nonce: string; ttlSec: number },
  redactor: SecretRedactor = new SecretRedactor()
): RenderedTelegramCard {
  const shortSha = (input.run.head_commit_sha ?? "unknown").slice(0, 12);
  const text = redactor.redactString(
    [
      `[${input.project.name}] Подтверждение необратимого выката (destructive_gate=true)`,
      `Пакет: ${input.package.key} - ${input.package.title}`,
      `Коммит: ${shortSha}`,
      `Подтверждение действует ${input.ttlSec} сек. Нажмите кнопку ниже, чтобы подтвердить выкат в прод.`
    ].join("\n")
  );

  return {
    text,
    replyMarkup: {
      inline_keyboard: [
        [
          {
            text: "Подтвердить выкат в прод",
            callback_data: encodeCallbackData({ op: "cs", id: input.run.id, nonce: input.nonce })
          }
        ],
        [{ text: "Отменить", callback_data: encodeCallbackData({ op: "cn", id: input.run.id }) }]
      ]
    }
  };
}

/**
 * 2c. Revision draft collection card
 */
export function buildRevisionDraftCard(
  input: CardRunBundle & { itemCount: number },
  redactor: SecretRedactor = new SecretRedactor()
): RenderedTelegramCard {
  const text = redactor.redactString(
    [
      `[${input.project.name}] Режим сбора правок - ${input.package.key}`,
      `Собрано пунктов в черновике: ${input.itemCount}.`,
      "Присылайте текстовые сообщения и скриншоты (фото). Черновик сохраняется в БД и переживает рестарт раннера.",
      "Когда закончите, нажмите «Отправить правки в работу»."
    ].join("\n")
  );

  return {
    text,
    replyMarkup: {
      inline_keyboard: [
        [
          {
            text: "Отправить правки в работу",
            callback_data: encodeCallbackData({ op: "rs", id: input.run.id })
          }
        ],
        [{ text: "Отменить", callback_data: encodeCallbackData({ op: "cn", id: input.run.id }) }]
      ]
    }
  };
}

/**
 * 3. AWAITING_OWNER_MIGRATION card (strictly NO auto-migrate button when has_contract_migration=true)
 */
export function buildOwnerMigrationCard(
  input: CardRunBundle & { migrationFiles: readonly string[]; reasons?: readonly string[] },
  redactor: SecretRedactor = new SecretRedactor()
): RenderedTelegramCard {
  const fileList =
    input.migrationFiles.length > 0
      ? input.migrationFiles.map((f) => `- ${f}`).join("\n")
      : "- (список файлов не передан)";

  if (input.run.has_contract_migration) {
    const reasonsText =
      input.reasons && input.reasons.length > 0
        ? `\nПричины блокировки:\n${input.reasons.map((r) => `- ${r}`).join("\n")}`
        : "";
    const text = redactor.redactString(
      [
        `[${input.project.name}] Контрактная SQL-миграция - только ручной runbook`,
        `Пакет: ${input.package.key} - ${input.package.title}`,
        "Файлы миграций:",
        fileList,
        reasonsText,
        "",
        "Автоматическое применение миграций (migrate_cmd) и простой откат ЗАБЛОКИРОВАНЫ. Выполните ручной runbook."
      ].join("\n")
    );
    return {
      text,
      replyMarkup: {
        inline_keyboard: [
          [{ text: "Отменить", callback_data: encodeCallbackData({ op: "cn", id: input.run.id }) }]
        ]
      }
    };
  }

  const text = redactor.redactString(
    [
      `[${input.project.name}] Подтверждение expand-миграций - ${input.package.key}`,
      `Пакет: ${input.package.title}`,
      "Безопасные expand SQL-файлы (прошли ddl-allowlist):",
      fileList
    ].join("\n")
  );

  return {
    text,
    replyMarkup: {
      inline_keyboard: [
        [
          {
            text: "Применить expand-миграции и выкатить",
            callback_data: encodeCallbackData({ op: "mg", id: input.run.id })
          }
        ],
        [{ text: "Отменить", callback_data: encodeCallbackData({ op: "cn", id: input.run.id }) }]
      ]
    }
  };
}

interface AttentionCopy {
  headline: string;
  whatHappened: string;
  whatToDo: string;
  resumeButtonLabel: string;
  showReleaseStaging: boolean;
}

function describeAttentionStatus(
  status: string,
  hasProtectedPaths: boolean
): AttentionCopy {
  switch (status) {
    case "PAUSED_RECOVERY":
      return {
        headline: "Работа прервана из-за перезапуска сервера",
        whatHappened:
          "Выполнение пакета остановилось при перезапуске ShipQueue (на безопасном этапе до выката в прод).",
        whatToDo:
          "Нажми «Возобновить с места остановки» - агент подхватит задачу с последней закрытой фазы.",
        resumeButtonLabel: "Возобновить с места остановки",
        showReleaseStaging: false
      };
    case "PAUSED_BUDGET":
      return {
        headline: "Пакет остановлен по лимиту бюджета",
        whatHappened:
          "Задача упёрлась в заданный лимит времени или токенов, чтобы не сжечь лишние квоты.",
        whatToDo:
          "Нажми «Дать ещё цикл», если нужно продолжить, или «Отменить», если задачу лучше разбить.",
        resumeButtonLabel: "Дать ещё цикл",
        showReleaseStaging: true
      };
    case "CONFLICT_BLOCKED":
      return {
        headline: "Конфликт с новыми правками в main",
        whatHappened:
          "Пока пакет был в работе, в основную ветку попали изменения тех же файлов - автомат не смог склеить их без риска.",
        whatToDo:
          "Нужно разобрать конфликт в ветке (вручную или через агента), затем нажать «Повторить шаг».",
        resumeButtonLabel: "Повторить шаг",
        showReleaseStaging: true
      };
    case "SHIP_LOCK_BUSY":
      return {
        headline: "Выкат ждёт - другой релиз ещё идёт",
        whatHappened: "Прод-выкат занят другим активным процессом.",
        whatToDo: "Подожди завершения другого выката и нажми «Повторить выкат».",
        resumeButtonLabel: "Повторить выкат",
        showReleaseStaging: false
      };
    case "PAUSED":
      return {
        headline: "Пакет стоит на паузе",
        whatHappened: "Выполнение пакета временно приостановлено.",
        whatToDo: "Нажми «Продолжить работу», когда будешь готов вернуть задачу в очередь.",
        resumeButtonLabel: "Продолжить работу",
        showReleaseStaging: true
      };
    case "BLOCKED":
      if (hasProtectedPaths) {
        return {
          headline: "Задеты защищённые файлы",
          whatHappened:
            "Агент изменил файлы из защищённого списка (инфраструктура/деплой/конфиги), поэтому автомат остановился.",
          whatToDo:
            "Проверь список файлов ниже: если правки ожидаемые - нажми «Одобрить защищённые файлы», иначе «Отменить».",
          resumeButtonLabel: "Повторить шаг",
          showReleaseStaging: true
        };
      }
      return {
        headline: "Автоматическая проверка остановила пакет",
        whatHappened: "Один из шагов проверки или сборки завершился с ошибкой.",
        whatToDo:
          "Посмотри причину в техдеталях или в панели /admin. Если проблема внешняя - нажми «Повторить шаг».",
        resumeButtonLabel: "Повторить шаг",
        showReleaseStaging: true
      };
    default:
      return {
        headline: `Требуется решение владельца (${status})`,
        whatHappened: "Выполнение пакета приостановлено и ждёт команды.",
        whatToDo: "Открой детали в панели или нажми «Продолжить работу».",
        resumeButtonLabel: "Продолжить работу",
        showReleaseStaging: true
      };
  }
}

/**
 * 4. Attention card for PAUSED_RECOVERY, PAUSED, PAUSED_BUDGET, BLOCKED, CONFLICT_BLOCKED, SHIP_LOCK_BUSY
 */
export function buildAttentionCard(
  input: CardRunBundle & {
    reason: string;
    protectedPaths?: readonly string[];
    adminPublicUrl?: string | null;
  },
  redactor: SecretRedactor = new SecretRedactor()
): RenderedTelegramCard {
  const canApproveProtected =
    !isSelfImprovePackage(input.project.slug, input.package.key) &&
    input.run.status === "BLOCKED" &&
    Boolean(input.protectedPaths && input.protectedPaths.length > 0) &&
    Boolean(input.run.head_commit_sha);

  const copy = describeAttentionStatus(input.run.status, canApproveProtected);
  const compactReason = input.reason.replace(/\s+/g, " ").trim().slice(0, 240);
  const adminUrl = input.adminPublicUrl
    ? `${input.adminPublicUrl.trim().replace(/\/+$/, "")}/admin`
    : null;

  const lines = [
    `[${input.project.name}] ${copy.headline}`,
    `Пакет: ${input.package.key} - ${input.package.title}`,
    "",
    `Что случилось: ${copy.whatHappened}`,
    `Что от тебя нужно: ${copy.whatToDo}`
  ];

  const secondaryRow: InlineKeyboardButton[] = [];
  if (copy.showReleaseStaging) {
    secondaryRow.push({
      text: "Освободить стенд",
      callback_data: encodeCallbackData({ op: "rl", id: input.run.id })
    });
  }
  secondaryRow.push({
    text: "Отменить",
    callback_data: encodeCallbackData({ op: "cn", id: input.run.id })
  });

  const rows: InlineKeyboardButton[][] = [
    [
      {
        text: copy.resumeButtonLabel,
        callback_data: encodeCallbackData({ op: "rm", id: input.run.id })
      }
    ],
    secondaryRow
  ];

  if (canApproveProtected && input.protectedPaths && input.run.head_commit_sha) {
    lines.push("");
    lines.push("Задетые защищённые файлы:");
    for (const p of input.protectedPaths) {
      lines.push(`- ${p}`);
    }
    lines.push(`Коммит: ${input.run.head_commit_sha.slice(0, 12)}`);
    rows.unshift([
      {
        text: "Одобрить защищённые файлы",
        callback_data: encodeCallbackData({
          op: "ap",
          id: input.run.id,
          sha: input.run.head_commit_sha
        })
      }
    ]);
  }

  if (compactReason) {
    lines.push("", `Техдетали: ${compactReason}`);
  }
  if (adminUrl) {
    lines.push(`Панель: ${adminUrl}`);
  }

  return {
    text: redactor.redactString(lines.join("\n")),
    replyMarkup: { inline_keyboard: rows }
  };
}

/**
 * 5. NEEDS_RESCOPE card
 */
export function buildNeedsRescopeCard(
  input: CardRunBundle & { reason: string },
  redactor: SecretRedactor = new SecretRedactor()
): RenderedTelegramCard {
  const text = redactor.redactString(
    [
      `[${input.project.name}] Требуется пересмотр плана (NEEDS_RESCOPE)`,
      `Пакет: ${input.package.key} - ${input.package.title}`,
      `Причина: ${input.reason}`,
      "Обновите план и перезапустите пакет новым запуском."
    ].join("\n")
  );

  return {
    text,
    replyMarkup: {
      inline_keyboard: [
        [
          {
            text: "Перезапустить по обновлённому плану",
            callback_data: encodeCallbackData({ op: "rr", id: input.run.id })
          }
        ],
        [{ text: "Отменить", callback_data: encodeCallbackData({ op: "cn", id: input.run.id }) }]
      ]
    }
  };
}

/**
 * 6. DEPLOY_UNKNOWN card (rollback button shown ONLY when !has_contract_migration && rollbackCompatible)
 */
export function buildDeployUnknownCard(
  input: CardRunBundle & { rollbackCompatible: boolean; reason?: string },
  redactor: SecretRedactor = new SecretRedactor()
): RenderedTelegramCard {
  const canRollback = !input.run.has_contract_migration && input.rollbackCompatible;
  const lines = [
    `[${input.project.name}] Неизвестный статус прод-выката (DEPLOY_UNKNOWN)`,
    `Пакет: ${input.package.key} - ${input.package.title}`,
    input.reason ? `Детали: ${input.reason}` : "Автоповтор отключён. Проверьте состояние прода вручную.",
    `Откат: ${
      canRollback
        ? `доступен (rollback_target=${(input.run.rollback_target_sha ?? "").slice(0, 12)})`
        : "заблокирован (has_contract_migration или несовместимый rollback_target)"
    }`
  ];

  const rows: InlineKeyboardButton[][] = [
    [
      {
        text: "Проверить состояние прода",
        callback_data: encodeCallbackData({ op: "ck", id: input.run.id })
      }
    ]
  ];

  if (canRollback) {
    rows.push([
      {
        text: "Откатить образ",
        callback_data: encodeCallbackData({ op: "rb", id: input.run.id })
      }
    ]);
  }

  rows.push([
    {
      text: "Пометить выкаченным",
      callback_data: encodeCallbackData({ op: "ms", id: input.run.id })
    }
  ]);

  return {
    text: redactor.redactString(lines.join("\n")),
    replyMarkup: { inline_keyboard: rows }
  };
}

export interface ExternalGateCardInput {
  gateId: string;
  projectName?: string;
  packageKey: string;
  label: string;
  description?: string | null;
  defaultDecision?: string | null;
  options?: readonly string[];
  waitingOnKeys?: readonly string[];
  isBlockingNow?: boolean;
}

/**
 * 7. external_gates card
 */
export function buildExternalGateCard(
  input: ExternalGateCardInput,
  redactor: SecretRedactor = new SecretRedactor()
): RenderedTelegramCard {
  const prefix = input.projectName ? `[${input.projectName}] ` : "";
  const waitingOn = (input.waitingOnKeys ?? []).map((k) => k.trim()).filter(Boolean);
  const cleanDescription = input.description?.trim() || "";
  const cleanDefault = input.defaultDecision?.trim() || "";
  const cleanOptions = (input.options ?? []).map((o) => o.trim()).filter(Boolean);

  const lines: string[] = [
    `${prefix}Ожидается ручной гейт для пакета ${input.packageKey}`,
    `Условие: ${input.label}`
  ];

  if (waitingOn.length > 0) {
    lines.push(`Статус: На будущее (после: ${waitingOn.join(", ")})`);
  } else if (input.isBlockingNow === false) {
    lines.push("Статус: На будущее");
  }

  if (cleanDescription) {
    lines.push("", `О чём речь: ${cleanDescription}`);
  }

  if (cleanOptions.length > 0) {
    lines.push("", "Варианты решения:");
    cleanOptions.forEach((opt, idx) => {
      lines.push(`${idx + 1}) ${opt}`);
    });
  }

  if (cleanDefault) {
    lines.push("", `Рекомендуемое решение: ${cleanDefault}`);
  }

  const text = redactor.redactString(lines.join("\n"));
  const quickCloseText = cleanDefault ? "Принять рекомендацию" : "Закрыть без комментария";

  return {
    text,
    replyMarkup: {
      inline_keyboard: [
        [
          {
            text: "Написать своё решение",
            callback_data: encodeCallbackData({ op: "gr", id: input.gateId })
          },
          {
            text: quickCloseText,
            callback_data: encodeCallbackData({ op: "gt", id: input.gateId })
          }
        ]
      ]
    }
  };
}
