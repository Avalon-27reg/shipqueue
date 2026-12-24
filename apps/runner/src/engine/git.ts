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

export interface GitDiffEntry {
  status: string;
  path: string;
  mode?: string;
  isSymlink?: boolean;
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

  // Use --raw to obtain exact git file modes (100644/100755 vs 120000 symlink vs 160000 submodule)
  const diffRangeArgs = mergeBaseSha
    ? ["-c", "core.quotepath=false", "diff", "--no-renames", "--raw", mergeBaseSha]
    : ["-c", "core.quotepath=false", "diff", "--no-renames", "--raw", `${baseRef}...HEAD`];

  const res = await runGit(cwd, diffRangeArgs);
  for (const rawLine of res.stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || !line.startsWith(":")) continue;
    const tabIdx = line.indexOf("\t");
    if (tabIdx <= 0) continue;
    const metaParts = line.slice(1, tabIdx).trim().split(/\s+/);
    const filePath = line.slice(tabIdx + 1).trim();
    if (metaParts.length < 5 || !filePath) continue;
    const oldMode = metaParts[0] ?? "";
    const newMode = metaParts[1] ?? "";
    const rawStatus = (metaParts[4] ?? "").toUpperCase();
    const status = rawStatus.slice(0, 1);
    const effectiveMode = status === "D" ? oldMode : newMode;
    byPath.set(filePath, {
      status,
      mode: effectiveMode || undefined,
      isSymlink: effectiveMode === "120000"
    });
  }

  if (includeWorkingTree) {
    const untrackedRes = await runGit(cwd, [
      "-c",
      "core.quotepath=false",
      "ls-files",
      "--others",
      "--exclude-standard"
    ]);
    for (const rawLine of untrackedRes.stdout.split(/\r?\n/)) {
      const filePath = rawLine.trim();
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
    "-c",
    "core.quotepath=false",
    "diff",
    "--no-renames",
    "--name-only",
    `${baseRef}...HEAD`
  ]);
  return res.stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
}

export async function getDiffFilesBetween(
  cwd: string,
  fromRef: string,
  toRef: string
): Promise<string[]> {
  const res = await runGit(cwd, [
    "-c",
    "core.quotepath=false",
    "diff",
    "--no-renames",
    "--name-only",
    `${fromRef}..${toRef}`
  ]);
  return res.stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
}

export async function getDiffText(cwd: string, baseRef: string): Promise<string> {
  const res = await runGit(cwd, ["diff", `${baseRef}...HEAD`]);
  return res.stdout;
}

export async function getWorkingTreeChangedFiles(cwd: string): Promise<string[]> {
  const res = await runGit(cwd, [
    "-c",
    "core.quotepath=false",
    "status",
    "--porcelain",
    "-uall"
  ]);
  const files: string[] = [];
  for (const rawLine of res.stdout.split(/\r?\n/)) {
    if (rawLine.length < 4) continue;
    let filePart = rawLine.slice(3).trim();
    if (!filePart) continue;
    const renameIdx = filePart.indexOf(" -> ");
    if (renameIdx !== -1) {
      filePart = filePart.slice(renameIdx + 4).trim();
    }
    if (filePart.startsWith('"') && filePart.endsWith('"') && filePart.length >= 2) {
      filePart = filePart.slice(1, -1);
    }
    if (filePart) files.push(filePart);
  }
  return files;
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
      ["-c", "core.quotepath=false", "diff", "--name-only", "--diff-filter=U"],
      { allowFailure: true }
    );
    const unmergedFiles = unmergedRes.stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);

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
