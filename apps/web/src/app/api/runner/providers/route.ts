import { getWebDbClient } from "../../../../lib/db";
import { authenticateRunner, jsonResponse } from "../../../../lib/auth";
import { listProviderHealth } from "../../../../lib/runner-service";

export const dynamic = "force-dynamic";

export async function GET(request: Request): Promise<Response> {
  const { db } = getWebDbClient();
  const runner = await authenticateRunner(db, request);
  if (!runner) {
    return jsonResponse(401, { code: "UNAUTHORIZED", error: "Invalid or missing runner token" });
  }

  const providers = await listProviderHealth(db);
  return jsonResponse(200, { providers });
}
