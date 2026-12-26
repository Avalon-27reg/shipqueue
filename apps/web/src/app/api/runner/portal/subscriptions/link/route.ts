import { z } from "zod";
import { authenticateRunner, jsonResponse, parseJsonBody } from "../../../../../../lib/auth";
import { getWebDbClient } from "../../../../../../lib/db";
import { linkPortalSubscriptionByToken } from "../../../../../../lib/portal-service";

export const dynamic = "force-dynamic";

const linkBodySchema = z
  .object({
    token: z.string().trim().min(1).max(200),
    chat_id: z.string().trim().min(1).max(64)
  })
  .strict();

export async function POST(request: Request): Promise<Response> {
  const { db } = getWebDbClient();
  const runner = await authenticateRunner(db, request);
  if (!runner) {
    return jsonResponse(401, { code: "UNAUTHORIZED", error: "Invalid or missing runner token" });
  }

  const parsed = await parseJsonBody(request, linkBodySchema);
  if (!parsed.ok) return parsed.response;

  const result = await linkPortalSubscriptionByToken(db, parsed.data.token, parsed.data.chat_id);
  if (!result.ok) {
    return jsonResponse(result.status, { code: result.code, error: result.error });
  }

  return jsonResponse(200, { linked: true });
}
