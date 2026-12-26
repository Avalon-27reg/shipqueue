import {
  buildPortalClearCookieHeader,
  getPortalTeamCookieName,
  portalJsonResponse,
  shouldUsePortalSecureCookie,
  verifyPortalMutationHeaders
} from "../../../../../lib/portal-auth";

export const dynamic = "force-dynamic";

export async function POST(
  request: Request,
  context: { params: Promise<{ slug: string }> }
): Promise<Response> {
  const headerCheck = verifyPortalMutationHeaders(request);
  if (!headerCheck.ok) {
    return portalJsonResponse(headerCheck.status, {
      code: headerCheck.code,
      error: headerCheck.error
    });
  }

  const { slug } = await context.params;
  const clearCookie = buildPortalClearCookieHeader(
    getPortalTeamCookieName(slug),
    shouldUsePortalSecureCookie(request)
  );
  return portalJsonResponse(200, { ok: true }, { "Set-Cookie": clearCookie });
}
