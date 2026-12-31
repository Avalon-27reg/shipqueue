import { z } from "zod";
import { getWebDbClient } from "../../../../../lib/db";
import { parseJsonBody } from "../../../../../lib/auth";
import {
  portalJsonResponse,
  verifyPortalMutationHeaders
} from "../../../../../lib/portal-auth";
import { loginPortalWithTeamCode } from "../../../../../lib/portal-service";

export const dynamic = "force-dynamic";

const teamLoginBodySchema = z
  .object({
    team_code: z.string().trim().min(1).max(128)
  })
  .strict();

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

  const parsed = await parseJsonBody(request, teamLoginBodySchema);
  if (!parsed.ok) return parsed.response;

  const { db } = getWebDbClient();
  const { slug } = await context.params;
  const result = await loginPortalWithTeamCode(db, request, slug, parsed.data.team_code);
  if (!result.ok) {
    const extraHeaders = result.retryAfterSec
      ? { "Retry-After": String(result.retryAfterSec) }
      : undefined;
    return portalJsonResponse(
      result.status,
      { code: result.code, error: result.error },
      extraHeaders
    );
  }

  return portalJsonResponse(
    200,
    { ok: true },
    result.setCookieHeaders.map((cookie): [string, string] => ["Set-Cookie", cookie])
  );
}
