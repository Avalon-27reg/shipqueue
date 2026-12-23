import { acquireStagingLock } from "@shipqueue/db";
import { getWebDbClient } from "../../../../../lib/db";
import { authenticateRunner, jsonResponse, parseJsonBody } from "../../../../../lib/auth";
import { assertRunnerOwnsRun, stagingLockBodySchema } from "../../../../../lib/runner-service";

export const dynamic = "force-dynamic";

export async function POST(request: Request): Promise<Response> {
  const { db } = getWebDbClient();
  const runner = await authenticateRunner(db, request);
  if (!runner) {
    return jsonResponse(401, { code: "UNAUTHORIZED", error: "Invalid or missing runner token" });
  }

  const parsed = await parseJsonBody(request, stagingLockBodySchema);
  if (!parsed.ok) return parsed.response;

  const ownership = await assertRunnerOwnsRun(
    db,
    runner.id,
    parsed.data.run_id,
    parsed.data.project_id,
    ["READY_FOR_STAGING", "STAGING"]
  );
  if (!ownership.ok) {
    return jsonResponse(ownership.status, { code: ownership.code, error: ownership.error });
  }

  const res = await acquireStagingLock(db, parsed.data.project_id, parsed.data.run_id);
  return jsonResponse(200, res);
}
