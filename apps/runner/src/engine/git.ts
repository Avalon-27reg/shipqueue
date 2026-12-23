import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";

export interface GitCommandResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
}

export async function runGit(
  cwd: string,
  args: readonly string[],
  options?: { allowFailure?: boolean; env?: NodeJS.ProcessEnv }
): Promise<GitCommandResult> {
  return new Promise<GitCommandResult>((resolve, reject) => {
    const child = spawn("git", [...args], {
      cwd,
      env: {
        ...process.env,
        GIT_TERMINAL_PROMPT: "0",
        ...(options?.env ?? {})
      },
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

export async function createCleanWorktree(params: {
  repoPath: string;
  worktreePath: string;
  baseRef: string;
  branchName: string;
  hasRemote: boolean;
}): Promise<{ baseSha: string }> {
  await fs.mkdir(path.dirname(params.worktreePath), { recursive: true });

  if (params.hasRemote) {
    // Best-effort fetch only when has_remote is true; never touches origin when false
    await runGit(params.repoPath, ["fetch", "--prune", "origin"], { allowFailure: true });
  }

  const baseSha = await getRefSha(params.repoPath, params.baseRef);

  // Clean up stale worktree at target path if present
  await cleanupWorktree(params.repoPath, params.worktreePath).catch(() => undefined);

  // Check if branch already exists (e.g. revision round resuming on feature branch)
  const branchCheck = await runGit(
    params.repoPath,
    ["show-ref", "--verify", "--quiet", `refs/heads/${params.branchName}`],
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
  let entries;
  try {
    entries = await fs.readdir(dirPath, { withFileTypes: true });
  } catch {
    return;
  }
  await fs.chmod(dirPath, 0o700).catch(() => undefined);
  for (const entry of entries) {
    const full = path.join(dirPath, entry.name);
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) {
      await makeTreeWritable(full);
    } else {
      await fs.chmod(full, 0o600).catch(() => undefined);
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

export async function rebaseOntoBase(
  cwd: string,
  baseRef: string
): Promise<{ ok: true; headSha: string } | { ok: false; conflicted: true; stderr: string }> {
  const res = await runGit(cwd, ["rebase", baseRef], { allowFailure: true });
  if (res.exitCode === 0) {
    return { ok: true, headSha: await getHeadSha(cwd) };
  }
  await runGit(cwd, ["rebase", "--abort"], { allowFailure: true });
  return { ok: false, conflicted: true, stderr: res.stderr || res.stdout };
}
