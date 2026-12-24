import { describe, expect, it } from "vitest";
import { buildClaudeArgs } from "../claude.js";
import { buildCodexArgs } from "../codex.js";
import {
  extractJsonObject,
  parseAgyJsonOutput,
  parseClaudeJsonOutput,
  parseCodexNdjson,
  parseOpenCodeNdjson
} from "../json-extract.js";
import { buildOpenCodeDeepSeekArgs } from "../opencode-deepseek.js";

describe("json-extract and adapter CLI arg builders", () => {
  it("extracts direct JSON object, handles escaped quotes and braces inside strings", () => {
    const obj = extractJsonObject('{"msg":"contains } and { and \\"quotes\\"","ok":true}');
    expect(obj).toEqual({ msg: 'contains } and { and "quotes"', ok: true });
  });

  it("skips non-JSON curly braces and prose with unbalanced quotes before final JSON", () => {
    const raw = [
      'Unmatched prose "quote and {not json} and { broken',
      'Final payload: {"status":"ready","count":2} trailing notes.'
    ].join("\n");
    expect(extractJsonObject(raw)).toEqual({ status: "ready", count: 2 });
  });

  it("throws on empty or non-JSON input", () => {
    expect(() => extractJsonObject("   ")).toThrow(/Empty/i);
    expect(() => extractJsonObject("plain text without json")).toThrow(/Could not extract JSON/i);
  });

  it("falls back to raw text in NDJSON parsers when output is plain text", () => {
    expect(parseOpenCodeNdjson('{"verdict":"APPROVED"}').text).toBe('{"verdict":"APPROVED"}');
    expect(parseCodexNdjson("plain output").text).toBe("plain output");
    expect(parseClaudeJsonOutput("plain output").text).toBe("plain output");
  });

  it("builds Claude args with --permission-mode plan for readOnly and --output-format json", () => {
    const readOnlyArgs = buildClaudeArgs({
      model: "claude-opus-5-5-high",
      prompt: "audit plan",
      readOnly: true
    });
    expect(readOnlyArgs).toContain("-p");
    expect(readOnlyArgs).toContain("--output-format");
    expect(readOnlyArgs).toContain("json");
    expect(readOnlyArgs).toContain("--permission-mode");
    expect(readOnlyArgs[readOnlyArgs.indexOf("--permission-mode") + 1]).toBe("plan");
    expect(readOnlyArgs[readOnlyArgs.length - 2]).toBe("--");
    expect(readOnlyArgs[readOnlyArgs.length - 1]).toBe("audit plan");

    const writeArgs = buildClaudeArgs({
      model: "claude-opus-5-5-high",
      prompt: "implement phase",
      readOnly: false
    });
    expect(writeArgs).not.toContain("--permission-mode");
  });

  it("builds Codex args with --json and OpenCode args with optional --format json", () => {
    const codexArgs = buildCodexArgs({
      model: "gpt-6.1-sol",
      cwd: "/tmp/wt",
      sandboxMode: "read-only",
      prompt: "review"
    });
    expect(codexArgs).toContain("--json");
    expect(codexArgs[codexArgs.length - 2]).toBe("--");

    const opencodeJsonArgs = buildOpenCodeDeepSeekArgs({
      model: "deepseek/deepseek-v4-pro",
      prompt: "audit",
      format: "json"
    });
    expect(opencodeJsonArgs).toEqual([
      "run",
      "--pure",
      "-m",
      "deepseek/deepseek-v4-pro",
      "--format",
      "json",
      "--",
      "audit"
    ]);
  });

  it("extracts NDJSON type=error payload from opencode stream (e.g. HTTP 402 Insufficient Balance)", () => {
    const ndjson = [
      JSON.stringify({ type: "step_start" }),
      JSON.stringify({
        type: "error",
        error: {
          name: "APIError",
          data: {
            message: "Insufficient Balance (request_id: req_123)",
            statusCode: 402,
            responseBody: '{"error":{"code":"insufficient_balance_error"}}'
          }
        }
      })
    ].join("\n");

    const parsed = parseOpenCodeNdjson(ndjson);
    expect(parsed.errorMessage).toContain("402");
    expect(parsed.errorMessage).toContain("Insufficient Balance");
  });

  it("extracts errorMessage from agy JSON when status=ERROR or denied_actions produced empty response", () => {
    const denied = parseAgyJsonOutput(
      JSON.stringify({
        status: "SUCCESS",
        response: "",
        denied_actions: [{ action: "command", display_name: "Bash" }]
      })
    );
    expect(denied.text).toBe("");
    expect(denied.errorMessage).toContain("denied_actions");
    expect(denied.errorMessage).toContain("command");

    const errored = parseAgyJsonOutput(
      JSON.stringify({
        status: "ERROR",
        response: "",
        error: "rate_limit_exceeded"
      })
    );
    expect(errored.errorMessage).toContain("rate_limit_exceeded");
  });

  it("extracts errorMessage from codex NDJSON error and turn.failed events even when earlier agent_message exists", () => {
    const ndjson = [
      JSON.stringify({ type: "thread.started", thread_id: "thr_1" }),
      JSON.stringify({ type: "turn.started" }),
      JSON.stringify({
        type: "item.completed",
        item: { id: "item_1", type: "agent_message", text: "Checking diff..." }
      }),
      JSON.stringify({
        type: "error",
        message: "You’ve hit your usage limit. Try again at 8:28 AM."
      }),
      JSON.stringify({
        type: "turn.failed",
        error: { message: "You’ve hit your usage limit. Try again at 8:28 AM." }
      })
    ].join("\n");

    const parsed = parseCodexNdjson(ndjson);
    expect(parsed.errorMessage).toContain("usage limit");
  });
});
