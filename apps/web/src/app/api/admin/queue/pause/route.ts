import { z } from "zod";
import { getWebDbClient } from "../../../../../lib/db";
import { adminJsonResponse, requireAdminAuth } from "../../../../../lib/admin-auth";
import { setQueuePausedState } from "../../../../../lib/self-improve-service";

export const dynamic = "force-dynamic";

const adminQueuePauseSchema = z
  .object({
    paused: z.boolean(),
    reason: z.string().trim().max(500).nullable().optional(),
    // Ignored if sent by client; server always forces owner:admin
    actor: z.string().optional()
  })
  .strict();

export async function POST(request: Request): Promise<Response> {
  const { db } = getWebDbClient();
  const auth = await requireAdminAuth(db, request, { requireCsrf: true });
  if (!auth.ok) return auth.response;

  let raw: unknown;
  try {
    raw = await request.json();
  } catch {
    return adminJsonResponse(400, { code: "INVALID_JSON", error: "Invalid JSON request body" });
  }

  const parsed = adminQueuePauseSchema.safeParse(raw);
  if (!parsed.success) {
    return adminJsonResponse(400, {
      code: "VALIDATION_ERROR",
      error: "Request validation failed",
      issues: parsed.error.issues
    });
  }

  const queuePaused = await setQueuePausedState(db, {
    paused: parsed.data.paused,
    actor: "owner:admin",
    reason: parsed.data.reason
  });

  return adminJsonResponse(200, { ok: true, queue_paused: queuePaused });
}
