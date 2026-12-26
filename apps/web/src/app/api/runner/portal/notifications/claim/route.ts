import { z } from "zod";
import { authenticateRunner, jsonResponse, parseJsonBody } from "../../../../../../lib/auth";
import { getWebDbClient } from "../../../../../../lib/db";
import { claimPortalNotificationsForRunner } from "../../../../../../lib/portal-service";

export const dynamic = "force-dynamic";

const claimNotifBodySchema = z
  .object({
    limit: z.number().int().min(1).max(50).optional(),
    lease_sec: z.number().int().min(10).max(300).optional()
  })
  .strict();

export async function POST(request: Request): Promise<Response> {
  const { db } = getWebDbClient();
  const runner = await authenticateRunner(db, request);
  if (!runner) {
    return jsonResponse(401, { code: "UNAUTHORIZED", error: "Invalid or missing runner token" });
  }

  let limit: number | undefined;
  let leaseSec: number | undefined;
  const rawText = await request.text();
  if (rawText.trim().length > 0) {
    const parsed = await parseJsonBody(
      new Request(request.url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: rawText
      }),
      claimNotifBodySchema
    );
    if (!parsed.ok) return parsed.response;
    limit = parsed.data.limit;
    leaseSec = parsed.data.lease_sec;
  }

  const result = await claimPortalNotificationsForRunner(db, { limit, leaseSec });
  return jsonResponse(200, result);
}
