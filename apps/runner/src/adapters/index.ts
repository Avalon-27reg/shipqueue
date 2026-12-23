import { createAgyAdapter } from "./agy.js";
import { createClaudeAdapter } from "./claude.js";
import { createCodexAdapter } from "./codex.js";
import { createOpenCodeAdapter } from "./opencode.js";
import { createOpenCodeDeepSeekAdapter } from "./opencode-deepseek.js";
import type { AgentAdapter } from "./types.js";

export * from "./types.js";
export * from "./json-extract.js";
export * from "./agy.js";
export * from "./codex.js";
export * from "./claude.js";
export * from "./opencode.js";
export * from "./opencode-deepseek.js";

export function createDefaultAdapterRegistry(): Map<string, AgentAdapter> {
  const agy = createAgyAdapter();
  const codex = createCodexAdapter();
  const claude = createClaudeAdapter();
  const opencode = createOpenCodeAdapter();
  const deepseek = createOpenCodeDeepSeekAdapter();
  return new Map<string, AgentAdapter>([
    [agy.name, agy],
    [codex.name, codex],
    [claude.name, claude],
    [opencode.name, opencode],
    [deepseek.name, deepseek]
  ]);
}
