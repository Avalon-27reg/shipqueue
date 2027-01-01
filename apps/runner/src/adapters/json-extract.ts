export interface ParsedAgentStreamOutput {
  text: string;
  inputTokens?: number;
  outputTokens?: number;
  errorMessage?: string;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

interface BalancedObjectCandidate {
  value: Record<string, unknown>;
  start: number;
  end: number;
}

function tryParseBalancedObjectAt(text: string, startIdx: number): BalancedObjectCandidate | null {
  if (text[startIdx] !== "{") return null;

  let depth = 0;
  let inString = false;
  let escaped = false;

  for (let i = startIdx; i < text.length; i += 1) {
    const ch = text[i]!;
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }

    if (ch === '"') {
      inString = true;
      continue;
    }

    if (ch === "{") {
      depth += 1;
    } else if (ch === "}") {
      depth -= 1;
      if (depth === 0) {
        const slice = text.slice(startIdx, i + 1);
        try {
          const parsed = JSON.parse(slice) as unknown;
          if (isPlainObject(parsed)) {
            return { value: parsed, start: startIdx, end: i };
          }
        } catch {
          // Not valid JSON starting at startIdx; caller continues scanning
        }
        return null;
      }
      if (depth < 0) return null;
    }
  }

  return null;
}

function collectTopLevelJsonObjects(text: string): BalancedObjectCandidate[] {
  const candidates: BalancedObjectCandidate[] = [];
  let i = 0;
  while (i < text.length) {
    if (text[i] === "{") {
      const candidate = tryParseBalancedObjectAt(text, i);
      if (candidate !== null) {
        candidates.push(candidate);
        i = candidate.end + 1;
        continue;
      }
    }
    i += 1;
  }
  return candidates;
}

function collectFencedJsonObjects(text: string): BalancedObjectCandidate[] {
  const results: BalancedObjectCandidate[] = [];
  const fenceRe = /```(?:json)?\s*([\s\S]*?)```/gi;
  let match: RegExpExecArray | null;
  while ((match = fenceRe.exec(text)) !== null) {
    const body = (match[1] ?? "").trim();
    if (!body) continue;
    const matchEnd = match.index + match[0].length - 1;
    try {
      const parsed = JSON.parse(body) as unknown;
      if (isPlainObject(parsed)) {
        results.push({ value: parsed, start: match.index, end: matchEnd });
        continue;
      }
    } catch {
      // Fall through to balanced scan inside fenced body
    }
    const inner = collectTopLevelJsonObjects(body);
    if (inner.length > 0) {
      const lastInner = inner[inner.length - 1]!;
      results.push({ value: lastInner.value, start: match.index, end: matchEnd });
    }
  }
  return results;
}

export function isAuditReportCandidate(candidate: Record<string, unknown>): boolean {
  const auditKeys = ["plan_path", "scope_files", "open_questions"] as const;
  const presentAuditKeys = auditKeys.filter((k) => k in candidate).length;
  return (
    (typeof candidate.status === "string" && presentAuditKeys >= 1) ||
    presentAuditKeys >= 2
  );
}

export function isCouncilReviewVerdictCandidate(candidate: Record<string, unknown>): boolean {
  return (
    (candidate.verdict === "AGREED" || candidate.verdict === "OBJECTIONS") &&
    typeof candidate.summary === "string"
  );
}

export function isReviewVerdictCandidate(candidate: Record<string, unknown>): boolean {
  return typeof candidate.verdict === "string";
}

export function isPremergeVerdictCandidate(candidate: Record<string, unknown>): boolean {
  return (
    "regression" in candidate &&
    "side_effects" in candidate &&
    "think_ahead" in candidate &&
    "compatibility" in candidate
  );
}

/**
 * Extracts the final valid JSON object from LLM text output.
 * Scans both fenced code blocks and top-level balanced JSON objects, preferring the
 * candidate closest to the end of the response so earlier quoted snippets (e.g.
 * `{"regression":"pass"}` examples in prose or earlier code fences) never override
 * the real trailing verdict.
 * When `predicate` is supplied, incidental inner objects like `{}` or `{"status":"ok"}`
 * inside prose or truncated markdown are never returned as false matches.
 */
export function extractJsonObject(
  raw: string,
  predicate?: (candidate: Record<string, unknown>) => boolean
): unknown {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error("Empty model response; expected JSON object");
  }

  try {
    const direct = JSON.parse(trimmed) as unknown;
    if (isPlainObject(direct)) {
      if (!predicate || predicate(direct)) {
        return direct;
      }
      throw new Error(
        "Could not extract matching JSON object from model output (top-level JSON did not match expected structure)"
      );
    }
  } catch (directErr) {
    if (
      directErr instanceof Error &&
      directErr.message.startsWith("Could not extract matching JSON object")
    ) {
      throw directErr;
    }
    // Continue to fenced + balanced scanning
  }

  const allCandidates: BalancedObjectCandidate[] = [
    ...collectTopLevelJsonObjects(trimmed),
    ...collectFencedJsonObjects(trimmed)
  ].sort((a, b) => b.end - a.end || b.start - a.start);

  if (predicate) {
    for (const candidate of allCandidates) {
      if (predicate(candidate.value)) {
        return candidate.value;
      }
    }
    throw new Error(
      "Could not extract matching JSON object from model output (response may be truncated or missing required JSON structure)"
    );
  }

  if (allCandidates.length > 0) {
    return allCandidates[0]!.value;
  }

  throw new Error("Could not extract JSON object from model output");
}

function toFiniteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function extractTextFromContentArray(content: unknown): string {
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const item of content) {
    if (typeof item === "string") {
      parts.push(item);
    } else if (isPlainObject(item) && typeof item.text === "string") {
      parts.push(item.text);
    }
  }
  return parts.join("");
}

/**
 * Parses `opencode run --format json` NDJSON event stream into plain assistant text + token usage.
 * Falls back cleanly to raw stdout when the output is not an opencode NDJSON stream.
 */
export function parseOpenCodeNdjson(rawStdout: string): ParsedAgentStreamOutput {
  const trimmed = rawStdout.trim();
  if (!trimmed) return { text: "" };

  const textParts: string[] = [];
  const errorParts: string[] = [];
  let inputTokens = 0;
  let outputTokens = 0;
  let hasInputTokens = false;
  let hasOutputTokens = false;
  let recognizedEvents = 0;

  for (const rawLine of trimmed.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || !line.startsWith("{")) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue;
    }
    if (!isPlainObject(parsed)) continue;

    const type = typeof parsed.type === "string" ? parsed.type : "";
    const part = isPlainObject(parsed.part) ? parsed.part : null;

    if (type === "text") {
      if (part && typeof part.text === "string") {
        textParts.push(part.text);
        recognizedEvents += 1;
      } else if (typeof parsed.text === "string") {
        textParts.push(parsed.text);
        recognizedEvents += 1;
      }
    } else if (type === "message" || type === "assistant") {
      if (typeof parsed.text === "string") {
        textParts.push(parsed.text);
        recognizedEvents += 1;
      } else if (typeof parsed.content === "string") {
        textParts.push(parsed.content);
        recognizedEvents += 1;
      } else {
        const fromArr = extractTextFromContentArray(parsed.content);
        if (fromArr) {
          textParts.push(fromArr);
          recognizedEvents += 1;
        }
      }
    } else if (type === "result" && typeof parsed.result === "string") {
      textParts.push(parsed.result);
      recognizedEvents += 1;
    } else if (type === "error") {
      recognizedEvents += 1;
      const errField = parsed.error;
      if (typeof errField === "string" && errField.trim()) {
        errorParts.push(errField.trim());
      } else if (isPlainObject(errField)) {
        const chunks: string[] = [];
        if (typeof errField.name === "string" && errField.name.trim()) {
          chunks.push(errField.name.trim());
        }
        const data = isPlainObject(errField.data) ? errField.data : null;
        if (data) {
          if (typeof data.statusCode === "number" && Number.isFinite(data.statusCode)) {
            chunks.push(`HTTP ${data.statusCode}`);
          }
          if (typeof data.message === "string" && data.message.trim()) {
            chunks.push(data.message.trim());
          }
          if (typeof data.responseBody === "string" && data.responseBody.trim()) {
            chunks.push(data.responseBody.trim());
          }
        } else if (typeof errField.message === "string" && errField.message.trim()) {
          chunks.push(errField.message.trim());
        }
        errorParts.push(chunks.length > 0 ? chunks.join(": ") : JSON.stringify(errField));
      } else if (typeof parsed.message === "string" && parsed.message.trim()) {
        errorParts.push(parsed.message.trim());
      } else {
        errorParts.push("opencode NDJSON error event");
      }
    } else if (type === "step_start" || type === "step_finish" || type === "usage") {
      recognizedEvents += 1;
    }

    const tokenSources = [
      part && isPlainObject(part.tokens) ? part.tokens : null,
      isPlainObject(parsed.tokens) ? parsed.tokens : null,
      isPlainObject(parsed.usage) ? parsed.usage : null
    ];
    for (const src of tokenSources) {
      if (!src) continue;
      const cacheObj = isPlainObject(src.cache) ? src.cache : null;
      const cacheRead =
        (cacheObj ? toFiniteNumber(cacheObj.read) : undefined) ??
        toFiniteNumber(src.cache_read_input_tokens);
      const reasoning =
        toFiniteNumber(src.reasoning) ?? toFiniteNumber(src.reasoning_tokens);
      const inp = toFiniteNumber(src.input) ?? toFiniteNumber(src.input_tokens);
      const out = toFiniteNumber(src.output) ?? toFiniteNumber(src.output_tokens);
      if (inp !== undefined || cacheRead !== undefined) {
        inputTokens += (inp ?? 0) + (cacheRead ?? 0);
        hasInputTokens = true;
      }
      if (out !== undefined || reasoning !== undefined) {
        outputTokens += (out ?? 0) + (reasoning ?? 0);
        hasOutputTokens = true;
      }
    }
  }

  const errorMessage = errorParts.length > 0 ? errorParts.join("\n") : undefined;

  if (recognizedEvents === 0 || textParts.length === 0) {
    return {
      text: errorMessage ? "" : rawStdout,
      inputTokens: hasInputTokens ? inputTokens : undefined,
      outputTokens: hasOutputTokens ? outputTokens : undefined,
      errorMessage
    };
  }

  return {
    text: textParts.join(""),
    inputTokens: hasInputTokens ? inputTokens : undefined,
    outputTokens: hasOutputTokens ? outputTokens : undefined,
    errorMessage
  };
}

/**
 * Parses `codex exec --json` NDJSON event stream into assistant text + token usage.
 * Falls back cleanly to raw stdout when the output is not a codex NDJSON stream.
 */
export function parseCodexNdjson(rawStdout: string): ParsedAgentStreamOutput {
  const trimmed = rawStdout.trim();
  if (!trimmed) return { text: "" };

  const messages: string[] = [];
  const deltas: string[] = [];
  const errorParts: string[] = [];
  let inputTokens = 0;
  let outputTokens = 0;
  let hasInputTokens = false;
  let hasOutputTokens = false;
  let recognizedEvents = 0;

  for (const rawLine of trimmed.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || !line.startsWith("{")) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue;
    }
    if (!isPlainObject(parsed)) continue;

    const type = typeof parsed.type === "string" ? parsed.type : "";

    if (
      type === "thread.started" ||
      type === "turn.started" ||
      type === "turn.completed" ||
      type === "item.started" ||
      type === "item.completed" ||
      type === "item.updated"
    ) {
      recognizedEvents += 1;
    }

    if (type === "item.completed" && isPlainObject(parsed.item)) {
      const item = parsed.item;
      const itemType = typeof item.type === "string" ? item.type : "";
      if (itemType === "agent_message" || itemType === "message" || itemType === "assistant_message") {
        if (typeof item.text === "string" && item.text.length > 0) {
          messages.push(item.text);
        } else {
          const fromContent = extractTextFromContentArray(item.content);
          if (fromContent.length > 0) {
            messages.push(fromContent);
          }
        }
      }
    } else if (type === "response.output_text.delta" && typeof parsed.delta === "string") {
      deltas.push(parsed.delta);
      recognizedEvents += 1;
    } else if (type === "message" && typeof parsed.text === "string") {
      messages.push(parsed.text);
      recognizedEvents += 1;
    } else if (type === "error") {
      recognizedEvents += 1;
      if (typeof parsed.message === "string" && parsed.message.trim()) {
        errorParts.push(parsed.message.trim());
      } else if (isPlainObject(parsed.error) && typeof parsed.error.message === "string" && parsed.error.message.trim()) {
        errorParts.push(parsed.error.message.trim());
      } else {
        errorParts.push("codex NDJSON error event");
      }
    } else if (type === "turn.failed") {
      recognizedEvents += 1;
      if (isPlainObject(parsed.error) && typeof parsed.error.message === "string" && parsed.error.message.trim()) {
        errorParts.push(parsed.error.message.trim());
      } else if (typeof parsed.message === "string" && parsed.message.trim()) {
        errorParts.push(parsed.message.trim());
      } else {
        errorParts.push("codex turn.failed");
      }
    }

    if (isPlainObject(parsed.usage)) {
      const inp = toFiniteNumber(parsed.usage.input_tokens);
      const out = toFiniteNumber(parsed.usage.output_tokens);
      if (inp !== undefined) {
        inputTokens += inp;
        hasInputTokens = true;
      }
      if (out !== undefined) {
        outputTokens += out;
        hasOutputTokens = true;
      }
    }
  }

  const combined =
    messages.length > 0 ? messages.join("\n") : deltas.length > 0 ? deltas.join("") : "";
  const errorMessage = errorParts.length > 0 ? Array.from(new Set(errorParts)).join("\n") : undefined;

  if (recognizedEvents === 0 || !combined) {
    return {
      text: errorMessage ? "" : rawStdout,
      inputTokens: hasInputTokens ? inputTokens : undefined,
      outputTokens: hasOutputTokens ? outputTokens : undefined,
      errorMessage
    };
  }

  return {
    text: combined,
    inputTokens: hasInputTokens ? inputTokens : undefined,
    outputTokens: hasOutputTokens ? outputTokens : undefined,
    errorMessage
  };
}

/**
 * Parses `claude -p --output-format json` (or stream-json NDJSON) output into text + token usage.
 * Falls back cleanly to raw stdout when output is plain text.
 */
export function parseClaudeJsonOutput(rawStdout: string): ParsedAgentStreamOutput {
  const trimmed = rawStdout.trim();
  if (!trimmed) return { text: "" };

  const extractFromObj = (parsed: unknown): ParsedAgentStreamOutput | null => {
    if (!isPlainObject(parsed)) return null;
    const hasResultString = typeof parsed.result === "string";
    const isErrorFlag = parsed.is_error === true;
    const isErrorSubtype =
      typeof parsed.subtype === "string" &&
      (parsed.subtype === "error" || parsed.subtype.startsWith("error_"));
    const hasErrorField =
      (typeof parsed.error === "string" && parsed.error.trim().length > 0) ||
      isPlainObject(parsed.error);

    if (!hasResultString && !isErrorFlag && !isErrorSubtype && !hasErrorField) {
      return null;
    }

    const usage = isPlainObject(parsed.usage) ? parsed.usage : null;
    const text = hasResultString ? (parsed.result as string) : "";
    let errorMessage: string | undefined;

    if (isErrorFlag || isErrorSubtype || hasErrorField) {
      const errParts: string[] = [];
      if (typeof parsed.error === "string" && parsed.error.trim()) {
        errParts.push(parsed.error.trim());
      } else if (isPlainObject(parsed.error)) {
        const errObj = parsed.error;
        if (
          typeof errObj.type === "string" &&
          typeof errObj.message === "string" &&
          errObj.type.trim() &&
          errObj.message.trim()
        ) {
          errParts.push(`${errObj.type.trim()}: ${errObj.message.trim()}`);
        } else if (typeof errObj.message === "string" && errObj.message.trim()) {
          errParts.push(errObj.message.trim());
        } else if (typeof errObj.type === "string" && errObj.type.trim()) {
          errParts.push(errObj.type.trim());
        } else {
          errParts.push(JSON.stringify(errObj));
        }
      }
      if (Array.isArray(parsed.errors)) {
        for (const item of parsed.errors) {
          if (typeof item === "string" && item.trim()) {
            errParts.push(item.trim());
          } else if (isPlainObject(item) && typeof item.message === "string" && item.message.trim()) {
            errParts.push(item.message.trim());
          }
        }
      }
      if (errParts.length === 0 && hasResultString && text.trim()) {
        errParts.push(text.trim());
      }
      if (errParts.length === 0 && typeof parsed.message === "string" && parsed.message.trim()) {
        errParts.push(parsed.message.trim());
      }
      if (errParts.length === 0) {
        errParts.push(
          typeof parsed.subtype === "string" && parsed.subtype.trim()
            ? `claude error (${parsed.subtype.trim()})`
            : "claude returned error output"
        );
      }
      errorMessage = Array.from(new Set(errParts)).join("; ");
    }

    return {
      text,
      inputTokens: usage ? toFiniteNumber(usage.input_tokens) : undefined,
      outputTokens: usage ? toFiniteNumber(usage.output_tokens) : undefined,
      errorMessage
    };
  };

  try {
    const direct = extractFromObj(JSON.parse(trimmed));
    if (direct) return direct;
  } catch {
    // Try NDJSON stream-json lines if not a single JSON object
  }

  const lines = trimmed.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = (lines[i] ?? "").trim();
    if (!line || !line.startsWith("{")) continue;
    try {
      const candidate = extractFromObj(JSON.parse(line));
      if (candidate) return candidate;
    } catch {
      continue;
    }
  }

  return { text: rawStdout };
}

/**
 * Parses `agy --output-format json` output into text + token usage.
 * Falls back cleanly to raw stdout when output is plain text.
 */
export function parseAgyJsonOutput(rawStdout: string): ParsedAgentStreamOutput {
  const trimmed = rawStdout.trim();
  if (!trimmed) return { text: "" };

  const extractFromObj = (parsed: unknown): ParsedAgentStreamOutput | null => {
    if (!isPlainObject(parsed)) return null;
    const hasResponseString = typeof parsed.response === "string";
    const isErrorStatus =
      typeof parsed.status === "string" && parsed.status.toUpperCase() === "ERROR";
    if (!hasResponseString && !isErrorStatus) return null;

    const responseText = hasResponseString ? (parsed.response as string) : "";
    const usage = isPlainObject(parsed.usage) ? parsed.usage : null;
    const errorReasons: string[] = [];
    if (isErrorStatus) {
      let errDetail = "agy returned status=ERROR";
      if (typeof parsed.error === "string" && parsed.error.trim()) {
        errDetail = parsed.error.trim();
      } else if (isPlainObject(parsed.error)) {
        const errObj = parsed.error;
        if (typeof errObj.message === "string" && errObj.message.trim()) {
          errDetail = errObj.message.trim();
        } else if (typeof errObj.code === "string" && errObj.code.trim()) {
          errDetail = errObj.code.trim();
        } else {
          errDetail = JSON.stringify(errObj);
        }
      } else if (typeof parsed.message === "string" && parsed.message.trim()) {
        errDetail = parsed.message.trim();
      } else if (responseText.trim()) {
        errDetail = responseText.trim();
      }
      errorReasons.push(errDetail);
    }
    if (
      responseText.trim() === "" &&
      Array.isArray(parsed.denied_actions) &&
      parsed.denied_actions.length > 0
    ) {
      const actions = parsed.denied_actions
        .map((item) => {
          if (isPlainObject(item) && typeof item.action === "string") {
            return item.action;
          }
          return String(item);
        })
        .join(", ");
      errorReasons.push(`agy headless denied_actions: ${actions}`);
    }
    return {
      text: responseText,
      inputTokens: usage ? toFiniteNumber(usage.input_tokens) : undefined,
      outputTokens: usage ? toFiniteNumber(usage.output_tokens) : undefined,
      errorMessage: errorReasons.length > 0 ? errorReasons.join("; ") : undefined
    };
  };

  try {
    const direct = extractFromObj(JSON.parse(trimmed));
    if (direct) return direct;
  } catch {
    // Try trailing JSON object / NDJSON lines
  }

  const lines = trimmed.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = (lines[i] ?? "").trim();
    if (!line || !line.startsWith("{")) continue;
    try {
      const candidate = extractFromObj(JSON.parse(line));
      if (candidate) return candidate;
    } catch {
      continue;
    }
  }

  return { text: rawStdout };
}
