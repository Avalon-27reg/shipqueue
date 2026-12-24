# Contributing to ShipQueue

Thank you for contributing to ShipQueue. This repository is maintained under the MIT License with strict engineering, security, and open-source hygiene gates.

## Development Workflow (TDD)

Non-trivial changes and bug fixes follow a red-green-refactor cycle:

1. **Red**: Write a failing test that reproduces the bug or specifies the new contract/behavior.
2. **Green**: Implement the minimal, strictly typed change that makes the test pass.
3. **Refactor**: Clean up duplication and verify all repository checks stay green.

### Architectural Invariants

- **Contour A vs Contour B separation**: `apps/web` and `packages/db` (Contour A) must never store local `repo_path`, shell commands, or runner secrets. All API responses must pass through allowlist DTO serializers in `packages/contracts/src/dto.ts`.
- **Non-blocking runner execution**: Never introduce `spawnSync` or `execFileSync` in `apps/runner` execution paths; use async `spawn` via `runInSandbox`, `runTrustedCommand`, or `runGit` so heartbeats, leases, and `AbortSignal` cancellations remain responsive.
- **Fail-closed defaults**: Security checks, DDL allowlists, script SHA-256 verification, and Self-Improve path checks must fail closed on missing or malformed inputs.

## Prerequisites & Local Setup

- Node.js `>= 22.0.0`
- `pnpm@10.33.2` (Corepack recommended)
- Docker (for isolated PostgreSQL 16 integration tests)

```bash
pnpm install
pnpm build
```

## Isolated Database Tests

Integration tests in `packages/db` and `apps/web` refuse to run against default development port `5434` or `DATABASE_URL` (fail-closed protection against wiping local data).

Start an isolated test PostgreSQL container on a separate port (for example `55434`):

```bash
docker run -d --name shipqueue-test-pg \
  -e POSTGRES_USER=shipqueue_test \
  -e POSTGRES_PASSWORD=shipqueue_test_pw \
  -e POSTGRES_DB=shipqueue_test \
  -p 127.0.0.1:55434:5432 \
  postgres:16-alpine

SHIPQUEUE_TEST_DATABASE_URL="postgres://shipqueue_test:shipqueue_test_pw@127.0.0.1:55434/shipqueue_test" \
  pnpm test
```

You can also use the shortcut `pnpm test:isolated`, which defaults `SHIPQUEUE_TEST_DATABASE_URL` to `postgres://shipqueue_test:shipqueue_test_pw@127.0.0.1:55434/shipqueue_test`.

## Mandatory Verification Gates

Run the full verification suite before opening or updating a pull request:

```bash
pnpm typecheck
pnpm lint
pnpm build
SHIPQUEUE_TEST_DATABASE_URL="postgres://shipqueue_test:shipqueue_test_pw@127.0.0.1:55434/shipqueue_test" pnpm test
node scripts/floor-guard.mjs
pnpm check:oss-hygiene --full-history
```

### Floor Guard (`scripts/floor-guard.mjs`)

`floor-guard.mjs` inspects your git diff and fails closed (exit code `2`) if quality constraints were weakened:

- Checker suppressions (`@ts-ignore`, `@ts-nocheck`, `eslint-disable`, etc.; `@ts-expect-error` is permitted only inside test files).
- Skipped or deleted tests (`.skip(`, `.only(`, `xit(`, deleted test files) or net reductions in assertions within modified test files.
- Empty `catch {}` blocks or `NotImplemented` stubs.
- Weakened TypeScript / ESLint configurations (`strict: false`, rules turned `"off"`).
- Forced-green commands (`|| true`, `--passWithNoTests`, `--no-verify`, `continue-on-error: true`).

### Open-Source Hygiene (`scripts/oss-hygiene-check.mjs`)

`pnpm check:oss-hygiene --full-history` scans the working tree, every blob across git history, and all commit messages for:

- Absolute user home paths (Linux or macOS) — always use `$HOME/...` or `~/...` in examples and docs.
- Private RFC1918 IPv4 addresses (`10.x.x.x`, `172.16-31.x.x`, `192.168.x.x`) — use `127.0.0.1` or RFC 5737 documentation examples.
- Credentials, API keys, Telegram/GitHub/AWS tokens, and PEM private keys.
- Optional custom regexes supplied via `OSS_FORBIDDEN_PATTERNS`.

### Dependency License Allowlist

`oss-hygiene-check.mjs` also audits `pnpm licenses list --prod --json` against the permissive license allowlist:

`MIT`, `Apache-2.0`, `BSD-2-Clause`, `BSD-3-Clause`, `ISC`, `0BSD`, `CC0-1.0`, `CC-BY-4.0`, `BlueOak-1.0.0`, `Python-2.0`, `Unlicense`, `WTFPL`.

Copyleft (`GPL`, `LGPL`, `AGPL`, `SSPL`, `BUSL`) and `UNKNOWN` production licenses fail the check. If you incorporate or adapt third-party open-source code, document its license and copyright notice in [THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md).

## Commit & Pull Request Guidelines

- Use [Conventional Commits](https://www.conventionalcommits.org/) (`feat(runner): ...`, `fix(web): ...`, `docs: ...`, `test(contracts): ...`).
- Keep PRs focused on a single logical change with clear reproduction or verification notes.
- Never commit `.env` files, real `config.yaml` files, local paths, or private infrastructure details.
- Include the output or confirmation of `typecheck`, `lint`, `build`, isolated `test`, `floor-guard.mjs`, and `check:oss-hygiene --full-history` in your PR description.
