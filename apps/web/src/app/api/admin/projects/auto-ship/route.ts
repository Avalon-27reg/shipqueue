import { getWebDbClient } from "../../../../../lib/db";
import { adminJsonResponse, requireAdminAuth } from "../../../../../lib/admin-auth";
import {
  setProjectAutoShipBodySchema,
  setProjectAutoShipPolicy
} from "../../../../../lib/auto-ship-service";

export const dynamic = "force-dynamic";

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

  const parsed = setProjectAutoShipBodySchema.safeParse(raw);
  if (!parsed.success) {
    return adminJsonResponse(400, {
      code: "VALIDATION_ERROR",
      error: "Request validation failed",
      issues: parsed.error.issues
    });
  }

  const result = await setProjectAutoShipPolicy(db, {
    ...parsed.data,
    actor: "owner:admin"
  });

  if (!result.ok) {
    return adminJsonResponse(result.status, {
      code: result.code,
      error: result.error
    });
  }

  return adminJsonResponse(200, result);
}
