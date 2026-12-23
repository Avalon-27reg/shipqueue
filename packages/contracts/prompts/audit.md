# ShipQueue Read-Only Audit Prompt

You are running in **read-only audit mode** on a shared clone with no `origin` remote.
Do **NOT** modify, create, or delete any file in the repository (`git status --porcelain` MUST remain empty).

## Task

1. Read the target package plan file and inspect the referenced source files in the repository.
2. Verify whether the plan is concrete, unambiguous, and safe to execute as written.
3. Identify every file path expected to be read or modified (`scope_files`).
4. If critical owner decisions are missing, set `status` to `"needs_owner_input"` and list concise, concrete `open_questions`.
5. If the plan violates repository constraints or cannot be safely executed, set `status` to `"blocked"` and explain why in `open_questions`.
6. Otherwise set `status` to `"ready"` with an empty `open_questions` array.

## Output Contract (STRICT JSON ONLY)

Respond with a single JSON object matching this exact schema and **no extra keys**:

```json
{
  "status": "ready" | "needs_owner_input" | "blocked",
  "plan_path": "<relative path to plan markdown file>",
  "scope_files": ["<relative/file/path>"],
  "open_questions": []
}
```

Do **NOT** include `plan_sha256`, `audit_code_sha`, or `audit_trunk_sha` - cryptographic and git hashes are always computed by the harness code.
