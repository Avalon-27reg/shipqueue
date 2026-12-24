import { describe, expect, it, vi } from "vitest";
import { buildHealthResponse } from "../lib/health";

describe("/api/health", () => {
  it("returns 200 { status: 'ok', db: 'ok', git_sha: null } when DB ping succeeds and SHIPQUEUE_GIT_SHA is unset", async () => {
    const prev = process.env.SHIPQUEUE_GIT_SHA;
    delete process.env.SHIPQUEUE_GIT_SHA;
    try {
      const ping = vi.fn().mockResolvedValue(undefined);
      const response = await buildHealthResponse(ping);
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ status: "ok", db: "ok", git_sha: null });
    } finally {
      if (prev !== undefined) process.env.SHIPQUEUE_GIT_SHA = prev;
    }
  });

  it("returns 200 with trimmed git_sha when SHIPQUEUE_GIT_SHA is set", async () => {
    const prev = process.env.SHIPQUEUE_GIT_SHA;
    process.env.SHIPQUEUE_GIT_SHA = "  deadbeef1234567890  ";
    try {
      const ping = vi.fn().mockResolvedValue(undefined);
      const response = await buildHealthResponse(ping);
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({
        status: "ok",
        db: "ok",
        git_sha: "deadbeef1234567890"
      });
    } finally {
      if (prev === undefined) delete process.env.SHIPQUEUE_GIT_SHA;
      else process.env.SHIPQUEUE_GIT_SHA = prev;
    }
  });

  it("returns 503 { status: 'error', db: 'error', git_sha } without leaking credentials when DB ping fails", async () => {
    const prev = process.env.SHIPQUEUE_GIT_SHA;
    delete process.env.SHIPQUEUE_GIT_SHA;
    try {
      const ping = vi.fn().mockRejectedValue(new Error("postgres://user:secret@host/db failed"));
      const response = await buildHealthResponse(ping);
      expect(response.status).toBe(503);
      const body = await response.json();
      expect(body).toEqual({ status: "error", db: "error", git_sha: null });
      expect(JSON.stringify(body)).not.toContain("secret");
    } finally {
      if (prev !== undefined) process.env.SHIPQUEUE_GIT_SHA = prev;
    }
  });
});
