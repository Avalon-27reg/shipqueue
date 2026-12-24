import { describe, expect, it } from "vitest";
import {
  canTransition,
  importPackageItemSchema,
  premergeCheckStepSchema,
  premergeVerdictSchema
} from "../index.js";

describe("Final Hardening Contracts (S1, S2, B2)", () => {
  it("S1: importPackageItemSchema rejects leading '/', '\\', null bytes, and '..' in plan_path and audit_path", () => {
    const valid = importPackageItemSchema.safeParse({
      key: "PKG-SAFE-1",
      title: "Safe relative paths",
      plan_path: "plans/phase-1/pkg-01.md",
      audit_path: "plans/audits/pkg-01-audit.md"
    });
    expect(valid.success).toBe(true);

    const unsafePaths = [
      "/etc/passwd",
      "//etc/passwd",
      "../outside.md",
      "plans/../../outside.md",
      "plans/..\\outside.md",
      "plans\\pkg.md",
      "plans/pkg.md\0.txt",
      "..",
      "."
    ];

    for (const bad of unsafePaths) {
      expect(
        importPackageItemSchema.safeParse({
          key: "PKG-BAD-PLAN",
          title: "Bad plan_path",
          plan_path: bad
        }).success
      ).toBe(false);

      expect(
        importPackageItemSchema.safeParse({
          key: "PKG-BAD-AUDIT",
          title: "Bad audit_path",
          plan_path: "plans/ok.md",
          audit_path: bad
        }).success
      ).toBe(false);
    }
  });

  it("S2: premergeVerdictSchema and premergeCheckStepSchema reject '//...' and backslash paths in check_path and check_steps[].path", () => {
    const baseVerdict = {
      regression: { status: "pass" as const, evidence: "all tests green" },
      side_effects: { status: "pass" as const, evidence: "contracts intact" },
      think_ahead: { status: "pass" as const, evidence: "edge cases covered" },
      compatibility: { status: "pass" as const, evidence: "backward compatible" },
      floor_guard: { status: "pass" as const, exit_code: 0, notes: [] }
    };

    expect(
      premergeVerdictSchema.safeParse({
        ...baseVerdict,
        check_path: "/admin/overview"
      }).success
    ).toBe(true);

    expect(
      premergeVerdictSchema.safeParse({
        ...baseVerdict,
        check_path: "/"
      }).success
    ).toBe(true);

    for (const badPath of [
      "//evil.example.test/phish",
      "///evil.example.test",
      "/\\evil.example.test",
      "/orders\\export"
    ]) {
      expect(
        premergeVerdictSchema.safeParse({
          ...baseVerdict,
          check_path: badPath
        }).success
      ).toBe(false);

      expect(
        premergeCheckStepSchema.safeParse({
          title: "Check page",
          path: badPath,
          instruction: "Open staging link",
          expected: "Page loads"
        }).success
      ).toBe(false);
    }
  });

  it("B2: ALLOWED_TRANSITIONS allows CONFLICT_BLOCKED -> AUDITING", () => {
    expect(canTransition("CONFLICT_BLOCKED", "AUDITING")).toBe(true);
  });
});
