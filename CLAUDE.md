# ShipQueue - Repository Map

ShipQueue is an open-source (MIT) autonomous development harness and delivery queue.

## Monorepo Layout

- `apps/web`: Next.js 15 + React 19 control plane and state API.
- `apps/runner`: Local Node/TypeScript execution runner daemon.
- `packages/db`: PostgreSQL 16 + Drizzle ORM schema, SQL migrations, and transactional operations.
- `packages/contracts`: Shared state machine, DAG validator, strict Zod schemas, fail-closed DDL allowlist, and public DTO serializers.
- `scripts/oss-hygiene-check.mjs`: Open-source hygiene and license allowlist scanner.
- `docs/schema-roadmap.md`: Incremental Wave 1-3 schema evolution notes.

## Security & Open-Source Invariants

- Never commit secrets, tokens, private IP addresses, or local home paths.
- Contour A (`apps/web` and PostgreSQL) must never store local `repo_path`, shell commands, or runner secrets.
- Always run `pnpm typecheck && pnpm lint && pnpm build && pnpm test && pnpm check:oss-hygiene` before merging changes.
