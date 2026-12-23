import crypto from "node:crypto";
import { z } from "zod";
import { packageRunStatusSchema } from "@shipqueue/contracts";
import { getWebDbClient } from "../../../../../lib/db";
import { adminJsonResponse, requireAdminAuth } from "../../../../../lib/admin-auth";
import { decideActionSchema, decideRun } from "../../../../../lib/cli-service";

export const dynamic = "force-dynamic";

/**
 * Accepts decision fields from /admin UI, allowing optional spoofed actor/source
 * fields to be safely ignored and forcibly overridden server-side to
 * source="admin" and actor="owner:admin".
 */
const adminDecideBodySchema = z
  .object({
    run_id: z.string().uuid(),
    action: decideActionSchema,
    idempotency_key: z.string().trim().min(1).optional(),
    expected_commit_sha: z.string().trim().min(1).nullable().optional(),
    target_status: packageRunStatusSchema.optional(),
    comment: z.string().nullable().optional(),
    confirm_nonce: z.string().trim().min(1).nullable().optional(),
    confirm_nonce_expires_at: z.string().trim().min(1).nullable().optional(),
    requires_expand_migration: z.boolean().optional(),
    rollback_target_sha: z.string().trim().min(1).nullable().optional(),
    // Ignored if sent by client; always overwritten below
    actor: z.string().optional(),
    source: z.string().optional()
  })
  .strict();

export async function POST(request: Request): Promise<Response> {
  const { db } = getWebDbClient();
  const auth = await requireAdminAuth(db, request, { requireCsrf: true });
  if (!auth.ok) return auth.response;

  let raw: unknown;
  try {
    raw = await request.json();
  } catch {
    return adminJsonResponse(400, { code: "INVALID_JSON", error: "Invalid JSON request body" });
  }

  const parsed = adminDecideBodySchema.safeParse(raw);
  if (!parsed.success) {
    return adminJsonResponse(400, {
      code: "VALIDATION_ERROR",
      error: "Request validation failed",
      issues: parsed.error.issues
    });
  }

  const d = parsed.data;
  const idempotencyKey =
    d.idempotency_key ?? `admin-${d.run_id}-${d.action}-${crypto.randomUUID()}`;

  const result = await decideRun(
    db,
    {
      run_id: d.run_id,
      action: d.action,
      idempotency_key: idempotencyKey,
      expected_commit_sha: d.expected_commit_sha,
      target_status: d.target_status,
      comment: d.comment,
      confirm_nonce: d.confirm_nonce,
      confirm_nonce_expires_at: d.confirm_nonce_expires_at,
      requires_expand_migration: d.requires_expand_migration,
      rollback_target_sha: d.rollback_target_sha,
      // Server-forced identity regardless of client payload
      source: "admin",
      actor: "owner:admin"
    },
    "owner:admin"
  );

  if (!result.ok) {
    return adminJsonResponse(result.status, result.body);
  }

  return adminJsonResponse(200, result.data);
}
