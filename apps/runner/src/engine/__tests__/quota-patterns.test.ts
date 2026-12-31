import { describe, expect, it } from "vitest";
import { classifyQuotaError, isProviderUnavailableError } from "../quota-patterns.js";

describe("quota-patterns classifier", () => {
  it("classifies 429 / rate limit / usage limit / quota exceeded / resource_exhausted / codex plan limits as rate_limit", () => {
    expect(classifyQuotaError("HTTP 429 Too Many Requests", 1).kind).toBe("rate_limit");
    expect(classifyQuotaError("Error: usage limit reached for Gemini Models", 1).kind).toBe("rate_limit");
    expect(classifyQuotaError("RESOURCE_EXHAUSTED: quota exceeded for model", 1).kind).toBe("rate_limit");
    expect(classifyQuotaError("rate_limit_exceeded: slow down", 1).kind).toBe("rate_limit");
    expect(
      classifyQuotaError("You've hit your usage limit. Upgrade to Pro or try again in 45m.", 1)
    ).toMatchObject({
      kind: "rate_limit",
      retryAfterSec: 2700
    });
    expect(classifyQuotaError("Error: Plan limit reached for Codex CLI", 1).kind).toBe("rate_limit");
    expect(classifyQuotaError("Subscription limit exceeded; resets in 2 hours", 1)).toMatchObject({
      kind: "rate_limit",
      retryAfterSec: 7200
    });
  });

  it("extracts Retry-After seconds, relative durations, and ISO reset timestamps", () => {
    const retryHeader = classifyQuotaError("429 Too Many Requests\nRetry-After: 120", 1);
    expect(retryHeader.kind).toBe("rate_limit");
    expect(retryHeader.retryAfterSec).toBe(120);

    const retryMinutes = classifyQuotaError("Rate limit exceeded. Please retry in 5 minutes.", 1);
    expect(retryMinutes.kind).toBe("rate_limit");
    expect(retryMinutes.retryAfterSec).toBe(300);

    const resetIso = classifyQuotaError(
      "Usage limit reached; resets at 2026-12-24T14:01:42Z",
      1
    );
    expect(resetIso.kind).toBe("rate_limit");
    expect(resetIso.resetAtIso).toBe("2026-12-24T14:01:42Z");
  });

  it("classifies 402 / payment past due / insufficient_quota / out of credits as exhausted", () => {
    expect(classifyQuotaError("HTTP 402 Payment Required", 1).kind).toBe("exhausted");
    expect(classifyQuotaError("Your payment is past due. Please update billing.", 1).kind).toBe("exhausted");
    expect(classifyQuotaError("Error: insufficient_quota on account", 1).kind).toBe("exhausted");
    expect(classifyQuotaError("billing hard limit has been reached", 1).kind).toBe("exhausted");
    expect(classifyQuotaError("You are out of credits", 1).kind).toBe("exhausted");
    expect(
      classifyQuotaError("APIError: Insufficient Balance (insufficient_balance_error)", 1).kind
    ).toBe("exhausted");
  });

  it("detects transient provider/local-LLM unavailability without matching normal code/test errors", () => {
    expect(isProviderUnavailableError("FetchError: connect ECONNREFUSED 127.0.0.1:8096")).toBe(true);
    expect(isProviderUnavailableError("TypeError: fetch failed (socket hang up)")).toBe(true);
    expect(isProviderUnavailableError("HTTP 503 Service Unavailable from upstream")).toBe(true);
    expect(isProviderUnavailableError("Error: 502 Bad Gateway")).toBe(true);
    expect(isProviderUnavailableError("Error: Connection refused by llama-server")).toBe(true);
    expect(isProviderUnavailableError("Authentication failed: token expired or not logged in")).toBe(
      true
    );
    expect(
      isProviderUnavailableError(
        'APIError: HTTP 404: The model `coder` does not exist. Valid aliases: qwen4.: {"error":{"message":"The model `coder` does not exist. Valid aliases: qwen4.","type":"NotFoundError","param":"model","code":404}}'
      )
    ).toBe(true);
    expect(
      isProviderUnavailableError(
        "Error: The model 'gpt-5-preview' does not exist or you do not have access to it."
      )
    ).toBe(true);
    expect(isProviderUnavailableError("APIError: unknown model 'llama.cpp/coder'")).toBe(true);
    expect(
      isProviderUnavailableError('{"code":404,"param":"model","type":"NotFoundError"}')
    ).toBe(true);

    expect(isProviderUnavailableError("TypeError: Cannot read properties of undefined")).toBe(false);
    expect(isProviderUnavailableError("AssertionError: expected 200 to be 404")).toBe(false);
    expect(isProviderUnavailableError("Error: HTTP 404: User profile does not exist")).toBe(false);
    expect(isProviderUnavailableError("TS2322: Type 'string' is not assignable to type 'number'")).toBe(
      false
    );
  });

  it("returns none for normal build, lint, or test failures", () => {
    expect(classifyQuotaError("TypeError: Cannot read properties of undefined", 1).kind).toBe("none");
    expect(classifyQuotaError("AssertionError: expected 200 to be 404", 1).kind).toBe("none");
    expect(classifyQuotaError("", 0).kind).toBe("none");
  });

  it("parses Codex/Claude human-readable intraday, multi-day weekly, weekday, epoch-pipe, and compound relative reset times", () => {
    const refNow = new Date("2026-12-29T12:09:00Z");

    // 1. Compound relative durations ("2 days, 4 hours", "1d 6h 30m")
    const compound = classifyQuotaError(
      "Weekly usage limit reached; try again in 2 days, 4 hours and 30 minutes.",
      1,
      refNow
    );
    expect(compound.kind).toBe("rate_limit");
    expect(compound.retryAfterSec).toBe(2 * 86_400 + 4 * 3600 + 30 * 60);

    // 2. Codex intraday time with explicit timezone ("try again at 3:38 PM (UTC)")
    const codexIntraday = classifyQuotaError(
      "You’ve hit your usage limit. Upgrade to Pro (https://chatgpt.com/explore/pro), visit https://chatgpt.com/settings/usage to purchase more credits or try again at 3:38 PM (UTC).",
      1,
      refNow
    );
    expect(codexIntraday.kind).toBe("rate_limit");
    expect(codexIntraday.resetAtIso).toBe("2026-12-29T15:38:00.000Z");

    // 3. Intraday time already passed today -> rolls over to tomorrow (+24h)
    const codexNextDay = classifyQuotaError(
      "You've hit your usage limit or try again at 9:15 AM (UTC).",
      1,
      refNow
    );
    expect(codexNextDay.kind).toBe("rate_limit");
    expect(codexNextDay.resetAtIso).toBe("2026-12-30T09:15:00.000Z");

    // 4. Multi-day weekly reset with explicit year ("try again at Jan 4, 2027, 3:38 PM (UTC)" and "Weekday, Month Day")
    const weeklyWithYear = classifyQuotaError(
      "Weekly plan limit reached. Please try again at Jan 4, 2027, 3:38 PM (UTC).",
      1,
      refNow
    );
    expect(weeklyWithYear.kind).toBe("rate_limit");
    expect(weeklyWithYear.resetAtIso).toBe("2027-01-04T15:38:00.000Z");

    const weeklyWeekdayMonth = classifyQuotaError(
      "Weekly plan limit reached. Try again on Monday, Jan 4, 2027 at 3:38 PM (UTC).",
      1,
      refNow
    );
    expect(weeklyWeekdayMonth.kind).toBe("rate_limit");
    expect(weeklyWeekdayMonth.resetAtIso).toBe("2027-01-04T15:38:00.000Z");

    const weeklyDayFirst = classifyQuotaError(
      "Weekly plan limit reached; resets on 4 Jan 2027 at 15:38 UTC.",
      1,
      refNow
    );
    expect(weeklyDayFirst.kind).toBe("rate_limit");
    expect(weeklyDayFirst.resetAtIso).toBe("2027-01-04T15:38:00.000Z");

    // 5. Multi-day weekly reset across Dec -> Jan year boundary WITHOUT explicit year
    const weeklyCrossYear = classifyQuotaError(
      "Weekly limit reached ∙ resets Jan 2 at 4pm (UTC)",
      1,
      refNow
    );
    expect(weeklyCrossYear.kind).toBe("rate_limit");
    expect(weeklyCrossYear.resetAtIso).toBe("2027-01-02T16:00:00.000Z");

    // 6. Weekday + time ("try again on Thursday at 3:38 PM (UTC)" from Tue Dec 29 -> Thu Dec 31)
    const weeklyWeekday = classifyQuotaError(
      "Weekly usage limit hit; try again on Thursday at 3:38 PM (UTC).",
      1,
      refNow
    );
    expect(weeklyWeekday.kind).toBe("rate_limit");
    expect(weeklyWeekday.resetAtIso).toBe("2026-12-31T15:38:00.000Z");

    // 7. Claude CLI pipe-epoch format ("Claude AI usage limit reached|1798819200")
    const epochSec = Math.floor(Date.parse("2027-01-01T16:00:00Z") / 1000);
    const claudeEpoch = classifyQuotaError(
      `Claude AI usage limit reached|${epochSec}`,
      1,
      refNow
    );
    expect(claudeEpoch.kind).toBe("rate_limit");
    expect(claudeEpoch.resetAtIso).toBe("2027-01-01T16:00:00.000Z");

    // 8. Subscription quota message mentioning "out of credits" WITH an explicit reset window is rate_limit (auto-recoverable), NOT permanent exhausted
    const recoverableCredits = classifyQuotaError(
      "You are out of credits for this weekly window; resets at 2027-01-02T12:00:00Z",
      1,
      refNow
    );
    expect(recoverableCredits.kind).toBe("rate_limit");
    expect(recoverableCredits.resetAtIso).toBe("2027-01-02T12:00:00Z");
  });
});
