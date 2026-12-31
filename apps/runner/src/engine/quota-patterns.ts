export type QuotaErrorKind = "none" | "rate_limit" | "exhausted";

export interface QuotaErrorClassification {
  kind: QuotaErrorKind;
  retryAfterSec?: number;
  resetAtIso?: string;
  matchedPattern?: string;
}

const HARD_BILLING_EXHAUSTED_PATTERNS: ReadonlyArray<{ name: string; regex: RegExp }> = [
  { name: "http_402", regex: /(?:^|[\s:(])402(?:\s+payment\s+required|\b)/i },
  { name: "payment_past_due", regex: /payment\s+(?:is\s+)?past\s+due/i },
  { name: "insufficient_balance", regex: /insufficient[_ -]?balance/i },
  { name: "billing_hard_limit", regex: /billing\s+hard\s+limit/i },
  { name: "account_suspended", regex: /account\s+(?:is\s+)?suspended/i }
];

const SOFT_QUOTA_EXHAUSTED_PATTERNS: ReadonlyArray<{ name: string; regex: RegExp }> = [
  { name: "insufficient_quota", regex: /insufficient[_ -]?quota/i },
  { name: "out_of_credits", regex: /out\s+of\s+credits|credit\s+balance\s+is\s+too\s+low/i }
];

const RATE_LIMIT_PATTERNS: ReadonlyArray<{ name: string; regex: RegExp }> = [
  { name: "http_429", regex: /(?:^|[\s:(])429(?:\s+too\s+many\s+requests|\b)/i },
  { name: "too_many_requests", regex: /too\s+many\s+requests/i },
  { name: "rate_limit", regex: /rate[_ -]?limit(?:ed|_exceeded|\s+exceeded|\s+reached)?/i },
  {
    name: "quota_exceeded",
    regex:
      /quota[_ -]?exceeded|exceeded\s+your\s+(?:current\s+)?quota|(?:reached|hit)\s+(?:your\s+)?quota(?:\s+limit)?|quota\s+limit\s+(?:reached|exceeded)/i
  },
  { name: "usage_limit", regex: /usage\s+limit/i },
  {
    name: "plan_or_window_limit",
    regex:
      /(?:plan|subscription|daily|weekly|monthly|session|codex)\s+(?:usage\s+)?limit\s*(?:reached|exceeded|hit)?|(?:reached|hit|exceeded)\s+(?:your\s+)?(?:plan|subscription|daily|weekly|monthly|session|codex)\s+(?:usage\s+)?limit|(?:weekly|daily|session)\s+limit\s+reached/i
  },
  { name: "resource_exhausted", regex: /resource[_ -]?exhausted/i },
  { name: "overloaded_error", regex: /overloaded[_ -]?error|capacity\s+exceeded/i }
];

const PROVIDER_UNAVAILABLE_PATTERNS: readonly RegExp[] = [
  /\b(?:ECONNREFUSED|ECONNRESET|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH|EAI_AGAIN|ENOTFOUND)\b/i,
  /\b(?:fetch\s+failed|socket\s+hang\s+up|connection\s+refused|connection\s+reset|network\s+error|stream\s+disconnected|unexpected\s+eof)\b/i,
  /(?:^|[\s:(])(?:502\s+bad\s+gateway|503\s+service\s+unavailable|504\s+gateway\s+timeout)\b/i,
  /\bupstream\s+connect\s+error\b/i,
  /\b(?:authentication\s+failed|token\s+expired|not\s+logged\s+in|invalid[_ -]?api[_ -]?key|unauthorized|provideriniterror|model[_ -]?not[_ -]?found)\b/i,
  /\bthe\s+model\s+[`'"]?[A-Za-z0-9_./:#-]+[`'"]?\s+does\s+not\s+exist\b/i,
  /\bunknown\s+model\s+[`'"]?[A-Za-z0-9_./:#-]+[`'"]?/i,
  /(?:"type"\s*:\s*"NotFoundError"[^}]*"param"\s*:\s*"model"|"param"\s*:\s*"model"[^}]*"type"\s*:\s*"NotFoundError")/i,
  /\bspawn\s+\S+\s+ENOENT\b/i
];

const MONTH_INDEX_BY_PREFIX: Readonly<Record<string, number>> = {
  jan: 1,
  feb: 2,
  mar: 3,
  apr: 4,
  may: 5,
  jun: 6,
  jul: 7,
  aug: 8,
  sep: 9,
  oct: 10,
  nov: 11,
  dec: 12
};

const WEEKDAY_INDEX_BY_PREFIX: Readonly<Record<string, number>> = {
  sun: 0,
  mon: 1,
  tue: 2,
  wed: 3,
  thu: 4,
  fri: 5,
  sat: 6
};

export function isProviderUnavailableError(text: string): boolean {
  const haystack = text.trim();
  if (!haystack) return false;
  return PROVIDER_UNAVAILABLE_PATTERNS.some((re) => re.test(haystack));
}

function unitToSeconds(amount: number, rawUnit: string | undefined): number {
  const unit = (rawUnit ?? "s").toLowerCase();
  if (unit.startsWith("d")) return amount * 86_400;
  if (unit.startsWith("h")) return amount * 3600;
  if (unit.startsWith("m")) return amount * 60;
  return amount;
}

function extractRetryAfterSec(text: string): number | undefined {
  const bounded = text.length > 8192 ? text.slice(0, 8192) : text;
  const headerMatch = /retry-after\s*[:=]\s*(\d+)/i.exec(bounded);
  if (headerMatch?.[1]) {
    const sec = Number(headerMatch[1]);
    if (Number.isFinite(sec) && sec > 0) return sec;
  }

  const prefixRe = /(?:(?:re)?try(?:ing)?(?:\s+again)?\s+(?:after|in)|resets?\s+in)\s+/gi;
  let prefixMatch: RegExpExecArray | null;
  while ((prefixMatch = prefixRe.exec(bounded)) !== null) {
    const segRe =
      /(\d+)\s*(d|days?|h|hr|hrs|hours?|m|min|mins|minutes?|s|sec|secs|seconds?)?\b(?:[\s,]+(?:and\s+)?)?/iy;
    segRe.lastIndex = prefixMatch.index + prefixMatch[0].length;
    let totalSec = 0;
    let segmentIndex = 0;
    let seg: RegExpExecArray | null;
    while ((seg = segRe.exec(bounded)) !== null) {
      // Only the first segment may omit a unit (defaults to seconds); subsequent segments require an explicit unit
      if (segmentIndex > 0 && !seg[2]) {
        break;
      }
      const amount = Number(seg[1]);
      if (Number.isFinite(amount) && amount > 0) {
        totalSec += unitToSeconds(amount, seg[2]);
        segmentIndex += 1;
      } else {
        break;
      }
    }
    if (segmentIndex > 0 && totalSec > 0) {
      return totalSec;
    }
  }

  return undefined;
}

function toHour24(rawHour: number, ampm?: string): number | null {
  if (!Number.isFinite(rawHour)) return null;
  if (ampm) {
    if (rawHour < 1 || rawHour > 12) return null;
    const lower = ampm.toLowerCase();
    if (lower === "am") return rawHour === 12 ? 0 : rawHour;
    if (lower === "pm") return rawHour === 12 ? 12 : rawHour + 12;
    return null;
  }
  if (rawHour < 0 || rawHour > 23) return null;
  return rawHour;
}

interface ZonedCalendarParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
  weekday: number;
}

function normalizeTimeZone(tzHint?: string): string | null {
  const trimmed = tzHint?.trim();
  if (!trimmed) return null;
  const upper = trimmed.toUpperCase();
  if (upper === "UTC" || upper === "GMT" || upper === "Z") return "UTC";
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: trimmed }).format(new Date(0));
    return trimmed;
  } catch {
    return null;
  }
}

function getCalendarParts(date: Date, timeZone: string | null): ZonedCalendarParts {
  if (!timeZone) {
    return {
      year: date.getFullYear(),
      month: date.getMonth() + 1,
      day: date.getDate(),
      hour: date.getHours(),
      minute: date.getMinutes(),
      second: date.getSeconds(),
      weekday: date.getDay()
    };
  }
  if (timeZone === "UTC") {
    return {
      year: date.getUTCFullYear(),
      month: date.getUTCMonth() + 1,
      day: date.getUTCDate(),
      hour: date.getUTCHours(),
      minute: date.getUTCMinutes(),
      second: date.getUTCSeconds(),
      weekday: date.getUTCDay()
    };
  }

  const fmt = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    weekday: "short",
    hourCycle: "h23"
  });
  const map: Record<string, string> = {};
  for (const part of fmt.formatToParts(date)) {
    if (part.type !== "literal") {
      map[part.type] = part.value;
    }
  }
  const wkPrefix = (map.weekday ?? "sun").slice(0, 3).toLowerCase();
  return {
    year: Number(map.year ?? 1970),
    month: Number(map.month ?? 1),
    day: Number(map.day ?? 1),
    hour: Number(map.hour ?? 0) % 24,
    minute: Number(map.minute ?? 0),
    second: Number(map.second ?? 0),
    weekday: WEEKDAY_INDEX_BY_PREFIX[wkPrefix] ?? 0
  };
}

function buildZonedDate(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  timeZone: string | null
): Date {
  if (!timeZone) {
    return new Date(year, month - 1, day, hour, minute, 0, 0);
  }
  if (timeZone === "UTC") {
    return new Date(Date.UTC(year, month - 1, day, hour, minute, 0, 0));
  }

  const desiredUtcWallMs = Date.UTC(year, month - 1, day, hour, minute, 0, 0);
  let guessMs = desiredUtcWallMs;
  for (let pass = 0; pass < 2; pass += 1) {
    const parts = getCalendarParts(new Date(guessMs), timeZone);
    const observedWallMs = Date.UTC(
      parts.year,
      parts.month - 1,
      parts.day,
      parts.hour,
      parts.minute,
      parts.second,
      0
    );
    guessMs += desiredUtcWallMs - observedWallMs;
  }
  return new Date(guessMs);
}

function extractResetAtIso(text: string, now: Date): string | undefined {
  const bounded = text.length > 8192 ? text.slice(0, 8192) : text;
  // 1. Explicit ISO-8601 timestamp ("resets at 2026-12-24T14:01:42Z" / "try again at 2026-12-31T16:00:00Z")
  const isoMatch =
    /(?:resets?|try(?:\s+again)?)\s+(?:at|on)\s+([0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(?:\.[0-9]+)?(?:Z|[+-][0-9]{2}:[0-9]{2}))/i.exec(
      bounded
    );
  if (isoMatch?.[1] && !Number.isNaN(Date.parse(isoMatch[1]))) {
    return isoMatch[1];
  }

  // 2. Claude Code CLI pipe-epoch format ("Claude AI usage limit reached|1798819200")
  const pipeEpochMatch = /usage\s+limit\s+reached\|(\d{10,13})\b/i.exec(bounded);
  if (pipeEpochMatch?.[1]) {
    const raw = Number(pipeEpochMatch[1]);
    if (Number.isFinite(raw) && raw > 0) {
      const epochMs = pipeEpochMatch[1].length > 10 ? raw : raw * 1000;
      const d = new Date(epochMs);
      if (!Number.isNaN(d.getTime())) {
        return d.toISOString();
      }
    }
  }

  // 3a. [Weekday,] Month Day[, Year] [at] HH[:MM] [AM|PM] [(TZ)]
  // e.g. "try again at Jan 4, 2027, 3:38 PM", "try again on Thursday, Jan 4, 2027 at 3:38 PM", "resets Jan 2 at 4pm (UTC)"
  const monthFirstMatch =
    /(?:(?:re)?try(?:\s+again)?|resets?)(?:\s+(?:at|on))?\s+(?:(?:Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday|Mon|Tues?|Wed|Thu(?:rs?)?|Fri|Sat|Sun)\.?,?\s+)?(Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:t(?:ember)?)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\.?\s+(\d{1,2})(?:st|nd|rd|th)?(?:,?\s+(\d{4}))?(?:,?\s+(?:at\s+)?|\s+at\s+)(\d{1,2})(?::(\d{2}))?(?:\s*(am|pm)\b)?(?:\s*\(([A-Za-z0-9_+-]+(?:\/[A-Za-z0-9_+-]+)?)\)|\s+(UTC|GMT)\b)?/i.exec(
      bounded
    );
  if (monthFirstMatch) {
    const month = MONTH_INDEX_BY_PREFIX[monthFirstMatch[1]!.slice(0, 3).toLowerCase()];
    const day = Number(monthFirstMatch[2]);
    const explicitYear = monthFirstMatch[3] ? Number(monthFirstMatch[3]) : null;
    const rawHour = Number(monthFirstMatch[4]);
    const hasMinute = monthFirstMatch[5] !== undefined;
    const minute = hasMinute ? Number(monthFirstMatch[5]) : 0;
    const ampm = monthFirstMatch[6];
    const tz = normalizeTimeZone(monthFirstMatch[7] ?? monthFirstMatch[8]);
    const hour24 = (hasMinute || ampm) ? toHour24(rawHour, ampm) : null;

    if (month && day >= 1 && day <= 31 && hour24 !== null && minute >= 0 && minute <= 59) {
      const baseYear = explicitYear ?? getCalendarParts(now, tz).year;
      let candidate = buildZonedDate(baseYear, month, day, hour24, minute, tz);
      if (!explicitYear && candidate.getTime() < now.getTime() - 12 * 3600_000) {
        candidate = buildZonedDate(baseYear + 1, month, day, hour24, minute, tz);
      }
      if (!Number.isNaN(candidate.getTime())) {
        return candidate.toISOString();
      }
    }
  }

  // 3b. [Weekday,] Day Month[, Year] [at] HH[:MM] [AM|PM] [(TZ)] (e.g. "resets on 4 Jan 2027 at 15:38 UTC")
  const dayFirstMatch =
    /(?:(?:re)?try(?:\s+again)?|resets?)(?:\s+(?:at|on))?\s+(?:(?:Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday|Mon|Tues?|Wed|Thu(?:rs?)?|Fri|Sat|Sun)\.?,?\s+)?(\d{1,2})(?:st|nd|rd|th)?\s+(Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:t(?:ember)?)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\.?(?:,?\s+(\d{4}))?(?:,?\s+(?:at\s+)?|\s+at\s+)(\d{1,2})(?::(\d{2}))?(?:\s*(am|pm)\b)?(?:\s*\(([A-Za-z0-9_+-]+(?:\/[A-Za-z0-9_+-]+)?)\)|\s+(UTC|GMT)\b)?/i.exec(
      bounded
    );
  if (dayFirstMatch) {
    const day = Number(dayFirstMatch[1]);
    const month = MONTH_INDEX_BY_PREFIX[dayFirstMatch[2]!.slice(0, 3).toLowerCase()];
    const explicitYear = dayFirstMatch[3] ? Number(dayFirstMatch[3]) : null;
    const rawHour = Number(dayFirstMatch[4]);
    const hasMinute = dayFirstMatch[5] !== undefined;
    const minute = hasMinute ? Number(dayFirstMatch[5]) : 0;
    const ampm = dayFirstMatch[6];
    const tz = normalizeTimeZone(dayFirstMatch[7] ?? dayFirstMatch[8]);
    const hour24 = (hasMinute || ampm) ? toHour24(rawHour, ampm) : null;

    if (month && day >= 1 && day <= 31 && hour24 !== null && minute >= 0 && minute <= 59) {
      const baseYear = explicitYear ?? getCalendarParts(now, tz).year;
      let candidate = buildZonedDate(baseYear, month, day, hour24, minute, tz);
      if (!explicitYear && candidate.getTime() < now.getTime() - 12 * 3600_000) {
        candidate = buildZonedDate(baseYear + 1, month, day, hour24, minute, tz);
      }
      if (!Number.isNaN(candidate.getTime())) {
        return candidate.toISOString();
      }
    }
  }

  // 4. Weekday [at] HH[:MM] [AM|PM] [(TZ)] (e.g. "try again on Thursday at 3:38 PM")
  const weekdayMatch =
    /(?:(?:re)?try(?:\s+again)?|resets?)(?:\s+on)?\s+(Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday|Mon|Tues?|Wed|Thu(?:rs?)?|Fri|Sat|Sun)\.?(?:,?\s+(?:at\s+)?|\s+at\s+)(\d{1,2})(?::(\d{2}))?(?:\s*(am|pm)\b)?(?:\s*\(([A-Za-z0-9_+-]+(?:\/[A-Za-z0-9_+-]+)?)\)|\s+(UTC|GMT)\b)?/i.exec(
      bounded
    );
  if (weekdayMatch) {
    const targetDow = WEEKDAY_INDEX_BY_PREFIX[weekdayMatch[1]!.slice(0, 3).toLowerCase()];
    const rawHour = Number(weekdayMatch[2]);
    const hasMinute = weekdayMatch[3] !== undefined;
    const minute = hasMinute ? Number(weekdayMatch[3]) : 0;
    const ampm = weekdayMatch[4];
    const tz = normalizeTimeZone(weekdayMatch[5] ?? weekdayMatch[6]);
    const hour24 = (hasMinute || ampm) ? toHour24(rawHour, ampm) : null;

    if (targetDow !== undefined && hour24 !== null && minute >= 0 && minute <= 59) {
      const nowParts = getCalendarParts(now, tz);
      let daysAhead = (targetDow - nowParts.weekday + 7) % 7;
      let candidate = buildZonedDate(
        nowParts.year,
        nowParts.month,
        nowParts.day + daysAhead,
        hour24,
        minute,
        tz
      );
      if (daysAhead === 0 && candidate.getTime() <= now.getTime() - 60_000) {
        daysAhead = 7;
        candidate = buildZonedDate(
          nowParts.year,
          nowParts.month,
          nowParts.day + daysAhead,
          hour24,
          minute,
          tz
        );
      }
      if (!Number.isNaN(candidate.getTime())) {
        return candidate.toISOString();
      }
    }
  }

  // 5. Intraday time of day ("try again at 3:38 PM", "resets at 15:38", "resets 4pm (UTC)")
  const intradayMatch =
    /(?:(?:re)?try(?:\s+again)?\s+at|resets?(?:\s+at)?)\s+(\d{1,2})(?::(\d{2}))?(?:\s*(am|pm)\b)?(?:\s*\(([A-Za-z0-9_+-]+(?:\/[A-Za-z0-9_+-]+)?)\)|\s+(UTC|GMT)\b)?/i.exec(
      bounded
    );
  if (intradayMatch) {
    const rawHour = Number(intradayMatch[1]);
    const hasMinute = intradayMatch[2] !== undefined;
    const minute = hasMinute ? Number(intradayMatch[2]) : 0;
    const ampm = intradayMatch[3];
    const tz = normalizeTimeZone(intradayMatch[4] ?? intradayMatch[5]);
    // Require either `:MM` or `AM/PM` so plain numbers never false-match as times
    const hour24 = (hasMinute || ampm) ? toHour24(rawHour, ampm) : null;

    if (hour24 !== null && minute >= 0 && minute <= 59) {
      const nowParts = getCalendarParts(now, tz);
      let candidate = buildZonedDate(
        nowParts.year,
        nowParts.month,
        nowParts.day,
        hour24,
        minute,
        tz
      );
      if (candidate.getTime() <= now.getTime() - 60_000) {
        candidate = buildZonedDate(
          nowParts.year,
          nowParts.month,
          nowParts.day + 1,
          hour24,
          minute,
          tz
        );
      }
      if (!Number.isNaN(candidate.getTime())) {
        return candidate.toISOString();
      }
    }
  }

  return undefined;
}

/**
 * Classifies CLI stdout/stderr into exhausted (402/billing), rate_limit (429/quota/weekly window), or none.
 * Clean, deterministic module isolated for safe allowlisted updates.
 */
export function classifyQuotaError(
  text: string,
  exitCode?: number | null,
  now: Date = new Date()
): QuotaErrorClassification {
  if (exitCode === 0 && !text.trim()) {
    return { kind: "none" };
  }
  const haystack = text.trim();
  if (!haystack) {
    return { kind: "none" };
  }

  for (const pat of HARD_BILLING_EXHAUSTED_PATTERNS) {
    if (pat.regex.test(haystack)) {
      return {
        kind: "exhausted",
        matchedPattern: pat.name
      };
    }
  }

  const retryAfterSec = extractRetryAfterSec(haystack);
  const resetAtIso = extractResetAtIso(haystack, now);
  const hasTimedResetWindow = retryAfterSec !== undefined || resetAtIso !== undefined;

  for (const pat of SOFT_QUOTA_EXHAUSTED_PATTERNS) {
    if (pat.regex.test(haystack)) {
      if (hasTimedResetWindow) {
        return {
          kind: "rate_limit",
          retryAfterSec,
          resetAtIso,
          matchedPattern: pat.name
        };
      }
      return {
        kind: "exhausted",
        matchedPattern: pat.name
      };
    }
  }

  for (const pat of RATE_LIMIT_PATTERNS) {
    if (pat.regex.test(haystack)) {
      return {
        kind: "rate_limit",
        retryAfterSec,
        resetAtIso,
        matchedPattern: pat.name
      };
    }
  }

  return { kind: "none" };
}
