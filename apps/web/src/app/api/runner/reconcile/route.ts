import { getWebDbClient } from "../../../../lib/db";
import { authenticateRunner, jsonResponse } from "../../../../lib/auth";
import { reconcileRunnerRuns } from "../../../../lib/runner-service";

export const dynamic = "force-dynamic";

export async function POST(request: Request): Promise<Response> {
  const { db } = getWebDbClient();
  const runner = await authenticateRunner(db, request);
  if (!runner) {
    return jsonResponse(401, { code: "UNAUTHORIZED", error: "Invalid or missing runner token" });
  }

  const result = await reconcileRunnerRuns(db, runner.id);
  return jsonResponse(200, result);
}
