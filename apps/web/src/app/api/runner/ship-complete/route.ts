import { getWebDbClient } from "../../../../lib/db";
import { authenticateRunner, jsonResponse, parseJsonBody } from "../../../../lib/auth";
import { completeRunnerShip, shipCompleteBodySchema } from "../../../../lib/runner-service";

export const dynamic = "force-dynamic";

export async function POST(request: Request): Promise<Response> {
  const { db } = getWebDbClient();
  const runner = await authenticateRunner(db, request);
  if (!runner) {
    return jsonResponse(401, { code: "UNAUTHORIZED", error: "Invalid or missing runner token" });
  }

  const parsed = await parseJsonBody(request, shipCompleteBodySchema);
  if (!parsed.ok) return parsed.response;

  const res = await completeRunnerShip(db, runner.id, parsed.data);
  if (!res.ok) {
    return jsonResponse(res.status, { code: res.code, error: res.error });
  }

  return jsonResponse(200, {
    run_id: res.run_id,
    package_id: res.package_id,
    staging_lock_released: res.staging_lock_released
  });
}
