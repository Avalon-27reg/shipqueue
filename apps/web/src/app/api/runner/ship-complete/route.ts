import { completeShipTransaction } from "@shipqueue/db";
import { getWebDbClient } from "../../../../lib/db";
import { authenticateRunner, jsonResponse, parseJsonBody } from "../../../../lib/auth";
import { assertRunnerOwnsRun, shipCompleteBodySchema } from "../../../../lib/runner-service";

export const dynamic = "force-dynamic";

export async function POST(request: Request): Promise<Response> {
  const { db } = getWebDbClient();
  const runner = await authenticateRunner(db, request);
  if (!runner) {
    return jsonResponse(401, { code: "UNAUTHORIZED", error: "Invalid or missing runner token" });
  }

  const parsed = await parseJsonBody(request, shipCompleteBodySchema);
  if (!parsed.ok) return parsed.response;

  const ownership = await assertRunnerOwnsRun(
    db,
    runner.id,
    parsed.data.run_id,
    parsed.data.project_id
  );
  if (!ownership.ok) {
    return jsonResponse(ownership.status, { code: ownership.code, error: ownership.error });
  }

  try {
    const res = await completeShipTransaction(db, {
      runId: parsed.data.run_id,
      projectId: parsed.data.project_id,
      packageId: parsed.data.package_id,
      rollbackTargetSha: parsed.data.rollback_target_sha
    });
    return jsonResponse(200, {
      run_id: res.runId,
      package_id: res.packageId,
      staging_lock_released: res.stagingLockReleased
    });
  } catch (err) {
    return jsonResponse(409, {
      code: "SHIP_COMPLETE_REJECTED",
      error: err instanceof Error ? err.message : "Unable to complete ship transaction"
    });
  }
}
