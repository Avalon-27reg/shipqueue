import path from "node:path";
import { fileURLToPath } from "node:url";
import { NextResponse } from "next/server";
import { resolveRuntimeGitSha } from "@shipqueue/contracts/runtime-git-sha";
import { pingDatabase } from "./db";

function getModuleDir(): string {
  try {
    return path.dirname(fileURLToPath(import.meta.url));
  } catch {
    return process.cwd();
  }
}

export async function buildHealthResponse(
  ping: () => Promise<void> = pingDatabase
): Promise<Response> {
  const gitSha = resolveRuntimeGitSha({
    startDirs: [process.cwd(), getModuleDir()]
  });
  try {
    await ping();
    return NextResponse.json({ status: "ok", db: "ok", git_sha: gitSha }, { status: 200 });
  } catch {
    return NextResponse.json({ status: "error", db: "error", git_sha: gitSha }, { status: 503 });
  }
}
