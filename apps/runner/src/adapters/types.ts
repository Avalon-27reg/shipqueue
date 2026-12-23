export type AgentCapability = "audit" | "implement" | "review";
export type AgentRole = AgentCapability;

/**
 * Strict allowlist of CLI-agent authentication/config directory variables that
 * may be forwarded via runner.adapter_env to a matching CLI adapter only.
 * Runner secrets and verify_cmds are strictly excluded.
 */
export const ADAPTER_ENV_ALLOWLIST = [
  "CODEX_HOME",
  "CLAUDE_CONFIG_DIR",
  "OPENCODE_CONFIG_DIR",
  "OPENCODE_CONFIG",
  "AGY_TOKEN_FILE",
  "XDG_CONFIG_HOME"
] as const;

export const HOST_SECRET_ENV_ALLOWLIST = [
  "LOCAL_LLM_API_KEY",
  "DEEPSEEK_API_KEY",
  "OPENAI_API_KEY",
  "ANTHROPIC_API_KEY",
  "GEMINI_API_KEY"
] as const;

const ALLOWED_ADAPTER_ENV_KEYS = new Set<string>(ADAPTER_ENV_ALLOWLIST);
const ALLOWED_HOST_SECRET_ENV_KEYS = new Set<string>(HOST_SECRET_ENV_ALLOWLIST);

export function filterAllowedAdapterEnv(
  env?: Record<string, string>,
  options?: { includeHostSecrets?: boolean }
): Record<string, string> | undefined {
  if (!env) return undefined;
  const filtered: Record<string, string> = {};
  let hasAny = false;
  for (const [key, value] of Object.entries(env)) {
    const allowed =
      ALLOWED_ADAPTER_ENV_KEYS.has(key) ||
      (Boolean(options?.includeHostSecrets) && ALLOWED_HOST_SECRET_ENV_KEYS.has(key));
    if (allowed && typeof value === "string" && value.length > 0) {
      filtered[key] = value;
      hasAny = true;
    }
  }
  return hasAny ? filtered : undefined;
}

export interface AgentInvocationInput {
  role: AgentRole;
  model: string;
  cwd: string;
  prompt: string;
  readOnly: boolean;
  jsonSchema?: string | Record<string, unknown>;
  familyOverride?: string;
  readOnlyConfigPath?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  agentHomeBaseDir?: string;
  sandboxUser?: string;
  extraEnv?: Record<string, string>;
  onSpawn?: (pgid: number) => void;
}

export interface AgentInvocationResult {
  stdout: string;
  stderr: string;
  exitCode: number | null;
  durationMs: number;
  inputTokens?: number;
  outputTokens?: number;
  model: string;
  family: string;
}

export interface AgentAdapter {
  readonly name: string;
  readonly capabilities: readonly AgentCapability[];
  run(input: AgentInvocationInput): Promise<AgentInvocationResult>;
}

export class AdapterCapabilityError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AdapterCapabilityError";
  }
}

/**
 * Resolves the underlying provider/model family strictly from the actual model ID,
 * NOT from the CLI wrapper/adapter name (prevents claude + agy(claude-opus) and
 * gpt-6.1-sol + agy(gpt-6.1-sol) collusion).
 */
export function resolveModelFamily(modelId: string): string {
  const normalized = modelId.trim().toLowerCase();
  if (!normalized) {
    throw new Error("Model ID must be a non-empty string");
  }

  // Unwrap wrapper forms like "agy(gpt-6.1-sol)" or "proxy(openrouter/o3)"
  const parenMatch = /\(([^()]+)\)/.exec(normalized);
  const candidate = parenMatch?.[1] ? parenMatch[1].trim() : normalized;
  const targets = [candidate, normalized];

  for (const target of targets) {
    if (/(?:^|[/(:_\s-])(?:claude|anthropic)(?:$|[/):._\s-])/i.test(target) || target.includes("claude")) {
      return "anthropic";
    }
    if (/(?:^|[/(:_\s-])(?:gpt-|codex|openai|o[1-9](?:[-.)/\s]|$))/i.test(target)) {
      return "openai";
    }
    if (target.includes("deepseek")) {
      return "deepseek";
    }
    if (/(?:^|[/(:_\s-])(?:gemini|google)(?:$|[/):._\s-])/i.test(target)) {
      return "google";
    }
    if (/(?:^|[/(:_\s-])(?:qwen|alibaba)(?:$|[/):._\s-])/i.test(target)) {
      return "alibaba";
    }
    if (/(?:^|[/(:_\s-])(?:llama|meta)(?:$|[/):._\s-])/i.test(target)) {
      return "meta";
    }
    if (target.includes("mistral") || target.includes("mixtral")) {
      return "mistral";
    }
  }

  const slashIdx = candidate.indexOf("/");
  if (slashIdx > 0) {
    return candidate.slice(0, slashIdx);
  }
  return `custom:${candidate}`;
}

export function assertAdapterSupportsRole(adapter: AgentAdapter, role: AgentRole): void {
  if (!adapter.capabilities.includes(role)) {
    throw new AdapterCapabilityError(
      `Adapter "${adapter.name}" does not support role "${role}" (allowed: ${adapter.capabilities.join(", ")})`
    );
  }
}
