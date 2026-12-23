# ShipQueue

Open-source (MIT), self-hosted autonomous development harness and delivery queue.

## Architecture

ShipQueue separates the web control plane (Contour A) from the local execution runner (Contour B):

- `apps/web`: Next.js 15 + React 19 web portal and state API (never stores local `repo_path`, shell commands, or runner secrets).
- `apps/runner`: Local Node/TypeScript daemon executing isolated worktree builds, verification gates, staging deploys, and owner-approved releases.
- `packages/db`: PostgreSQL 16 + Drizzle ORM schema, SQL migrations, and transactional lock/event operations.
- `packages/contracts`: Shared state machine, DAG validator, strict Zod schemas (`audit`, `premerge`, `import-packages`), fail-closed SQL DDL allowlist, and allowlist public DTO serializers.

## Quick Start

```bash
pnpm install
docker compose up -d
pnpm db:migrate
curl -fsS http://127.0.0.1:3200/api/health
```

## Verification Commands

```bash
pnpm typecheck
pnpm lint
pnpm build
SHIPQUEUE_TEST_DATABASE_URL="postgres://shipqueue_test:shipqueue_test_pw@127.0.0.1:55434/shipqueue_test" pnpm test
node scripts/floor-guard.mjs
pnpm check:oss-hygiene
```

> DB integration tests fail closed unless `SHIPQUEUE_TEST_DATABASE_URL` points to an isolated PostgreSQL instance (never port `5434` or `DATABASE_URL`). You can also run `pnpm test:isolated`.

## Security & Isolation

See `docs/security.md` for token privilege boundaries, environment allowlists, git hook isolation, and how to enable OS-level `sandbox_user` isolation.

## Configuration

Trusted runner configuration lives strictly outside this repository (for example `~/.config/shipqueue/config.yaml` with `0600` permissions). See `shipqueue.config.example.yaml` and `examples/acme-app/.shipqueue/WORKFLOW.md`.

## Schema Roadmap

See `docs/schema-roadmap.md` for how Wave 1 (`0001_initial_wave1.sql`) evolves across future waves without dead columns.

## License

MIT. See `LICENSE`.
