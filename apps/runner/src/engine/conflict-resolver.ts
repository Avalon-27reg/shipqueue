import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { normalizeRelPath } from "../security/protected-paths.js";
import { SecretRedactor } from "../security/redactor.js";
import { runInSandbox } from "../security/sandbox.js";
import type { BuildSemaphore } from "./build-semaphore.js";
import {
  abortMergeIfInProgress,
  commitAll,
  findConflictMarkersInFiles,
  getDiffFiles,
  getDiffFilesBetween,
  getHeadSha,
  getRefSha,
  getUnmergedFiles,
  getWorkingTreeChangedFiles,
  hasMergesInRange,
  isAncestor,
  isMergeInProgress,
  mergeOntoBaseFast,
  parseGitDiffRawZ,
  rebaseOntoBase,
  runGit
} from "./git.js";
import { regenerateSharedMergeFiles } from "./shared-merge.js";

const MIGRATION_SQL_PATH_REGEXES: readonly RegExp[] = [
  /(?:^|\/)migrations\/[^/]+\.sql$/i,
  /(?:^|\/)drizzle\/[^/]+\.sql$/i
];

function isSqlMigrationPath(relPath: string): boolean {
  const normalized = relPath.replace(/\\/g, "/");
  return MIGRATION_SQL_PATH_REGEXES.some((re) => re.test(normalized));
}

export type ConflictImplementRunResult<TOutcome> =
  | {
      kind: "ran";
      exitCode: number | null;
      stderr: string;
      model: string;
      family: string;
    }
  | {
      kind: "aborted_outcome";
      outcome: TOutcome;
    };

export type ConflictTreeValidationResult<TOutcome> =
  | { ok: true }
  | { ok: false; kind: "feedback"; code: string; feedback: string }
  | { ok: false; kind: "conflict_blocked"; code: string; reason: string }
  | { ok: false; kind: "aborted_outcome"; outcome: TOutcome };

export interface SyncOrResolveOntoBaseOptions<TOutcome> {
  worktreePath: string;
  repoPath: string;
  baseRef: string;
  hasRemote: boolean;
  currentBaseTrunkSha: string | null;
  sharedMergeFiles: readonly string[];
  sharedMergeRegenerateCmds: readonly string[];
  verifyCmds: readonly string[];
  maxFixAttempts: number;
  autoResolveConflicts: boolean;
  packageKey: string;
  packageTitle: string;
  agentHomeBaseDir: string;
  sandboxUser?: string;
  buildSemaphore?: BuildSemaphore;
  redactor?: SecretRedactor;
  signal?: AbortSignal;
  onSpawn?: (pgid: number) => void;
  onClearSpawn?: () => void;
  eventPrefix?: "git" | "ship";
  emitEvent?: (
    eventType: string,
    message: string,
    level: "info" | "warn" | "error",
    payload?: Record<string, unknown>
  ) => Promise<void>;
  runImplement?: (input: {
    prompt: string;
    attempt: number;
  }) => Promise<ConflictImplementRunResult<TOutcome>>;
  validateResolvedTree?: (input: {
    worktreePath: string;
    preMergeHeadSha: string;
    latestBaseSha: string;
  }) => Promise<ConflictTreeValidationResult<TOutcome>>;
}

export type SyncOrResolveOntoBaseResult<TOutcome> =
  | {
      ok: true;
      synced: boolean;
      method: "none" | "rebase" | "clean_merge" | "ai_merge";
      baseTrunkSha: string;
      headCommitSha: string;
      resolvedSharedMergeFiles: string[];
      addedExecutorFamilies: string[];
    }
  | {
      ok: false;
      kind: "conflict_blocked";
      latestBaseSha: string;
      headCommitSha: string;
      stderr: string;
      failureReason: string;
    }
  | {
      ok: false;
      kind: "regen_failed";
      latestBaseSha: string;
      headCommitSha: string;
      reason: string;
    }
  | {
      ok: false;
      kind: "aborted_outcome";
      outcome: TOutcome;
    };

async function resetWorktreeToPreMerge(worktreePath: string, preMergeHeadSha: string): Promise<void> {
  await abortMergeIfInProgress(worktreePath);
  await runGit(worktreePath, ["rebase", "--abort"], { allowFailure: true });
  await runGit(worktreePath, ["reset", "--hard", preMergeHeadSha]);
  await runGit(worktreePath, ["clean", "-fd"]);
}

async function listAddedSqlMigrationsBetween(
  cwd: string,
  fromSha: string,
  toSha: string
): Promise<string[]> {
  const res = await runGit(
    cwd,
    ["diff", "-z", "--raw", "--no-abbrev", "--no-renames", `${fromSha}..${toSha}`, "--"],
    { allowFailure: true }
  );
  if (res.exitCode !== 0) return [];
  return parseGitDiffRawZ(res.stdout)
    .filter((rec) => rec.status === "A" && isSqlMigrationPath(rec.path))
    .map((rec) => normalizeRelPath(rec.path).normalized)
    .filter(Boolean);
}

async function listNonAddedSqlMigrationsBetween(
  cwd: string,
  fromSha: string,
  toSha: string
): Promise<Array<{ status: string; path: string }>> {
  const res = await runGit(
    cwd,
    ["diff", "-z", "--raw", "--no-abbrev", "--no-renames", `${fromSha}..${toSha}`, "--"],
    { allowFailure: true }
  );
  if (res.exitCode !== 0) return [];
  return parseGitDiffRawZ(res.stdout)
    .filter((rec) => rec.status !== "A" && isSqlMigrationPath(rec.path))
    .map((rec) => ({
      status: rec.status,
      path: normalizeRelPath(rec.path).normalized
    }))
    .filter((rec) => Boolean(rec.path));
}

async function runVerifyCommands(params: {
  worktreePath: string;
  cmds: readonly string[];
  agentHomeBaseDir: string;
  sandboxUser?: string;
  buildSemaphore?: BuildSemaphore;
  signal?: AbortSignal;
  onSpawn?: (pgid: number) => void;
  onClearSpawn?: () => void;
}): Promise<
  | { ok: true }
  | { ok: false; cmd: string; cmdIndex: number; exitCode: number | null; output: string }
> {
  if (params.cmds.length === 0) return { ok: true };
  const execAll = async () => {
    for (let idx = 0; idx < params.cmds.length; idx += 1) {
      const cmd = params.cmds[idx]!;
      const res = await runInSandbox({
        command: "/bin/sh",
        args: ["-c", cmd],
        cwd: params.worktreePath,
        agentHomeBaseDir: params.agentHomeBaseDir,
        sandboxUser: params.sandboxUser,
        signal: params.signal,
        onSpawn: params.onSpawn
      });
      params.onClearSpawn?.();
      if (res.exitCode !== 0) {
        return {
          ok: false as const,
          cmd,
          cmdIndex: idx,
          exitCode: res.exitCode,
          output: `${res.stdout}\n${res.stderr}`.trim()
        };
      }
    }
    return { ok: true as const };
  };

  if (params.buildSemaphore) {
    return params.buildSemaphore.withPermit(execAll, params.signal);
  }
  return execAll();
}

export async function syncOrResolveOntoBase<TOutcome = never>(
  options: SyncOrResolveOntoBaseOptions<TOutcome>
): Promise<SyncOrResolveOntoBaseResult<TOutcome>> {
  const redactor = options.redactor ?? new SecretRedactor();
  const prefix = options.eventPrefix ?? "git";

  if (options.hasRemote) {
    await runGit(options.repoPath, ["fetch", "--prune", "origin"], { allowFailure: true });
  }

  const latestBaseSha = await getRefSha(options.repoPath, options.baseRef);
  const preMergeHeadSha = await getHeadSha(options.worktreePath);
  const baseNotAncestor = !(await isAncestor(options.worktreePath, latestBaseSha, "HEAD"));

  if (!baseNotAncestor) {
    return {
      ok: true,
      synced: latestBaseSha !== options.currentBaseTrunkSha,
      method: "none",
      baseTrunkSha: latestBaseSha,
      headCommitSha: preMergeHeadSha,
      resolvedSharedMergeFiles: [],
      addedExecutorFamilies: []
    };
  }

  const hasRegenCmds = options.sharedMergeRegenerateCmds.length > 0;
  const normalizedSharedSet = new Set(
    options.sharedMergeFiles.map((f) => normalizeRelPath(f).normalized).filter(Boolean)
  );
  const autoResolveSharedFiles = hasRegenCmds ? options.sharedMergeFiles : undefined;

  const mergeBaseRes = await runGit(
    options.worktreePath,
    ["merge-base", latestBaseSha, preMergeHeadSha],
    { allowFailure: true }
  );
  const mergeBaseSha =
    mergeBaseRes.exitCode === 0 && mergeBaseRes.stdout.trim().length > 0
      ? mergeBaseRes.stdout.trim()
      : null;

  const touchedSharedOnBothSides = async (): Promise<string[]> => {
    if (!hasRegenCmds || normalizedSharedSet.size === 0 || !mergeBaseSha) return [];
    const [trunkChanged, branchChanged] = await Promise.all([
      getDiffFilesBetween(options.worktreePath, mergeBaseSha, latestBaseSha).catch(() => []),
      getDiffFilesBetween(options.worktreePath, mergeBaseSha, preMergeHeadSha).catch(() => [])
    ]);
    const branchShared = new Set(
      branchChanged
        .map((f) => normalizeRelPath(f).normalized)
        .filter((f) => normalizedSharedSet.has(f))
    );
    return trunkChanged
      .map((f) => normalizeRelPath(f).normalized)
      .filter((f) => branchShared.has(f));
  };

  // 1. Fast path: clean git rebase (or 3-way merge when branch already contains merge commits)
  const branchAlreadyHasMerges = await hasMergesInRange(
    options.worktreePath,
    latestBaseSha,
    "HEAD"
  );
  const fastRes = branchAlreadyHasMerges
    ? await mergeOntoBaseFast(options.worktreePath, options.baseRef, {
        sharedMergeFiles: autoResolveSharedFiles
      })
    : await rebaseOntoBase(options.worktreePath, options.baseRef, {
        sharedMergeFiles: autoResolveSharedFiles
      });

  if (fastRes.ok) {
    let finalHeadSha = fastRes.headSha;
    const sharedToRegen = Array.from(
      new Set([...fastRes.resolvedSharedMergeFiles, ...(await touchedSharedOnBothSides())])
    ).sort();

    if (sharedToRegen.length > 0 && hasRegenCmds) {
      const regen = await regenerateSharedMergeFiles({
        worktreePath: options.worktreePath,
        cmds: options.sharedMergeRegenerateCmds,
        resolvedSharedMergeFiles: sharedToRegen,
        agentHomeBaseDir: options.agentHomeBaseDir,
        sandboxUser: options.sandboxUser,
        buildSemaphore: options.buildSemaphore,
        redactor,
        signal: options.signal,
        onSpawn: options.onSpawn,
        onClearSpawn: options.onClearSpawn,
        extraEnv: {
          SHIPQUEUE_PACKAGE_KEY: options.packageKey,
          SHIPQUEUE_PACKAGE_TITLE: options.packageTitle
        }
      });
      if (!regen.ok) {
        return {
          ok: false,
          kind: "regen_failed",
          latestBaseSha,
          headCommitSha: finalHeadSha,
          reason: redactor.redactString(regen.reason)
        };
      }
      finalHeadSha = regen.headSha;
      await options.emitEvent?.(
        `${prefix}.shared_merge.regenerated`,
        `Regenerated shared merge file(s) after sync: ${sharedToRegen.join(", ")}`,
        "info",
        {
          resolved_shared_merge_files: sharedToRegen,
          head_commit_sha: finalHeadSha
        }
      );
    }

    return {
      ok: true,
      synced: true,
      method: branchAlreadyHasMerges ? "clean_merge" : "rebase",
      baseTrunkSha: latestBaseSha,
      headCommitSha: finalHeadSha,
      resolvedSharedMergeFiles: sharedToRegen,
      addedExecutorFamilies: []
    };
  }

  // 2. Non-shared conflicts detected: fail closed immediately when auto-resolve is disabled or unavailable
  if (!options.autoResolveConflicts || !options.runImplement) {
    const safeStderr = redactor.redactString(fastRes.stderr);
    await options.emitEvent?.(
      `${prefix}.rebase.conflict`,
      `Rebase conflict onto ${options.baseRef}`,
      "error",
      { latest_base_sha: latestBaseSha, stderr: safeStderr }
    );
    return {
      ok: false,
      kind: "conflict_blocked",
      latestBaseSha,
      headCommitSha: preMergeHeadSha,
      stderr: safeStderr,
      failureReason: "REBASE_CONFLICT"
    };
  }

  // 3. Single-step AI Merge Conflict Resolution onto latestBaseSha
  const preExistingBranchModifiedMigrations = new Set<string>(
    mergeBaseSha
      ? (await listNonAddedSqlMigrationsBetween(options.worktreePath, mergeBaseSha, preMergeHeadSha)).map(
          (m) => m.path
        )
      : []
  );
  const [trunkAddedMigrations, branchAddedMigrations] = mergeBaseSha
    ? await Promise.all([
        listAddedSqlMigrationsBetween(options.worktreePath, mergeBaseSha, latestBaseSha),
        listAddedSqlMigrationsBetween(options.worktreePath, mergeBaseSha, preMergeHeadSha)
      ])
    : [[], []];

  const resolvedWtRoot = await fs
    .realpath(options.worktreePath)
    .catch(() => path.resolve(options.worktreePath));

  const snapshotFileSignature = async (relPath: string): Promise<string> => {
    try {
      const candidate = path.resolve(resolvedWtRoot, relPath);
      if (candidate !== resolvedWtRoot && !candidate.startsWith(`${resolvedWtRoot}${path.sep}`)) {
        return "outside_root";
      }
      const st = await fs.lstat(candidate);
      if (st.isSymbolicLink()) return "symlink";
      if (!st.isFile()) return "non_regular";
      const buf = await fs.readFile(candidate);
      return `present:${crypto.createHash("sha256").update(buf).digest("hex")}`;
    } catch {
      return "absent";
    }
  };

  const openSingleStepMerge = async (): Promise<{
    unmergedNonShared: string[];
    preResolvedShared: string[];
    rawConflictSignatures: Map<string, string>;
  }> => {
    await resetWorktreeToPreMerge(options.worktreePath, preMergeHeadSha);
    await runGit(options.worktreePath, ["merge", "--no-commit", "--no-ff", options.baseRef], {
      allowFailure: true
    });
    const unmerged = await getUnmergedFiles(options.worktreePath);
    const preResolvedShared: string[] = [];
    const unmergedNonShared: string[] = [];

    for (const file of unmerged) {
      const norm = normalizeRelPath(file).normalized;
      if (hasRegenCmds && normalizedSharedSet.has(norm)) {
        const co = await runGit(options.worktreePath, ["checkout", "--ours", "--", file], {
          allowFailure: true
        });
        const add =
          co.exitCode === 0
            ? await runGit(options.worktreePath, ["add", "--", file], { allowFailure: true })
            : co;
        if (add.exitCode === 0) {
          preResolvedShared.push(norm);
          continue;
        }
      }
      unmergedNonShared.push(norm || file);
    }

    const dedupUnmerged = Array.from(new Set(unmergedNonShared)).sort();
    const rawConflictSignatures = new Map<string, string>();
    for (const rel of dedupUnmerged) {
      rawConflictSignatures.set(rel, await snapshotFileSignature(rel));
    }

    return {
      unmergedNonShared: dedupUnmerged,
      preResolvedShared: Array.from(new Set(preResolvedShared)).sort(),
      rawConflictSignatures
    };
  };

  let opened = await openSingleStepMerge();
  const initialConflictedFiles = [...opened.unmergedNonShared];
  const resolvedSharedSet = new Set<string>([
    ...opened.preResolvedShared,
    ...(await touchedSharedOnBothSides())
  ]);

  const [trunkLogRes, branchLogRes] = await Promise.all([
    runGit(
      options.worktreePath,
      ["log", "--oneline", "-n", "20", `${preMergeHeadSha}..${options.baseRef}`],
      { allowFailure: true }
    ),
    runGit(
      options.worktreePath,
      ["log", "--oneline", "-n", "20", `${options.baseRef}..${preMergeHeadSha}`],
      { allowFailure: true }
    )
  ]);

  await options.emitEvent?.(
    `${prefix}.conflict.auto_resolve_started`,
    `Starting automatic AI merge conflict resolution onto ${options.baseRef} (${initialConflictedFiles.length} conflicted file(s))`,
    "info",
    {
      base_ref: options.baseRef,
      previous_base_sha: options.currentBaseTrunkSha,
      latest_base_sha: latestBaseSha,
      pre_merge_head_sha: preMergeHeadSha,
      conflicted_files: initialConflictedFiles,
      trunk_added_migrations: trunkAddedMigrations,
      branch_added_migrations: branchAddedMigrations
    }
  );

  const addedExecutorFamilies = new Set<string>();
  const maxAttempts = Math.max(1, options.maxFixAttempts);
  let lastFeedback: string | null = null;
  let lastFailureCode = "AUTO_RESOLVE_FAILED";
  let lastFailureDetail = fastRes.stderr;
  let lastModel: string | null = null;
  let needsReopenMerge = false;

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    if (needsReopenMerge) {
      opened = await openSingleStepMerge();
      for (const f of opened.preResolvedShared) resolvedSharedSet.add(f);
      needsReopenMerge = false;
    }

    const currentUnmerged = await getUnmergedFiles(options.worktreePath);
    const migrationCollisionNote =
      trunkAddedMigrations.length > 0 && branchAddedMigrations.length > 0
        ? [
            "SQL MIGRATION SEQUENCE CHECK (CRITICAL):",
            `- Incoming ${options.baseRef} added migration(s) (MUST KEEP UNTOUCHED): ${trunkAddedMigrations.join(", ")}`,
            `- This feature branch added migration(s): ${branchAddedMigrations.join(", ")}`,
            "- If sequence prefixes or journal `idx` values collide, keep incoming trunk migration(s) byte-for-byte intact, rename/renumber ONLY this feature branch's newly added migration file to the next free sequence number/idx, ensure monotonic journal timestamps (strictly greater than trunk's latest entry and not in the future), delete the old colliding branch migration filename, and update any in-branch references."
          ].join("\n")
        : "";

    const prompt = [
      `AUTOMATIC MERGE CONFLICT RESOLUTION onto ${options.baseRef} (${latestBaseSha.slice(0, 12)}) - attempt ${attempt}/${maxAttempts}.`,
      `Package: ${options.packageKey} (${options.packageTitle})`,
      "Rules:",
      `1. Resolve all merge conflicts directly in the working tree so BOTH incoming changes from ${options.baseRef} AND this feature branch's changes work together cleanly.`,
      "2. Do NOT run `git merge --abort`, `git rebase`, `git reset --hard`, `git checkout -B`, or `git push`. Leave resolved files in the working tree (you may `git add` / `git rm` resolved paths; the harness creates and verifies the merge commit).",
      "3. Remove every Git conflict marker (`<<<<<<<`, `=======`, `>>>>>>>`) across all files.",
      `4. Never delete or modify pre-existing SQL migration files from ${options.baseRef}.`,
      resolvedSharedSet.size > 0
        ? `5. Shared auto-regenerated file(s) (${Array.from(resolvedSharedSet).join(", ")}) will be regenerated automatically by the harness after your edits.`
        : "",
      migrationCollisionNote,
      currentUnmerged.length > 0
        ? `Currently unmerged paths:\n${currentUnmerged.map((f) => `- ${f}`).join("\n")}`
        : `Initially conflicted paths:\n${initialConflictedFiles.map((f) => `- ${f}`).join("\n")}`,
      trunkLogRes.stdout.trim()
        ? `Incoming commits on ${options.baseRef}:\n${redactor.redactString(trunkLogRes.stdout.trim())}`
        : "",
      branchLogRes.stdout.trim()
        ? `Feature branch commits:\n${redactor.redactString(branchLogRes.stdout.trim())}`
        : "",
      lastFeedback ? `Previous attempt failed verification - fix this:\n${lastFeedback}` : ""
    ]
      .filter(Boolean)
      .join("\n\n");

    const implRes = await options.runImplement({ prompt, attempt });
    if (implRes.kind === "aborted_outcome") {
      await resetWorktreeToPreMerge(options.worktreePath, preMergeHeadSha);
      return { ok: false, kind: "aborted_outcome", outcome: implRes.outcome };
    }

    lastModel = implRes.model;
    if (implRes.family.trim()) {
      addedExecutorFamilies.add(implRes.family.trim().toLowerCase());
    }

    if (implRes.exitCode !== 0) {
      lastFailureCode = "EXECUTOR_NONZERO_EXIT";
      lastFailureDetail = redactor.redactString(implRes.stderr).slice(0, 2000);
      lastFeedback = `Executor exited with code ${String(implRes.exitCode)}:\n${lastFailureDetail}`;
      continue;
    }

    // Guard A: verify merge lineage was not aborted or reset away from preMergeHeadSha / latestBaseSha
    const mergeInProgress = await isMergeInProgress(options.worktreePath);
    const curHead = await getHeadSha(options.worktreePath);
    if (!mergeInProgress) {
      const [keepsPreHead, keepsLatestBase] = await Promise.all([
        isAncestor(options.worktreePath, preMergeHeadSha, curHead),
        isAncestor(options.worktreePath, latestBaseSha, curHead)
      ]);
      if (!keepsPreHead || !keepsLatestBase) {
        lastFailureCode = "MERGE_LINEAGE_BROKEN";
        lastFailureDetail =
          "Agent broke merge lineage (both feature branch HEAD and latest base_ref must remain ancestors)";
        lastFeedback = `${lastFailureDetail}. Do NOT run git merge --abort or git reset.`;
        needsReopenMerge = true;
        continue;
      }
    }

    // Guard B0: reject any unmerged path (including delete/modify or binary conflicts) left untouched and unstaged
    const stillUnmerged = await getUnmergedFiles(options.worktreePath);
    const untouchedUnmerged: string[] = [];
    for (const rawPath of stillUnmerged) {
      const norm = normalizeRelPath(rawPath).normalized || rawPath;
      const initialSig = opened.rawConflictSignatures.get(norm);
      if (initialSig !== undefined && (await snapshotFileSignature(norm)) === initialSig) {
        untouchedUnmerged.push(norm);
      }
    }
    if (untouchedUnmerged.length > 0) {
      lastFailureCode = "UNRESOLVED_UNMERGED_PATHS";
      lastFailureDetail = `Unmerged path(s) were left untouched and unstaged: ${untouchedUnmerged.join(", ")}`;
      lastFeedback = `${lastFailureDetail}. Edit or explicitly stage/remove each path (\`git add\` / \`git rm\`).`;
      continue;
    }

    // Guard B: verify zero Git conflict markers remain on disk BEFORE staging/committing
    const wtChanged = await getWorkingTreeChangedFiles(options.worktreePath);
    const candidateFilesForMarkerScan = Array.from(
      new Set([...initialConflictedFiles, ...wtChanged])
    );
    const filesWithMarkers = await findConflictMarkersInFiles(
      options.worktreePath,
      candidateFilesForMarkerScan
    );
    if (filesWithMarkers.length > 0) {
      lastFailureCode = "CONFLICT_MARKERS_REMAINING";
      lastFailureDetail = `Unresolved Git conflict markers remain in: ${filesWithMarkers.join(", ")}`;
      lastFeedback = lastFailureDetail;
      continue;
    }

    // Stage all resolved edits and commit merge (or follow-up fix commit on subsequent attempts)
    await runGit(options.worktreePath, ["add", "-A"]);
    if (await isMergeInProgress(options.worktreePath)) {
      const commitRes = await runGit(
        options.worktreePath,
        [
          "-c",
          "user.name=ShipQueue Runner",
          "-c",
          "user.email=runner@shipqueue.local",
          "commit",
          "--no-edit",
          "-m",
          `chore(shipqueue): auto-resolve merge conflicts with ${options.baseRef}`
        ],
        { allowFailure: true }
      );
      if (commitRes.exitCode !== 0) {
        lastFailureCode = "MERGE_COMMIT_FAILED";
        lastFailureDetail = redactor.redactString(
          `${commitRes.stdout}\n${commitRes.stderr}`.trim()
        );
        lastFeedback = `git commit failed after staging merge resolution:\n${lastFailureDetail}`;
        continue;
      }
    } else {
      await commitAll(
        options.worktreePath,
        `chore(shipqueue): fix post-merge verification issues`
      );
    }

    // Regenerate shared_merge_files against the newly merged tree when configured
    const sharedList = Array.from(resolvedSharedSet).sort();
    if (sharedList.length > 0 && hasRegenCmds) {
      const regen = await regenerateSharedMergeFiles({
        worktreePath: options.worktreePath,
        cmds: options.sharedMergeRegenerateCmds,
        resolvedSharedMergeFiles: sharedList,
        agentHomeBaseDir: options.agentHomeBaseDir,
        sandboxUser: options.sandboxUser,
        buildSemaphore: options.buildSemaphore,
        redactor,
        signal: options.signal,
        onSpawn: options.onSpawn,
        onClearSpawn: options.onClearSpawn,
        extraEnv: {
          SHIPQUEUE_PACKAGE_KEY: options.packageKey,
          SHIPQUEUE_PACKAGE_TITLE: options.packageTitle
        }
      });
      if (!regen.ok) {
        lastFailureCode = "SHARED_MERGE_REGENERATE_FAILED";
        lastFailureDetail = redactor.redactString(regen.reason);
        lastFeedback = lastFailureDetail;
        continue;
      }
    }

    const candidateHeadSha = await getHeadSha(options.worktreePath);

    // Final marker check across net branch diff against baseRef
    const netDiffFiles = await getDiffFiles(options.worktreePath, options.baseRef);
    const netMarkers = await findConflictMarkersInFiles(options.worktreePath, netDiffFiles);
    if (netMarkers.length > 0) {
      lastFailureCode = "CONFLICT_MARKERS_REMAINING";
      lastFailureDetail = `Unresolved Git conflict markers remain in committed diff: ${netMarkers.join(", ")}`;
      lastFeedback = lastFailureDetail;
      continue;
    }

    // Guard C: never allow conflict resolution to modify or delete pre-existing SQL migrations from latestBaseSha
    const modifiedBaseMigrations = (
      await listNonAddedSqlMigrationsBetween(
        options.worktreePath,
        latestBaseSha,
        candidateHeadSha
      )
    ).filter((m) => !preExistingBranchModifiedMigrations.has(m.path));
    if (modifiedBaseMigrations.length > 0) {
      const desc = modifiedBaseMigrations.map((m) => `${m.status} ${m.path}`).join(", ");
      lastFailureCode = "BASE_MIGRATION_MODIFIED";
      lastFailureDetail = `Existing ${options.baseRef} SQL migration(s) were modified or deleted during conflict resolution: ${desc}`;
      lastFeedback = `${lastFailureDetail}. Restore ${options.baseRef}'s migration file(s) byte-for-byte (\`git checkout ${latestBaseSha} -- <file>\`) and renumber only this branch's newly added migration.`;
      continue;
    }

    // Guard D: caller policy checks (Self-Improve allowlist, scope check, protected_paths)
    if (options.validateResolvedTree) {
      const treeCheck = await options.validateResolvedTree({
        worktreePath: options.worktreePath,
        preMergeHeadSha,
        latestBaseSha
      });
      if (!treeCheck.ok) {
        if (treeCheck.kind === "aborted_outcome") {
          await resetWorktreeToPreMerge(options.worktreePath, preMergeHeadSha);
          return { ok: false, kind: "aborted_outcome", outcome: treeCheck.outcome };
        }
        if (treeCheck.kind === "conflict_blocked") {
          lastFailureCode = treeCheck.code;
          lastFailureDetail = redactor.redactString(treeCheck.reason);
          break;
        }
        lastFailureCode = treeCheck.code;
        lastFailureDetail = redactor.redactString(treeCheck.feedback);
        lastFeedback = lastFailureDetail;
        continue;
      }
    }

    // Guard E: run project verification commands under BuildSemaphore
    const verifyRes = await runVerifyCommands({
      worktreePath: options.worktreePath,
      cmds: options.verifyCmds,
      agentHomeBaseDir: options.agentHomeBaseDir,
      sandboxUser: options.sandboxUser,
      buildSemaphore: options.buildSemaphore,
      signal: options.signal,
      onSpawn: options.onSpawn,
      onClearSpawn: options.onClearSpawn
    });
    if (!verifyRes.ok) {
      const safeOut = redactor.redactString(verifyRes.output).slice(0, 3000);
      lastFailureCode = "VERIFY_CMD_FAILED";
      lastFailureDetail = `verify_cmds[${verifyRes.cmdIndex}] (${verifyRes.cmd}) exited ${String(verifyRes.exitCode)}:\n${safeOut}`;
      lastFeedback = lastFailureDetail;
      continue;
    }

    const finalHeadSha = await getHeadSha(options.worktreePath);
    const ancestryOk = await isAncestor(options.worktreePath, latestBaseSha, finalHeadSha);
    if (!ancestryOk) {
      lastFailureCode = "BASE_NOT_ANCESTOR";
      lastFailureDetail = `Resolved HEAD ${finalHeadSha.slice(0, 12)} does not have ${latestBaseSha.slice(0, 12)} as ancestor`;
      lastFeedback = lastFailureDetail;
      needsReopenMerge = true;
      continue;
    }

    await options.emitEvent?.(
      `${prefix}.conflict.auto_resolved`,
      `Automatically resolved merge conflicts with ${options.baseRef} in ${attempt} attempt(s)`,
      "info",
      {
        method: "ai_merge",
        attempts: attempt,
        base_ref: options.baseRef,
        previous_base_sha: options.currentBaseTrunkSha,
        new_base_sha: latestBaseSha,
        pre_merge_head_sha: preMergeHeadSha,
        resolved_head_sha: finalHeadSha,
        conflicted_files: initialConflictedFiles,
        resolved_shared_merge_files: sharedList,
        executor_model: lastModel,
        executor_families: Array.from(addedExecutorFamilies)
      }
    );

    return {
      ok: true,
      synced: true,
      method: "ai_merge",
      baseTrunkSha: latestBaseSha,
      headCommitSha: finalHeadSha,
      resolvedSharedMergeFiles: sharedList,
      addedExecutorFamilies: Array.from(addedExecutorFamilies)
    };
  }

  // Exhausted attempts or hard policy rejection -> fail-closed rollback to exact preMergeHeadSha
  await resetWorktreeToPreMerge(options.worktreePath, preMergeHeadSha);
  const safeFailure = redactor.redactString(lastFailureDetail).slice(0, 3000);

  await options.emitEvent?.(
    `${prefix}.conflict.auto_resolve_failed`,
    `Automatic merge conflict resolution onto ${options.baseRef} failed (${lastFailureCode}); reverting to ${preMergeHeadSha.slice(0, 12)}`,
    "error",
    {
      failure_reason: lastFailureCode,
      attempts: maxAttempts,
      base_ref: options.baseRef,
      latest_base_sha: latestBaseSha,
      pre_merge_head_sha: preMergeHeadSha,
      conflicted_files: initialConflictedFiles,
      executor_model: lastModel,
      detail: safeFailure
    }
  );

  return {
    ok: false,
    kind: "conflict_blocked",
    latestBaseSha,
    headCommitSha: preMergeHeadSha,
    stderr: safeFailure,
    failureReason: lastFailureCode
  };
}
