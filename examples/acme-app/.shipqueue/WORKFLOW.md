# Acme App - ShipQueue Workflow Context

> This file provides declarative project context for AI agents.
> It MUST NOT contain executable shell commands, secrets, or deployment scripts.
> All executable verification and deployment commands live in the owner's trusted
> runner configuration outside this repository.

## Repository Conventions

- Keep domain schemas, API contracts, and UI components strictly typed.
- Write failing tests before implementing new behavior or fixing bugs.
- Do not modify infrastructure, container build files, or CI workflows unless explicitly approved by the project owner.

## Database Migration Policy

- Prefer additive expand migrations (`CREATE TABLE IF NOT EXISTS`, nullable `ADD COLUMN`, concurrent indexes, enum value additions).
- Flag destructive or contract migrations (`DROP`, `RENAME`, `SET NOT NULL`, column type changes, data backfills) so the owner can run an explicit manual runbook.

## Acceptance Criteria

- Every phase ends with passing typecheck, lint, tests, and an independent cross-family review.
- Every release requires a verified staging build and four evidence-backed pre-merge checks: regression, side effects, think ahead, and compatibility.
