import { getWebDbClient } from "../../../../lib/db";
import { adminJsonResponse, requireAdminAuth } from "../../../../lib/admin-auth";
import { getAdminOverview } from "../../../../lib/admin-service";

export const dynamic = "force-dynamic";

export async function GET(request: Request): Promise<Response> {
  const { db } = getWebDbClient();
  const auth = await requireAdminAuth(db, request);
  if (!auth.ok) return auth.response;

  const overview = await getAdminOverview(db);
  return adminJsonResponse(200, overview);
}
