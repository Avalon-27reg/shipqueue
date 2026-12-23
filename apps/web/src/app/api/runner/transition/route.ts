import { getWebDbClient } from "../../../../lib/db";
import { authenticateRunner, jsonResponse, parseJsonBody } from "../../../../lib/auth";
import { transitionBodySchema, transitionRun } from "../../../../lib/runner-service";

export const dynamic = "force-dynamic";

export async function POST(request: Request): Promise<Response> {
  const { db } = getWebDbClient();
  const runner = await authenticateRunner(db, request);
  if (!runner) {
    return jsonResponse(401, { code: "UNAUTHORIZED", error: "Invalid or missing runner token" });
  }

  const parsed = await parseJsonBody(request, transitionBodySchema);
  if (!parsed.ok) return parsed.response;

  const result = await transitionRun(db, runner.id, parsed.data);
  if (!result.ok) {
    return jsonResponse(result.status, {
      code: result.code,
      error: result.error,
      ...(result.details ?? {})
    });
  }

  return jsonResponse(200, {
    run: result.run,
    staging_lock_released: result.staging_lock_released
  });
}
