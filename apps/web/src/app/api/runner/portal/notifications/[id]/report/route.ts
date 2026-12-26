import { z } from "zod";
import { authenticateRunner, jsonResponse, parseJsonBody } from "../../../../../../../lib/auth";
import { getWebDbClient } from "../../../../../../../lib/db";
import { reportPortalNotificationDelivery } from "../../../../../../../lib/portal-service";

export const dynamic = "force-dynamic";

const uuidSchema = z.string().uuid();
const reportBodySchema = z
  .object({
    outcome: z.enum(["sent", "retry", "failed"]),
    error: z.string().max(2000).nullable().optional()
  })
  .strict();

export async function POST(
  request: Request,
  context: { params: Promise<{ id: string }> }
): Promise<Response> {
  const { db } = getWebDbClient();
  const runner = await authenticateRunner(db, request);
  if (!runner) {
    return jsonResponse(401, { code: "UNAUTHORIZED", error: "Invalid or missing runner token" });
  }

  const { id } = await context.params;
  if (!uuidSchema.safeParse(id).success) {
    return jsonResponse(400, {
      code: "INVALID_NOTIFICATION_ID",
      error: "id must be a valid UUID"
    });
  }

  const parsed = await parseJsonBody(request, reportBodySchema);
  if (!parsed.ok) return parsed.response;

  const result = await reportPortalNotificationDelivery(db, id, parsed.data);
  if (!result.ok) {
    return jsonResponse(result.status, { code: result.code, error: result.error });
  }

  return jsonResponse(200, { ok: true, status: result.status });
}
