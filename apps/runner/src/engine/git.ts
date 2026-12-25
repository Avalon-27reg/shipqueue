import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";

export interface GitCommandResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
}

export const GIT_ENV_ALLOWLIST: readonly string[] = [
  "HOME",
  "USER",
  "LOGNAME",
  "SSH_AUTH_SOCK",
  "TMPDIR",
  "PATH",
  "LANG",
  "TZ",
  "TERM",
  "NO_COLOR",
  "GIT_SSH",
  "GIT_SSH_COMMAND",
  "GIT_AUTHOR_NAME",
  "GIT_AUTHOR_EMAIL",
  "GIT_COMMITTER_NAME",
  "GIT_COMMITTER_EMAIL"
];

const GIT_ENV_EXACT_SET = new Set<string>(GIT_ENV_ALLOWLIST);
const GIT_ENV_PREFIXES: readonly string[] = ["XDG_", "LC_"];

export function buildGitEnv(extraEnv?: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, val] of Object.entries(process.env)) {
    if (val === undefined) continue;
    if (
      GIT_ENV_EXACT_SET.has(key) ||
      GIT_ENV_PREFIXES.some((prefix) => key.startsWith(prefix))
    ) {
      env[key] = val;
    }
  }
  if (!env.PATH) {
    env.PATH = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";
  }
  env.GIT_TERMINAL_PROMPT = "0";
  if (extraEnv) {
    for (const [key, val] of Object.entries(extraEnv)) {
      if (val !== undefined) {
        env[key] = val;
      }
    }
  }
  return env;
}

export async function runGit(
  cwd: string,
  args: readonly string[],
  options?: { allowFailure?: boolean; env?: NodeJS.ProcessEnv }
): Promise<GitCommandResult> {
  return new Promise<GitCommandResult>((resolve, reject) => {
    // Always disable hooks and fsmonitor to prevent untrusted worktree hook execution
    const safeArgs = ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", ...args];
    const child = spawn("git", safeArgs, {
      cwd,
      env: buildGitEnv(options?.env),
      stdio: ["ignore", "pipe", "pipe"]
    });

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    child.stdout.on("data", (c: Buffer) => stdoutChunks.push(c));
    child.stderr.on("data", (c: Buffer) => stderrChunks.push(c));

    child.on("error", reject);
    child.on("close", (code) => {
      const stdout = Buffer.concat(stdoutChunks).toString("utf8");
      const stderr = Buffer.concat(stderrChunks).toString("utf8");
      if (code !== 0 && !options?.allowFailure) {
        reject(new Error(`git ${args.join(" ")} failed (exit ${code}): ${stderr.trim() || stdout.trim()}`));
        return;
      }
      resolve({ exitCode: code, stdout, stderr });
    });
  });
}

export async function getRefSha(cwd: string, ref: string): Promise<string> {
  const res = await runGit(cwd, ["rev-parse", ref]);
  return res.stdout.trim();
}

export async function getHeadSha(cwd: string): Promise<string> {
  return getRefSha(cwd, "HEAD");
}

export async function isAncestor(
  cwd: string,
  ancestorRef: string,
  descendantRef = "HEAD"
): Promise<boolean> {
  const res = await runGit(cwd, ["merge-base", "--is-ancestor", ancestorRef, descendantRef], {
    allowFailure: true
  });
  return res.exitCode === 0;
}

export interface GitDiffEntry {
  status: string;
  path: string;
  mode?: string;
  isSymlink?: boolean;
}

export interface RawGitDiffZRecord {
  oldMode: string;
  newMode: string;
  oldSha: string;
  newSha: string;
  rawStatus: string;
  status: string;
  path: string;
  oldPath?: string;
}

/**
 * Parses NUL-delimited `git diff -z --raw --no-abbrev` output without any C-quoting ambiguity.
 * Format: `:<oldMode> <newMode> <oldSha> <newSha> <status>\0<path>\0`
 * (or `:<oldMode> <newMode> <oldSha> <newSha> <R|C><score>\0<oldPath>\0<newPath>\0`).
 */
export function parseGitDiffRawZ(stdout: string): RawGitDiffZRecord[] {
  const records: RawGitDiffZRecord[] = [];
  if (!stdout) return records;
  const tokens = stdout.split("\0");
  let idx = 0;
  while (idx < tokens.length) {
    const rawHeader = (tokens[idx] ?? "").replace(/^[\r\n]+/, "");
    if (!rawHeader) {
      idx += 1;
      continue;
    }
    if (!rawHeader.startsWith(":")) {
      idx += 1;
      continue;
    }
    // Defensive check: in `git diff -z --raw`, metadata and path are separated by NUL,
    // but if a tab is ever present inside the token, split cleanly before the tab.
    let metaSegment = rawHeader.slice(1);
    let inlinePath: string | undefined;
    const tabPos = metaSegment.indexOf("\t");
    if (tabPos !== -1) {
      inlinePath = metaSegment.slice(tabPos + 1);
      metaSegment = metaSegment.slice(0, tabPos);
    }
    const metaParts = metaSegment.trim().split(/\s+/);
    if (metaParts.length < 5) {
      idx += 1;
      continue;
    }
    const oldMode = metaParts[0] ?? "";
    const newMode = metaParts[1] ?? "";
    const oldSha = metaParts[2] ?? "";
    const newSha = metaParts[3] ?? "";
    const rawStatus = (metaParts[4] ?? "").toUpperCase();
    const status = rawStatus.slice(0, 1);

    if (status === "R" || status === "C") {
      const oldPath = inlinePath ?? tokens[idx + 1] ?? "";
      const newPath = inlinePath !== undefined ? tokens[idx + 1] ?? "" : tokens[idx + 2] ?? "";
      idx += inlinePath !== undefined ? 2 : 3;
      const targetPath = newPath || oldPath;
      if (targetPath) {
        records.push({
          oldMode,
          newMode,
          oldSha,
          newSha,
          rawStatus,
          status,
          path: targetPath,
          ...(oldPath && newPath ? { oldPath } : {})
        });
      }
    } else {
      const filePath = inlinePath ?? tokens[idx + 1] ?? "";
      idx += inlinePath !== undefined ? 1 : 2;
      if (filePath) {
        records.push({
          oldMode,
          newMode,
          oldSha,
          newSha,
          rawStatus,
          status,
          path: filePath
        });
      }
    }
  }
  return records;
}

export async function getDiffEntries(
  cwd: string,
  baseRef: string,
  options?: { includeWorkingTree?: boolean }
): Promise<GitDiffEntry[]> {
  const includeWorkingTree = options?.includeWorkingTree ?? true;
  const byPath = new Map<string, { status: string; mode?: string; isSymlink?: boolean }>();

  let mergeBaseSha: string | null = null;
  if (includeWorkingTree) {
    const mbRes = await runGit(cwd, ["merge-base", baseRef, "HEAD"], { allowFailure: true });
    if (mbRes.exitCode === 0 && mbRes.stdout.trim()) {
      mergeBaseSha = mbRes.stdout.trim();
    }
  }

  // Use -z --raw --no-abbrev to obtain exact git file modes and unquoted literal paths
  const diffRangeArgs = mergeBaseSha
    ? ["diff", "-z", "--no-renames", "--no-abbrev", "--raw", mergeBaseSha, "--"]
    : ["diff", "-z", "--no-renames", "--no-abbrev", "--raw", `${baseRef}...HEAD`, "--"];

  const res = await runGit(cwd, diffRangeArgs);
  for (const rec of parseGitDiffRawZ(res.stdout)) {
    const effectiveMode = rec.status === "D" ? rec.oldMode : rec.newMode;
    byPath.set(rec.path, {
      status: rec.status,
      mode: effectiveMode || undefined,
      isSymlink: effectiveMode === "120000"
    });
    if (rec.oldPath && !byPath.has(rec.oldPath)) {
      byPath.set(rec.oldPath, {
        status: "D",
        mode: rec.oldMode || undefined,
        isSymlink: rec.oldMode === "120000"
      });
    }
  }

  if (includeWorkingTree) {
    const untrackedRes = await runGit(cwd, [
      "ls-files",
      "-z",
      "--others",
      "--exclude-standard"
    ]);
    for (const filePath of untrackedRes.stdout.split("\0")) {
      if (!filePath) continue;
      if (!byPath.has(filePath)) {
        byPath.set(filePath, { status: "A" });
      }
    }

    // Also inspect lstat on disk for all entries so working-tree symlinks/submodules are caught fail-closed
    for (const [filePath, entry] of byPath.entries()) {
      if (entry.status === "D") continue;
      try {
        const st = await fs.lstat(path.join(cwd, filePath));
        if (st.isSymbolicLink()) {
          entry.isSymlink = true;
          entry.mode = "120000";
        } else if (st.isDirectory()) {
          entry.mode = "160000";
        } else if (st.isFile() && !entry.mode) {
          entry.mode = (st.mode & 0o111) !== 0 ? "100755" : "100644";
        }
      } catch {
        // File might not exist on disk when checking committed range; keep git --raw metadata
      }
    }
  }

  return Array.from(byPath.entries())
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([filePath, meta]) => ({
      status: meta.status,
      path: filePath,
      mode: meta.mode,
      isSymlink: meta.isSymlink
    }));
}

export async function getDiffFiles(cwd: string, baseRef: string): Promise<string[]> {
  const res = await runGit(cwd, [
    "diff",
    "-z",
    "--no-renames",
    "--name-only",
    `${baseRef}...HEAD`,
    "--"
  ]);
  return res.stdout.split("\0").filter((p) => p.length > 0);
}

export async function getDiffFilesBetween(
  cwd: string,
  fromRef: string,
  toRef: string
): Promise<string[]> {
  const res = await runGit(cwd, [
    "diff",
    "-z",
    "--no-renames",
    "--name-only",
    `${fromRef}..${toRef}`,
    "--"
  ]);
  return res.stdout.split("\0").filter((p) => p.length > 0);
}

export async function getDiffText(cwd: string, baseRef: string): Promise<string> {
  const res = await runGit(cwd, ["diff", `${baseRef}...HEAD`]);
  return res.stdout;
}

export async function getWorkingTreeChangedFiles(cwd: string): Promise<string[]> {
  const res = await runGit(cwd, ["status", "-z", "--porcelain", "-uall"]);
  const seen = new Set<string>();
  const tokens = res.stdout.split("\0");
  let idx = 0;
  while (idx < tokens.length) {
    const entry = tokens[idx] ?? "";
    if (entry.length < 4) {
      idx += 1;
      continue;
    }
    const x = entry[0] ?? " ";
    const y = entry[1] ?? " ";
    const firstPath = entry.slice(3);
    if (firstPath) seen.add(firstPath);
    if (x === "R" || x === "C" || y === "R" || y === "C") {
      const secondPath = tokens[idx + 1] ?? "";
      if (secondPath) seen.add(secondPath);
      idx += 2;
    } else {
      idx += 1;
    }
  }
  return Array.from(seen);
}

export async function assertCleanWorkingTree(cwd: string): Promise<void> {
  const res = await runGit(cwd, ["status", "--porcelain"]);
  if (res.stdout.trim().length > 0) {
    throw new Error(`Read-only repository was modified:\n${res.stdout.trim()}`);
  }
}

export async function createReadOnlyClone(
  sourceRepoPath: string,
  cloneDir: string,
  checkoutRef?: string
): Promise<void> {
  await fs.mkdir(path.dirname(cloneDir), { recursive: true });
  await runGit(path.dirname(cloneDir), ["clone", "--shared", "--no-checkout", sourceRepoPath, cloneDir]);
  if (checkoutRef) {
    await runGit(cloneDir, ["checkout", "--detach", checkoutRef]);
  } else {
    await runGit(cloneDir, ["checkout", "--detach", "HEAD"]);
  }
  // Remove origin remote so read-only agent cannot push or access origin
  await runGit(cloneDir, ["remote", "remove", "origin"], { allowFailure: true });
}

export function makeRunBranchAndWorktree(
  worktreeRoot: string,
  projectSlug: string,
  packageKey: string,
  attemptNo: number,
  runId: string,
  suffix?: string
): { branchName: string; worktreePath: string } {
  const branchSafeKey = packageKey.toLowerCase().replace(/[^a-z0-9._-]+/g, "-");
  const shortRunId = runId.slice(0, 8);
  const branchName = `shipqueue/${branchSafeKey}-a${attemptNo}-${shortRunId}`;
  const baseName = `${projectSlug}-${branchSafeKey}-a${attemptNo}-${shortRunId}`;
  const dirName = suffix ? `${baseName}-${suffix}` : baseName;
  const worktreePath = path.join(worktreeRoot, dirName);
  return { branchName, worktreePath };
}

interface ParsedWorktreeEntry {
  worktreePath: string;
  branchRef?: string;
}

function parseWorktreeListPorcelain(output: string): ParsedWorktreeEntry[] {
  const entries: ParsedWorktreeEntry[] = [];
  let current: ParsedWorktreeEntry | null = null;

  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) {
      if (current) {
        entries.push(current);
        current = null;
      }
      continue;
    }
    if (line.startsWith("worktree ")) {
      if (current) entries.push(current);
      current = { worktreePath: line.slice("worktree ".length).trim() };
    } else if (current && line.startsWith("branch ")) {
      current.branchRef = line.slice("branch ".length).trim();
    }
  }
  if (current) entries.push(current);
  return entries;
}

export async function createCleanWorktree(params: {
  repoPath: string;
  worktreePath: string;
  baseRef: string;
  branchName: string;
  hasRemote: boolean;
  resetBranch?: boolean;
}): Promise<{ baseSha: string }> {
  await fs.mkdir(path.dirname(params.worktreePath), { recursive: true });

  if (params.hasRemote) {
    // Best-effort fetch only when has_remote is true; never touches origin when false
    await runGit(params.repoPath, ["fetch", "--prune", "origin"], { allowFailure: true });
  }

  const baseSha = await getRefSha(params.repoPath, params.baseRef);

  // Clean up stale worktree at target path if present
  await cleanupWorktree(params.repoPath, params.worktreePath).catch(() => undefined);

  // Detach only confirmed stale worktrees attached to this exact branch (e.g. after SIGKILL on another suffix)
  const targetBranchRef = `refs/heads/${params.branchName}`;
  const resolvedRepoPath = await fs
    .realpath(params.repoPath)
    .catch(() => path.resolve(params.repoPath));
  const wtListRes = await runGit(params.repoPath, ["worktree", "list", "--porcelain"], {
    allowFailure: true
  });
  if (wtListRes.exitCode === 0) {
    const entries = parseWorktreeListPorcelain(wtListRes.stdout);
    for (const entry of entries) {
      if (entry.branchRef !== targetBranchRef) continue;
      const resolvedEntry = await fs
        .realpath(entry.worktreePath)
        .catch(() => path.resolve(entry.worktreePath));
      if (resolvedEntry === resolvedRepoPath) continue;
      await cleanupWorktree(params.repoPath, entry.worktreePath).catch(() => undefined);
    }
  }

  if (params.resetBranch) {
    await runGit(params.repoPath, [
      "worktree",
      "add",
      "-B",
      params.branchName,
      params.worktreePath,
      baseSha
    ]);
    return { baseSha };
  }

  // Check if branch already exists (e.g. revision round resuming on feature branch)
  const branchCheck = await runGit(
    params.repoPath,
    ["show-ref", "--verify", "--quiet", targetBranchRef],
    { allowFailure: true }
  );

  if (branchCheck.exitCode === 0) {
    await runGit(params.repoPath, ["worktree", "add", params.worktreePath, params.branchName]);
  } else {
    await runGit(params.repoPath, [
      "worktree",
      "add",
      "-b",
      params.branchName,
      params.worktreePath,
      baseSha
    ]);
  }

  return { baseSha };
}

async function makeTreeWritable(dirPath: string): Promise<void> {
  // Only chmod directories (never regular files): in POSIX, unlinking a file requires
  // write+exec on its parent directory only, while chmod on hard-linked files (e.g. pnpm CAS store)
  // mutates shared executable inodes across the host.
  await fs.chmod(dirPath, 0o700).catch(() => undefined);
  let entries;
  try {
    entries = await fs.readdir(dirPath, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) {
      await makeTreeWritable(path.join(dirPath, entry.name));
    }
  }
}

export async function cleanupWorktree(repoPath: string, worktreePath: string): Promise<void> {
  // Ensure read-only build artifacts (e.g. .next) are writable before deletion
  await makeTreeWritable(worktreePath);
  await runGit(repoPath, ["worktree", "remove", "--force", worktreePath], { allowFailure: true });
  await fs.rm(worktreePath, { recursive: true, force: true }).catch(() => undefined);
  await runGit(repoPath, ["worktree", "prune"], { allowFailure: true });
}

export async function keepFailedWorktree(
  repoPath: string,
  worktreePath: string
): Promise<string> {
  const uniqueSuffix = `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
  const failedPath = path.join(
    path.dirname(worktreePath),
    `failed-${path.basename(worktreePath)}-${uniqueSuffix}`
  );
  await fs.rename(worktreePath, failedPath);
  await runGit(repoPath, ["worktree", "prune"], { allowFailure: true }).catch(() => undefined);
  return failedPath;
}

export async function pruneExpiredFailedWorktrees(
  worktreeRoot: string,
  ttlHours = 48
): Promise<string[]> {
  const removed: string[] = [];
  let entries;
  try {
    entries = await fs.readdir(worktreeRoot, { withFileTypes: true });
  } catch {
    return removed;
  }

  const cutoffMs = Date.now() - ttlHours * 3600 * 1000;
  for (const entry of entries) {
    if (!entry.isDirectory() || !entry.name.startsWith("failed-")) continue;
    const fullPath = path.join(worktreeRoot, entry.name);
    const stat = await fs.stat(fullPath).catch(() => null);
    if (!stat || stat.mtimeMs >= cutoffMs) continue;
    await makeTreeWritable(fullPath);
    await fs.rm(fullPath, { recursive: true, force: true }).catch(() => undefined);
    removed.push(fullPath);
  }
  return removed;
}

export async function commitAll(cwd: string, message: string): Promise<string> {
  await runGit(cwd, ["add", "-A"]);
  const status = await runGit(cwd, ["status", "--porcelain"]);
  if (status.stdout.trim().length > 0) {
    await runGit(cwd, [
      "-c",
      "user.name=ShipQueue Runner",
      "-c",
      "user.email=runner@shipqueue.local",
      "commit",
      "-m",
      message
    ]);
  }
  return getHeadSha(cwd);
}

function normalizeGitRelPath(raw: string): string {
  let s = raw.trim().replace(/\\/g, "/");
  while (s.startsWith("./")) {
    s = s.slice(2);
  }
  s = s.replace(/\/{2,}/g, "/");
  if (s.length > 1 && s.endsWith("/")) {
    s = s.slice(0, -1);
  }
  return s;
}

export async function rebaseOntoBase(
  cwd: string,
  baseRef: string,
  options?: { sharedMergeFiles?: readonly string[]; maxSteps?: number }
): Promise<
  | { ok: true; headSha: string; resolvedSharedMergeFiles: string[] }
  | { ok: false; conflicted: true; stderr: string }
> {
  const res = await runGit(cwd, ["rebase", baseRef], { allowFailure: true });
  if (res.exitCode === 0) {
    return { ok: true, headSha: await getHeadSha(cwd), resolvedSharedMergeFiles: [] };
  }

  const sharedMergeSet = new Set(
    (options?.sharedMergeFiles ?? []).map(normalizeGitRelPath).filter(Boolean)
  );
  if (sharedMergeSet.size === 0) {
    await runGit(cwd, ["rebase", "--abort"], { allowFailure: true });
    return { ok: false, conflicted: true, stderr: res.stderr || res.stdout };
  }

  const maxSteps = Math.max(1, options?.maxSteps ?? 50);
  const resolvedSet = new Set<string>();
  let lastStderr = res.stderr || res.stdout;

  for (let step = 0; step < maxSteps; step += 1) {
    const unmergedRes = await runGit(
      cwd,
      ["diff", "-z", "--name-only", "--diff-filter=U"],
      { allowFailure: true }
    );
    const unmergedFiles = unmergedRes.stdout.split("\0").filter((p) => p.length > 0);

    if (unmergedRes.exitCode !== 0 || unmergedFiles.length === 0) {
      await runGit(cwd, ["rebase", "--abort"], { allowFailure: true });
      return { ok: false, conflicted: true, stderr: lastStderr };
    }

    const allShared = unmergedFiles.every((f) => sharedMergeSet.has(normalizeGitRelPath(f)));
    if (!allShared) {
      await runGit(cwd, ["rebase", "--abort"], { allowFailure: true });
      return { ok: false, conflicted: true, stderr: lastStderr };
    }

    for (const file of unmergedFiles) {
      const checkoutRes = await runGit(cwd, ["checkout", "--ours", "--", file], {
        allowFailure: true
      });
      if (checkoutRes.exitCode !== 0) {
        await runGit(cwd, ["rebase", "--abort"], { allowFailure: true });
        return {
          ok: false,
          conflicted: true,
          stderr: checkoutRes.stderr || checkoutRes.stdout || lastStderr
        };
      }
      const addRes = await runGit(cwd, ["add", "--", file], { allowFailure: true });
      if (addRes.exitCode !== 0) {
        await runGit(cwd, ["rebase", "--abort"], { allowFailure: true });
        return {
          ok: false,
          conflicted: true,
          stderr: addRes.stderr || addRes.stdout || lastStderr
        };
      }
      resolvedSet.add(normalizeGitRelPath(file));
    }

    // If resolving shared-only conflicts left an empty commit (matching upstream), skip it cleanly
    const stagedDiff = await runGit(cwd, ["diff", "--cached", "--quiet"], { allowFailure: true });
    const contRes =
      stagedDiff.exitCode === 0
        ? await runGit(cwd, ["rebase", "--skip"], { allowFailure: true })
        : await runGit(cwd, ["rebase", "--continue"], {
            allowFailure: true,
            env: { GIT_EDITOR: "true" }
          });
    if (contRes.exitCode === 0) {
      return {
        ok: true,
        headSha: await getHeadSha(cwd),
        resolvedSharedMergeFiles: Array.from(resolvedSet).sort()
      };
    }
    lastStderr = contRes.stderr || contRes.stdout || lastStderr;
  }

  await runGit(cwd, ["rebase", "--abort"], { allowFailure: true });
  return {
    ok: false,
    conflicted: true,
    stderr: `rebase exceeded maxSteps (${maxSteps}): ${lastStderr}`
  };
}

export async function getUnmergedFiles(cwd: string): Promise<string[]> {
  const res = await runGit(cwd, ["diff", "-z", "--name-only", "--diff-filter=U"], {
    allowFailure: true
  });
  if (res.exitCode !== 0) return [];
  return res.stdout.split("\0").filter((p) => p.length > 0);
}

export async function hasMergesInRange(
  cwd: string,
  fromRef: string,
  toRef = "HEAD"
): Promise<boolean> {
  const res = await runGit(cwd, ["rev-list", "--merges", "-n", "1", `${fromRef}..${toRef}`], {
    allowFailure: true
  });
  return res.exitCode === 0 && res.stdout.trim().length > 0;
}

export async function isMergeInProgress(cwd: string): Promise<boolean> {
  const res = await runGit(cwd, ["rev-parse", "--verify", "--quiet", "MERGE_HEAD"], {
    allowFailure: true
  });
  return res.exitCode === 0 && res.stdout.trim().length > 0;
}

export async function abortMergeIfInProgress(cwd: string): Promise<void> {
  if (await isMergeInProgress(cwd)) {
    await runGit(cwd, ["merge", "--abort"], { allowFailure: true });
  }
}

const CONFLICT_MARKER_LINE_RE = /^(<{7}(?: .*)?|={7}|>{7}(?: .*)?)$/m;

export async function findConflictMarkersInFiles(
  cwd: string,
  relPaths: readonly string[]
): Promise<string[]> {
  const resolvedRoot = await fs.realpath(cwd).catch(() => path.resolve(cwd));
  const uniquePaths = Array.from(new Set(relPaths.map(normalizeGitRelPath).filter(Boolean))).sort();
  const flagged: string[] = [];

  for (const rel of uniquePaths) {
    const candidate = path.resolve(resolvedRoot, rel);
    if (candidate !== resolvedRoot && !candidate.startsWith(`${resolvedRoot}${path.sep}`)) {
      continue;
    }
    let st;
    try {
      st = await fs.lstat(candidate);
    } catch {
      continue;
    }
    if (!st.isFile() || st.isSymbolicLink() || st.size > 10 * 1024 * 1024) {
      continue;
    }
    let content: string;
    try {
      content = await fs.readFile(candidate, "utf8");
    } catch {
      continue;
    }
    if (CONFLICT_MARKER_LINE_RE.test(content)) {
      flagged.push(rel);
    }
  }

  return flagged;
}

export async function mergeOntoBaseFast(
  cwd: string,
  baseRef: string,
  options?: { sharedMergeFiles?: readonly string[] }
): Promise<
  | { ok: true; headSha: string; resolvedSharedMergeFiles: string[] }
  | { ok: false; conflicted: true; stderr: string }
> {
  const mergeRes = await runGit(
    cwd,
    [
      "-c",
      "user.name=ShipQueue Runner",
      "-c",
      "user.email=runner@shipqueue.local",
      "merge",
      "--no-ff",
      "--no-edit",
      baseRef
    ],
    { allowFailure: true }
  );
  if (mergeRes.exitCode === 0) {
    return { ok: true, headSha: await getHeadSha(cwd), resolvedSharedMergeFiles: [] };
  }

  const sharedMergeSet = new Set(
    (options?.sharedMergeFiles ?? []).map(normalizeGitRelPath).filter(Boolean)
  );
  const unmerged = await getUnmergedFiles(cwd);
  if (
    sharedMergeSet.size === 0 ||
    unmerged.length === 0 ||
    !unmerged.every((f) => sharedMergeSet.has(normalizeGitRelPath(f)))
  ) {
    await abortMergeIfInProgress(cwd);
    return { ok: false, conflicted: true, stderr: mergeRes.stderr || mergeRes.stdout };
  }

  const resolvedSet = new Set<string>();
  for (const file of unmerged) {
    const checkoutRes = await runGit(cwd, ["checkout", "--ours", "--", file], {
      allowFailure: true
    });
    if (checkoutRes.exitCode !== 0) {
      await abortMergeIfInProgress(cwd);
      return {
        ok: false,
        conflicted: true,
        stderr: checkoutRes.stderr || checkoutRes.stdout || mergeRes.stderr
      };
    }
    const addRes = await runGit(cwd, ["add", "--", file], { allowFailure: true });
    if (addRes.exitCode !== 0) {
      await abortMergeIfInProgress(cwd);
      return {
        ok: false,
        conflicted: true,
        stderr: addRes.stderr || addRes.stdout || mergeRes.stderr
      };
    }
    resolvedSet.add(normalizeGitRelPath(file));
  }

  const commitRes = await runGit(
    cwd,
    [
      "-c",
      "user.name=ShipQueue Runner",
      "-c",
      "user.email=runner@shipqueue.local",
      "commit",
      "--no-edit",
      "-m",
      `chore(shipqueue): merge ${baseRef} resolving shared merge files`
    ],
    { allowFailure: true }
  );
  if (commitRes.exitCode !== 0) {
    await abortMergeIfInProgress(cwd);
    return {
      ok: false,
      conflicted: true,
      stderr: commitRes.stderr || commitRes.stdout || mergeRes.stderr
    };
  }

  return {
    ok: true,
    headSha: await getHeadSha(cwd),
    resolvedSharedMergeFiles: Array.from(resolvedSet).sort()
  };
}
