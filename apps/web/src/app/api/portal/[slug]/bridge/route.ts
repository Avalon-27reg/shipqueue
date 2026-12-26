import { getWebDbClient } from "../../../../../lib/db";
import { portalJsonResponse } from "../../../../../lib/portal-auth";
import { exchangePortalBridgeTicket } from "../../../../../lib/portal-service";

export const dynamic = "force-dynamic";

export async function GET(
  request: Request,
  context: { params: Promise<{ slug: string }> }
): Promise<Response> {
  const { db } = getWebDbClient();
  const { slug } = await context.params;
  const result = await exchangePortalBridgeTicket(db, request, slug);
  if (!result.ok) {
    return portalJsonResponse(result.status, {
      code: result.code,
      error: result.error
    });
  }

  return new Response(null, {
    status: 303,
    headers: {
      Location: result.redirectLocation,
      "Set-Cookie": result.setCookieHeader,
      "Cache-Control": "private, no-store",
      "Referrer-Policy": "no-referrer",
      "X-Robots-Tag": "noindex, nofollow"
    }
  });
}
