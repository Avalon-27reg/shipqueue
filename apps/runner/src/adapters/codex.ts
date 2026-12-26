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

      const res = await runInSandbox({
        command: binary,
        promptSpill: {
          prompt: input.prompt,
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
