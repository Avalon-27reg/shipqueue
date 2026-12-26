import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

export const SANDBOX_USER_RE = /^[a-z_][a-z0-9_-]{0,31}$/;

/**
 * Strict allowlist of non-secret environment variables forwarded into sandboxed
 * CLI agents and project verify/build commands.
 * Runner secrets (RUNNER_API_TOKEN, SHIPQUEUE_RUNNER_TOKEN, TELEGRAM_BOT_TOKEN,
 * DATABASE_URL, CANARY_SECRET, SSH_AUTH_SOCK, etc.) are NEVER forwarded.
 */
export const SANDBOX_ENV_ALLOWLIST: readonly string[] = [
  "PATH",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "TERM",
  "TZ",
  "NODE_ENV",
  "CI",
  "FORCE_COLOR",
  "NO_COLOR",
  "GIT_AUTHOR_NAME",
  "GIT_AUTHOR_EMAIL",
  "GIT_COMMITTER_NAME",
  "GIT_COMMITTER_EMAIL",
  "PNPM_HOME",
  "COREPACK_HOME"
];

export const MAX_INLINE_ARGV_PROMPT_BYTES = 96_000;

export interface SandboxPromptSpillConfig {
  prompt: string;
  maxArgvBytes?: number;
  buildArgs: (
    effectivePrompt: string,
    spill?: { dir: string; filePath: string }
  ) => readonly string[];
}

export interface SandboxRunOptions {
  command: string;
  args?: readonly string[];
  promptSpill?: SandboxPromptSpillConfig;
  cwd: string;
  agentHomeBaseDir?: string;
  sandboxUser?: string;
  extraEnv?: Record<string, string>;
  timeoutMs?: number;
  killGraceMs?: number;
  signal?: AbortSignal;
  onSpawn?: (pgid: number) => void;
}

export interface SandboxRunResult {
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  durationMs: number;
  pgid: number | null;
  timedOut: boolean;
  aborted: boolean;
}

export class SandboxAbortedError extends Error {
  readonly pgid: number | null;
  readonly stdout: string;
  readonly stderr: string;

  constructor(message: string, pgid: number | null, stdout: string, stderr: string) {
    super(message);
    this.name = "SandboxAbortedError";
    this.pgid = pgid;
    this.stdout = stdout;
    this.stderr = stderr;
  }
}

export function validateSandboxUser(user: string): string {
  if (!SANDBOX_USER_RE.test(user)) {
    throw new Error(
      `Invalid sandbox_user "${user}": must match ${SANDBOX_USER_RE.source}`
    );
  }
  return user;
}

export function buildSanitizedEnv(
  ephemeralHome: string,
  extraEnv?: Record<string, string>
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const key of SANDBOX_ENV_ALLOWLIST) {
    const val = process.env[key];
    if (val !== undefined) {
      env[key] = val;
    }
  }

  if (!env.PATH) {
    env.PATH = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";
  }

  // Isolate HOME and XDG directories so child processes never read runner config or SSH keys
  env.HOME = ephemeralHome;
  env.USERPROFILE = ephemeralHome;
  env.XDG_CONFIG_HOME = path.join(ephemeralHome, ".config");
  env.XDG_DATA_HOME = path.join(ephemeralHome, ".local", "share");
  env.XDG_CACHE_HOME = path.join(ephemeralHome, ".cache");
  env.GNUPGHOME = path.join(ephemeralHome, ".gnupg");
  env.TMPDIR = path.join(ephemeralHome, "tmp");

  if (extraEnv) {
    for (const [k, v] of Object.entries(extraEnv)) {
      if (k === "AGY_TOKEN_FILE") continue;
      env[k] = v;
    }
  }

  return env;
}

async function prepareAgyTokenSymlink(
  ephemeralHome: string,
  agyTokenFile: string,
  sandboxUser?: string
): Promise<void> {
  let tokenStat;
  try {
    tokenStat = await fs.stat(agyTokenFile);
  } catch (err) {
    throw new Error(
      `AGY_TOKEN_FILE "${agyTokenFile}" is not accessible: ${err instanceof Error ? err.message : String(err)}`
    );
  }
  if (!tokenStat.isFile()) {
    throw new Error(`AGY_TOKEN_FILE "${agyTokenFile}" must be a regular file`);
  }

  const cliDir = path.join(ephemeralHome, ".gemini", "antigravity-cli");
  const tokenLink = path.join(cliDir, "antigravity-oauth-token");
  if (sandboxUser) {
    const safeUser = validateSandboxUser(sandboxUser);
    const mk = await runSudoHelper([
      "-n",
      "-u",
      safeUser,
      "--",
      "mkdir",
      "-p",
      "-m",
      "0700",
      "--",
      cliDir
    ]);
    if (mk.exitCode !== 0) {
      throw new Error(
        `Failed to create AGY cli dir for ${safeUser}: ${mk.stderr.trim() || `exit ${mk.exitCode}`}`
      );
    }
    const ln = await runSudoHelper([
      "-n",
      "-u",
      safeUser,
      "--",
      "ln",
      "-sfn",
      "--",
      agyTokenFile,
      tokenLink
    ]);
    if (ln.exitCode !== 0) {
      throw new Error(
        `Failed to symlink AGY_TOKEN_FILE for ${safeUser}: ${ln.stderr.trim() || `exit ${ln.exitCode}`}`
      );
    }
    return;
  }
  await fs.mkdir(cliDir, { recursive: true, mode: 0o700 });
  await fs.chmod(path.join(ephemeralHome, ".gemini"), 0o700).catch(() => undefined);
  await fs.chmod(cliDir, 0o700).catch(() => undefined);
  await fs.symlink(agyTokenFile, tokenLink);
}

export function buildSandboxSpawnSpec(params: {
  command: string;
  args?: readonly string[];
  sanitizedEnv: NodeJS.ProcessEnv;
  sandboxUser?: string;
}): { spawnCmd: string; spawnArgs: string[] } {
  const args = [...(params.args ?? [])];
  if (!params.sandboxUser) {
    return { spawnCmd: params.command, spawnArgs: args };
  }

  const safeUser = validateSandboxUser(params.sandboxUser);
  const envPairs = Object.entries(params.sanitizedEnv)
    .filter((entry): entry is [string, string] => typeof entry[1] === "string")
    .map(([k, v]) => `${k}=${v}`);

  return {
    spawnCmd: "sudo",
    spawnArgs: [
      "-n",
      "-u",
      safeUser,
      "--",
      "env",
      "-i",
      ...envPairs,
      "--",
      params.command,
      ...args
    ]
  };
}

function runSudoHelper(
  args: readonly string[],
  stdinText?: string
): Promise<{ exitCode: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn("sudo", [...args], {
      stdio: [stdinText !== undefined ? "pipe" : "ignore", "pipe", "pipe"]
    });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    child.stdout?.on("data", (c: Buffer) => out.push(c));
    child.stderr?.on("data", (c: Buffer) => err.push(c));
    child.on("error", reject);
    if (stdinText !== undefined && child.stdin) {
      child.stdin.on("error", () => undefined);
      child.stdin.end(stdinText, "utf8");
    }
    child.on("close", (code) => {
      resolve({
        exitCode: code,
        stdout: Buffer.concat(out).toString("utf8"),
        stderr: Buffer.concat(err).toString("utf8")
      });
    });
  });
}

async function writeSpilledPromptFile(
  ephemeralHome: string,
  promptText: string,
  safeUser?: string
): Promise<{ dir: string; filePath: string }> {
  const spillDir = path.join(ephemeralHome, "tmp");
  const filePath = path.join(spillDir, "sq-prompt.md");
  if (safeUser) {
    const teeRes = await runSudoHelper(
      ["-n", "-u", safeUser, "--", "tee", "--", filePath],
      promptText
    );
    if (teeRes.exitCode !== 0) {
      throw new Error(
        `Failed to write spilled prompt for ${safeUser}: ${teeRes.stderr.trim() || `exit ${teeRes.exitCode}`}`
      );
    }
    await runSudoHelper(["-n", "-u", safeUser, "--", "chmod", "0400", "--", filePath]);
  } else {
    await fs.writeFile(filePath, promptText, { encoding: "utf8", mode: 0o400 });
  }
  return { dir: spillDir, filePath };
}

export interface KillProcessGroupDeps {
  killFn?: (pid: number, signal?: NodeJS.Signals | number) => void;
  spawnKillFn?: (sudoArgs: string[]) => Promise<number | null>;
}

/**
 * Kills an entire detached process group (-pgid): SIGTERM first, then SIGKILL fallback.
 * When process.kill throws EPERM and sandboxUser is set, falls back to async
 * `sudo -n -u <sandboxUser> -- kill -TERM/-KILL -- -<pgid>`.
 */
export async function killProcessGroup(
  pgid: number,
  graceMs = 1000,
  sandboxUser?: string,
  deps?: KillProcessGroupDeps
): Promise<void> {
  if (!Number.isInteger(pgid) || pgid <= 0) return;

  const safeUser = sandboxUser ? validateSandboxUser(sandboxUser) : undefined;
  const killFn = deps?.killFn ?? ((pid: number, sig?: NodeJS.Signals | number) => process.kill(pid, sig));
  const spawnKillFn =
    deps?.spawnKillFn ??
    (async (sudoArgs: string[]) => {
      const res = await runSudoHelper(sudoArgs);
      return res.exitCode;
    });

  let useSudoKill = false;
  try {
    killFn(-pgid, "SIGTERM");
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ESRCH") return;
    if (code === "EPERM" && safeUser) {
      useSudoKill = true;
      await spawnKillFn(["-n", "-u", safeUser, "--", "kill", "-TERM", "--", `-${pgid}`]);
    }
  }

  const deadline = Date.now() + Math.max(20, graceMs);
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 25));
    try {
      killFn(-pgid, 0);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "ESRCH") return;
      if (code === "EPERM" && safeUser) {
        useSudoKill = true;
        // Wait out grace period then send SIGKILL via sudo
        continue;
      }
      return;
    }
  }

  if (useSudoKill && safeUser) {
    await spawnKillFn(["-n", "-u", safeUser, "--", "kill", "-KILL", "--", `-${pgid}`]).catch(
      () => undefined
    );
    return;
  }

  try {
    killFn(-pgid, "SIGKILL");
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "EPERM" && safeUser) {
      await spawnKillFn(["-n", "-u", safeUser, "--", "kill", "-KILL", "--", `-${pgid}`]).catch(
        () => undefined
      );
    }
  }
}

async function createEphemeralAgentHome(
  baseDir: string,
  sandboxUser?: string
): Promise<{ ephemeralHome: string; ownedBySandboxUser: boolean }> {
  if (sandboxUser) {
    const safeUser = validateSandboxUser(sandboxUser);
    const tmpBase = os.tmpdir();
    const mk = await runSudoHelper([
      "-n",
      "-u",
      safeUser,
      "--",
      "mktemp",
      "-d",
      path.join(tmpBase, "sq-agent-home-XXXXXX")
    ]);
    if (mk.exitCode !== 0 || !mk.stdout.trim()) {
      throw new Error(`Failed to create sandbox AGENT_HOME for ${safeUser}: ${mk.stderr.trim()}`);
    }
    const ephemeralHome = mk.stdout.trim();
    await runSudoHelper(["-n", "-u", safeUser, "--", "chmod", "0700", "--", ephemeralHome]);
    await runSudoHelper([
      "-n",
      "-u",
      safeUser,
      "--",
      "mkdir",
      "-p",
      "-m",
      "0700",
      "--",
      path.join(ephemeralHome, "tmp")
    ]);
    return { ephemeralHome, ownedBySandboxUser: true };
  }

  await fs.mkdir(baseDir, { recursive: true, mode: 0o700 });
  const ephemeralHome = await fs.mkdtemp(path.join(baseDir, "sq-agent-home-"));
  await fs.chmod(ephemeralHome, 0o700);
  await fs.mkdir(path.join(ephemeralHome, "tmp"), { recursive: true, mode: 0o700 });
  return { ephemeralHome, ownedBySandboxUser: false };
}

/**
 * Executes a command strictly asynchronously in a detached process group with:
 * - ephemeral isolated AGENT_HOME (0700), removed in finally
 * - strict env allowlist (zero runner secrets)
 * - optional OS user isolation (sandboxUser)
 * - reliable -pgid termination on AbortSignal or timeout
 */
export async function runInSandbox(options: SandboxRunOptions): Promise<SandboxRunResult> {
  const startedAt = Date.now();
  const safeUser = options.sandboxUser ? validateSandboxUser(options.sandboxUser) : undefined;
  const baseDir = options.agentHomeBaseDir ?? os.tmpdir();
  const { ephemeralHome, ownedBySandboxUser } = await createEphemeralAgentHome(baseDir, safeUser);

  const agyTokenFile = options.extraEnv?.AGY_TOKEN_FILE?.trim();
  const sanitizedEnv = buildSanitizedEnv(ephemeralHome, options.extraEnv);
  const killGraceMs = options.killGraceMs ?? 1000;

  try {
    if (agyTokenFile) {
      await prepareAgyTokenSymlink(ephemeralHome, agyTokenFile, safeUser);
    }

    let resolvedArgs: readonly string[] | undefined = options.args;
    if (options.promptSpill) {
      const maxBytes = options.promptSpill.maxArgvBytes ?? MAX_INLINE_ARGV_PROMPT_BYTES;
      if (Buffer.byteLength(options.promptSpill.prompt, "utf8") > maxBytes) {
        const spill = await writeSpilledPromptFile(
          ephemeralHome,
          options.promptSpill.prompt,
          safeUser
        );
        const directive = `Read the complete prompt instructions from file "${spill.filePath}" using your file-reading tool and execute every instruction in that file verbatim.`;
        resolvedArgs = options.promptSpill.buildArgs(directive, spill);
      } else {
        resolvedArgs = options.promptSpill.buildArgs(options.promptSpill.prompt, undefined);
      }
    }

    const { spawnCmd, spawnArgs } = buildSandboxSpawnSpec({
      command: options.command,
      args: resolvedArgs,
      sanitizedEnv,
      sandboxUser: safeUser
    });

    if (options.signal?.aborted) {
      throw new SandboxAbortedError("Aborted before process spawn", null, "", "");
    }

    return await new Promise<SandboxRunResult>((resolve, reject) => {
      const child = spawn(spawnCmd, spawnArgs, {
        cwd: options.cwd,
        env: sanitizedEnv,
        detached: true,
        stdio: ["ignore", "pipe", "pipe"]
      });

      const pgid = child.pid ?? null;
      if (pgid !== null && options.onSpawn) {
        options.onSpawn(pgid);
      }

      const stdoutChunks: Buffer[] = [];
      const stderrChunks: Buffer[] = [];
      let timedOut = false;
      let aborted = false;
      let settled = false;

      child.stdout?.on("data", (chunk: Buffer) => stdoutChunks.push(chunk));
      child.stderr?.on("data", (chunk: Buffer) => stderrChunks.push(chunk));

      const cleanupListeners = () => {
        if (timeoutTimer) clearTimeout(timeoutTimer);
        if (options.signal) {
          options.signal.removeEventListener("abort", onAbort);
        }
      };

      const onAbort = () => {
        aborted = true;
        if (pgid !== null) {
          void killProcessGroup(pgid, killGraceMs, safeUser);
        }
      };

      if (options.signal) {
        options.signal.addEventListener("abort", onAbort, { once: true });
      }

      let timeoutTimer: NodeJS.Timeout | null = null;
      if (options.timeoutMs && options.timeoutMs > 0) {
        timeoutTimer = setTimeout(() => {
          timedOut = true;
          if (pgid !== null) {
            void killProcessGroup(pgid, killGraceMs, safeUser);
          }
        }, options.timeoutMs);
      }

      child.on("error", (err) => {
        if (settled) return;
        settled = true;
        cleanupListeners();
        reject(err);
      });

      child.on("close", (code, signal) => {
        if (settled) return;
        settled = true;
        cleanupListeners();
        const stdout = Buffer.concat(stdoutChunks).toString("utf8");
        const stderr = Buffer.concat(stderrChunks).toString("utf8");
        const durationMs = Date.now() - startedAt;

        if (aborted) {
          const reason =
            options.signal?.reason instanceof Error
              ? options.signal.reason.message
              : "Sandbox process aborted";
          reject(new SandboxAbortedError(reason, pgid, stdout, stderr));
          return;
        }

        resolve({
          exitCode: code,
          signal,
          stdout,
          stderr,
          durationMs,
          pgid,
          timedOut,
          aborted
        });
      });
    });
  } finally {
    if (ownedBySandboxUser && safeUser) {
      await runSudoHelper(["-n", "-u", safeUser, "--", "rm", "-rf", "--", ephemeralHome]).catch(
        () => undefined
      );
    } else {
      await fs.rm(ephemeralHome, { recursive: true, force: true }).catch(() => undefined);
    }
  }
}
