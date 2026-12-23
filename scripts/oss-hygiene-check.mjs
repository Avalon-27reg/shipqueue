#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const ALLOWED_LICENSES = new Set([
  "MIT",
  "Apache-2.0",
  "BSD-2-Clause",
  "BSD-3-Clause",
  "ISC",
  "0BSD",
  "CC0-1.0",
  "CC-BY-4.0",
  "BlueOak-1.0.0",
  "Python-2.0",
  "Unlicense",
  "WTFPL"
]);

const BANNED_LICENSE_RE = /(?:^|[^A-Z])(?:AGPL|LGPL|GPL|SSPL|BUSL|UNKNOWN)(?:$|[^A-Z])/i;

const SKIP_PATH_SEGMENTS = new Set(["node_modules", ".next", "dist", ".git"]);
const SKIP_FILENAMES = new Set(["pnpm-lock.yaml"]);

function buildBuiltinPatterns() {
  return [
    {
      name: "abs_home_linux",
      regex: new RegExp("(?:^|[^A-Za-z0-9_])\\/" + "home\\/[A-Za-z0-9._-]+")
    },
    {
      name: "abs_home_macos",
      regex: new RegExp("(?:^|[^A-Za-z0-9_])\\/" + "Users\\/[A-Za-z0-9._-]+")
    },
    {
      name: "private_ipv4_10",
      regex: new RegExp(
        "(?:^|[^0-9.])10\\." +
          "(?:25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d)\\." +
          "(?:25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d)\\." +
          "(?:25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d)(?=$|[^0-9.])"
      )
    },
    {
      name: "private_ipv4_192",
      regex: new RegExp(
        "(?:^|[^0-9.])192\\." +
          "168\\." +
          "(?:25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d)\\." +
          "(?:25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d)(?=$|[^0-9.])"
      )
    },
    {
      name: "private_ipv4_172",
      regex: new RegExp(
        "(?:^|[^0-9.])172\\." +
          "(?:1[6-9]|2\\d|3[01])\\." +
          "(?:25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d)\\." +
          "(?:25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d)(?=$|[^0-9.])"
      )
    },
    {
      name: "telegram_bot_token",
      regex: new RegExp("\\b\\d{8,10}:[A-Za-z0-9_-]{35}\\b")
    },
    {
      name: "github_token",
      regex: new RegExp("\\b(?:gh" + "p_|github_" + "pat_)[A-Za-z0-9_]{20,}\\b")
    },
    {
      name: "ai_api_key",
      regex: new RegExp("\\b(?:sk-" + "ant-[A-Za-z0-9_-]{20,}|sk-(?:proj-)?[A-Za-z0-9_-]{20,})\\b")
    },
    {
      name: "aws_access_key",
      regex: new RegExp("\\bAK" + "IA[0-9A-Z]{16}\\b")
    },
    {
      name: "pem_private_key",
      regex: new RegExp("-----BEGIN [A-Z0-9 ]*" + "PRIVATE KEY-----")
    }
  ];
}

function shouldSkipPath(relPath) {
  const normalized = relPath.replace(/\\/g, "/");
  const parts = normalized.split("/");
  const base = parts[parts.length - 1] ?? "";
  if (SKIP_FILENAMES.has(base)) return true;
  return parts.some((segment) => SKIP_PATH_SEGMENTS.has(segment));
}

function isBinaryBuffer(buf) {
  const sampleLen = Math.min(buf.length, 8192);
  for (let i = 0; i < sampleLen; i += 1) {
    if (buf[i] === 0) return true;
  }
  return false;
}

function scanText(text, location, patterns) {
  const findings = [];
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? "";
    for (const pattern of patterns) {
      if (pattern.regex.test(line)) {
        findings.push({
          location,
          line: i + 1,
          rule: pattern.name
        });
      }
    }
  }
  return findings;
}

function runGit(rootDir, args) {
  const res = spawnSync("git", args, {
    cwd: rootDir,
    encoding: "buffer",
    maxBuffer: 64 * 1024 * 1024
  });
  if (res.error) {
    throw new Error(`git ${args.join(" ")} failed: ${res.error.message}`);
  }
  if (res.status !== 0) {
    const stderr = (res.stderr ?? Buffer.alloc(0)).toString("utf8").trim();
    throw new Error(`git ${args.join(" ")} exited with ${res.status}: ${stderr}`);
  }
  return res.stdout ?? Buffer.alloc(0);
}

function scanWorkingTree(rootDir, patterns) {
  const findings = [];
  const raw = runGit(rootDir, ["ls-files", "-z", "--cached", "--others", "--exclude-standard"]);
  const entries = raw
    .toString("utf8")
    .split("\0")
    .filter((item) => item.length > 0);

  for (const relPath of entries) {
    if (shouldSkipPath(relPath)) continue;
    const absPath = path.join(rootDir, relPath);
    let stat;
    try {
      stat = fs.lstatSync(absPath);
    } catch {
      continue;
    }
    if (!stat.isFile()) continue;

    const buf = fs.readFileSync(absPath);
    if (isBinaryBuffer(buf)) continue;
    findings.push(...scanText(buf.toString("utf8"), `worktree:${relPath}`, patterns));
  }

  return findings;
}

function scanFullGitHistory(rootDir, patterns) {
  const findings = [];
  const revListRaw = runGit(rootDir, ["rev-list", "--all"]).toString("utf8").trim();
  if (!revListRaw) {
    return findings;
  }

  const commits = revListRaw.split(/\r?\n/).filter(Boolean);
  const blobCache = new Map();

  for (const sha of commits) {
    const treeRaw = runGit(rootDir, ["ls-tree", "-r", "-z", sha]).toString("utf8");
    const entries = treeRaw.split("\0").filter(Boolean);

    for (const entry of entries) {
      const tabIdx = entry.indexOf("\t");
      if (tabIdx === -1) continue;
      const meta = entry.slice(0, tabIdx).split(/\s+/);
      const relPath = entry.slice(tabIdx + 1);
      const objType = meta[1];
      const blobSha = meta[2];
      if (objType !== "blob" || !blobSha) continue;
      if (shouldSkipPath(relPath)) continue;

      let blobFindings = blobCache.get(blobSha);
      if (blobFindings === undefined) {
        const buf = runGit(rootDir, ["cat-file", "-p", blobSha]);
        if (isBinaryBuffer(buf)) {
          blobFindings = [];
        } else {
          blobFindings = scanText(buf.toString("utf8"), blobSha, patterns);
        }
        blobCache.set(blobSha, blobFindings);
      }

      for (const hit of blobFindings) {
        findings.push({
          location: `commit:${sha}:${relPath}`,
          line: hit.line,
          rule: hit.rule
        });
      }
    }
  }

  // Also scan commit messages across all refs
  const msgRaw = runGit(rootDir, ["log", "--all", "--format=%H%x1f%B%x1e"]).toString("utf8");
  for (const record of msgRaw.split("\x1e")) {
    const trimmed = record.trim();
    if (!trimmed) continue;
    const sepIdx = trimmed.indexOf("\x1f");
    if (sepIdx === -1) continue;
    const sha = trimmed.slice(0, sepIdx).trim();
    const message = trimmed.slice(sepIdx + 1);
    findings.push(...scanText(message, `commit-msg:${sha}`, patterns));
  }

  return findings;
}

export function isLicenseAllowed(rawLicense) {
  if (typeof rawLicense !== "string") return false;
  const trimmed = rawLicense.trim();
  if (!trimmed) return false;
  if (BANNED_LICENSE_RE.test(trimmed)) return false;

  const cleaned = trimmed.replace(/[()]/g, " ").trim();
  const parts = cleaned
    .split(/\s+(?:OR|AND)\s+/i)
    .map((part) => part.trim())
    .filter(Boolean);

  if (parts.length === 0) return false;
  return parts.every((part) => ALLOWED_LICENSES.has(part));
}

function checkProdLicenses(rootDir, licensesJsonPath) {
  let rawJson;
  if (licensesJsonPath) {
    rawJson = fs.readFileSync(licensesJsonPath, "utf8");
  } else {
    const res = spawnSync("pnpm", ["licenses", "list", "--prod", "--json"], {
      cwd: rootDir,
      encoding: "utf8",
      maxBuffer: 32 * 1024 * 1024
    });
    if (res.error) {
      throw new Error(`pnpm licenses failed: ${res.error.message}`);
    }
    if (res.status !== 0) {
      throw new Error(
        `pnpm licenses exited with ${res.status}: ${(res.stderr || res.stdout || "").trim()}`
      );
    }
    rawJson = res.stdout;
  }

  let parsed;
  try {
    parsed = JSON.parse(rawJson);
  } catch (err) {
    throw new Error(`Invalid JSON from license listing: ${err instanceof Error ? err.message : err}`);
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Expected object map from pnpm licenses list --prod --json");
  }

  const keys = Object.keys(parsed);
  if (keys.length === 0) {
    throw new Error("Empty license map returned (fail-closed)");
  }

  const violations = [];
  for (const [licenseKey, entries] of Object.entries(parsed)) {
    const pkgs = Array.isArray(entries) ? entries : [];
    const keyAllowed = isLicenseAllowed(licenseKey);

    for (const pkg of pkgs) {
      const pkgName = pkg && typeof pkg === "object" && "name" in pkg ? String(pkg.name) : "unknown";
      const pkgLicense =
        pkg && typeof pkg === "object" && "license" in pkg && typeof pkg.license === "string"
          ? pkg.license
          : licenseKey;
      if (!keyAllowed || !isLicenseAllowed(pkgLicense)) {
        violations.push({
          package: pkgName,
          license: pkgLicense
        });
      }
    }

    if (pkgs.length === 0 && !keyAllowed) {
      violations.push({
        package: "<group>",
        license: licenseKey
      });
    }
  }

  return violations;
}

function parseCliArgs(argv) {
  let rootDir = process.cwd();
  let fullHistory = false;
  let licensesJsonPath = null;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--full-history") {
      fullHistory = true;
    } else if (arg === "--root") {
      const next = argv[i + 1];
      if (!next) throw new Error("--root requires a directory argument");
      rootDir = path.resolve(next);
      i += 1;
    } else if (arg === "--licenses-json") {
      const next = argv[i + 1];
      if (!next) throw new Error("--licenses-json requires a file path");
      licensesJsonPath = path.resolve(next);
      i += 1;
    } else {
      throw new Error(`Unknown CLI argument: ${arg}`);
    }
  }

  return { rootDir, fullHistory, licensesJsonPath };
}

function main() {
  try {
    const { rootDir, fullHistory, licensesJsonPath } = parseCliArgs(process.argv.slice(2));
    const patterns = buildBuiltinPatterns();

    const envPattern = (process.env.OSS_FORBIDDEN_PATTERNS ?? "").trim();
    if (envPattern.length > 0) {
      patterns.push({
        name: "env_forbidden_pattern",
        regex: new RegExp(envPattern, "i")
      });
    }

    const contentFindings = [...scanWorkingTree(rootDir, patterns)];
    if (fullHistory) {
      contentFindings.push(...scanFullGitHistory(rootDir, patterns));
    }

    const licenseViolations = checkProdLicenses(rootDir, licensesJsonPath);

    if (contentFindings.length > 0 || licenseViolations.length > 0) {
      console.error("[oss-hygiene] Violations detected:");
      for (const hit of contentFindings) {
        console.error(`  - CONTENT [${hit.rule}] ${hit.location}:${hit.line}`);
      }
      for (const v of licenseViolations) {
        console.error(`  - LICENSE [${v.license}] package=${v.package}`);
      }
      console.log("OSS_HYGIENE_VERDICT=FAIL");
      process.exit(1);
    }

    console.log(
      `[oss-hygiene] clean (mode=${fullHistory ? "full-history" : "working-tree"}, patterns=${patterns.length})`
    );
    console.log("OSS_HYGIENE_VERDICT=PASS");
    process.exit(0);
  } catch (err) {
    console.error(`[oss-hygiene] fatal error: ${err instanceof Error ? err.message : err}`);
    console.log("OSS_HYGIENE_VERDICT=FAIL");
    process.exit(1);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main();
}
