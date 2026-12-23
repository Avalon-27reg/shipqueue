import { z } from "zod";
import { getWebDbClient } from "../../../../../../lib/db";
import { adminJsonResponse, requireAdminAuth } from "../../../../../../lib/admin-auth";
import { toggleAdminProvider } from "../../../../../../lib/admin-service";

export const dynamic = "force-dynamic";

const toggleBodySchema = z
  .object({
    status: z.enum(["disabled", "healthy"]).optional()
  })
  .strict();

export async function POST(
  request: Request,
  context: { params: Promise<{ pool_id: string }> }
): Promise<Response> {
  const { db } = getWebDbClient();
  const auth = await requireAdminAuth(db, request, { requireCsrf: true });
  if (!auth.ok) return auth.response;

  const { pool_id: rawPoolId } = await context.params;
  const poolId = decodeURIComponent(rawPoolId).trim();
  if (!poolId) {
    return adminJsonResponse(400, {
      code: "INVALID_POOL_ID",
      error: "pool_id is required"
    });
  }

  let requestedStatus: "disabled" | "healthy" | undefined;
  const rawText = await request.text();
  if (rawText.trim().length > 0) {
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(rawText);
    } catch {
      return adminJsonResponse(400, { code: "INVALID_JSON", error: "Invalid JSON body" });
    }
    const parsed = toggleBodySchema.safeParse(parsedJson);
    if (!parsed.success) {
      return adminJsonResponse(400, {
        code: "VALIDATION_ERROR",
        error: "Request validation failed",
        issues: parsed.error.issues
      });
    }
    requestedStatus = parsed.data.status;
  }

  const result = await toggleAdminProvider(db, poolId, requestedStatus);
  if (!result.ok) {
    return adminJsonResponse(result.status, { code: result.code, error: result.error });
  }

  return adminJsonResponse(200, { provider: result.provider });
}
