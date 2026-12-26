import { z } from "zod";
import { authenticateRunner, jsonResponse, parseJsonBody } from "../../../../../../lib/auth";
import { getWebDbClient } from "../../../../../../lib/db";
import { unlinkPortalSubscriptionByChatId } from "../../../../../../lib/portal-service";

export const dynamic = "force-dynamic";

const unlinkBodySchema = z
  .object({
    chat_id: z.string().trim().min(1).max(64)
  })
  .strict();

export async function POST(request: Request): Promise<Response> {
  const { db } = getWebDbClient();
  const runner = await authenticateRunner(db, request);
  if (!runner) {
    return jsonResponse(401, { code: "UNAUTHORIZED", error: "Invalid or missing runner token" });
  }

  const parsed = await parseJsonBody(request, unlinkBodySchema);
  if (!parsed.ok) return parsed.response;

  const result = await unlinkPortalSubscriptionByChatId(db, parsed.data.chat_id);
  return jsonResponse(200, result);
}
