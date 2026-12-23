import { getWebDbClient } from "../../../../lib/db";
import { adminJsonResponse, requireAdminAuth } from "../../../../lib/admin-auth";
import { listProviderHealth } from "../../../../lib/runner-service";

export const dynamic = "force-dynamic";

export async function GET(request: Request): Promise<Response> {
  const { db } = getWebDbClient();
  const auth = await requireAdminAuth(db, request);
  if (!auth.ok) return auth.response;

  const providers = await listProviderHealth(db);
  return adminJsonResponse(200, { providers });
}
