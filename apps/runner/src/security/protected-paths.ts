import { constants as fsConstants } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";

export async function resolveSafeRepoFile(repoRoot: string, relPath: string): Promise<string> {
  const trimmed = relPath.trim();
  if (
    !trimmed ||
    relPath.includes("\0") ||
    trimmed.startsWith("/") ||
    trimmed.endsWith("/") ||
    trimmed.includes("\\")
  ) {
    throw new Error(`UNSAFE_REPO_PATH: invalid relative path "${relPath}"`);
  }

  const rawSegments = trimmed.split("/");
  if (rawSegments.some((seg) => seg.length === 0 || seg === "..")) {
    throw new Error(`UNSAFE_REPO_PATH: path traversal forbidden in "${relPath}"`);
  }
  const segments = rawSegments.filter((seg) => seg !== ".");
  if (segments.length === 0) {
    throw new Error(`UNSAFE_REPO_PATH: empty target file path "${relPath}"`);
  }

  const resolvedRoot = path.resolve(repoRoot);
  const rootLstat = await fs.lstat(resolvedRoot);
  if (rootLstat.isSymbolicLink() || !rootLstat.isDirectory()) {
    throw new Error("UNSAFE_REPO_PATH: repository root is not a real directory");
  }

  let current = resolvedRoot;
  for (let i = 0; i < segments.length; i += 1) {
    current = path.join(current, segments[i]!);
    const st = await fs.lstat(current);
    if (st.isSymbolicLink()) {
      throw new Error(`UNSAFE_REPO_PATH: symlink forbidden in repository path "${relPath}"`);
    }
    if (i < segments.length - 1 && !st.isDirectory()) {
      throw new Error(`UNSAFE_REPO_PATH: non-directory intermediate segment in "${relPath}"`);
    }
    if (i === segments.length - 1 && !st.isFile()) {
      throw new Error(`UNSAFE_REPO_PATH: target is not a regular file "${relPath}"`);
    }
  }

  const realRoot = await fs.realpath(resolvedRoot);
  const realFile = await fs.realpath(current);
  const rootPrefix = realRoot.endsWith(path.sep) ? realRoot : `${realRoot}${path.sep}`;
  if (!realFile.startsWith(rootPrefix)) {
    throw new Error(`UNSAFE_REPO_PATH: resolved path escapes repository root "${relPath}"`);
  }

  return realFile;
}

export async function writeSafeRepoFile(
  repoRoot: string,
  relPath: string,
  content: string
): Promise<void> {
  const safeFilePath = await resolveSafeRepoFile(repoRoot, relPath);
  const flags = fsConstants.O_WRONLY | fsConstants.O_TRUNC | (fsConstants.O_NOFOLLOW ?? 0);
  const fh = await fs.open(safeFilePath, flags);
  try {
    const st = await fh.stat();
    if (!st.isFile()) {
      throw new Error(`UNSAFE_REPO_PATH: target is not a regular file "${relPath}"`);
    }
    await fh.writeFile(content, "utf8");
  } finally {
    await fh.close();
  }
}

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
