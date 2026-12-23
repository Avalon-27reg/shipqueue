import { z } from "zod";
import { getWebDbClient } from "../../../../../lib/db";
import { adminJsonResponse, requireAdminAuth } from "../../../../../lib/admin-auth";
import { requestAdminProviderProbe } from "../../../../../lib/admin-service";

export const dynamic = "force-dynamic";

const probeBodySchema = z
  .object({
    pool_id: z.string().trim().min(1).optional()
  })
  .strict();

export async function POST(request: Request): Promise<Response> {
  const { db } = getWebDbClient();
  const auth = await requireAdminAuth(db, request, { requireCsrf: true });
  if (!auth.ok) return auth.response;

  let poolId: string | undefined;
  const rawText = await request.text();
  if (rawText.trim().length > 0) {
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(rawText);
    } catch {
      return adminJsonResponse(400, { code: "INVALID_JSON", error: "Invalid JSON body" });
    }
    const parsed = probeBodySchema.safeParse(parsedJson);
    if (!parsed.success) {
      return adminJsonResponse(400, {
        code: "VALIDATION_ERROR",
        error: "Request validation failed",
        issues: parsed.error.issues
      });
    }
    poolId = parsed.data.pool_id;
  }

  const result = await requestAdminProviderProbe(db, poolId);
  if (!result.ok) {
    return adminJsonResponse(result.status, { code: result.code, error: result.error });
  }

  return adminJsonResponse(200, {
    requested_at: result.requested_at,
    updated_count: result.updated_count,
    providers: result.providers
  });
}
