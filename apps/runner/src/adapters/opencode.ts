import { runInSandbox } from "../security/sandbox.js";
import { parseOpenCodeNdjson } from "./json-extract.js";
import {
  AdapterCapabilityError,
  assertAdapterSupportsRole,
  filterAllowedAdapterEnv,
  resolveModelFamily,
  type AgentAdapter,
  type AgentCapability,
  type AgentInvocationInput,
  type AgentInvocationResult
} from "./types.js";

export function buildOpenCodeArgs(params: {
  model: string;
  prompt: string;
  readOnly: boolean;
  format?: "default" | "json";
  files?: readonly string[];
}): string[] {
  const args = ["run", "--pure", "-m", params.model];
  if (!params.readOnly) {
    args.push("--auto");
  }
  if (params.format === "json") {
    args.push("--format", "json");
  }
  if (params.files) {
    for (const file of params.files) {
      if (file.trim()) args.push("-f", file.trim());
    }
  }
  args.push("--", params.prompt);
  return args;
}

export interface OpenCodeAdapterOptions {
  name?: string;
  binary?: string;
  readOnlyConfigPath?: string;
  policy?: "read-only" | "read-write";
}

export function createOpenCodeAdapter(options: OpenCodeAdapterOptions = {}): AgentAdapter {
  const name = options.name ?? "opencode";
  const binary = options.binary ?? "opencode";
  const policy = options.policy ?? "read-write";
  const capabilities: readonly AgentCapability[] =
    policy === "read-only" ? ["audit", "review"] : ["audit", "implement", "review"];

  const adapter: AgentAdapter = {
    name,
    capabilities,
    async run(input: AgentInvocationInput): Promise<AgentInvocationResult> {
      assertAdapterSupportsRole(adapter, input.role);
      if (policy === "read-only" && (!input.readOnly || input.role === "implement")) {
        throw new AdapterCapabilityError(
          `Adapter "${name}" is strictly read-only (audit/review only)`
        );
      }

      const model = input.model.trim();
      const effectiveReadOnly = policy === "read-only" || input.readOnly || input.role !== "implement";
      const allowedEnv = filterAllowedAdapterEnv(input.extraEnv, { includeHostSecrets: true }) ?? {};
      const roConfig = input.readOnlyConfigPath ?? options.readOnlyConfigPath;
      if (effectiveReadOnly && roConfig) {
        allowedEnv.OPENCODE_CONFIG = roConfig;
      }

      const res = await runInSandbox({
        command: binary,
        promptSpill: {
          prompt: input.prompt,
          buildArgs: (effectivePrompt, spill) =>
            buildOpenCodeArgs({
              model,
              prompt: effectivePrompt,
              readOnly: effectiveReadOnly,
              format: "json",
              files: spill ? [spill.filePath] : undefined
            })
        },
        cwd: input.cwd,
        timeoutMs: input.timeoutMs,
        signal: input.signal,
        agentHomeBaseDir: input.agentHomeBaseDir,
        sandboxUser: input.sandboxUser,
        extraEnv: Object.keys(allowedEnv).length > 0 ? allowedEnv : undefined,
        onSpawn: input.onSpawn
      });

      const parsed = parseOpenCodeNdjson(res.stdout);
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
