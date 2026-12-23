import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const scriptPath = path.resolve(__dirname, "../oss-hygiene-check.mjs");

const tempDirs: string[] = [];

function createTempRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "shipqueue-hygiene-test-"));
  tempDirs.push(dir);
  execFileSync("git", ["init", "-b", "main"], { cwd: dir, stdio: "pipe" });
  execFileSync("git", ["config", "user.name", "Test Bot"], { cwd: dir, stdio: "pipe" });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir, stdio: "pipe" });
  return dir;
}

function runHygieneScript(
  args: string[],
  envOverrides: Record<string, string | undefined> = {}
) {
  const env: Record<string, string | undefined> = {
    ...process.env,
    OSS_FORBIDDEN_PATTERNS: "",
    ...envOverrides
  };
  return spawnSync(process.execPath, [scriptPath, ...args], {
    encoding: "utf8",
    env
  });
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("oss-hygiene-check.mjs", () => {
  it("fails on absolute home path fixture in working tree", () => {
    const dir = createTempRepo();
    const leak = ["", "home", "alice", "private-key"].join("/");
    fs.writeFileSync(path.join(dir, "notes.txt"), `config path: ${leak}\n`);

    const licensesFile = path.join(dir, "licenses.json");
    fs.writeFileSync(licensesFile, JSON.stringify({ MIT: [{ name: "zod", license: "MIT" }] }));

    const res = runHygieneScript(["--root", dir, "--licenses-json", licensesFile]);
    expect(res.status).not.toBe(0);
    expect(res.stdout + res.stderr).toContain("OSS_HYGIENE_VERDICT=FAIL");
  });

  it("fails on OSS_FORBIDDEN_PATTERNS match", () => {
    const dir = createTempRepo();
    const secretMarker = ["ACME", "INTERNAL", "TOKEN"].join("_");
    fs.writeFileSync(path.join(dir, "readme.md"), `marker=${secretMarker}\n`);

    const licensesFile = path.join(dir, "licenses.json");
    fs.writeFileSync(licensesFile, JSON.stringify({ MIT: [{ name: "zod", license: "MIT" }] }));

    const res = runHygieneScript(["--root", dir, "--licenses-json", licensesFile], {
      OSS_FORBIDDEN_PATTERNS: secretMarker
    });
    expect(res.status).not.toBe(0);
    expect(res.stdout + res.stderr).toContain("OSS_HYGIENE_VERDICT=FAIL");
  });

  it("fails --full-history when a forbidden string was added in commit 1 and removed in commit 2", () => {
    const dir = createTempRepo();
    const leakedToken = ["PRIVATE", "HOST", "MARKER"].join("_");
    const targetFile = path.join(dir, "config.txt");

    fs.writeFileSync(targetFile, `leak=${leakedToken}\n`);
    execFileSync("git", ["add", "config.txt"], { cwd: dir, stdio: "pipe" });
    execFileSync("git", ["commit", "-m", "commit 1 with leak"], { cwd: dir, stdio: "pipe" });
    const commit1Sha = execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: dir,
      encoding: "utf8"
    }).trim();

    fs.writeFileSync(targetFile, "clean=true\n");
    execFileSync("git", ["add", "config.txt"], { cwd: dir, stdio: "pipe" });
    execFileSync("git", ["commit", "-m", "commit 2 removes leak"], { cwd: dir, stdio: "pipe" });

    const licensesFile = path.join(dir, "licenses.json");
    fs.writeFileSync(licensesFile, JSON.stringify({ MIT: [{ name: "zod", license: "MIT" }] }));

    // Working tree is clean
    const wtRes = runHygieneScript(["--root", dir, "--licenses-json", licensesFile], {
      OSS_FORBIDDEN_PATTERNS: leakedToken
    });
    expect(wtRes.status).toBe(0);
    expect(wtRes.stdout).toContain("OSS_HYGIENE_VERDICT=PASS");

    // Full history catches commit 1!
    const histRes = runHygieneScript(
      ["--root", dir, "--full-history", "--licenses-json", licensesFile],
      { OSS_FORBIDDEN_PATTERNS: leakedToken }
    );
    expect(histRes.status).not.toBe(0);
    expect(histRes.stdout + histRes.stderr).toContain(commit1Sha);
    expect(histRes.stdout + histRes.stderr).toContain("OSS_HYGIENE_VERDICT=FAIL");
  });

  it("fails on GPL-3.0 and AGPL-3.0 licenses and passes on permissive allowlist", () => {
    const dir = createTempRepo();
    fs.writeFileSync(path.join(dir, "index.txt"), "hello open source\n");
    execFileSync("git", ["add", "index.txt"], { cwd: dir, stdio: "pipe" });
    execFileSync("git", ["commit", "-m", "clean commit"], { cwd: dir, stdio: "pipe" });

    const gplLicenses = path.join(dir, "gpl.json");
    fs.writeFileSync(
      gplLicenses,
      JSON.stringify({
        MIT: [{ name: "zod", license: "MIT" }],
        "GPL-3.0": [{ name: "bad-gpl-pkg", license: "GPL-3.0" }]
      })
    );
    const gplRes = runHygieneScript(["--root", dir, "--licenses-json", gplLicenses]);
    expect(gplRes.status).not.toBe(0);
    expect(gplRes.stdout + gplRes.stderr).toContain("bad-gpl-pkg");
    expect(gplRes.stdout + gplRes.stderr).toContain("OSS_HYGIENE_VERDICT=FAIL");

    const agplLicenses = path.join(dir, "agpl.json");
    fs.writeFileSync(
      agplLicenses,
      JSON.stringify({
        "AGPL-3.0-only": [{ name: "bad-agpl-pkg", license: "AGPL-3.0-only" }]
      })
    );
    const agplRes = runHygieneScript(["--root", dir, "--licenses-json", agplLicenses]);
    expect(agplRes.status).not.toBe(0);
    expect(agplRes.stdout + agplRes.stderr).toContain("bad-agpl-pkg");

    const goodLicenses = path.join(dir, "good.json");
    fs.writeFileSync(
      goodLicenses,
      JSON.stringify({
        MIT: [{ name: "zod", license: "MIT" }],
        "(MIT OR Apache-2.0)": [{ name: "dual-pkg", license: "(MIT OR Apache-2.0)" }],
        "BSD-3-Clause": [{ name: "bsd-pkg", license: "BSD-3-Clause" }]
      })
    );
    const goodRes = runHygieneScript([
      "--root",
      dir,
      "--full-history",
      "--licenses-json",
      goodLicenses
    ]);
    expect(goodRes.status).toBe(0);
    expect(goodRes.stdout).toContain("OSS_HYGIENE_VERDICT=PASS");
  });

  it("allows importing isLicenseAllowed without triggering CLI main() or process.exit", async () => {
    const mod = (await import("../oss-hygiene-check.mjs")) as {
      isLicenseAllowed: (raw: string) => boolean;
    };
    expect(mod.isLicenseAllowed("MIT")).toBe(true);
    expect(mod.isLicenseAllowed("(MIT OR Apache-2.0)")).toBe(true);
    expect(mod.isLicenseAllowed("GPL-3.0")).toBe(false);
    expect(mod.isLicenseAllowed("AGPL-3.0-only")).toBe(false);
  });
});
