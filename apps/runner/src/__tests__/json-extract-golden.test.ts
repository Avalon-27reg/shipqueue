import { auditReportSchema, premergeVerdictSchema } from "@shipqueue/contracts";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  extractJsonObject,
  isAuditReportCandidate,
  isPremergeVerdictCandidate,
  isReviewVerdictCandidate,
  parseClaudeJsonOutput,
  parseCodexNdjson,
  parseOpenCodeNdjson
} from "../adapters/json-extract.js";

const reviewVerdictSchema = z
  .object({
    verdict: z.enum(["APPROVED", "CHANGES_REQUESTED"]),
    summary: z.string().trim().min(1),
    findings: z.array(z.string()).optional()
  })
  .strict();

describe("Golden corpus: json-extract verdict extraction and NDJSON parsers", () => {
  it("1. extracts final fail premerge verdict even when {\"regression\":\"pass\"} is quoted above it", () => {
    const raw = [
      'In the previous run the prompt mentioned {"regression":"pass"} as an example format.',
      "Here is a quoted snippet from docs:",
      "```json",
      '{"regression":"pass","side_effects":"pass"}',
      "```",
      "After inspecting the actual diff and tests, here is my real verdict:",
      "```json",
      JSON.stringify(
        {
          regression: { status: "fail", evidence: "Unit test auth.test.ts failed on token refresh" },
          side_effects: { status: "pass", evidence: "No public contract modified" },
          think_ahead: { status: "pass", evidence: "Empty and concurrent paths reviewed" },
          compatibility: { status: "pass", evidence: "Backward compatible" },
          floor_guard: { status: "pass", exit_code: 0, notes: [] }
        },
        null,
        2
      ),
      "```"
    ].join("\n");

    const extracted = extractJsonObject(raw);
    const parsed = premergeVerdictSchema.parse(extracted);
    expect(parsed.regression.status).toBe("fail");
    expect(parsed.regression.evidence).toContain("auth.test.ts");
  });

  it("2. extracts final unfenced fail premerge verdict when an earlier fenced block quoted pass", () => {
    const raw = [
      "Earlier output example:",
      "```json",
      JSON.stringify({
        regression: { status: "pass", evidence: "old example" },
        side_effects: { status: "pass", evidence: "old example" },
        think_ahead: { status: "pass", evidence: "old example" },
        compatibility: { status: "pass", evidence: "old example" },
        floor_guard: { status: "pass", exit_code: 0 }
      }),
      "```",
      "Real assessment after checking code:",
      JSON.stringify({
        regression: { status: "fail", evidence: "Real regression found in billing" },
        side_effects: { status: "pass", evidence: "Checked callers" },
        think_ahead: { status: "pass", evidence: "Checked edge cases" },
        compatibility: { status: "pass", evidence: "No schema break" },
        floor_guard: { status: "pass", exit_code: 0 }
      })
    ].join("\n");

    const parsed = premergeVerdictSchema.parse(extractJsonObject(raw));
    expect(parsed.regression.status).toBe("fail");
    expect(parsed.regression.evidence).toContain("Real regression");
  });

  it("3. extracts final CHANGES_REQUESTED review verdict despite quoted APPROVED and code braces above", () => {
    const raw = [
      "I checked function render() { const obj = { foo: 'bar' }; return obj; }.",
      'Note: do not return {"verdict":"APPROVED","summary":"example"} when bugs remain.',
      "Final review output:",
      '{"verdict":"CHANGES_REQUESTED","summary":"Missing null check in parser","findings":["line 42: guard null input"]}'
    ].join("\n");

    const parsed = reviewVerdictSchema.parse(extractJsonObject(raw));
    expect(parsed.verdict).toBe("CHANGES_REQUESTED");
    expect(parsed.summary).toBe("Missing null check in parser");
    expect(parsed.findings).toEqual(["line 42: guard null input"]);
  });

  it("4. parses opencode --format json NDJSON stream and extracts final verdict + token usage", () => {
    const ndjson = [
      JSON.stringify({ type: "step_start", timestamp: 1700000000000 }),
      JSON.stringify({
        type: "text",
        part: {
          type: "text",
          text: 'Comparing against {"regression":"pass"} example...\n'
        }
      }),
      JSON.stringify({
        type: "text",
        part: {
          type: "text",
          text: JSON.stringify({
            verdict: "APPROVED",
            summary: "All edge cases verified",
            findings: []
          })
        }
      }),
      JSON.stringify({
        type: "step_finish",
        part: {
          reason: "stop",
          tokens: { input: 1200, output: 340 }
        }
      })
    ].join("\n");

    const parsedStream = parseOpenCodeNdjson(ndjson);
    expect(parsedStream.inputTokens).toBe(1200);
    expect(parsedStream.outputTokens).toBe(340);

    const verdict = reviewVerdictSchema.parse(extractJsonObject(parsedStream.text));
    expect(verdict.verdict).toBe("APPROVED");
    expect(verdict.summary).toBe("All edge cases verified");
  });

  it("5. parses codex exec --json NDJSON stream and extracts final agent_message + usage", () => {
    const ndjson = [
      JSON.stringify({ type: "thread.started", thread_id: "thr_123" }),
      JSON.stringify({ type: "turn.started" }),
      JSON.stringify({
        type: "item.completed",
        item: {
          id: "item_1",
          type: "agent_message",
          text: "Inspecting diff with {foo} braces..."
        }
      }),
      JSON.stringify({
        type: "item.completed",
        item: {
          id: "item_2",
          type: "agent_message",
          text: JSON.stringify({
            verdict: "CHANGES_REQUESTED",
            summary: "Fix race condition in lock",
            findings: ["lock order"]
          })
        }
      }),
      JSON.stringify({
        type: "turn.completed",
        usage: { input_tokens: 900, cached_input_tokens: 100, output_tokens: 210 }
      })
    ].join("\n");

    const parsedStream = parseCodexNdjson(ndjson);
    expect(parsedStream.inputTokens).toBe(900);
    expect(parsedStream.outputTokens).toBe(210);

    const verdict = reviewVerdictSchema.parse(extractJsonObject(parsedStream.text));
    expect(verdict.verdict).toBe("CHANGES_REQUESTED");
    expect(verdict.summary).toBe("Fix race condition in lock");
  });

  it("6. parses claude -p --output-format json wrapper and preserves nested JSON verdict", () => {
    const wrapped = JSON.stringify({
      type: "result",
      subtype: "success",
      result: 'Checked code.\n```json\n{"verdict":"APPROVED","summary":"clean diff"}\n```',
      usage: { input_tokens: 500, output_tokens: 80 }
    });

    const parsedClaude = parseClaudeJsonOutput(wrapped);
    expect(parsedClaude.inputTokens).toBe(500);
    expect(parsedClaude.outputTokens).toBe(80);
    const verdict = reviewVerdictSchema.parse(extractJsonObject(parsedClaude.text));
    expect(verdict.verdict).toBe("APPROVED");
  });

  it("7. ignores trailing non-verdict JSON snippets ({} and {\"status\":\"ok\"}) after valid fenced verdicts using structural predicates", () => {
    const premergeWithTail = [
      "```json",
      JSON.stringify({
        regression: { status: "pass", evidence: "all 42 tests green" },
        side_effects: { status: "pass", evidence: "no API break" },
        think_ahead: { status: "pass", evidence: "checked empty and concurrent cases" },
        compatibility: { status: "pass", evidence: "additive only" },
        floor_guard: { status: "pass", exit_code: 0, notes: [] }
      }),
      "```",
      'Note: health endpoint returned {"status":"ok"} and empty config is {}.'
    ].join("\n");

    const premergeExtracted = extractJsonObject(premergeWithTail, isPremergeVerdictCandidate);
    const parsedPremerge = premergeVerdictSchema.parse(premergeExtracted);
    expect(parsedPremerge.regression.status).toBe("pass");

    const reviewWithTail = [
      "```json",
      '{"verdict":"APPROVED","summary":"diff looks clean","findings":[]}',
      "```",
      'Side note: probe returned {"status":"ok"} and default options {}.'
    ].join("\n");

    const reviewExtracted = extractJsonObject(reviewWithTail, isReviewVerdictCandidate);
    const parsedReview = reviewVerdictSchema.parse(reviewExtracted);
    expect(parsedReview.verdict).toBe("APPROVED");

    const auditWithTail = [
      "```json",
      '{"status":"ready","plan_path":"plans/p.md","scope_files":["src/a.ts"],"open_questions":[]}',
      "```",
      'P.S. /api/health returns {"status":"ok"} and empty object {}.'
    ].join("\n");

    const auditExtracted = extractJsonObject(auditWithTail, isAuditReportCandidate);
    const parsedAudit = auditReportSchema.parse(auditExtracted);
    expect(parsedAudit.status).toBe("ready");
    expect(parsedAudit.plan_path).toBe("plans/p.md");
  });

  it("8. returns final INVALID verdict with matching structural keys instead of falling back to an earlier quoted pass verdict", () => {
    const premergeQuotedPassThenInvalid = [
      "Example pass format:",
      "```json",
      JSON.stringify({
        regression: { status: "pass", evidence: "example evidence" },
        side_effects: { status: "pass", evidence: "example evidence" },
        think_ahead: { status: "pass", evidence: "example evidence" },
        compatibility: { status: "pass", evidence: "example evidence" },
        floor_guard: { status: "pass", exit_code: 0 }
      }),
      "```",
      "Actual verdict (missing evidence -> invalid):",
      "```json",
      JSON.stringify({
        regression: { status: "pass", evidence: "" },
        side_effects: { status: "pass", evidence: "checked" },
        think_ahead: { status: "pass", evidence: "checked" },
        compatibility: { status: "pass", evidence: "checked" },
        floor_guard: { status: "pass", exit_code: 0 }
      }),
      "```",
      'Trailing log: {"status":"ok"} {}'
    ].join("\n");

    const extractedPremerge = extractJsonObject(
      premergeQuotedPassThenInvalid,
      isPremergeVerdictCandidate
    );
    expect(extractedPremerge).toHaveProperty("regression.evidence", "");
    expect(premergeVerdictSchema.safeParse(extractedPremerge).success).toBe(false);

    const reviewQuotedApprovedThenInvalid = [
      'Earlier example: {"verdict":"APPROVED","summary":"example"}',
      'Actual broken output: {"verdict":"INVALID_ENUM","summary":"broken"}',
      'Trailing note: {} {"status":"ok"}'
    ].join("\n");

    const extractedReview = extractJsonObject(
      reviewQuotedApprovedThenInvalid,
      isReviewVerdictCandidate
    );
    expect(extractedReview).toHaveProperty("verdict", "INVALID_ENUM");
    expect(reviewVerdictSchema.safeParse(extractedReview).success).toBe(false);

    const auditQuotedReadyThenForged = [
      'Example: {"status":"ready","plan_path":"plans/p.md","scope_files":["a.ts"],"open_questions":[]}',
      'Actual output with forbidden hash: {"status":"ready","plan_path":"plans/p.md","scope_files":["a.ts"],"open_questions":[],"plan_sha256":"deadbeef"}',
      'Trailing: {"status":"ok"} {}'
    ].join("\n");

    const extractedAudit = extractJsonObject(
      auditQuotedReadyThenForged,
      isAuditReportCandidate
    );
    expect(extractedAudit).toHaveProperty("plan_sha256", "deadbeef");
    expect(auditReportSchema.safeParse(extractedAudit).success).toBe(false);
  });

  it("10. parseOpenCodeNdjson counts cache.read in inputTokens and reasoning in outputTokens across multi-turn agent loops", () => {
    const ndjson = [
      JSON.stringify({
        type: "step_finish",
        part: {
          reason: "tool-calls",
          tokens: {
            input: 2500,
            output: 400,
            reasoning: 12000,
            cache: { read: 180000, write: 0 }
          }
        }
      }),
      JSON.stringify({
        type: "text",
        part: {
          type: "text",
          text: '{"verdict":"APPROVED","summary":"Checked all callers","findings":[]}'
        }
      }),
      JSON.stringify({
        type: "step_finish",
        part: {
          reason: "stop",
          tokens: {
            input: 1500,
            output: 600,
            reasoning: 8000,
            cache: { read: 195000, write: 0 }
          }
        }
      })
    ].join("\n");

    const parsed = parseOpenCodeNdjson(ndjson);
    expect(parsed.inputTokens).toBe(2500 + 180000 + 1500 + 195000);
    expect(parsed.outputTokens).toBe(400 + 12000 + 600 + 8000);
  });

  it("11. rejects truncated outer JSON containing incidental {} or {\"status\":\"ok\"} in markdown when structural predicate is supplied", () => {
    const truncatedLargeAudit =
      '{"status":"ready","plan_path":"plans/modular/m03b.md","scope_files":["apps/web/lib/company-info.ts"],"open_questions":[],"updated_plan_md":"# Пакет M03b\\nПри пустых настройках `readContractCityPrefixes({})` сохраняет пустой объект `{}` и `/api/health` отдаёт `{\\"status\\":\\"ok\\"}`...';

    expect(() => extractJsonObject(truncatedLargeAudit, isAuditReportCandidate)).toThrow(
      /Could not extract matching JSON object/i
    );
    expect(() => extractJsonObject("{}", isAuditReportCandidate)).toThrow(
      /Could not extract matching JSON object/i
    );

    // A complete single JSON object with >=2 audit keys that omitted "status" is still returned so Zod names "status"
    const missingStatus =
      '{"plan_path":"plans/modular/m03b.md","scope_files":["apps/web/lib/company-info.ts"],"open_questions":[]}';
    expect(extractJsonObject(missingStatus, isAuditReportCandidate)).toEqual({
      plan_path: "plans/modular/m03b.md",
      scope_files: ["apps/web/lib/company-info.ts"],
      open_questions: []
    });
  });

  it("12. auditReportSchema and premergeVerdictSchema normalize null/empty optional fields and support surgical plan_edits while rejecting forged hashes", () => {
    const parsedAudit = auditReportSchema.parse({
      status: "ready",
      plan_path: "plans/modular/m03b.md",
      scope_files: ["src/a.ts"],
      open_questions: [],
      relevance: null,
      size: null,
      findings: [
        {
          phase: "Фаза 1",
          title: "Исправлен номер миграции",
          problem: "0188 занят",
          proposal: "Использовать 0189",
          verification_step: null,
          replacement_hint: ""
        }
      ],
      plan_edits: [
        {
          target: "0188_contractor_firms.sql",
          replacement: "0189_contractor_firms.sql"
        }
      ],
      updated_plan_md: null,
      audit_summary: ""
    });

    expect(parsedAudit.updated_plan_md).toBeUndefined();
    expect(parsedAudit.audit_summary).toBeUndefined();
    expect(parsedAudit.findings?.[0]?.verification_step).toBeUndefined();
    expect(parsedAudit.plan_edits).toEqual([
      {
        target: "0188_contractor_firms.sql",
        replacement: "0189_contractor_firms.sql"
      }
    ]);

    expect(
      auditReportSchema.safeParse({
        status: "ready",
        plan_path: "plans/p.md",
        scope_files: ["src/a.ts"],
        open_questions: [],
        plan_sha256: "deadbeef"
      }).success
    ).toBe(false);

    const parsedPremerge = premergeVerdictSchema.parse({
      regression: { status: "pass", evidence: "all tests green" },
      side_effects: { status: "pass", evidence: "none" },
      think_ahead: { status: "pass", evidence: "checked" },
      compatibility: { status: "pass", evidence: "additive" },
      floor_guard: { status: "pass", exit_code: 0, notes: null },
      human_summary: null,
      check_path: null,
      check_steps: null
    });
    expect(parsedPremerge.human_summary).toBeUndefined();
    expect(parsedPremerge.check_steps).toBeUndefined();
  });
});
