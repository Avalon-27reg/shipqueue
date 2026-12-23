import { runInSandbox } from "../security/sandbox.js";
import {
  AdapterCapabilityError,
  assertAdapterSupportsRole,
  filterAllowedAdapterEnv,
  resolveModelFamily,
  type AgentAdapter,
  type AgentInvocationInput,
  type AgentInvocationResult
} from "./types.js";

export function buildOpenCodeDeepSeekArgs(params: {
  model: string;
  prompt: string;
}): string[] {
  return ["run", "--pure", "-m", params.model, "--", params.prompt];
}

export function createOpenCodeDeepSeekAdapter(binary = "opencode-deepseek"): AgentAdapter {
  const adapter: AgentAdapter = {
    name: "opencode-deepseek",
    capabilities: ["audit", "review"],
    async run(input: AgentInvocationInput): Promise<AgentInvocationResult> {
      assertAdapterSupportsRole(adapter, input.role);
      if (!input.readOnly) {
        throw new AdapterCapabilityError(
          'Adapter "opencode-deepseek" is strictly read-only (audit/review only)'
        );
      }

      const model = input.model.trim();
      const args = buildOpenCodeDeepSeekArgs({ model, prompt: input.prompt });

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

      return {
        stdout: res.stdout,
        stderr: res.stderr,
        exitCode: res.exitCode,
        durationMs: res.durationMs,
        model,
        family: resolveModelFamily(model)
      };
    }
  };
  return adapter;
}
