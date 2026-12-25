import { getWebDbClient } from "../../../../../lib/db";
import { authenticateCli, jsonResponse, parseJsonBody } from "../../../../../lib/auth";
import {
  setQueuePausedBodySchema,
  setQueuePausedState
} from "../../../../../lib/self-improve-service";

export const dynamic = "force-dynamic";

export async function POST(request: Request): Promise<Response> {
  const auth = authenticateCli(request, { allowBridgeToken: true });
  if (!auth.ok) {
    return jsonResponse(auth.status, { code: auth.code, error: auth.error });
  }

  const parsed = await parseJsonBody(request, setQueuePausedBodySchema);
  if (!parsed.ok) return parsed.response;

  const { db } = getWebDbClient();
  const queuePaused = await setQueuePausedState(db, {
    paused: parsed.data.paused,
    actor: parsed.data.actor ?? auth.caller.actor,
    reason: parsed.data.reason
  });

  return jsonResponse(200, { ok: true, queue_paused: queuePaused });
}
