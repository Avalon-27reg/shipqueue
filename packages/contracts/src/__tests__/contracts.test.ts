import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  PACKAGE_RUN_STATUSES,
  auditReportSchema,
  canTransition,
  classifySqlMigration,
  importPackagesFileSchema,
  isPremergeGreen,
  isShippingLockState,
  isStagingLockReleasedOnTransition,
  isTerminalOrInactiveForPackage,
  isWorkingStateForRecovery,
  premergeVerdictSchema,
  toPublicPackageDto,
  toPublicProjectDto,
  toPublicRunDto,
  validatePackageDag
} from "../index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

describe("state-machine", () => {
  it("contains all 26 Wave 1 + Phase 1A/1B statuses and classifies lock/recovery states accurately", () => {
    expect(PACKAGE_RUN_STATUSES).toHaveLength(26);
    expect(PACKAGE_RUN_STATUSES).toContain("WAITING_QUOTA");
    expect(PACKAGE_RUN_STATUSES).toContain("WAITING_SCOPE");
    expect(isTerminalOrInactiveForPackage("SHIPPED")).toBe(true);
    expect(isTerminalOrInactiveForPackage("NEEDS_RESCOPE")).toBe(true);
    expect(isTerminalOrInactiveForPackage("EXECUTING")).toBe(false);
    expect(isTerminalOrInactiveForPackage("WAITING_QUOTA")).toBe(false);
    expect(isTerminalOrInactiveForPackage("WAITING_SCOPE")).toBe(false);

    expect(isShippingLockState("SHIPPING")).toBe(true);
    expect(isShippingLockState("AWAITING_OWNER_MIGRATION")).toBe(true);
    expect(isShippingLockState("DEPLOY_UNKNOWN")).toBe(true);
    expect(isShippingLockState("SHIP_LOCK_BUSY")).toBe(true);
    expect(isShippingLockState("STAGING")).toBe(false);

    expect(isWorkingStateForRecovery("AUDITING")).toBe(true);
    expect(isWorkingStateForRecovery("EXECUTING")).toBe(true);
    expect(isWorkingStateForRecovery("VERIFYING")).toBe(true);
    expect(isWorkingStateForRecovery("PREMERGE")).toBe(true);
    expect(isWorkingStateForRecovery("STAGING")).toBe(true);
    expect(isWorkingStateForRecovery("SHIPPING")).toBe(false);
    expect(isWorkingStateForRecovery("AWAITING_ACCEPTANCE")).toBe(false);
    expect(isWorkingStateForRecovery("WAITING_QUOTA")).toBe(false);
    expect(isWorkingStateForRecovery("WAITING_SCOPE")).toBe(false);

    expect(isStagingLockReleasedOnTransition("SHIPPED")).toBe(true);
    expect(isStagingLockReleasedOnTransition("CANCELLED")).toBe(true);
    expect(isStagingLockReleasedOnTransition("BLOCKED")).toBe(true);
    expect(isStagingLockReleasedOnTransition("FAILED")).toBe(true);
    expect(isStagingLockReleasedOnTransition("NEEDS_RESCOPE")).toBe(true);
    expect(isStagingLockReleasedOnTransition("REVISION_QUEUED")).toBe(false);

    expect(canTransition("AWAITING_ACCEPTANCE", "SHIPPING")).toBe(true);
    expect(canTransition("SHIPPED", "EXECUTING")).toBe(false);
    expect(canTransition("EXECUTING", "WAITING_QUOTA")).toBe(true);
    expect(canTransition("WAITING_QUOTA", "EXECUTING")).toBe(true);
    expect(canTransition("WAITING_QUOTA", "PAUSED")).toBe(true);
    expect(canTransition("WAITING_QUOTA", "CANCELLED")).toBe(true);
  });
});

describe("DAG validator", () => {
  it("rejects self-cycle A -> A with DAG_CYCLE", () => {
    const result = validatePackageDag([{ key: "A", depends_on: ["A"] }]);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe("DAG_CYCLE");
      expect(result.cycle).toEqual(["A", "A"]);
    }
  });

  it("rejects multi-node cycle A -> B -> C -> A with DAG_CYCLE", () => {
    const result = validatePackageDag([
      { key: "A", depends_on: ["B"] },
      { key: "B", depends_on: ["C"] },
      { key: "C", depends_on: ["A"] }
    ]);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe("DAG_CYCLE");
      expect(result.cycle.length).toBeGreaterThanOrEqual(4);
      expect(result.cycle[0]).toBe(result.cycle[result.cycle.length - 1]);
    }
  });

  it("accepts a valid DAG and returns dependencies before dependents", () => {
    const result = validatePackageDag([
      { key: "C", depends_on: ["B"] },
      { key: "B", depends_on: ["A"] },
      { key: "A", depends_on: [] }
    ]);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.order.indexOf("A")).toBeLessThan(result.order.indexOf("B"));
      expect(result.order.indexOf("B")).toBeLessThan(result.order.indexOf("C"));
    }
  });

  it("validates the neutral packages-sample.json fixture", () => {
    const fixturePath = path.resolve(__dirname, "../../fixtures/packages-sample.json");
    const raw = JSON.parse(fs.readFileSync(fixturePath, "utf8"));
    const parsed = importPackagesFileSchema.safeParse(raw);
    expect(parsed.success).toBe(true);
  });
});

describe("public DTO allowlist serializers", () => {
  it("strips private and extra fields from project, package, and run DTOs", () => {
    const now = new Date("2026-12-23T00:00:00Z");

    const projectDto = toPublicProjectDto({
      id: "11111111-1111-4111-8111-111111111111",
      slug: "acme-app",
      name: "Acme App",
      stage_url_template: "https://stage.acme.example.com",
      active_staging_run_id: null,
      last_event_seq: 42,
      created_at: now,
      repo_path: "/secret/local/repo",
      shell_cmd: "rm -rf /",
      token_hash: "deadbeef"
    } as Record<string, unknown>);

    expect(Object.keys(projectDto).sort()).toEqual([
      "active_staging_run_id",
      "created_at",
      "id",
      "last_event_seq",
      "name",
      "slug",
      "stage_url_template"
    ]);
    expect("repo_path" in projectDto).toBe(false);
    expect("shell_cmd" in projectDto).toBe(false);
    expect("token_hash" in projectDto).toBe(false);

    const packageDto = toPublicPackageDto({
      id: "22222222-2222-4222-8222-222222222222",
      project_id: "11111111-1111-4111-8111-111111111111",
      key: "PKG-01",
      title: "Add audit table",
      plan_path: "plans/pkg-01.md",
      audit_path: null,
      status: "QUEUED",
      priority_score: 100,
      destructive_gate: false,
      created_at: now,
      updated_at: now,
      private_env: "SECRET=1",
      internal_host_path: "/private/path"
    } as Record<string, unknown>);

    expect("private_env" in packageDto).toBe(false);
    expect("internal_host_path" in packageDto).toBe(false);
    expect(packageDto.key).toBe("PKG-01");

    const runDto = toPublicRunDto({
      id: "33333333-3333-4333-8333-333333333333",
      package_id: "22222222-2222-4222-8222-222222222222",
      project_id: "11111111-1111-4111-8111-111111111111",
      status: "EXECUTING",
      attempt_no: 1,
      revision_no: 0,
      runner_id: null,
      lease_expires_at: null,
      active_pgid: 99999,
      base_trunk_sha: "a".repeat(40),
      head_commit_sha: "b".repeat(40),
      stage_verified_sha: null,
      plan_sha256: "c".repeat(64),
      stage_url: null,
      rollback_target_sha: null,
      min_compatible_rollback_sha: null,
      has_contract_migration: false,
      premerge_verdict_json: null,
      created_at: now,
      updated_at: now,
      runner_secret: "top-secret"
    } as Record<string, unknown>);

    expect("active_pgid" in runDto).toBe(false);
    expect("runner_secret" in runDto).toBe(false);
    expect(runDto.status).toBe("EXECUTING");
  });
});

describe("audit and premerge schemas", () => {
  it("rejects model-supplied hashes in auditReportSchema", () => {
    const valid = auditReportSchema.safeParse({
      status: "ready",
      plan_path: "plans/pkg-01.md",
      scope_files: ["packages/db/src/schema.ts"],
      open_questions: []
    });
    expect(valid.success).toBe(true);

    const withHash = auditReportSchema.safeParse({
      status: "ready",
      plan_path: "plans/pkg-01.md",
      scope_files: [],
      open_questions: [],
      plan_sha256: "deadbeef"
    });
    expect(withHash.success).toBe(false);
  });

  it("rejects pass with empty or whitespace evidence in premergeVerdictSchema", () => {
    const emptyEvidence = premergeVerdictSchema.safeParse({
      regression: { status: "pass", evidence: "" },
      side_effects: { status: "pass", evidence: "Checked all API consumers" },
      think_ahead: { status: "pass", evidence: "Verified zero-data and concurrent paths" },
      compatibility: { status: "pass", evidence: "Additive nullable column only" },
      floor_guard: { status: "pass", exit_code: 0 }
    });
    expect(emptyEvidence.success).toBe(false);

    const whitespaceEvidence = premergeVerdictSchema.safeParse({
      regression: { status: "pass", evidence: "   \t\n  " },
      side_effects: { status: "pass", evidence: "Checked all API consumers" },
      think_ahead: { status: "pass", evidence: "Verified edge cases" },
      compatibility: { status: "pass", evidence: "Backward compatible" },
      floor_guard: { status: "pass", exit_code: 0 }
    });
    expect(whitespaceEvidence.success).toBe(false);

    const passWithNonZeroFloorGuard = premergeVerdictSchema.safeParse({
      regression: { status: "pass", evidence: "Full suite passed" },
      side_effects: { status: "pass", evidence: "No breaking contract changes" },
      think_ahead: { status: "pass", evidence: "Checked concurrency and empty data" },
      compatibility: { status: "pass", evidence: "Backward compatible" },
      floor_guard: { status: "pass", exit_code: 2 }
    });
    expect(passWithNonZeroFloorGuard.success).toBe(false);
  });

  it("accepts valid 4-item premerge verdict with floor_guard and evaluates isPremergeGreen", () => {
    const verdict = {
      regression: { status: "pass" as const, evidence: "Full suite 42/42 passed" },
      side_effects: { status: "pass" as const, evidence: "No public contract modified" },
      think_ahead: { status: "pass" as const, evidence: "Tested empty and concurrent cases" },
      compatibility: { status: "pass" as const, evidence: "Expand-only SQL migration" },
      floor_guard: { status: "pass" as const, exit_code: 0, notes: [] }
    };
    const parsed = premergeVerdictSchema.parse(verdict);
    expect(isPremergeGreen(parsed)).toBe(true);

    const redFloor = premergeVerdictSchema.parse({
      ...verdict,
      floor_guard: { status: "fail", exit_code: 2, notes: ["silenced check"] }
    });
    expect(isPremergeGreen(redFloor)).toBe(false);

    const uncheckedItem = premergeVerdictSchema.parse({
      ...verdict,
      think_ahead: { status: "unchecked", evidence: "" }
    });
    expect(isPremergeGreen(uncheckedItem)).toBe(false);
  });
});

describe("ddl-allowlist classifier (fail-closed)", () => {
  it("allows safe additive DDL statements (transactional vs pure CONCURRENTLY) and rejects mixed CONCURRENTLY files", () => {
    const txSql = `
      -- Leading comment with DROP TABLE mention that should be ignored
      CREATE TABLE IF NOT EXISTS audit_entries (
        id UUID PRIMARY KEY,
        note TEXT
      );
      /* Block comment /* nested */ mentioning DELETE FROM users; */
      ALTER TABLE audit_entries ADD COLUMN IF NOT EXISTS actor_label TEXT NULL;
      ALTER TYPE job_status ADD VALUE IF NOT EXISTS 'archived';
      COMMENT ON COLUMN audit_entries.actor_label IS 'Contains ; semicolon safely';
    `;

    const txResult = classifySqlMigration(txSql);
    expect(txResult.safe).toBe(true);
    expect(txResult.has_contract_migration).toBe(false);
    expect(txResult.destructive_gate).toBe(false);
    expect(txResult.requires_no_tx).toBe(false);
    expect(txResult.statements).toHaveLength(4);

    const concSql = `
      CREATE INDEX CONCURRENTLY IF NOT EXISTS audit_entries_actor_idx ON audit_entries (actor_label);
    `;
    const concResult = classifySqlMigration(concSql);
    expect(concResult.safe).toBe(true);
    expect(concResult.requires_no_tx).toBe(true);
    expect(concResult.statements).toHaveLength(1);

    const mixedSql = `${txSql}\n${concSql}`;
    const mixedResult = classifySqlMigration(mixedSql);
    expect(mixedResult.safe).toBe(false);
    expect(mixedResult.has_contract_migration).toBe(true);
    expect(mixedResult.destructive_gate).toBe(true);
    expect(mixedResult.reasons.join(" ")).toContain("MIXED_CONCURRENTLY_MIGRATION");
  });

  it.each([
    ["SET NOT NULL", "ALTER TABLE users ALTER COLUMN email SET NOT NULL;"],
    ["RENAME COLUMN", "ALTER TABLE users RENAME COLUMN bio TO summary;"],
    ["DROP TABLE", "DROP TABLE legacy_items;"],
    ["DROP COLUMN", "ALTER TABLE users DROP COLUMN legacy_flag;"],
    ["ALTER COLUMN TYPE", "ALTER TABLE users ALTER COLUMN score TYPE BIGINT;"],
    ["UPDATE data migration", "UPDATE users SET status = 'active' WHERE status IS NULL;"],
    ["DELETE data migration", "DELETE FROM users WHERE archived = true;"],
    ["TRUNCATE", "TRUNCATE TABLE temp_logs;"],
    ["ADD COLUMN NOT NULL", "ALTER TABLE users ADD COLUMN org_id UUID NOT NULL;"],
    ["Smuggled multi-action ALTER TABLE", "ALTER TABLE users ADD COLUMN note TEXT NULL, DROP COLUMN old_note;"],
    ["Non-concurrent CREATE INDEX", "CREATE INDEX users_email_idx ON users (email);"],
    ["CREATE UNIQUE INDEX CONCURRENTLY", "CREATE UNIQUE INDEX CONCURRENTLY idx ON users (email);"],
    ["ADD COLUMN serial", "ALTER TABLE t ADD COLUMN seq_id serial;"],
    ["ADD COLUMN smallserial", "ALTER TABLE t ADD COLUMN seq_id smallserial;"],
    ["ADD COLUMN bigserial", "ALTER TABLE t ADD COLUMN seq_id bigserial;"],
    ["ADD COLUMN serial2", "ALTER TABLE t ADD COLUMN seq_id serial2;"],
    ["ADD COLUMN serial4", "ALTER TABLE t ADD COLUMN seq_id serial4;"],
    ["ADD COLUMN serial8", "ALTER TABLE t ADD COLUMN seq_id serial8;"],
    [
      "PG E-string escape bypass in CREATE INDEX CONCURRENTLY",
      "CREATE INDEX CONCURRENTLY idx ON t (a) WHERE a = E'x\\''; DROP TABLE victim; --'"
    ],
    [
      "PG lowercase e-string escape bypass in CREATE INDEX CONCURRENTLY",
      "CREATE INDEX CONCURRENTLY idx ON t (a) WHERE a = e'x\\''; DROP TABLE victim; --'"
    ],
    [
      "PG E-string escape bypass in CREATE TABLE IF NOT EXISTS",
      "CREATE TABLE IF NOT EXISTS tmp_bypass_tbl (a text DEFAULT E'\\''); DROP TABLE victim; --')"
    ],
    [
      "PG dollar-quote inside identifier a$x$ in CREATE TABLE IF NOT EXISTS",
      "CREATE TABLE IF NOT EXISTS pg_temp.t2 (a$x$ int); DROP TABLE pg_temp.victim; -- $x$)"
    ],
    [
      "PG dollar-quote inside identifier a$x$ in CREATE INDEX CONCURRENTLY",
      "CREATE INDEX CONCURRENTLY idx ON t (id) WHERE a$x$ = 1; DROP TABLE victim; -- $x$"
    ],
    [
      "PG double-dollar inside identifier a$$",
      "CREATE TABLE IF NOT EXISTS pg_temp.t2 (a$$ int); DROP TABLE pg_temp.victim; -- $$)"
    ],
    [
      "PG bare CR line comment terminator",
      "CREATE TABLE IF NOT EXISTS pg_temp.t3 (id int); -- comment\rDROP TABLE pg_temp.victim;"
    ],
    ["CREATE TABLE AS (SELECT)", "CREATE TABLE IF NOT EXISTS t (id int) AS (SELECT 1);"],
    ["Smuggled COMMENT ON", "COMMENT ON TABLE users IS 'a' UNION SELECT 1 IS 'b';"],
    ["Unknown syntax", "VACUUM FULL users;"],
    ["Empty SQL", "   -- only comment   "],
    ["Unclosed string literal", "COMMENT ON TABLE users IS 'unterminated"]
  ])("marks %s as contract migration and destructive_gate (fail-closed)", (_label, sql) => {
    const result = classifySqlMigration(sql);
    expect(result.safe).toBe(false);
    expect(result.has_contract_migration).toBe(true);
    expect(result.destructive_gate).toBe(true);
  });
});
