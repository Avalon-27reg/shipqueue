import { createClaudeAdapter } from "./claude.js";
import { createCodexAdapter } from "./codex.js";
import { createOpenCodeDeepSeekAdapter } from "./opencode-deepseek.js";
import type { AgentAdapter } from "./types.js";

export * from "./types.js";
export * from "./json-extract.js";
export * from "./codex.js";
export * from "./claude.js";
export * from "./opencode-deepseek.js";

export function createDefaultAdapterRegistry(): Map<string, AgentAdapter> {
  const codex = createCodexAdapter();
  const claude = createClaudeAdapter();
  const deepseek = createOpenCodeDeepSeekAdapter();
  return new Map<string, AgentAdapter>([
    [codex.name, codex],
    [claude.name, claude],
    [deepseek.name, deepseek]
  ]);
}
