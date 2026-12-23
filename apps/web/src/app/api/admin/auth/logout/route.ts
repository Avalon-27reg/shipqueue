import { getWebDbClient } from "../../../../../lib/db";
import {
  adminJsonResponse,
  buildClearSessionCookieHeader,
  requireAdminAuth,
  revokeAdminSession,
  shouldUseSecureCookie
} from "../../../../../lib/admin-auth";

export const dynamic = "force-dynamic";

export async function POST(request: Request): Promise<Response> {
  const { db } = getWebDbClient();
  const auth = await requireAdminAuth(db, request, { requireCsrf: true });
  if (!auth.ok) return auth.response;

  await revokeAdminSession(db, auth.session.id);
  const secure = shouldUseSecureCookie(request);

  return adminJsonResponse(
    200,
    { authenticated: false },
    {
      "Set-Cookie": buildClearSessionCookieHeader(secure)
    }
  );
}
