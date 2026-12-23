import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { verifyPinnedScriptSha256 } from "../config.js";
import { killProcessGroup } from "../security/sandbox.js";

export type ShipQueueOutputData = Record<string, string>;

export interface StepOutputFileHandle {
  dirPath: string;
  filePath: string;
  cleanup: () => Promise<void>;
}

export interface TrustedCommandOptions {
  scriptPath: string;
  args?: readonly string[];
  cwd: string;
  env?: NodeJS.ProcessEnv;
  expectedSha256?: string;
  worktreePathToExclude?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface TrustedCommandResult {
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  durationMs: number;
  timedOut: boolean;
}

/**
 * Parses KEY=VALUE lines from a SHIPQUEUE_OUTPUT file.
 * Ignores blank lines and '#' comment lines. Never reads stdout.
 */
export function parseShipQueueOutputText(raw: string): ShipQueueOutputData {
  const result: ShipQueueOutputData = {};
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eqIdx = trimmed.indexOf("=");
    if (eqIdx <= 0) continue;
    const key = trimmed.slice(0, eqIdx).trim();
    const value = trimmed.slice(eqIdx + 1).trim();
    if (!/^[A-Z0-9_]+$/i.test(key)) continue;
    result[key] = value;
  }
  return result;
}

export async function readShipQueueOutputFile(filePath: string): Promise<ShipQueueOutputData> {
  try {
    const raw = await fs.readFile(filePath, "utf8");
    return parseShipQueueOutputText(raw);
  } catch {
    return {};
  }
}

export async function createStepOutputFile(prefix = "sq-output-"): Promise<StepOutputFileHandle> {
  const dirPath = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  await fs.chmod(dirPath, 0o700);
  const filePath = path.join(dirPath, "output.env");
  await fs.writeFile(filePath, "", { encoding: "utf8", mode: 0o600 });

  return {
    dirPath,
    filePath,
    cleanup: async () => {
      await fs.rm(dirPath, { recursive: true, force: true }).catch(() => undefined);
    }
  };
}

function isPathInside(candidatePath: string, parentDir: string): boolean {
  const rel = path.relative(parentDir, candidatePath);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

/**
 * Defense-in-depth guard: trusted deploy/stage/migrate scripts must NEVER reside
 * inside the agent's untrusted git worktree.
 */
export async function assertTrustedScriptOutsideWorktree(
  scriptPath: string,
  worktreePath: string
): Promise<void> {
  const resolvedScript = path.resolve(scriptPath);
  const resolvedWorktree = path.resolve(worktreePath);
  if (isPathInside(resolvedScript, resolvedWorktree)) {
    throw new Error(
      `Refusing to execute script inside untrusted agent worktree: ${scriptPath}`
    );
  }

  try {
    const realScript = await fs.realpath(resolvedScript);
    const realWorktree = await fs.realpath(resolvedWorktree).catch(() => resolvedWorktree);
    if (isPathInside(realScript, realWorktree)) {
      throw new Error(
        `Refusing to execute script resolving inside untrusted agent worktree: ${scriptPath}`
      );
    }
  } catch (err) {
    if (err instanceof Error && err.message.startsWith("Refusing to execute")) {
      throw err;
    }
    // If realpath fails because file doesn't exist yet, subsequent stat/sha256/spawn handles it
  }
}

/**
 * Runs a pinned trusted script strictly asynchronously via spawn (0 spawnSync),
 * verifying location outside worktree and optional pinned SHA-256 before execution.
 */
export async function runTrustedCommand(
  options: TrustedCommandOptions
): Promise<TrustedCommandResult> {
  const startedAt = Date.now();
  const scriptPath = path.resolve(options.scriptPath);

  if (options.worktreePathToExclude) {
    await assertTrustedScriptOutsideWorktree(scriptPath, options.worktreePathToExclude);
  }

  const stat = await fs.stat(scriptPath);
  if (!stat.isFile()) {
    throw new Error(`Trusted script path is not a regular file: ${scriptPath}`);
  }

  if (options.expectedSha256) {
    await verifyPinnedScriptSha256(scriptPath, options.expectedSha256);
  }

  let isExecutable = false;
  try {
    await fs.access(scriptPath, fs.constants.X_OK);
    isExecutable = true;
  } catch {
    isExecutable = false;
  }

  const args = [...(options.args ?? [])];
  const spawnCmd = isExecutable ? scriptPath : "/bin/sh";
  const spawnArgs = isExecutable ? args : [scriptPath, ...args];

  return new Promise<TrustedCommandResult>((resolve, reject) => {
    if (options.signal?.aborted) {
      reject(new Error("Trusted command aborted before spawn"));
      return;
    }

    const child = spawn(spawnCmd, spawnArgs, {
      cwd: options.cwd,
      env: {
        ...process.env,
        ...(options.env ?? {})
      },
      detached: true,
      stdio: ["ignore", "pipe", "pipe"]
    });

    const pgid = child.pid ?? null;
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let timedOut = false;
    let settled = false;

    child.stdout.on("data", (c: Buffer) => stdoutChunks.push(c));
    child.stderr.on("data", (c: Buffer) => stderrChunks.push(c));

    let timer: NodeJS.Timeout | null = null;
    const cleanup = () => {
      if (timer) clearTimeout(timer);
      if (options.signal) {
        options.signal.removeEventListener("abort", onAbort);
      }
    };

    const killChildGroup = () => {
      if (pgid !== null) {
        void killProcessGroup(pgid, 1500);
        return;
      }
      try {
        child.kill("SIGTERM");
      } catch {
        // ignore
      }
    };

    const onAbort = () => {
      killChildGroup();
    };

    if (options.signal) {
      options.signal.addEventListener("abort", onAbort, { once: true });
    }

    if (options.timeoutMs && options.timeoutMs > 0) {
      timer = setTimeout(() => {
        timedOut = true;
        killChildGroup();
      }, options.timeoutMs);
    }

    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    });

    child.on("close", (code, signal) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve({
        exitCode: code,
        signal,
        stdout: Buffer.concat(stdoutChunks).toString("utf8"),
        stderr: Buffer.concat(stderrChunks).toString("utf8"),
        durationMs: Date.now() - startedAt,
        timedOut
      });
    });
  });
}
