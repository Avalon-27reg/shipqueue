import { describe, expect, it } from "vitest";
import {
  canTransition,
  isPackageCoveredByFullAutoShip,
  matchesAutoShipPackagePattern,
  projectAutoShipPolicySchema,
  resolveEffectiveAutoShipPolicy
} from "../index.js";

describe("project auto-ship policy contracts", () => {
  it("allows self-healing state machine transitions into REVISION_QUEUED and SHIPPING", () => {
    expect(canTransition("STAGING", "REVISION_QUEUED")).toBe(true);
    expect(canTransition("SHIPPING", "REVISION_QUEUED")).toBe(true);
    expect(canTransition("BLOCKED", "SHIPPING")).toBe(true);
  });
  it("matches wildcard package patterns safely without regex injection", () => {
    expect(matchesAutoShipPackagePattern("track1-m01", ["track1-*", "track2-*"])).toBe("track1-*");
    expect(matchesAutoShipPackagePattern("track2-v14", ["track1-*", "track2-*"])).toBe("track2-*");
    expect(matchesAutoShipPackagePattern("track3-01", ["track1-*", "track2-*"])).toBeNull();
    // Regex metacharacters in pattern are treated literally
    expect(matchesAutoShipPackagePattern("pkg.01+a", ["pkg.??+*"])).toBe("pkg.??+*");
    expect(matchesAutoShipPackagePattern("pkgX01+a", ["pkg.??+*"])).toBeNull();
  });

  it("never covers destructive_gate packages even under auto_ship_all or matching patterns", () => {
    const patternsPolicy = projectAutoShipPolicySchema.parse({
      mode: "auto_ship_patterns",
      package_patterns: ["track1-*", "track2-*"],
      auto_approve_expand_migrations: true
    });
    expect(isPackageCoveredByFullAutoShip("track2-v14", patternsPolicy, false)).toEqual({
      covered: true,
      matchedPattern: "track2-*"
    });
    expect(isPackageCoveredByFullAutoShip("track2-v15", patternsPolicy, true)).toEqual({
      covered: false,
      matchedPattern: null
    });

    const allPolicy = projectAutoShipPolicySchema.parse({
      mode: "auto_ship_all",
      package_patterns: [],
      auto_approve_expand_migrations: true
    });
    expect(isPackageCoveredByFullAutoShip("any-pkg", allPolicy, false)).toEqual({
      covered: true,
      matchedPattern: "*"
    });
    expect(isPackageCoveredByFullAutoShip("any-destructive", allPolicy, true)).toEqual({
      covered: false,
      matchedPattern: null
    });
  });

  it("resolves UI policy over static config fallback, and derives fallback when UI policy is unset", () => {
    const fromConfigPatterns = resolveEffectiveAutoShipPolicy(null, {
      acceptance_policy: "auto_ship_safe",
      auto_ship_packages: ["track1-*", "track2-*"]
    });
    expect(fromConfigPatterns.mode).toBe("auto_ship_patterns");
    expect(fromConfigPatterns.package_patterns).toEqual(["track1-*", "track2-*"]);
    expect(fromConfigPatterns.auto_approve_expand_migrations).toBe(true);

    const uiOverride = projectAutoShipPolicySchema.parse({
      mode: "manual",
      package_patterns: [],
      auto_approve_expand_migrations: false
    });
    const resolved = resolveEffectiveAutoShipPolicy(uiOverride, {
      acceptance_policy: "auto_ship_green",
      auto_ship_packages: ["track1-*"]
    });
    expect(resolved.mode).toBe("manual");
    expect(resolved.package_patterns).toEqual([]);
    expect(resolved.auto_approve_expand_migrations).toBe(false);
  });
});
