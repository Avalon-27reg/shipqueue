import { z } from "zod";

export const AUTO_SHIP_POLICY_MODES = [
  "manual",
  "auto_ship_safe",
  "auto_ship_patterns",
  "auto_ship_all"
] as const;

export type AutoShipPolicyMode = (typeof AUTO_SHIP_POLICY_MODES)[number];

export const projectAutoShipPolicySchema = z
  .object({
    mode: z.enum(AUTO_SHIP_POLICY_MODES).default("manual"),
    package_patterns: z
      .array(z.string().trim().min(1).max(120))
      .max(50)
      .default([]),
    auto_approve_expand_migrations: z.boolean().default(true),
    updated_at: z.string().nullable().optional(),
    updated_by: z.string().nullable().optional()
  })
  .strict();

export type ProjectAutoShipPolicy = z.infer<typeof projectAutoShipPolicySchema>;

function compileSafeGlob(pattern: string): RegExp {
  const escaped = pattern
    .trim()
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*/g, ".*")
    .replace(/\?/g, ".");
  return new RegExp(`^${escaped}$`);
}

export function matchesAutoShipPackagePattern(
  packageKey: string,
  patterns: readonly string[]
): string | null {
  const key = packageKey.trim();
  if (!key) return null;
  for (const raw of patterns) {
    const pat = raw.trim();
    if (!pat) continue;
    if (compileSafeGlob(pat).test(key)) {
      return pat;
    }
  }
  return null;
}

export function isPackageCoveredByFullAutoShip(
  packageKey: string,
  policy: Pick<ProjectAutoShipPolicy, "mode" | "package_patterns">,
  destructiveGate = false
): { covered: boolean; matchedPattern: string | null } {
  if (destructiveGate) {
    return { covered: false, matchedPattern: null };
  }
  if (policy.mode === "auto_ship_all") {
    return { covered: true, matchedPattern: "*" };
  }
  if (policy.mode === "auto_ship_patterns") {
    const matched = matchesAutoShipPackagePattern(packageKey, policy.package_patterns);
    if (matched) {
      return { covered: true, matchedPattern: matched };
    }
  }
  return { covered: false, matchedPattern: null };
}

export interface StaticConfigAutoShipFallback {
  acceptance_policy?: "manual" | "auto_ship_safe" | "auto_ship_green";
  auto_ship_packages?: readonly string[];
  auto_approve_expand_migrations?: boolean;
}

export function resolveEffectiveAutoShipPolicy(
  uiPolicy: ProjectAutoShipPolicy | null | undefined,
  configFallback?: StaticConfigAutoShipFallback
): ProjectAutoShipPolicy {
  if (uiPolicy) {
    return projectAutoShipPolicySchema.parse(uiPolicy);
  }

  const patterns = (configFallback?.auto_ship_packages ?? [])
    .map((p) => p.trim())
    .filter((p) => p.length > 0);

  if (patterns.length > 0) {
    return {
      mode: "auto_ship_patterns",
      package_patterns: patterns,
      auto_approve_expand_migrations: configFallback?.auto_approve_expand_migrations ?? true
    };
  }

  if (configFallback?.acceptance_policy === "auto_ship_green") {
    return {
      mode: "auto_ship_all",
      package_patterns: [],
      auto_approve_expand_migrations: configFallback?.auto_approve_expand_migrations ?? true
    };
  }

  if (configFallback?.acceptance_policy === "auto_ship_safe") {
    return {
      mode: "auto_ship_safe",
      package_patterns: [],
      auto_approve_expand_migrations: configFallback?.auto_approve_expand_migrations ?? false
    };
  }

  return {
    mode: "manual",
    package_patterns: [],
    auto_approve_expand_migrations: false
  };
}
