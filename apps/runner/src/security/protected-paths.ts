import { constants as fsConstants } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { getDiffFilesBetween, runGit } from "../engine/git.js";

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

/**
 * Verifies whether all currently touched protected_paths were already approved at
 * `approvedProtectedCommitSha` AND have identical base/target blobs, modes, and working-tree
 * state after a rebase or merge onto `baseRef`. Fails closed if any protected path changed.
 */
export async function areProtectedPathsApproved(params: {
  worktreePath: string;
  baseRef: string;
  protectedPatterns: readonly string[];
  touchedProtected: readonly string[];
  approvedProtectedCommitSha: string | null | undefined;
  targetHeadSha: string;
}): Promise<boolean> {
  if (params.touchedProtected.length === 0) {
    return true;
  }
  const approvedSha = (params.approvedProtectedCommitSha ?? "").trim();
  if (!approvedSha || !/^[0-9a-f]{7,64}$/i.test(approvedSha)) {
    return false;
  }

  // Always verify working tree has zero uncommitted modifications on any touched protected path
  const wtCleanRes = await runGit(
    params.worktreePath,
    ["diff", "--quiet", params.targetHeadSha, "--", ...params.touchedProtected],
    { allowFailure: true }
  );
  if (wtCleanRes.exitCode !== 0) {
    return false;
  }

  if (approvedSha === params.targetHeadSha) {
    return true;
  }

  const catRes = await runGit(
    params.worktreePath,
    ["cat-file", "-e", `${approvedSha}^{commit}`],
    { allowFailure: true }
  );
  if (catRes.exitCode !== 0) {
    return false;
  }

  const mbRes = await runGit(
    params.worktreePath,
    ["merge-base", params.baseRef, approvedSha],
    { allowFailure: true }
  );
  if (mbRes.exitCode !== 0 || !mbRes.stdout.trim()) {
    return false;
  }
  const approvedBaseSha = mbRes.stdout.trim();

  const approvedChanged = await getDiffFilesBetween(
    params.worktreePath,
    approvedBaseSha,
    approvedSha
  ).catch(() => null);
  if (!approvedChanged) {
    return false;
  }
  const approvedProtectedSet = new Set(
    matchProtectedPaths(approvedChanged, params.protectedPatterns)
  );
  for (const p of params.touchedProtected) {
    if (!approvedProtectedSet.has(p)) {
      return false;
    }
  }

  // Ensure neither trunk (approvedBaseSha..baseRef) nor branch (approvedSha..targetHeadSha)
  // modified any of the touched protected files since approval
  const [baseUnchanged, headUnchanged] = await Promise.all([
    runGit(
      params.worktreePath,
      ["diff", "--quiet", approvedBaseSha, params.baseRef, "--", ...params.touchedProtected],
      { allowFailure: true }
    ),
    runGit(
      params.worktreePath,
      ["diff", "--quiet", approvedSha, params.targetHeadSha, "--", ...params.touchedProtected],
      { allowFailure: true }
    )
  ]);

  return baseUnchanged.exitCode === 0 && headUnchanged.exitCode === 0;
}
