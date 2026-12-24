import { describe, expect, it } from "vitest";
import { classifyQuotaError } from "../quota-patterns.js";

describe("quota-patterns classifier", () => {
  it("classifies 429 / rate limit / usage limit / quota exceeded / resource_exhausted as rate_limit", () => {
    expect(classifyQuotaError("HTTP 429 Too Many Requests", 1).kind).toBe("rate_limit");
    expect(classifyQuotaError("Error: usage limit reached for Gemini Models", 1).kind).toBe("rate_limit");
    expect(classifyQuotaError("RESOURCE_EXHAUSTED: quota exceeded for model", 1).kind).toBe("rate_limit");
    expect(classifyQuotaError("rate_limit_exceeded: slow down", 1).kind).toBe("rate_limit");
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

  it("returns none for normal build, lint, or test failures", () => {
    expect(classifyQuotaError("TypeError: Cannot read properties of undefined", 1).kind).toBe("none");
    expect(classifyQuotaError("AssertionError: expected 200 to be 404", 1).kind).toBe("none");
    expect(classifyQuotaError("", 0).kind).toBe("none");
  });
});
