export type QuotaErrorKind = "none" | "rate_limit" | "exhausted";

export interface QuotaErrorClassification {
  kind: QuotaErrorKind;
  retryAfterSec?: number;
  resetAtIso?: string;
  matchedPattern?: string;
}

const EXHAUSTED_PATTERNS: ReadonlyArray<{ name: string; regex: RegExp }> = [
  { name: "http_402", regex: /(?:^|[\s:(])402(?:\s+payment\s+required|\b)/i },
  { name: "payment_past_due", regex: /payment\s+(?:is\s+)?past\s+due/i },
  { name: "insufficient_quota", regex: /insufficient[_ -]?quota/i },
  { name: "insufficient_balance", regex: /insufficient[_ -]?balance/i },
  { name: "billing_hard_limit", regex: /billing\s+hard\s+limit/i },
  { name: "out_of_credits", regex: /out\s+of\s+credits|credit\s+balance\s+is\s+too\s+low/i },
  { name: "account_suspended", regex: /account\s+(?:is\s+)?suspended/i }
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
      /(?:plan|subscription|daily|weekly|monthly|session|codex)\s+(?:usage\s+)?limit\s*(?:reached|exceeded|hit)?|(?:reached|hit|exceeded)\s+(?:your\s+)?(?:plan|subscription|daily|weekly|monthly|session|codex)\s+(?:usage\s+)?limit/i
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
  /\bspawn\s+\S+\s+ENOENT\b/i
];

export function isProviderUnavailableError(text: string): boolean {
  const haystack = text.trim();
  if (!haystack) return false;
  return PROVIDER_UNAVAILABLE_PATTERNS.some((re) => re.test(haystack));
}

function extractRetryAfterSec(text: string): number | undefined {
  const headerMatch = /retry-after\s*[:=]\s*(\d+)/i.exec(text);
  if (headerMatch?.[1]) {
    const sec = Number(headerMatch[1]);
    if (Number.isFinite(sec) && sec > 0) return sec;
  }

  const relativeMatch =
    /(?:(?:re)?try(?:ing)?(?:\s+again)?\s+(?:after|in)|resets?\s+in)\s+(\d+)\s*(s|sec|secs|seconds?|m|min|mins|minutes?|h|hr|hrs|hours?|d|days?)?\b/i.exec(
      text
    );
  if (relativeMatch?.[1]) {
    const amount = Number(relativeMatch[1]);
    const unit = (relativeMatch[2] ?? "s").toLowerCase();
    if (Number.isFinite(amount) && amount > 0) {
      if (unit.startsWith("d")) return amount * 86_400;
      if (unit.startsWith("h")) return amount * 3600;
      if (unit.startsWith("m")) return amount * 60;
      return amount;
    }
  }

  return undefined;
}

function extractResetAtIso(text: string): string | undefined {
  const match =
    /resets?\s+(?:at|on)\s+([0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(?:\.[0-9]+)?(?:Z|[+-][0-9]{2}:[0-9]{2}))/i.exec(
      text
    );
  if (match?.[1] && !Number.isNaN(Date.parse(match[1]))) {
    return match[1];
  }
  return undefined;
}

/**
 * Classifies CLI stdout/stderr into exhausted (402/billing), rate_limit (429/quota), or none.
 * Clean, deterministic module isolated for safe allowlisted updates.
 */
export function classifyQuotaError(
  text: string,
  exitCode?: number | null
): QuotaErrorClassification {
  if (exitCode === 0 && !text.trim()) {
    return { kind: "none" };
  }
  const haystack = text.trim();
  if (!haystack) {
    return { kind: "none" };
  }

  for (const pat of EXHAUSTED_PATTERNS) {
    if (pat.regex.test(haystack)) {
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
        retryAfterSec: extractRetryAfterSec(haystack),
        resetAtIso: extractResetAtIso(haystack),
        matchedPattern: pat.name
      };
    }
  }

  return { kind: "none" };
}
