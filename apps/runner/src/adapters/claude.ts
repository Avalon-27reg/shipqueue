import { runInSandbox } from "../security/sandbox.js";
import { parseClaudeJsonOutput } from "./json-extract.js";
import {
  assertAdapterSupportsRole,
  filterAllowedAdapterEnv,
  resolveModelFamily,
  type AgentAdapter,
  type AgentInvocationInput,
  type AgentInvocationResult
} from "./types.js";

export function buildClaudeArgs(params: {
  model: string;
  prompt: string;
  readOnly: boolean;
}): string[] {
  const args = ["-p", "--output-format", "json"];
  if (params.readOnly) {
    args.push("--permission-mode", "plan");
  }
  if (params.model.trim()) {
    args.push("--model", params.model.trim());
  }
  args.push("--", params.prompt);
  return args;
}

export function createClaudeAdapter(binary = "claude"): AgentAdapter {
  const adapter: AgentAdapter = {
    name: "claude",
    capabilities: ["audit", "implement", "review"],
    async run(input: AgentInvocationInput): Promise<AgentInvocationResult> {
      assertAdapterSupportsRole(adapter, input.role);
      const model = input.model.trim();
      const readOnly = input.readOnly || input.role !== "implement";
      const args = buildClaudeArgs({ model, prompt: input.prompt, readOnly });

      const res = await runInSandbox({
        command: binary,
        args,
        cwd: input.cwd,
        timeoutMs: input.timeoutMs,
        signal: input.signal,
        agentHomeBaseDir: input.agentHomeBaseDir,
        sandboxUser: input.sandboxUser,
        extraEnv: filterAllowedAdapterEnv(input.extraEnv, { includeHostSecrets: true }),
        onSpawn: input.onSpawn
      });

      const parsed = parseClaudeJsonOutput(res.stdout);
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
