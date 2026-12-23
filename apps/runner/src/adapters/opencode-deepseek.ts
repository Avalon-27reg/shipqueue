import { buildOpenCodeArgs, createOpenCodeAdapter } from "./opencode.js";
import type { AgentAdapter } from "./types.js";

export function buildOpenCodeDeepSeekArgs(params: {
  model: string;
  prompt: string;
  format?: "default" | "json";
}): string[] {
  return buildOpenCodeArgs({
    model: params.model,
    prompt: params.prompt,
    readOnly: true,
    format: params.format
  });
}

export function createOpenCodeDeepSeekAdapter(binary = "opencode-deepseek"): AgentAdapter {
  return createOpenCodeAdapter({
    name: "opencode-deepseek",
    binary,
    policy: "read-only"
  });
}
