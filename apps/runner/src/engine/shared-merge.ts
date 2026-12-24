import { SecretRedactor } from "../security/redactor.js";
import { runInSandbox } from "../security/sandbox.js";
import type { BuildSemaphore } from "./build-semaphore.js";
import { commitAll, getHeadSha, runGit } from "./git.js";

export interface RegenerateSharedMergeOptions {
  worktreePath: string;
  cmds: readonly string[];
  resolvedSharedMergeFiles: readonly string[];
  agentHomeBaseDir: string;
  sandboxUser?: string;
  buildSemaphore?: BuildSemaphore;
  redactor?: SecretRedactor;
  signal?: AbortSignal;
  onSpawn?: (pgid: number) => void;
  onClearSpawn?: () => void;
  extraEnv?: Record<string, string>;
}

export type RegenerateSharedMergeResult =
  | { ok: true; headSha: string; regenerated: boolean }
  | { ok: false; reason: string };

/**
 * Re-runs project shared_merge_regenerate_cmds after a rebase that resolved conflicts
 * strictly on shared_merge_files, committing the regenerated output if the tree changed.
 */
export async function regenerateSharedMergeFiles(
  options: RegenerateSharedMergeOptions
): Promise<RegenerateSharedMergeResult> {
  if (options.resolvedSharedMergeFiles.length === 0 || options.cmds.length === 0) {
    return {
      ok: true,
      headSha: await getHeadSha(options.worktreePath),
      regenerated: false
    };
  }

  const redactor = options.redactor ?? new SecretRedactor();
  const runBody = async (): Promise<RegenerateSharedMergeResult> => {
    for (let idx = 0; idx < options.cmds.length; idx += 1) {
      const cmd = options.cmds[idx]!;
      const res = await runInSandbox({
        command: "/bin/sh",
        args: ["-c", cmd],
        cwd: options.worktreePath,
        agentHomeBaseDir: options.agentHomeBaseDir,
        sandboxUser: options.sandboxUser,
        extraEnv: options.extraEnv,
        signal: options.signal,
        onSpawn: options.onSpawn
      });
      options.onClearSpawn?.();
      if (res.exitCode !== 0) {
        const safeOut = redactor
          .redactString(`${res.stdout}\n${res.stderr}`)
          .trim()
          .slice(0, 800);
        return {
          ok: false,
          reason: `SHARED_MERGE_REGENERATE_FAILED: shared_merge_regenerate_cmds[${idx}] exited ${String(res.exitCode)}: ${safeOut}`
        };
      }
    }

    const st = await runGit(options.worktreePath, ["status", "--porcelain"]);
    let headSha = await getHeadSha(options.worktreePath);
    if (st.stdout.trim().length > 0) {
      headSha = await commitAll(
        options.worktreePath,
        "chore(shipqueue): regenerate shared merge files after rebase"
      );
    }

    return { ok: true, headSha, regenerated: true };
  };

  if (options.buildSemaphore) {
    return options.buildSemaphore.withPermit(runBody, options.signal);
  }
  return runBody();
}
