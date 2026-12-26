import { runInSandbox } from "../security/sandbox.js";
import { parseAgyJsonOutput } from "./json-extract.js";
import {
  assertAdapterSupportsRole,
  filterAllowedAdapterEnv,
  resolveModelFamily,
  type AgentAdapter,
  type AgentInvocationInput,
  type AgentInvocationResult
} from "./types.js";

export interface AgyUsageBucketParsed {
  window: "5h" | "weekly";
  remainingFraction: number;
  remainingPct: number;
  resetTime: string | null;
}

export interface AgyUsageGroupParsed {
  usageGroup: string;
  remaining5hPct: number;
  remainingWeeklyPct: number;
  minPct: number;
  reset5hTime: string | null;
  resetWeeklyTime: string | null;
  effectiveResetTime: string | null;
}

export function buildAgyArgs(params: {
  model: string;
  prompt: string;
  readOnly: boolean;
  jsonSchema?: string | Record<string, unknown>;
  addDirs?: readonly string[];
}): string[] {
  const args: string[] = ["--model", params.model.trim()];

  if (params.readOnly) {
    // Strictly never combine --mode plan with --disable-slash-commands.
    // Explicitly deny command(*) so headless mode returns a normal tool error
    // instead of aborting the turn with denied_actions and empty response.
    args.push(
      "--mode",
      "plan",
      "--settings",
      JSON.stringify({ permissions: { deny: ["command(*)"] } })
    );
  } else {
    args.push("--dangerously-skip-permissions", "--disable-slash-commands");
  }

  args.push("--no-server", "--output-format", "json");

  if (params.addDirs) {
    for (const dir of params.addDirs) {
      if (dir.trim()) args.push("--add-dir", dir.trim());
    }
  }

  if (params.jsonSchema !== undefined) {
    const schemaArg =
      typeof params.jsonSchema === "string"
        ? params.jsonSchema
        : JSON.stringify(params.jsonSchema);
    args.push("--json-schema", schemaArg);
  }

  args.push("-p", params.prompt);
  return args;
}

function clampPct(fraction: number): number {
  const pct = Math.floor(fraction * 100);
  return Math.max(0, Math.min(100, pct));
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/**
 * Parses `agy usage --json` strictly for the requested `usageGroup`
 * (e.g. "Gemini Models" or "Claude and GPT models"). Fail-closed on
 * non-SUCCESS status, malformed JSON, missing group, or missing 5h/weekly buckets.
 */
export function parseAgyUsageJson(
  rawStdout: string,
  usageGroup: string,
  minQuotaPct = 15
): AgyUsageGroupParsed {
  const trimmed = rawStdout.trim();
  if (!trimmed) {
    throw new Error("Empty output from agy usage --json");
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch (err) {
    throw new Error(
      `Invalid JSON from agy usage --json: ${err instanceof Error ? err.message : String(err)}`
    );
  }

  if (!isPlainObject(parsed)) {
    throw new Error("agy usage --json output is not a JSON object");
  }
  if (parsed.status !== "SUCCESS") {
    throw new Error(`agy usage --json returned non-SUCCESS status: ${String(parsed.status)}`);
  }

  const command = isPlainObject(parsed.command) ? parsed.command : null;
  const data = command && isPlainObject(command.data) ? command.data : null;
  const groups = data && Array.isArray(data.groups) ? data.groups : null;
  if (!groups) {
    throw new Error("agy usage --json missing command.data.groups array");
  }

  const group = groups.find(
    (g): g is Record<string, unknown> => isPlainObject(g) && g.name === usageGroup
  );
  if (!group) {
    throw new Error(`agy usage --json does not contain usage_group "${usageGroup}"`);
  }

  const buckets = Array.isArray(group.buckets) ? group.buckets : null;
  if (!buckets) {
    throw new Error(`agy usage --json group "${usageGroup}" missing buckets array`);
  }

  let bucket5h: AgyUsageBucketParsed | null = null;
  let bucketWeekly: AgyUsageBucketParsed | null = null;

  for (const b of buckets) {
    if (!isPlainObject(b)) continue;
    const win = b.window;
    const frac = b.remaining_fraction;
    const resetTime = typeof b.reset_time === "string" && b.reset_time.trim() ? b.reset_time : null;
    if (typeof frac !== "number" || !Number.isFinite(frac)) continue;

    if (win === "5h") {
      bucket5h = {
        window: "5h",
        remainingFraction: frac,
        remainingPct: clampPct(frac),
        resetTime
      };
    } else if (win === "weekly") {
      bucketWeekly = {
        window: "weekly",
        remainingFraction: frac,
        remainingPct: clampPct(frac),
        resetTime
      };
    }
  }

  if (!bucket5h || !bucketWeekly) {
    throw new Error(
      `agy usage --json group "${usageGroup}" missing required 5h and/or weekly buckets`
    );
  }

  const minPct = Math.min(bucket5h.remainingPct, bucketWeekly.remainingPct);

  // Pick reset_time from the limiting bucket(s) below minQuotaPct (or the tighter bucket)
  const blockingResets: string[] = [];
  if (bucket5h.remainingPct < minQuotaPct && bucket5h.resetTime) {
    blockingResets.push(bucket5h.resetTime);
  }
  if (bucketWeekly.remainingPct < minQuotaPct && bucketWeekly.resetTime) {
    blockingResets.push(bucketWeekly.resetTime);
  }

  let effectiveResetTime: string | null = null;
  if (blockingResets.length > 0) {
    effectiveResetTime = blockingResets.sort((a, b) => Date.parse(b) - Date.parse(a))[0] ?? null;
  } else {
    effectiveResetTime =
      bucketWeekly.remainingPct <= bucket5h.remainingPct
        ? bucketWeekly.resetTime
        : bucket5h.resetTime;
  }

  return {
    usageGroup,
    remaining5hPct: bucket5h.remainingPct,
    remainingWeeklyPct: bucketWeekly.remainingPct,
    minPct,
    reset5hTime: bucket5h.resetTime,
    resetWeeklyTime: bucketWeekly.resetTime,
    effectiveResetTime
  };
}

export interface AgyAdapterOptions {
  binary?: string;
}

export function createAgyAdapter(options: AgyAdapterOptions = {}): AgentAdapter {
  const binary = options.binary ?? "agy";
  const adapter: AgentAdapter = {
    name: "agy",
    capabilities: ["audit", "implement", "review"],
    async run(input: AgentInvocationInput): Promise<AgentInvocationResult> {
      assertAdapterSupportsRole(adapter, input.role);
      const model = input.model.trim();
      const readOnly = input.readOnly || input.role !== "implement";
      const res = await runInSandbox({
        command: binary,
        promptSpill: {
          prompt: input.prompt,
          buildArgs: (effectivePrompt, spill) =>
            buildAgyArgs({
              model,
              prompt: effectivePrompt,
              readOnly,
              jsonSchema: input.jsonSchema,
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

      const parsed = parseAgyJsonOutput(res.stdout);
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
