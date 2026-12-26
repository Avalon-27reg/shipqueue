import { z } from "zod";
import { adminJsonResponse, requireAdminAuth } from "../../../../../../lib/admin-auth";
import { getWebDbClient } from "../../../../../../lib/db";
import { cancelQueuedPackage } from "../../../../../../lib/portal-service";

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

  const result = await cancelQueuedPackage(db, { packageId: id });
  if (!result.ok) {
    return adminJsonResponse(result.status, { code: result.code, error: result.error });
  }

  return adminJsonResponse(200, {
    package: result.package,
    unlinked_item_ids: result.unlinked_item_ids
  });
}
