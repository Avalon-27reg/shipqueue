import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { buildClaudeArgs } from "../claude.js";
import { adaptCodexReadOnlyPrompt, buildCodexArgs, createCodexAdapter } from "../codex.js";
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

  it("adapts read-only audit/review/premerge prompts for Codex (-s read-only) while leaving implement prompts unchanged", async () => {
    const thisDir = path.dirname(fileURLToPath(import.meta.url));
    const auditMdPath = path.resolve(thisDir, "../../../../../packages/contracts/prompts/audit.md");
    const rawAuditMd = await fs.readFile(auditMdPath, "utf8");

    const adaptedAudit = adaptCodexReadOnlyPrompt(rawAuditMd);
    expect(adaptedAudit).not.toContain("attempting any shell command will immediately abort your turn");
    expect(adaptedAudit).not.toContain("Use **ONLY** your built-in read-only file/search tools");
    expect(adaptedAudit).toContain("Codex");
    expect(adaptedAudit).toContain("read-only file inspection commands");
    // Must preserve the prerequisite blocked rule right after the sandbox sentence
    expect(adaptedAudit).toContain('If a file referenced by a prerequisite package does not exist yet in the repository, set `"status": "blocked"`');

    const rawReview =
      'Independently review phase "Phase 1".\n\nIMPORTANT SANDBOX NOTE: Shell/terminal command execution is strictly disabled in this read-only review sandbox and attempting a shell command will abort your turn. Use ONLY built-in read-only file/search tools (Read/Glob/Grep).\n\nDiff:\n...';
    const adaptedReview = adaptCodexReadOnlyPrompt(rawReview);
    expect(adaptedReview).not.toContain("attempting a shell command will abort your turn");
    expect(adaptedReview).not.toContain("Use ONLY built-in read-only file/search tools");
    expect(adaptedReview).toContain("Codex -s read-only");

    const rawPremerge =
      'Perform strict 4-point premerge check.\nIMPORTANT SANDBOX NOTE: Your PREMERGE reviewer process runs inside an isolated read-only sandbox where shell command execution is disabled by security policy. Do NOT try to run shell commands and NEVER mark `regression.status` as "unchecked" merely because shell execution is forbidden in your read-only sandbox.';
    const adaptedPremerge = adaptCodexReadOnlyPrompt(rawPremerge);
    expect(adaptedPremerge).not.toContain("Do NOT try to run shell commands");
    expect(adaptedPremerge).toContain("Codex -s read-only");
    expect(adaptedPremerge).toContain('NEVER mark `regression.status` as "unchecked"');

    // Subprocess check: audit/readOnly rewrites prompt, implement leaves prompt untouched
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "sq-codex-ro-prompt-"));
    try {
      const seenLog = path.join(tmpDir, "seen.json");
      const fakeCodex = path.join(tmpDir, "fake-codex.mjs");
      await fs.writeFile(
        fakeCodex,
        [
          "#!/usr/bin/env node",
          'import fs from "node:fs";',
          "const argv = process.argv.slice(2);",
          "const prev = fs.existsSync(" + JSON.stringify(seenLog) + ") ? JSON.parse(fs.readFileSync(" + JSON.stringify(seenLog) + ', "utf8")) : [];',
          "prev.push(argv);",
          "fs.writeFileSync(" + JSON.stringify(seenLog) + ", JSON.stringify(prev), 'utf8');",
          'console.log(JSON.stringify({ type: "item.completed", item: { id: "1", type: "agent_message", text: "{\\"status\\":\\"ready\\"}" } }));'
        ].join("\n"),
        { mode: 0o755 }
      );

      const adapter = createCodexAdapter(fakeCodex);
      await adapter.run({
        role: "audit",
        model: "gpt-6.1-sol",
        cwd: tmpDir,
        prompt: rawAuditMd,
        readOnly: true
      });
      await adapter.run({
        role: "implement",
        model: "gpt-6.1-sol",
        cwd: tmpDir,
        prompt: rawReview,
        readOnly: false
      });

      const recorded = JSON.parse(await fs.readFile(seenLog, "utf8")) as string[][];
      expect(recorded).toHaveLength(2);
      const auditArgv = recorded[0]!;
      expect(auditArgv).toContain("read-only");
      expect(auditArgv[auditArgv.length - 1]).not.toContain(
        "attempting any shell command will immediately abort your turn"
      );
      expect(auditArgv[auditArgv.length - 1]).toContain("read-only file inspection commands");

      const implArgv = recorded[1]!;
      expect(implArgv).toContain("workspace-write");
      expect(implArgv[implArgv.length - 1]).toBe(rawReview);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });
});
