import { z } from "zod";
import { authenticateCli, jsonResponse, parseJsonBody } from "../../../../../lib/auth";
import { getWebDbClient } from "../../../../../lib/db";
import { cancelQueuedPackage } from "../../../../../lib/portal-service";

export const dynamic = "force-dynamic";

const cliCancelPackageSchema = z
  .union([
    z.object({ package_id: z.string().uuid() }).strict(),
    z
      .object({
        project_slug: z
          .string()
          .trim()
          .min(1)
          .regex(/^[a-z0-9-]+$/),
        package_key: z.string().trim().min(1)
      })
      .strict()
  ]);

export async function POST(request: Request): Promise<Response> {
  const auth = authenticateCli(request);
  if (!auth.ok) {
    return jsonResponse(auth.status, { code: auth.code, error: auth.error });
  }

  const parsed = await parseJsonBody(request, cliCancelPackageSchema);
  if (!parsed.ok) return parsed.response;

  const { db } = getWebDbClient();
  const lookup =
    "package_id" in parsed.data
      ? { packageId: parsed.data.package_id }
      : { projectSlug: parsed.data.project_slug, packageKey: parsed.data.package_key };

  const result = await cancelQueuedPackage(db, lookup);
  if (!result.ok) {
    return jsonResponse(result.status, { code: result.code, error: result.error });
  }

  return jsonResponse(200, {
    package: result.package,
    unlinked_item_ids: result.unlinked_item_ids
  });
}
