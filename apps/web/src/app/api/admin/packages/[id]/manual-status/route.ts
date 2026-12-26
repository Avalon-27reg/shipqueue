import { z } from "zod";
import { manualPackageStatusSchema } from "@shipqueue/contracts";
import { adminJsonResponse, requireAdminAuth } from "../../../../../../lib/admin-auth";
import { parseJsonBody } from "../../../../../../lib/auth";
import { getWebDbClient } from "../../../../../../lib/db";
import { transitionManualPackageStatus } from "../../../../../../lib/portal-service";

export const dynamic = "force-dynamic";

const uuidSchema = z.string().uuid();

export async function POST(
  request: Request,
  context: { params: Promise<{ id: string }> }
): Promise<Response> {
  const { db } = getWebDbClient();
  const auth = await requireAdminAuth(db, request, { requireCsrf: true });
  if (!auth.ok) return auth.response;

  const { id } = await context.params;
  if (!uuidSchema.safeParse(id).success) {
    return adminJsonResponse(400, { code: "INVALID_PACKAGE_ID", error: "id must be a valid UUID" });
  }

  const parsed = await parseJsonBody(request, manualPackageStatusSchema);
  if (!parsed.ok) return parsed.response;

  const result = await transitionManualPackageStatus(db, id, parsed.data);
  if (!result.ok) {
    return adminJsonResponse(result.status, { code: result.code, error: result.error });
  }

  return adminJsonResponse(200, { package: result.package });
}
