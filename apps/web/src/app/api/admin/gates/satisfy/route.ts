import { z } from "zod";
import { getWebDbClient } from "../../../../../lib/db";
import { adminJsonResponse, requireAdminAuth } from "../../../../../lib/admin-auth";
import { satisfyExternalGate } from "../../../../../lib/cli-service";

export const dynamic = "force-dynamic";

const adminSatisfyGateSchema = z
  .object({
    gate_id: z.string().uuid(),
    resolution_note: z.string().trim().max(4000).nullable().optional(),
    use_default: z.boolean().optional(),
    // Ignored if sent by client; server always forces owner:admin
    satisfied_by: z.string().optional()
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

  const parsed = adminSatisfyGateSchema.safeParse(raw);
  if (!parsed.success) {
    return adminJsonResponse(400, {
      code: "VALIDATION_ERROR",
      error: "Request validation failed",
      issues: parsed.error.issues
    });
  }

  const result = await satisfyExternalGate(db, {
    gate_id: parsed.data.gate_id,
    satisfied_by: "owner:admin",
    resolution_note: parsed.data.resolution_note,
    use_default: parsed.data.use_default
  });

  if (!result.ok) {
    return adminJsonResponse(result.status, result.body);
  }

  return adminJsonResponse(200, { gate: result.gate });
}
