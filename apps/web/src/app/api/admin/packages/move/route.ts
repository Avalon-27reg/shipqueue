import { getWebDbClient } from "../../../../../lib/db";
import { adminJsonResponse, requireAdminAuth } from "../../../../../lib/admin-auth";
import { adminPackageMoveSchema, moveAdminPackage } from "../../../../../lib/package-move-service";

export const dynamic = "force-dynamic";

export async function POST(request: Request): Promise<Response> {
  const { db } = getWebDbClient();
  const auth = await requireAdminAuth(db, request, { requireCsrf: true });
  if (!auth.ok) return auth.response;

  let raw: unknown;
  try {
    raw = await request.json();
  } catch {
    return adminJsonResponse(400, { code: "INVALID_JSON", error: "Некорректный JSON запроса" });
  }

  const parsed = adminPackageMoveSchema.safeParse(raw);
  if (!parsed.success) {
    return adminJsonResponse(400, {
      code: "VALIDATION_ERROR",
      error: "Некорректные параметры перемещения плана",
      issues: parsed.error.issues
    });
  }

  const result = await moveAdminPackage(db, parsed.data);
  if (!result.ok) {
    return adminJsonResponse(result.status, result.body);
  }

  return adminJsonResponse(200, result.data);
}
