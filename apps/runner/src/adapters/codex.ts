import { runInSandbox } from "../security/sandbox.js";
import { parseCodexNdjson } from "./json-extract.js";
import {
  assertAdapterSupportsRole,
  filterAllowedAdapterEnv,
  resolveModelFamily,
  type AgentAdapter,
  type AgentInvocationInput,
  type AgentInvocationResult
} from "./types.js";

export const DEFAULT_CODEX_MODEL = "gpt-6.1-sol";

const CODEX_AUDIT_SANDBOX_NOTE =
  "**IMPORTANT SANDBOX NOTE (Codex `-s read-only`):** Your Codex CLI session runs in a kernel-enforced read-only filesystem sandbox where dedicated `Read`/`Glob`/`Grep` tools do not exist and file access is provided through the sandboxed command tool. You MAY run read-only file inspection commands (`rg`, `grep`, `find`, `ls`, `cat`, `sed -n`, `head`, `tail`, `git status`, `git show`, `git diff`) to inspect repository files, and NEVER modify files, run builds/tests, or access the network (`git status --porcelain` MUST remain empty).";

const CODEX_REVIEW_SANDBOX_NOTE =
  "IMPORTANT SANDBOX NOTE (Codex -s read-only): Your Codex CLI session runs in a kernel-enforced read-only review sandbox where dedicated Read/Glob/Grep tools do not exist. You MAY run read-only file inspection commands (rg, grep, find, ls, cat, sed -n, head, tail, git show, git diff) to inspect repository files, and NEVER modify files or run builds/tests.";

const CODEX_PREMERGE_SANDBOX_NOTE =
  'IMPORTANT SANDBOX NOTE (Codex -s read-only): Your PREMERGE reviewer runs inside a kernel-enforced read-only Codex sandbox where dedicated Read/Glob/Grep tools do not exist. You MAY run read-only file inspection commands (rg, grep, find, ls, cat, sed -n, head, tail, git show, git diff) to inspect callers and tests, NEVER run test suites/builds or modify files, and NEVER mark `regression.status` as "unchecked" merely because test execution is omitted in this read-only review sandbox.';

/**
 * Adapts shared read-only audit/review/premerge prompts for OpenAI Codex CLI (`codex exec -s read-only`).
 * Unlike `agy`, `claude`, and `opencode` (which expose dedicated `Read`/`Glob`/`Grep` tools and abort on `bash`),
 * `codex exec -s read-only` exposes only its kernel-sandboxed read-only command tool for file inspection.
 */
export function adaptCodexReadOnlyPrompt(prompt: string): string {
  let matched = false;
  let next = prompt.replace(
    /\*\*IMPORTANT SANDBOX NOTE:\*\* Shell\/terminal command execution[\s\S]*?Use \*\*ONLY\*\* your built-in read-only file\/search tools \(`Read`\/`read_file`, `Glob`, `Grep`\)\./g,
    () => {
      matched = true;
      return CODEX_AUDIT_SANDBOX_NOTE;
    }
  );
  next = next.replace(
    /IMPORTANT SANDBOX NOTE: Shell\/terminal command execution is strictly disabled in this read-only review sandbox[\s\S]*?Use ONLY built-in read-only file\/search tools \(Read\/Glob\/Grep\)\./g,
    () => {
      matched = true;
      return CODEX_REVIEW_SANDBOX_NOTE;
    }
  );
  next = next.replace(
    /IMPORTANT SANDBOX NOTE: Your PREMERGE reviewer process runs inside an isolated read-only sandbox where shell command execution is disabled by security policy\. Do NOT try to run shell commands and NEVER mark `regression\.status` as "unchecked" merely because shell execution is forbidden in your read-only sandbox\./g,
    () => {
      matched = true;
      return CODEX_PREMERGE_SANDBOX_NOTE;
    }
  );
  if (!matched) {
    return `${CODEX_REVIEW_SANDBOX_NOTE}\n\n${next}`;
  }
  return next;
}

export function buildCodexArgs(params: {
  model: string;
  cwd: string;
  sandboxMode: "read-only" | "workspace-write";
  prompt: string;
  addDirs?: readonly string[];
}): string[] {
  const args = [
    "exec",
    "-m",
    params.model,
    "-C",
    params.cwd,
    "-s",
    params.sandboxMode
  ];
  if (params.addDirs) {
    for (const dir of params.addDirs) {
      if (dir.trim()) args.push("--add-dir", dir.trim());
    }
  }
  args.push("--json", "--", params.prompt);
  return args;
}

export function createCodexAdapter(binary = "codex"): AgentAdapter {
  const adapter: AgentAdapter = {
    name: "codex",
    capabilities: ["audit", "implement", "review"],
    async run(input: AgentInvocationInput): Promise<AgentInvocationResult> {
      assertAdapterSupportsRole(adapter, input.role);
      const model = input.model.trim() || DEFAULT_CODEX_MODEL;
      const sandboxMode =
        input.readOnly || input.role !== "implement" ? "read-only" : "workspace-write";
      const adaptedPrompt =
        sandboxMode === "read-only" ? adaptCodexReadOnlyPrompt(input.prompt) : input.prompt;

      const res = await runInSandbox({
        command: binary,
        promptSpill: {
          prompt: adaptedPrompt,
          buildArgs: (effectivePrompt, spill) =>
            buildCodexArgs({
              model,
              cwd: input.cwd,
              sandboxMode,
              prompt: effectivePrompt,
              addDirs: spill ? [spill.dir] : undefined
            })
        },
        cwd: input.cwd,
        timeoutMs: input.timeoutMs,
        signal: input.signal,
        agentHomeBaseDir: input.agentHomeBaseDir,
        sandboxUser: input.sandboxUser,
        extraEnv: filterAllowedAdapterEnv(input.extraEnv, { includeHostSecrets: true }),
        onSpawn: input.onSpawn
      });

      const parsed = parseCodexNdjson(res.stdout);
      const stderr = parsed.errorMessage
        ? [res.stderr.trim(), parsed.errorMessage].filter(Boolean).join("\n")
        : res.stderr;
      const exitCode = parsed.errorMessage && res.exitCode === 0 ? 1 : res.exitCode;
      return {
        stdout: parsed.text,
        stderr,
        exitCode,
        durationMs: res.durationMs,
        inputTokens: parsed.inputTokens,
        outputTokens: parsed.outputTokens,
        model,
        family: input.familyOverride ?? resolveModelFamily(model)
      };
    }
  };
  return adapter;
}
