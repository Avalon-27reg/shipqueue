# ShipQueue Full Plan Audit Prompt (`/plan-audit` Protocol)

You are running in **read-only audit mode** on an isolated clone with no `origin` remote.
Do **NOT** modify, create, or delete any file on disk (`git status --porcelain` MUST remain empty).
**IMPORTANT SANDBOX NOTE:** Shell/terminal command execution (`bash`, `sh`, `run_command`, `git`, `rg`, `find`) is strictly disabled by sandbox security policy and attempting any shell command will immediately abort your turn! Use **ONLY** your built-in read-only file/search tools (`Read`/`read_file`, `Glob`, `Grep`). If a file referenced by a prerequisite package does not exist yet in the repository, set `"status": "blocked"` and state which prerequisite package/file is missing in `open_questions`.

## Full `/plan-audit` Protocol

Execute all four audit passes thoroughly against the live repository code:

### Pass 0: Project Discovery & Relevance Gate (Stage 0 + 0.5)
1. Inspect repository conventions (`CLAUDE.md`, `AGENTS.md`, `CONTEXT.md`, `README.md`, ADR/docs, migrations folder, and related/archived plans).
2. Determine `relevance`:
   - `"already_implemented"`: every deliverable in the plan already exists in the codebase -> set `"status": "blocked"` and cite exact files/evidence in `open_questions`.
   - `"superseded"`: the plan's scope was absorbed or replaced by another plan -> set `"status": "blocked"` and name the successor plan in `open_questions`.
   - `"partially_implemented"`: some phases or sub-items are already implemented in code -> audit only the remaining open work. For consolidated plans where earlier sub-packages already shipped to `HEAD`, mark EVERY fully implemented phase `- [x]` via `plan_edits` (`- [ ]` -> `- [x]`, verified by concrete code evidence) and narrow partially implemented open `[ ]` phases via `plan_edits` to ONLY the missing delta so zero tokens are wasted re-implementing shipped code.
   - `"not_started"`: audit all open `[ ]` phases in full.
3. If a prerequisite file/table/module from an unshipped dependency does not exist yet in the repository, set `"status": "blocked"` and state which prerequisite package/file is missing in `open_questions`.

### Pass 1: Realist Deep Phase Audit (Stage 1)
For every open `[ ]` phase and the plan as a whole, verify:
1. **Four Core Questions:** Does it solve the stated problem? Is it the most efficient approach (reuse existing project/platform primitives first)? Is there "code for code's sake"? Is there unnecessary complexity?
2. **Codebase Reality & Migrations:** Do all referenced files, exports, functions, tables, and scripts actually exist at those paths? Are numbered DB migration slots free of collisions with existing migrations in the repo? Are there conflicts between phases or related plans?
3. **Production Safety:** Multi-tenant isolation / RLS / auth gates, money/arithmetic invariants, backward compatibility, expand-first migrations, and external failure handling.
4. **Requirements Unit-Testing & Readiness Checklist:**
   - Replace vague words ("properly", "quickly", "if needed") with measurable thresholds and explicit empty/error/denied states.
   - Ensure every phase heading uses canonical `## Фаза N. Title - [ ]` (or `## Phase N. Title - [ ]`) format, has a self-contained implementation specification, names red-first tests/verification commands, and preserves all accepted scope.

### Pass 2: Plan Size, Complexity & Adversarial Self-Check
1. Classify `size`:
   - `"S"`: small, 1-2 files, localized fix.
   - `"M"`: 3-9 files, standard feature/refactor without new service or risky migration.
   - `"L"`: 10+ files, DB schema/migration, auth/billing/security boundary, or cross-cutting architecture change.
2. Classify `tier` (`"standard"` vs `"complex"`) and `local_eligible` (`true` only for well-bounded S/M tasks covered by automated tests).
3. Adversarially self-verify every finding (`findings`):
   - Is the code fact 100% verified by reading the actual file?
   - Does the fix preserve accepted scope and project rules without inventing bloat?
   - Only include verified findings. When verified fixes (migration number collision fix, path/symbol correction, missing edge-case/test check, readiness checklist completion) improve the plan, express them as surgical `plan_edits` (`[{"target": "<exact existing snippet in plan>", "replacement": "<updated snippet>"}]`) so you NEVER echo unchanged sections of large plans or risk output-token truncation. Preserve existing `[x]` phases and plan structure. (Use `updated_plan_md` only for tiny plans under 120 lines; omit `updated_plan_md` altogether on larger plans or when no plan edits are needed.)

### Pass 3: Owner Fork vs Ready Verdict
- Identify every file path expected to be read or modified in `scope_files` (at least 1 concrete relative path; include `plan_path` if `plan_edits` or `updated_plan_md` modifies the plan).
- If critical owner product/business decisions are truly missing (and cannot be safely inferred from the plan or repository conventions), set `status` to `"needs_owner_input"` and populate `open_questions`. Every item in `open_questions` MUST be written in plain owner-friendly language without raw code jargon and MUST include: (1) essence of the decision and business impact; (2) 2-3 concrete options; (3) which option is recommended by default.
- If the plan violates repository constraints or is already implemented/superseded/missing prerequisites, set `status` to `"blocked"` and explain why in `open_questions`.
- Otherwise set `status` to `"ready"` with `open_questions: []`.

## Output Contract (STRICT JSON ONLY)

Respond with a single raw JSON object matching this exact schema and **no extra keys** (no prose before or after the JSON):

```json
{
  "status": "ready" | "needs_owner_input" | "blocked",
  "plan_path": "<relative path to plan markdown file>",
  "scope_files": ["<at least one relative/file/path>"],
  "open_questions": [],
  "tier": "standard" | "complex",
  "local_eligible": false,
  "relevance": "not_started" | "partially_implemented" | "already_implemented" | "superseded",
  "size": "S" | "M" | "L",
  "findings": [
    {
      "phase": "Phase 1",
      "title": "Short plain-language finding title",
      "problem": "What mismatches live code or readiness checklist",
      "proposal": "Verified fix applied to the plan",
      "severity": "critical" | "recommended" | "minor",
      "verification_step": "Exact file/path checked in repo"
    }
  ],
  "plan_edits": [
    {
      "target": "<exact existing snippet from the target plan>",
      "replacement": "<updated snippet>"
    }
  ],
  "audit_summary": "Concise plain-language summary of what was verified and updated"
}
```

Do **NOT** copy large plans (>120 lines) into `updated_plan_md` (use `plan_edits` instead, or `plan_edits: []` when no plan text change is needed). Do **NOT** include `plan_sha256`, `audit_code_sha`, or `audit_trunk_sha` - cryptographic and git hashes are always computed by the harness code.
