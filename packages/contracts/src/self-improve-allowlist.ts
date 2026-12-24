export const SELF_IMPROVE_PROJECT_SLUG = "shipqueue";
export const SELF_IMPROVE_PACKAGE_PREFIX = "auto-incident-";

export const SELF_IMPROVE_MODIFIABLE_FILES = [
  "apps/runner/src/adapters/json-extract.ts",
  "apps/runner/src/engine/quota-patterns.ts"
] as const;

export const SELF_IMPROVE_NEW_TEST_DIRS = [
  "apps/runner/src/adapters/__tests__/",
  "apps/runner/src/engine/__tests__/"
] as const;

const MODIFIABLE_FILE_SET = new Set<string>(SELF_IMPROVE_MODIFIABLE_FILES);
const NEW_TEST_FILENAME_RE = /^[A-Za-z0-9._-]+\.test\.ts$/;
const ALLOWED_REGULAR_FILE_MODES = new Set<string>(["100644", "100755"]);

export interface SelfImproveDiffEntry {
  status: string;
  path: string;
  mode?: string;
  isSymlink?: boolean;
}

export type SelfImproveAllowlistResult =
  | { ok: true }
  | { ok: false; violations: string[] };

export function isSelfImprovePackage(projectSlug: string, packageKey: string): boolean {
  return (
    projectSlug === SELF_IMPROVE_PROJECT_SLUG &&
    packageKey.startsWith(SELF_IMPROVE_PACKAGE_PREFIX)
  );
}

function normalizeAndValidatePath(rawPath: string): { ok: true; path: string } | { ok: false } {
  if (!rawPath || rawPath.includes("\0")) return { ok: false };
  let norm = rawPath.trim().replace(/\\/g, "/");
  if (!norm || norm.startsWith("/")) return { ok: false };
  while (norm.startsWith("./")) {
    norm = norm.slice(2);
  }
  norm = norm.replace(/\/{2,}/g, "/");
  if (!norm || norm.endsWith("/")) return { ok: false };
  const segments = norm.split("/");
  if (segments.some((seg) => seg === "" || seg === "." || seg === "..")) {
    return { ok: false };
  }
  return { ok: true, path: norm };
}

function isAllowedNewTestPath(normPath: string): boolean {
  for (const dir of SELF_IMPROVE_NEW_TEST_DIRS) {
    if (!normPath.startsWith(dir)) continue;
    const remainder = normPath.slice(dir.length);
    // No subdirectories, no .., strictly *.test.ts directly inside the allowed __tests__/ dir
    if (!remainder || remainder.includes("/") || remainder.includes("..")) {
      return false;
    }
    return NEW_TEST_FILENAME_RE.test(remainder);
  }
  return false;
}

/**
 * Strict fail-closed allowlist for Self-Improve (auto-incident-*) packages:
 * - Only apps/runner/src/adapters/json-extract.ts and apps/runner/src/engine/quota-patterns.ts
 *   may be modified (status M or A; deletion/rename forbidden).
 * - Only NEW (status A) *.test.ts files directly inside apps/runner/src/adapters/__tests__/
 *   or apps/runner/src/engine/__tests__/ may be added (modifying/deleting existing tests or
 *   golden corpus is strictly forbidden).
 * - Empty diff is rejected fail-closed with EMPTY_DIFF.
 */
export function checkSelfImproveAllowlist(
  entries: ReadonlyArray<SelfImproveDiffEntry>
): SelfImproveAllowlistResult {
  if (entries.length === 0) {
    return { ok: false, violations: ["EMPTY_DIFF"] };
  }

  const violations: string[] = [];

  for (const entry of entries) {
    const status = entry.status.trim().toUpperCase();
    const mode = entry.mode?.trim();
    const normRes = normalizeAndValidatePath(entry.path);
    if (!normRes.ok) {
      violations.push(`INVALID_PATH:${entry.path}`);
      continue;
    }
    const normPath = normRes.path;

    // Fail-closed: reject symlinks (120000), submodules/gitlinks (160000), and any non-regular file mode
    if (entry.isSymlink === true || mode === "120000") {
      violations.push(`SYMLINK_FORBIDDEN:${normPath}`);
      continue;
    }
    if (mode === "160000") {
      violations.push(`SUBMODULE_FORBIDDEN:${normPath}`);
      continue;
    }
    if (mode !== undefined && mode !== "" && !ALLOWED_REGULAR_FILE_MODES.has(mode)) {
      violations.push(`DISALLOWED_MODE:${mode}:${normPath}`);
      continue;
    }

    if (MODIFIABLE_FILE_SET.has(normPath)) {
      if (status !== "M" && status !== "A") {
        violations.push(`DISALLOWED_STATUS:${status}:${normPath}`);
      }
      continue;
    }

    if (isAllowedNewTestPath(normPath)) {
      if (status !== "A") {
        violations.push(`EXISTING_TEST_MODIFICATION_FORBIDDEN:${status}:${normPath}`);
      }
      continue;
    }

    violations.push(`DISALLOWED_PATH:${status}:${normPath}`);
  }

  if (violations.length > 0) {
    return { ok: false, violations };
  }

  return { ok: true };
}
