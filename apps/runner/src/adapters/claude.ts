import { runInSandbox } from "../security/sandbox.js";
import {
  assertAdapterSupportsRole,
  filterAllowedAdapterEnv,
  resolveModelFamily,
  type AgentAdapter,
  type AgentInvocationInput,
  type AgentInvocationResult
} from "./types.js";

function parseClaudeJsonOutput(rawStdout: string): {
  text: string;
  inputTokens?: number;
  outputTokens?: number;
} {
  const trimmed = rawStdout.trim();
  if (!trimmed) return { text: "" };
  try {
    const parsed = JSON.parse(trimmed) as {
      result?: unknown;
      usage?: { input_tokens?: number; output_tokens?: number };
    };
    if (typeof parsed.result === "string") {
      return {
        text: parsed.result,
        inputTokens: parsed.usage?.input_tokens,
        outputTokens: parsed.usage?.output_tokens
      };
    }
  } catch {
    // Fallback to raw stdout if CLI output is not wrapped JSON
  }
  return { text: rawStdout };
}

export function createClaudeAdapter(binary = "claude"): AgentAdapter {
  const adapter: AgentAdapter = {
    name: "claude",
    capabilities: ["audit", "implement", "review"],
    async run(input: AgentInvocationInput): Promise<AgentInvocationResult> {
      assertAdapterSupportsRole(adapter, input.role);
      const model = input.model.trim();
      const args = ["-p", "--output-format", "json"];
      if (model) {
        args.push("--model", model);
      }
      args.push("--", input.prompt);

      const res = await runInSandbox({
        command: binary,
        args,
        cwd: input.cwd,
        timeoutMs: input.timeoutMs,
        signal: input.signal,
        agentHomeBaseDir: input.agentHomeBaseDir,
        sandboxUser: input.sandboxUser,
        extraEnv: filterAllowedAdapterEnv(input.extraEnv),
        onSpawn: input.onSpawn
      });

      const parsed = parseClaudeJsonOutput(res.stdout);
      return {
        stdout: parsed.text,
        stderr: res.stderr,
        exitCode: res.exitCode,
        durationMs: res.durationMs,
        inputTokens: parsed.inputTokens,
        outputTokens: parsed.outputTokens,
        model,
        family: resolveModelFamily(model)
      };
    }
  };
  return adapter;
}
