import {
  buildPortalClearCookieHeader,
  getPortalTeamCookieName,
  getPortalTeamUidCookieName,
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
  const secure = shouldUsePortalSecureCookie(request);
  const clearTeamSession = buildPortalClearCookieHeader(getPortalTeamCookieName(slug), secure);
  const clearTeamUid = buildPortalClearCookieHeader(getPortalTeamUidCookieName(slug), secure);
  return portalJsonResponse(
    200,
    { ok: true },
    [
      ["Set-Cookie", clearTeamSession],
      ["Set-Cookie", clearTeamUid]
    ]
  );
}
