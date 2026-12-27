import { describe, expect, it } from "vitest";
import {
  classifyReviewedDataMigration,
  classifySqlMigration,
  classifySqlMigrations,
  isPostDeploySqlMigration
} from "../index.js";

describe("PostgreSQL 16 + RLS additive DDL allowlist", () => {
  it("accepts full org-isolated table expand migration with lock_timeout, indexes on new table, RLS, audit trigger, DO grants, and DO ON CONFLICT DO NOTHING backfill", () => {
    const sql = `
      SET LOCAL lock_timeout = '5s';
      --> statement-breakpoint

      CREATE TABLE IF NOT EXISTS "public"."organization_module_entitlements" (
        "id"                 uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
        "organization_id"    text NOT NULL REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action,
        "module_id"          text NOT NULL,
        "status"             text NOT NULL,
        "source"             text NOT NULL DEFAULT 'manual',
        "expires_at"         timestamp with time zone,
        "grace_until"        timestamp with time zone,
        "notes"              text,
        "updated_by_user_id" text REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action,
        "created_at"         timestamp with time zone NOT NULL DEFAULT now(),
        "updated_at"         timestamp with time zone NOT NULL DEFAULT now(),
        CONSTRAINT "organization_module_entitlements_org_module_uniq" UNIQUE ("organization_id", "module_id"),
        CONSTRAINT "organization_module_entitlements_org_id_uniq" UNIQUE ("organization_id", "id"),
        CONSTRAINT "organization_module_entitlements_module_id_check"
          CHECK ("module_id" IN ('core', 'call_center', 'sales', 'service', 'chats', 'it_calculator')),
        CONSTRAINT "organization_module_entitlements_status_check"
          CHECK ("status" IN ('active', 'trial', 'grace', 'suspended', 'disabled')),
        CONSTRAINT "organization_module_entitlements_source_check"
          CHECK ("source" IN ('migration_backfill', 'seed', 'manual', 'billing', 'trial', 'system'))
      );
      --> statement-breakpoint

      CREATE INDEX IF NOT EXISTS "organization_module_entitlements_org_status_idx"
        ON "public"."organization_module_entitlements" USING btree ("organization_id", "status");
      --> statement-breakpoint

      ALTER TABLE "public"."organization_module_entitlements" ENABLE ROW LEVEL SECURITY;
      --> statement-breakpoint
      ALTER TABLE "public"."organization_module_entitlements" FORCE ROW LEVEL SECURITY;
      --> statement-breakpoint
      DROP POLICY IF EXISTS "organization_module_entitlements_org_isolation" ON "public"."organization_module_entitlements";
      --> statement-breakpoint
      CREATE POLICY "organization_module_entitlements_org_isolation"
        ON "public"."organization_module_entitlements"
        AS PERMISSIVE FOR ALL TO public
        USING (organization_id = current_setting('app.current_org_id', true))
        WITH CHECK (organization_id = current_setting('app.current_org_id', true));
      --> statement-breakpoint

      DROP TRIGGER IF EXISTS "tg_audit_organization_module_entitlements" ON "public"."organization_module_entitlements";
      --> statement-breakpoint
      CREATE TRIGGER "tg_audit_organization_module_entitlements"
        AFTER INSERT OR UPDATE OR DELETE ON "public"."organization_module_entitlements"
        FOR EACH ROW EXECUTE FUNCTION public.tg_audit();
      --> statement-breakpoint

      DO $$ BEGIN
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_user') THEN
          GRANT SELECT, INSERT, UPDATE, DELETE
            ON TABLE "public"."organization_module_entitlements" TO app_user;
        END IF;
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'migrator') THEN
          GRANT SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER
            ON TABLE "public"."organization_module_entitlements" TO migrator;
        END IF;
      END $$;
      --> statement-breakpoint

      DO $$
      DECLARE
        v_org_id   text;
        v_inserted integer;
        v_orgs     integer := 0;
        v_total    integer := 0;
      BEGIN
        FOR v_org_id IN SELECT id FROM "public"."organization" LOOP
          PERFORM set_config('app.current_org_id', v_org_id, true);

          INSERT INTO "public"."organization_module_entitlements"
            ("organization_id", "module_id", "status", "source")
          VALUES
            (v_org_id, 'core',          'active', 'migration_backfill'),
            (v_org_id, 'call_center',   'active', 'migration_backfill'),
            (v_org_id, 'sales',         'active', 'migration_backfill'),
            (v_org_id, 'service',       'active', 'migration_backfill'),
            (v_org_id, 'chats',         'active', 'migration_backfill'),
            (v_org_id, 'it_calculator', 'active', 'migration_backfill')
          ON CONFLICT ("organization_id", "module_id") DO NOTHING;
          GET DIAGNOSTICS v_inserted = ROW_COUNT;

          v_orgs := v_orgs + 1;
          v_total := v_total + v_inserted;
          RAISE NOTICE '[0189_organization_module_entitlements] org=% inserted=%', v_org_id, v_inserted;
        END LOOP;

        PERFORM set_config('app.current_org_id', '', true);
        RAISE NOTICE '[0189_organization_module_entitlements] backfill complete: orgs=% total_inserted=%',
          v_orgs, v_total;
      END
      $$;
    `;

    const res = classifySqlMigration(sql);
    expect(res.reasons).toEqual([]);
    expect(res.safe).toBe(true);
    expect(res.has_contract_migration).toBe(false);
    expect(res.destructive_gate).toBe(false);
    expect(res.requires_no_tx).toBe(false);
  });

  it("accepts multi-column ADD COLUMN (including NOT NULL DEFAULT constants, array defaults, references) and idempotent DO pg_constraint ADD CONSTRAINT checks/FKs", () => {
    const sql = `
      CREATE TYPE "public"."rollout_stage_enum" AS ENUM ('legacy', 'canary', 'wave', 'active');

      ALTER TABLE "public"."tenant_chat_settings"
        ADD COLUMN IF NOT EXISTS "rollout_stage" text NOT NULL DEFAULT 'legacy',
        ADD COLUMN IF NOT EXISTS "rollout_wave" text,
        ADD COLUMN IF NOT EXISTS "rollout_switched_at" timestamp with time zone,
        ADD COLUMN IF NOT EXISTS "excluded_codes" text[] NOT NULL DEFAULT ARRAY['internal']::text[],
        ADD COLUMN IF NOT EXISTS "filter_state" jsonb NOT NULL DEFAULT '{}'::jsonb,
        ADD COLUMN IF NOT EXISTS "coordinator_id" text REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;

      DO $$ BEGIN
        IF NOT EXISTS (
          SELECT 1
            FROM pg_constraint
           WHERE conname = 'tenant_chat_settings_rollout_stage_check'
             AND conrelid = '"public"."tenant_chat_settings"'::regclass
        ) THEN
          ALTER TABLE "public"."tenant_chat_settings"
            ADD CONSTRAINT "tenant_chat_settings_rollout_stage_check"
            CHECK ("rollout_stage" IN ('legacy', 'canary', 'wave', 'active'));
        END IF;
      END $$;

      DO $$ BEGIN
        IF NOT EXISTS (
          SELECT 1 FROM pg_constraint WHERE conname = 'requests_org_category_fk'
        ) THEN
          ALTER TABLE "requests"
            ADD CONSTRAINT "requests_org_category_fk"
            FOREIGN KEY ("organization_id", "category_id")
            REFERENCES "public"."categories"("organization_id", "id")
            ON DELETE SET NULL ("category_id") ON UPDATE no action;
        END IF;
      END $$;
    `;

    const res = classifySqlMigration(sql);
    expect(res.reasons).toEqual([]);
    expect(res.safe).toBe(true);
    expect(res.has_contract_migration).toBe(false);
  });

  it("allows multi-file expand sets combining a transactional CREATE TABLE migration with a separate CREATE INDEX CONCURRENTLY migration", () => {
    const multi = classifySqlMigrations([
      {
        path: "migrations/0100_new_table.sql",
        sql: `
          CREATE TABLE IF NOT EXISTS "public"."events" ("id" uuid PRIMARY KEY, "org_id" text NOT NULL);
          CREATE INDEX IF NOT EXISTS "events_org_idx" ON "public"."events" ("org_id");
        `
      },
      {
        path: "migrations/0101_existing_idx.sql",
        sql: `
          CREATE INDEX CONCURRENTLY IF NOT EXISTS "users_org_idx" ON "public"."users" ("org_id");
        `
      }
    ]);

    expect(multi.safe).toBe(true);
    expect(multi.requires_no_tx).toBe(true);
    expect(multi.tx_files).toEqual(["migrations/0100_new_table.sql"]);
    expect(multi.no_tx_files).toEqual(["migrations/0101_existing_idx.sql"]);
  });

  it.each([
    [
      "DO block with DROP COLUMN and DROP TYPE (contract cleanup)",
      `
      SET LOCAL lock_timeout = '5s';
      DO $$
      BEGIN
        IF EXISTS (SELECT 1 FROM pg_attribute WHERE attname = 'legacy_col') THEN
          ALTER TABLE "public"."companies" DROP COLUMN IF EXISTS "legacy_col";
        END IF;
        DROP TYPE IF EXISTS "public"."legacy_enum";
      END $$;
      `
    ],
    [
      "DO block with dynamic EXECUTE SQL",
      `
      DO $$
      BEGIN
        EXECUTE 'DROP TABLE ' || 'users';
      END $$;
      `
    ],
    [
      "DO block with UPDATE on existing table",
      `
      DO $$
      BEGIN
        UPDATE "public"."deals" SET status = 'archived' WHERE status IS NULL;
      END $$;
      `
    ],
    [
      "DO block with INSERT ON CONFLICT DO UPDATE (overwrites live rows)",
      `
      CREATE TABLE IF NOT EXISTS "public"."items" ("id" text PRIMARY KEY, "val" text);
      DO $$
      BEGIN
        INSERT INTO "public"."items" ("id", "val") VALUES ('1', 'a')
          ON CONFLICT ("id") DO UPDATE SET "val" = EXCLUDED."val";
      END $$;
      `
    ],
    [
      "Standalone DROP POLICY IF EXISTS without matching CREATE POLICY",
      `
      DROP POLICY IF EXISTS "org_isolation" ON "public"."accounts";
      `
    ],
    [
      "Standalone DROP TRIGGER IF EXISTS without matching CREATE TRIGGER",
      `
      DROP TRIGGER IF EXISTS "tg_audit_accounts" ON "public"."accounts";
      `
    ],
    [
      "DISABLE ROW LEVEL SECURITY",
      `
      ALTER TABLE "public"."accounts" DISABLE ROW LEVEL SECURITY;
      `
    ],
    [
      "NO FORCE ROW LEVEL SECURITY",
      `
      ALTER TABLE "public"."accounts" NO FORCE ROW LEVEL SECURITY;
      `
    ],
    [
      "ADD COLUMN NOT NULL without DEFAULT in multi-column ALTER TABLE",
      `
      ALTER TABLE "public"."accounts"
        ADD COLUMN IF NOT EXISTS "safe_col" text NOT NULL DEFAULT 'ok',
        ADD COLUMN IF NOT EXISTS "unsafe_col" text NOT NULL;
      `
    ],
    [
      "ADD COLUMN GENERATED ALWAYS AS STORED (table rewrite)",
      `
      ALTER TABLE "public"."accounts"
        ADD COLUMN "full_code" text GENERATED ALWAYS AS (code || '-1') STORED;
      `
    ],
    [
      "Non-concurrent CREATE INDEX on an existing table not created in the migration",
      `
      CREATE TABLE IF NOT EXISTS "public"."new_tbl" ("id" uuid PRIMARY KEY);
      CREATE INDEX IF NOT EXISTS "existing_tbl_idx" ON "public"."existing_tbl" ("id");
      `
    ],
    [
      "REVOKE privilege on live table",
      `
      REVOKE SELECT ON TABLE "public"."accounts" FROM app_user;
      `
    ]
  ])("rejects %s fail-closed as contract migration", (_label, sql) => {
    const res = classifySqlMigration(sql);
    expect(res.safe).toBe(false);
    expect(res.has_contract_migration).toBe(true);
    expect(res.destructive_gate).toBe(true);
  });

  it("classifyReviewedDataMigration accepts FORCE-RLS multi-variable FOR loop with bounded UPDATE backfills while classifySqlMigration keeps flagging it for review", () => {
    const sql0190 = `
      SET LOCAL lock_timeout = '5s';
      --> statement-breakpoint
      DO $$
      DECLARE
        v_org_id text;
        v_tz text;
        v_switch_from text;
        v_updated integer;
      BEGIN
        FOR v_org_id, v_tz IN
          SELECT id, coalesce(nullif(btrim(timezone), ''), 'Asia/Vladivostok')
            FROM "public"."organization"
        LOOP
          PERFORM set_config('app.current_org_id', v_org_id, true);
          v_switch_from := to_char(date_trunc('month', (now() AT TIME ZONE v_tz)::date + 6) + interval '1 month', 'YYYY-MM-DD');

          UPDATE "public"."organizations_meta"
             SET settings = coalesce(settings, '{}'::jsonb) || jsonb_build_object('kpiMeetingsSetFrom', v_switch_from),
                 updated_at = now()
           WHERE organization_id = v_org_id
             AND NOT (coalesce(settings, '{}'::jsonb) ? 'kpiMeetingsSetFrom');
          GET DIAGNOSTICS v_updated = ROW_COUNT;

          UPDATE "public"."badges"
             SET is_active = false,
                 updated_at = now()
           WHERE organization_id = v_org_id
             AND rule_json->>'kind' = 'top_1_monthly'
             AND is_active;
        END LOOP;
        PERFORM set_config('app.current_org_id', '', true);
      END $$;
    `;

    // Unreviewed auto-ship classifier still requires review
    expect(classifySqlMigration(sql0190).safe).toBe(false);

    // Reviewed data-migration classifier accepts it as non-destructive transactional SQL
    const reviewed = classifyReviewedDataMigration(sql0190);
    expect(reviewed.reasons).toEqual([]);
    expect(reviewed.safe).toBe(true);
    expect(reviewed.requires_no_tx).toBe(false);
  });

  it.each([
    [
      "unbounded UPDATE without WHERE",
      `DO $$ BEGIN UPDATE "public"."badges" SET is_active = false; END $$;`
    ],
    [
      "tautological UPDATE WHERE TRUE",
      `DO $$ BEGIN UPDATE "public"."badges" SET is_active = false WHERE true; END $$;`
    ],
    [
      "DELETE FROM inside DO block",
      `DO $$ BEGIN DELETE FROM "public"."badges" WHERE is_active = false; END $$;`
    ],
    [
      "DROP COLUMN inside DO block",
      `DO $$ BEGIN ALTER TABLE "public"."badges" DROP COLUMN IF EXISTS "legacy"; END $$;`
    ],
    [
      "dynamic EXECUTE inside DO block",
      `DO $$ BEGIN EXECUTE 'UPDATE badges SET is_active = false WHERE id = 1'; END $$;`
    ],
    [
      "INSERT ON CONFLICT DO UPDATE",
      `DO $$ BEGIN INSERT INTO "public"."badges" ("id") VALUES ('1') ON CONFLICT ("id") DO UPDATE SET "id" = EXCLUDED."id"; END $$;`
    ],
    [
      "IF condition with arbitrary scalar SELECT subquery",
      `DO $$ DECLARE v_cnt integer := 0; BEGIN IF (SELECT count(*) FROM "public"."badges") > 0 THEN RAISE NOTICE 'x'; END IF; END $$;`
    ]
  ])("classifyReviewedDataMigration still rejects %s fail-closed", (_label, sql) => {
    const reviewed = classifyReviewedDataMigration(sql);
    expect(reviewed.safe).toBe(false);
  });

  it("classifyReviewedDataMigration accepts scalar row-count IF guards inside DO block and isPostDeploySqlMigration detects comment-only post-deploy directives", () => {
    const postDeploySql = `
      -- ВАЖНО: применяется на проде ПОСЛЕ \`deploy.sh\` кода
      SET LOCAL lock_timeout = '5s';
      --> statement-breakpoint
      DO $$
      DECLARE
        v_org_id text;
        v_modules_updated integer;
        v_meta_updated integer;
      BEGIN
        FOR v_org_id IN SELECT id FROM "public"."organization" LOOP
          PERFORM set_config('app.current_org_id', v_org_id, true);
          UPDATE "public"."contract_modules"
             SET body_md = replace(body_md, 'old literal', '{{terms_token}}'),
                 template_version = template_version + 1,
                 updated_at = now()
           WHERE organization_id = v_org_id
             AND deleted_at IS NULL
             AND strpos(body_md, 'old literal') > 0;
          GET DIAGNOSTICS v_modules_updated = ROW_COUNT;

          UPDATE "public"."organizations_meta"
             SET settings = settings - ARRAY['MAX_PENALTY_PERCENT'],
                 updated_at = now()
           WHERE organization_id = v_org_id
             AND settings IS NOT NULL
             AND settings->'MAX_PENALTY_PERCENT' = '10'::jsonb;
          GET DIAGNOSTICS v_meta_updated = ROW_COUNT;

          IF v_modules_updated > 0 OR v_meta_updated > 0 THEN
            RAISE NOTICE 'org=% modules=% meta=%', v_org_id, v_modules_updated, v_meta_updated;
          END IF;
        END LOOP;
        PERFORM set_config('app.current_org_id', '', true);
      END $$;
    `;

    expect(classifySqlMigration(postDeploySql).safe).toBe(false);
    const reviewed = classifyReviewedDataMigration(postDeploySql);
    expect(reviewed.reasons).toEqual([]);
    expect(reviewed.safe).toBe(true);

    expect(isPostDeploySqlMigration(postDeploySql)).toBe(true);
    expect(
      isPostDeploySqlMigration(`-- shipqueue:apply=post_deploy\nALTER TABLE public.items ADD COLUMN note text;`)
    ).toBe(true);
    expect(
      isPostDeploySqlMigration(
        `INSERT INTO public.notes (id, body) VALUES ('1', '-- применяется на проде ПОСЛЕ deploy.sh') ON CONFLICT DO NOTHING;`
      )
    ).toBe(false);
  });
});
