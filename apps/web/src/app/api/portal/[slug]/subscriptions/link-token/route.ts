import { getWebDbClient } from "../../../../../../lib/db";
import {
  portalJsonResponse,
  resolvePortalViewer,
  verifyPortalMutationHeaders
} from "../../../../../../lib/portal-auth";
import {
  createPortalSubscriptionLinkToken,
  getProjectBySlug
} from "../../../../../../lib/portal-service";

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

  const { db } = getWebDbClient();
  const { slug } = await context.params;
  const project = await getProjectBySlug(db, slug);
  if (!project || project.portalAccessMode === "disabled") {
    return portalJsonResponse(404, { code: "PORTAL_NOT_FOUND", error: "Portal not found" });
  }

  const auth = await resolvePortalViewer(db, request, project, {
    mintPublicCookieIfMissing: true,
    allowAdminBypassTeamGate: true
  });
  if (!auth.ok || !auth.viewer) {
    return portalJsonResponse(auth.ok ? 401 : auth.status, {
      code: auth.ok ? "PORTAL_UNAUTHORIZED" : auth.code,
      error: auth.ok ? "Authentication required" : auth.error
    });
  }

  const extraHeaders: Record<string, string> = {};
  if (auth.viewer.setCookieHeader) {
    extraHeaders["Set-Cookie"] = auth.viewer.setCookieHeader;
  }

  const data = await createPortalSubscriptionLinkToken(db, auth.viewer.voterHash);
  return portalJsonResponse(200, data, extraHeaders);
}
