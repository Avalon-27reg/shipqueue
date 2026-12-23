import path from "node:path";

export function normalizeRelPath(filePath: string): { normalized: string; escapesRoot: boolean } {
  const slashes = filePath.replace(/\\/g, "/").trim();
  if (!slashes) {
    return { normalized: "", escapesRoot: false };
  }

  // Strip leading slashes before normalizing so "/./infra/..." resolves cleanly relative to repo root
  const withoutLeadingSlashes = slashes.replace(/^\/+/, "");
  const norm = path.posix.normalize(withoutLeadingSlashes).replace(/^(?:\.\/|\/)+/, "");

  const escapesRoot = norm === ".." || norm.startsWith("../") || norm.includes("/../");
  return { normalized: norm === "." ? "" : norm, escapesRoot };
}

function globToRegExp(pattern: string): RegExp {
  const { normalized } = normalizeRelPath(pattern);
  let regexStr = "^";
  let i = 0;

  while (i < normalized.length) {
    const ch = normalized[i]!;
    if (ch === "*") {
      if (normalized[i + 1] === "*") {
        // "**/" matches zero or more path segments; trailing "**" matches everything
        if (normalized[i + 2] === "/") {
          regexStr += "(?:.*/)?";
          i += 3;
        } else {
          regexStr += ".*";
          i += 2;
        }
      } else {
        regexStr += "[^/]*";
        i += 1;
      }
    } else if (ch === "?") {
      regexStr += "[^/]";
      i += 1;
    } else if (/[.+^${}()|[\]\\]/.test(ch)) {
      regexStr += `\\${ch}`;
      i += 1;
    } else {
      regexStr += ch;
      i += 1;
    }
  }

  regexStr += "$";
  return new RegExp(regexStr);
}

/**
 * Returns every changed file matching at least one configured protected_paths glob.
 * Fails closed on any path escaping repository root via "..".
 */
export function matchProtectedPaths(
  changedFiles: readonly string[],
  patterns: readonly string[]
): string[] {
  if (changedFiles.length === 0) {
    return [];
  }

  const compiled = patterns
    .map((p) => p.trim())
    .filter((p) => p.length > 0)
    .map((p) => globToRegExp(p));

  const matched: string[] = [];
  for (const rawFile of changedFiles) {
    const { normalized, escapesRoot } = normalizeRelPath(rawFile);
    if (!normalized) continue;
    if (escapesRoot) {
      // Fail-closed: path traversal escaping repo root is always treated as protected/blocked
      matched.push(normalized);
      continue;
    }
    if (compiled.length > 0 && compiled.some((re) => re.test(normalized))) {
      matched.push(normalized);
    }
  }
  return matched;
}
