import { describe, expect, it, vi } from "vitest";
import { buildHealthResponse } from "../lib/health";

describe("/api/health", () => {
  it("returns 200 { status: 'ok', db: 'ok' } when DB ping succeeds", async () => {
    const ping = vi.fn().mockResolvedValue(undefined);
    const response = await buildHealthResponse(ping);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ status: "ok", db: "ok" });
  });

  it("returns 503 { status: 'error', db: 'error' } without leaking credentials when DB ping fails", async () => {
    const ping = vi.fn().mockRejectedValue(new Error("postgres://user:secret@host/db failed"));
    const response = await buildHealthResponse(ping);
    expect(response.status).toBe(503);
    const body = await response.json();
    expect(body).toEqual({ status: "error", db: "error" });
    expect(JSON.stringify(body)).not.toContain("secret");
  });
});
