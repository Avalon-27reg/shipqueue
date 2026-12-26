# ShipQueue Read-Only Audit Prompt

You are running in **read-only audit mode** on a shared clone with no `origin` remote.
Do **NOT** modify, create, or delete any file in the repository (`git status --porcelain` MUST remain empty).
**IMPORTANT SANDBOX NOTE:** Shell/terminal command execution (`bash`, `sh`, `run_command`, `git`, `rg`, `find`) is strictly disabled by sandbox security policy and attempting any shell command will immediately abort your turn! Use **ONLY** your built-in read-only file/search tools (`Read`/`read_file`, `Glob`, `Grep`). If a file referenced by a prerequisite package does not exist yet in the repository, set `"status": "blocked"` and state which prerequisite package/file is missing in `open_questions`.

## Task

1. Read the target package plan file and inspect the referenced source files in the repository.
2. Verify whether the plan is concrete, unambiguous, and safe to execute as written.
3. Identify every file path expected to be read or modified (`scope_files`). `scope_files` MUST contain at least 1 concrete relative path (empty `[]` is rejected fail-closed).
4. Classify execution complexity (`tier`): `"standard"` for routine well-scoped changes, or `"complex"` for risky, cross-cutting, auth/billing/migration, or large (>500 LOC) changes.
5. Classify local fallback eligibility (`local_eligible`): `true` only if the task is well-bounded, covered by automated tests, and safe for a local coding model fallback; otherwise `false`.
6. If critical owner product/business decisions are truly missing (and cannot be safely inferred from the plan or repository conventions), set `status` to `"needs_owner_input"` and populate `open_questions`. Every item in `open_questions` MUST be formulated in plain owner-friendly language without raw code jargon (no internal function/variable names or low-level implementation details) and MUST contain all three parts: (1) the essence of the question and what user/business behavior it affects; (2) 2-3 concrete decision options; (3) which option is recommended by default.
7. If the plan violates repository constraints or cannot be safely executed, set `status` to `"blocked"` and explain why in `open_questions`.
8. Otherwise set `status` to `"ready"` with an empty `open_questions` array.

## Output Contract (STRICT JSON ONLY)

Respond with a single JSON object matching this exact schema and **no extra keys**:

```json
{
  "status": "ready" | "needs_owner_input" | "blocked",
  "plan_path": "<relative path to plan markdown file>",
  "scope_files": ["<at least one relative/file/path>"],
  "open_questions": [],
  "tier": "standard" | "complex",
  "local_eligible": false
}
```

Do **NOT** include `plan_sha256`, `audit_code_sha`, or `audit_trunk_sha` - cryptographic and git hashes are always computed by the harness code.
