import { MAX_PORTAL_MULTIPART_BYTES } from "@shipqueue/contracts";
import { portalUploadSemaphore, readBodyWithByteLimit } from "../../../../../lib/body-limit";
import { getWebDbClient } from "../../../../../lib/db";
import {
  portalJsonResponse,
  resolvePortalViewer,
  verifyPortalMutationHeaders
} from "../../../../../lib/portal-auth";
import {
  createPortalItem,
  getProjectBySlug,
  listPortalItems,
  type RawPortalUploadFile
} from "../../../../../lib/portal-service";

export const dynamic = "force-dynamic";

const MAX_JSON_ITEM_BYTES = 128 * 1024;

export async function GET(
  request: Request,
  context: { params: Promise<{ slug: string }> }
): Promise<Response> {
  const { db } = getWebDbClient();
  const { slug } = await context.params;
  const project = await getProjectBySlug(db, slug);
  if (!project || project.portalAccessMode === "disabled") {
    return portalJsonResponse(404, { code: "PORTAL_NOT_FOUND", error: "Portal not found" });
  }

  const auth = await resolvePortalViewer(db, request, project, {
    allowAdminBypassTeamGate: true
  });
  if (!auth.ok) {
    return portalJsonResponse(auth.status, { code: auth.code, error: auth.error });
  }

  const url = new URL(request.url);
  const rawTab = url.searchParams.get("tab");
  const tab = rawTab === "mine" ? "mine" : "ideas";
  const rawSort = url.searchParams.get("sort");
  const sort = rawSort === "newest" ? "newest" : "votes";
  const rawLimit = Number(url.searchParams.get("limit") ?? "50");
  const limit = Number.isFinite(rawLimit) ? rawLimit : 50;

  const data = await listPortalItems(db, project, auth.viewer, { tab, sort, limit });
  return portalJsonResponse(200, data);
}

export async function POST(
  request: Request,
  context: { params: Promise<{ slug: string }> }
): Promise<Response> {
  const headerCheck = verifyPortalMutationHeaders(request);
  if (!headerCheck.ok) {
    return portalJsonResponse(headerCheck.status, {
      code: headerCheck.code,
      error: headerCheck.error
    });
  }

  const { db } = getWebDbClient();
  const { slug } = await context.params;
  const project = await getProjectBySlug(db, slug);
  if (!project || project.portalAccessMode === "disabled") {
    return portalJsonResponse(404, { code: "PORTAL_NOT_FOUND", error: "Portal not found" });
  }

  const auth = await resolvePortalViewer(db, request, project, {
    mintPublicCookieIfMissing: true,
    allowAdminBypassTeamGate: true
  });
  if (!auth.ok || !auth.viewer) {
    return portalJsonResponse(auth.ok ? 401 : auth.status, {
      code: auth.ok ? "PORTAL_UNAUTHORIZED" : auth.code,
      error: auth.ok ? "Authentication required" : auth.error
    });
  }

  const viewer = auth.viewer;
  const extraHeaders: Record<string, string> = {};
  if (viewer.setCookieHeader) {
    extraHeaders["Set-Cookie"] = viewer.setCookieHeader;
  }

  const rawContentType = request.headers.get("content-type") ?? "";
  const contentType = rawContentType.toLowerCase();

  let rawInput: Record<string, unknown>;
  const rawFiles: RawPortalUploadFile[] = [];

  if (contentType.includes("multipart/form-data")) {
    const parsedMultipart = await portalUploadSemaphore.run(async () => {
      const bodyRead = await readBodyWithByteLimit(request, MAX_PORTAL_MULTIPART_BYTES);
      if (!bodyRead.ok) {
        return {
          ok: false as const,
          response: portalJsonResponse(413, {
            code: "PAYLOAD_TOO_LARGE",
            error: `Upload exceeds maximum size of ${MAX_PORTAL_MULTIPART_BYTES} bytes`
          })
        };
      }

      let formData: FormData;
      try {
        const boundedResponse = new Response(new Uint8Array(bodyRead.bytes), {
          headers: { "content-type": rawContentType }
        });
        formData = await boundedResponse.formData();
      } catch {
        return {
          ok: false as const,
          response: portalJsonResponse(400, {
            code: "INVALID_MULTIPART",
            error: "Failed to parse multipart/form-data body"
          })
        };
      }

      const readStr = (key: string): string | undefined => {
        const v = formData.get(key);
        return typeof v === "string" ? v : undefined;
      };

      const inputObj: Record<string, unknown> = {
        kind: readStr("kind") ?? "",
        title: readStr("title") ?? "",
        body: readStr("body") ?? ""
      };
      const sourceScreen = readStr("source_screen");
      if (sourceScreen !== undefined && sourceScreen !== "") {
        inputObj.source_screen = sourceScreen;
      }
      const sourceVersion = readStr("source_version");
      if (sourceVersion !== undefined && sourceVersion !== "") {
        inputObj.source_version = sourceVersion;
      }
      const severity = readStr("severity");
      if (severity !== undefined && severity !== "") {
        inputObj.severity = severity;
      }

      const files: RawPortalUploadFile[] = [];
      for (const fieldName of ["files", "file"]) {
        for (const entry of formData.getAll(fieldName)) {
          if (typeof entry !== "string") {
            const arr = new Uint8Array(await entry.arrayBuffer());
            files.push({ bytes: arr, name: entry.name });
          }
        }
      }

      return { ok: true as const, inputObj, files };
    });

    if (!parsedMultipart.ok) {
      return parsedMultipart.response;
    }
    rawInput = parsedMultipart.inputObj;
    rawFiles.push(...parsedMultipart.files);
  } else {
    const bodyRead = await readBodyWithByteLimit(request, MAX_JSON_ITEM_BYTES);
    if (!bodyRead.ok) {
      return portalJsonResponse(413, {
        code: "PAYLOAD_TOO_LARGE",
        error: "Request body is too large"
      });
    }
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(bodyRead.bytes.toString("utf8"));
    } catch {
      return portalJsonResponse(400, {
        code: "INVALID_JSON",
        error: "Invalid JSON request body"
      });
    }
    if (!parsedJson || typeof parsedJson !== "object" || Array.isArray(parsedJson)) {
      return portalJsonResponse(400, {
        code: "INVALID_JSON",
        error: "Request body must be a JSON object"
      });
    }
    rawInput = parsedJson as Record<string, unknown>;
  }

  const result = await createPortalItem(db, request, project, viewer, rawInput, rawFiles);
  if (!result.ok) {
    if (result.retryAfterSec) {
      extraHeaders["Retry-After"] = String(result.retryAfterSec);
    }
    return portalJsonResponse(
      result.status,
      {
        code: result.code,
        error: result.error,
        ...(result.details ?? {})
      },
      extraHeaders
    );
  }

  return portalJsonResponse(
    201,
    {
      item: result.item,
      attachments_dropped_quota: result.attachments_dropped_quota
    },
    extraHeaders
  );
}
