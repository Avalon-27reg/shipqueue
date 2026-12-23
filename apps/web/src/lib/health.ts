import { NextResponse } from "next/server";
import { pingDatabase } from "./db";

export async function buildHealthResponse(
  ping: () => Promise<void> = pingDatabase
): Promise<Response> {
  try {
    await ping();
    return NextResponse.json({ status: "ok", db: "ok" }, { status: 200 });
  } catch {
    return NextResponse.json({ status: "error", db: "error" }, { status: 503 });
  }
}
