#!/usr/bin/env node
// floor-guard.mjs - deterministic guard verifying that tests, linters, type checks,
// and constraints were not silently weakened or bypassed in a git diff.
//
// Based on floor-guard from addyosmani/agent-skills (MIT License, Copyright (c) 2025 Addy Osmani),
// adapted for ShipQueue with --base / <range> support, origin/main -> HEAD fallback,
// sanitized git env with core.hooksPath=/dev/null, and fail-closed exit code 2.
//
// Usage:
//   node scripts/floor-guard.mjs                        diff merge-base..working tree (+ untracked code)
//   node scripts/floor-guard.mjs --base <ref>           explicit base ref against working tree
//   node scripts/floor-guard.mjs --base <ref> --head <sha>  frozen diff merge-base..sha
//   node scripts/floor-guard.mjs <baseRef>...<headRef>  explicit range (e.g. origin/main...HEAD)
//
// Exit codes:
//   0 - clean (no floor-lowering patterns detected)
//   2 - floor lowered OR unable to verify (fail-closed)
import { execFileSync } from "node:child_process";

const GIT_ENV_ALLOWLIST = [
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "TZ",
  "TERM",
  "TMPDIR"
];

function buildGitEnv() {
  const env = { GIT_TERMINAL_PROMPT: "0" };
  for (const key of GIT_ENV_ALLOWLIST) {
    if (process.env[key] !== undefined) {
      env[key] = process.env[key];
    }
  }
  if (!env.PATH) {
    env.PATH = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";
  }
  return env;
}

const GIT_ENV = buildGitEnv();
const GITC = [
  "-c", "core.hooksPath=/dev/null",
  "-c", "core.fsmonitor=false",
  "-c", "core.quotePath=false",
  "-c", "color.ui=never",
  "-c", "color.diff=never",
  "-c", "diff.noprefix=false",
  "-c", "diff.mnemonicPrefix=false",
  "-c", "diff.relative=false"
];
const DIFF = [
  ...GITC,
  "diff",
  "--no-color",
  "--src-prefix=a/",
  "--dst-prefix=b/",
  "--unified=0",
  "--text",
  "--no-ext-diff",
  "--no-textconv"
];

const git = (args, { diffExit = false } = {}) => {
  try {
    return execFileSync("git", args, {
      encoding: "utf8",
      env: GIT_ENV,
      stdio: ["ignore", "pipe", "pipe"],
      maxBuffer: 256 * 1024 * 1024
    });
  } catch (e) {
    return diffExit && e.status === 1 && typeof e.stdout === "string" ? e.stdout : null;
  }
};

const bail = (msg) => {
  console.error("floor-guard: UNCHECKED - " + msg);
  process.exit(2);
};

function parseCliArgs(argv) {
  let base = null;
  let head = null;
  const positional = [];

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === "--base") {
      base = argv[i + 1] ?? null;
      i += 1;
    } else if (token.startsWith("--base=")) {
      base = token.slice("--base=".length);
    } else if (token === "--head") {
      head = argv[i + 1] ?? null;
      i += 1;
    } else if (token.startsWith("--head=")) {
      head = token.slice("--head=".length);
    } else if (!token.startsWith("-")) {
      positional.push(token);
    }
  }

  if (positional.length > 0) {
    const range = positional[0];
    if (range.includes("...")) {
      const [b, h] = range.split("...");
      if (b) base = b;
      if (h) head = h;
    } else if (range.includes("..")) {
      const [b, h] = range.split("..");
      if (b) base = b;
      if (h) head = h;
    } else if (!base) {
      base = range;
    }
  }

  return { base, head };
}

const top = git([...GITC, "rev-parse", "--show-toplevel"])?.trim();
if (!top) bail("not inside a git repository");
process.chdir(top);

const parsedArgs = parseCliArgs(process.argv.slice(2));
let base = parsedArgs.base;
const head = parsedArgs.head;

if (!base) {
  const hasOriginMain = git([...GITC, "rev-parse", "--verify", "--quiet", "origin/main"]);
  base = hasOriginMain ? "origin/main" : "HEAD";
}

const mergeBase = git([...GITC, "merge-base", base, head || "HEAD"])?.trim();
if (!mergeBase) bail("no common merge-base with " + base + (head ? " for " + head : ""));

const DEFAULT_IGNORE = [
  "**/node_modules/**",
  "**/vendor/**",
  "**/dist/**",
  "**/build/**",
  "**/.next/**",
  "**/*.min.js",
  "**/.idea/**",
  "**/.vscode/**",
  "**/*.lock",
  "**/pnpm-lock.yaml",
  "**/package-lock.json",
  "**/go.sum"
];

const ignoreFile = git([...GITC, "show", `${mergeBase}:.constraintsignore`]) ?? "";
const globs = DEFAULT_IGNORE.concat(
  ignoreFile
    .split("\n")
    .map((s) => s.trim())
    .filter((s) => s && !s.startsWith("#"))
);

const DOUBLE_STAR_SLASH = "__SQ_DSTAR_SLASH__";
const DOUBLE_STAR = "__SQ_DSTAR__";
const globRe = (g) =>
  new RegExp(
    "^" +
      g
        .replace(/[.+^${}()|[\]\\]/g, "\\$&")
        .replace(/\*\*\//g, DOUBLE_STAR_SLASH)
        .replace(/\*\*/g, DOUBLE_STAR)
        .replace(/\*/g, "[^/]*")
        .replace(/\?/g, "[^/]")
        .replaceAll(DOUBLE_STAR_SLASH, "(?:.*/)?")
        .replaceAll(DOUBLE_STAR, ".*") +
      "$"
  );

const ignoreRes = globs.map(globRe);
const ignored = (f) => ignoreRes.some((re) => re.test(f));
const CODE = /\.(m?[jt]sx?|cjs|cts|py|go|rs|java|kt|rb|php|sh|bash|json|ya?ml|toml)$/;
const isCode = (f) => CODE.test(f) && !ignored(f);

let diff;
const hiddenInIndex = [];
if (head) {
  diff = git([...DIFF, mergeBase, head, "--"]);
  if (diff === null) bail("failed to compute diff " + mergeBase + ".." + head);
} else {
  const tracked = git([...DIFF, mergeBase, "--"]);
  if (tracked === null) bail("failed to compute diff from " + mergeBase);

  const untrackedFiles = git([...GITC, "ls-files", "-z", "--others", "--exclude-per-directory=.gitignore"]);
  if (untrackedFiles === null) bail("failed to list untracked files");

  const untracked = untrackedFiles
    .split("\0")
    .filter(Boolean)
    .filter((f) => isCode(f) || /(^|\/)\.(constraintsignore|gitignore)$/.test(f))
    .map((f) => {
      const d = git([...DIFF, "--no-index", "/dev/null", f], { diffExit: true });
      if (d === null) bail("failed to compute diff for new file " + f);
      return d;
    })
    .join("\n");

  diff = tracked + "\n" + untracked;

  const flagged = git([...GITC, "ls-files", "-v", "-z"]);
  if (flagged === null) bail("failed to read index flags");
  for (const e of flagged.split("\0").filter(Boolean)) {
    const tag = e[0];
    const f = e.slice(2);
    if ((tag === "S" || /[a-z]/.test(tag)) && isCode(f)) hiddenInIndex.push(f);
  }
}

const added = [];
const removed = [];
const deleted = [];

const unquote = (s) => {
  if (!s.startsWith('"') || !s.endsWith('"')) return s;
  const bytes = [];
  const body = Buffer.from(s.slice(1, -1), "utf8");
  for (let i = 0; i < body.length; i += 1) {
    if (body[i] !== 0x5c) {
      bytes.push(body[i]);
      continue;
    }
    const c = String.fromCharCode(body[++i]);
    if (/[0-7]/.test(c)) {
      bytes.push(parseInt(String.fromCharCode(body[i], body[i + 1], body[i + 2]), 8));
      i += 2;
    } else {
      bytes.push(
        { n: 10, t: 9, r: 13, '"': 34, "\\": 92, a: 7, b: 8, f: 12, v: 11 }[c] ?? c.charCodeAt(0)
      );
    }
  }
  return Buffer.from(bytes).toString("utf8");
};

const pathOf = (s) => unquote(s.replace(/\t$/, "")).replace(/^[ab]\//, "");
let file = "";
let oldFile = "";
let inHeader = false;
let newLine = 0;
let oldLine = 0;

for (const line of diff.split("\n")) {
  if (line.startsWith("diff ")) {
    inHeader = true;
  } else if (line.startsWith("@@")) {
    inHeader = false;
    const m = line.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)/);
    if (m) {
      oldLine = Number(m[1]);
      newLine = Number(m[2]);
    }
  } else if (inHeader) {
    if (line.startsWith("--- ")) {
      oldFile = pathOf(line.slice(4));
    } else if (line.startsWith("+++ ")) {
      const newFile = pathOf(line.slice(4));
      file = newFile === "/dev/null" ? oldFile : newFile;
      if (newFile === "/dev/null") deleted.push(file);
    }
  } else if (line.startsWith("+")) {
    added.push({ file, line: newLine++, text: line.slice(1) });
  } else if (line.startsWith("-")) {
    removed.push({ file, line: oldLine++, text: line.slice(1) });
  }
}

const findings = [];
const notes = [];
const mask = (t) => t.trim().replace(/[A-Za-z0-9_\-+=]{32,}/g, "***").slice(0, 120);
const flag = (rule, f, ln, text) => findings.push({ rule, file: f, line: ln, text: mask(text) });
const note = (rule, f, ln, text) => notes.push({ rule, file: f, line: ln, text: mask(text) });

const isTest = (f) =>
  /\.(test|spec)\.|_test\.|(^|\/)test_|(^|\/)smoke-[^/]*$|(^|\/)(e2e|__tests__|tests?)\//.test(f);
const isConstraints = (f) => /CONSTRAINTS\.md$/.test(f);
const isCheckerConfig = (f) =>
  /(^|\/)(tsconfig[^/]*\.json|\.?eslint[^/]*|biome\.jsonc?|\.golangci\.ya?ml|pyproject\.toml|setup\.cfg|\.flake8|ruff\.toml|\.ruff\.toml)$/.test(
    f
  );
const isScriptHost = (f) =>
  /(^|\/)(package\.json|Makefile|[^/]*\.sh|\.github\/workflows\/[^/]+\.ya?ml|turbo\.json)$/.test(
    f
  );

// Patterns built dynamically so this script itself never triggers false positives on its own diff.
const SUPPRESSIONS = new RegExp(
  [
    "@" + "ts-ignore",
    "@" + "ts-nocheck",
    "@" + "ts-expect-error",
    "eslint" + "-disable",
    "biome" + "-ignore",
    "#\\s*" + "noqa",
    "#\\s*type:\\s*" + "ignore",
    "#\\s*pylint:\\s*" + "disable",
    "\\/\\/\\s*" + "nolint",
    "@" + "SuppressWarnings",
    "istanbul " + "ignore",
    "c8 " + "ignore",
    "no" + "semgrep",
    "gitleaks:" + "allow",
    "Stryker " + "disable"
  ].join("|")
);
const TS_EXPECT_ERROR_RE = new RegExp("@" + "ts-expect-error", "g");

const SKIPS = new RegExp(
  [
    "\\.(skip|todo|only)\\s*\\(",
    "\\b" + "xit\\(",
    "\\b" + "xdescribe\\(",
    "\\b" + "fit\\(",
    "\\b" + "fdescribe\\(",
    "@pytest\\.mark\\." + "skip",
    "pytest\\." + "skip\\(",
    "@unittest\\." + "skip",
    "\\bt\\.Skip(f|Now)?\\("
  ].join("|")
);

const ENV_SKIP =
  /\.skipIf\(|\.runIf\(|\.skip\(\s*[^'"`\s)]|\bt\.Skip(f|Now)?\(\s*["'`][^"'`]*(unavailable|not available|not installed|short mode|-short|integration|requires?|needs?|not supported|posix|root|windows|darwin|linux|\bci\b|env|symlink|permission|privileg|network|docker|git\b)/i;

const ASSERTION =
  /\b(expect\w*|assert\w*|should|check|ok)\s*\(|\bt\.(Error|Errorf|Fatal|Fatalf)\(|\brequire\.\w+\(|\bassert\b/;

const STUBS = new RegExp(
  [
    "throw new (Error|NotImplemented\\w*)\\(.*([Nn]ot " + "implemented|не " + "реализован)",
    "catch\\s*\\(\\s*\\w*\\s*\\)\\s*\\{\\s*\\}",
    "catch\\s*\\{\\s*\\}",
    "\\bpanic\\(\\s*\"(not " + "implemented|TO" + "DO|unimplemented)",
    "raise NotImplemented" + "Error",
    "except(\\s+[\\w.]+)?(\\s+as\\s+\\w+)?\\s*:\\s*pass\\b",
    "\\bpass\\s*#\\s*stub"
  ].join("|")
);

const TODO_RE = new RegExp("\\b(" + "TO" + "DO|FIX" + "ME|XX" + "X)\\b");

const WEAK_CONFIG = new RegExp(
  [
    "\"(strict|noImplicitAny|strictNullChecks|noUnusedLocals|noUnusedParameters)\"\\s*:\\s*false",
    "[\"'][\\w@/-]+[\"']\\s*:\\s*\\[?\\s*([\"']off[\"']|0)\\s*[,\\]}]",
    "[\"'][\\w@/-]+[\"']\\s*:\\s*\\[?\\s*([\"']off[\"']|0)\\s*$"
  ].join("|")
);

const ALWAYS_GREEN = new RegExp(
  [
    "(test|lint|tsc|typecheck|check|vet|smoke)[^\\n]*(\\|\\|\\s*(true\\b|exit 0\\b|:(\\s|$|[\"']))|--passWithNo" +
      "Tests|--no-" +
      "verify)",
    "continue-on-error:\\s*true"
  ].join("|")
);

for (const { file: f, line: ln, text } of added) {
  if (isConstraints(f) && /^\| *(W|E)\d+ *\|/.test(text)) flag("new-exception", f, ln, text);
  if (/(^|\/)\.constraintsignore$/.test(f) && text.trim() && !text.trim().startsWith("#")) {
    flag("ignore-widened", f, ln, text);
  }
  if (/(^|\/)\.gitignore$/.test(f) && text.trim() && !text.trim().startsWith("#")) {
    note("gitignore-widened", f, ln, text);
  }
  if (!isCode(f)) continue;

  if (
    SUPPRESSIONS.test(text) &&
    !(isTest(f) && TS_EXPECT_ERROR_RE.test(text) && !SUPPRESSIONS.test(text.replace(TS_EXPECT_ERROR_RE, "")))
  ) {
    flag("silenced-checker", f, ln, text);
  }
  if (STUBS.test(text)) flag("unfinished-work", f, ln, text);
  if (isTest(f) && SKIPS.test(text)) {
    if (ENV_SKIP.test(text)) note("env-skip", f, ln, text);
    else flag("test-made-easier", f, ln, text);
  }
  if (isCheckerConfig(f) && WEAK_CONFIG.test(text)) flag("checker-config-weakened", f, ln, text);
  if (isScriptHost(f) && ALWAYS_GREEN.test(text)) flag("check-forced-green", f, ln, text);
  if (TODO_RE.test(text)) note("todo-added", f, ln, text);
}

for (const f of hiddenInIndex) {
  flag("index-hidden", f, 0, "file marked assume-unchanged or skip-worktree");
}

for (const f of deleted) {
  if (isTest(f) && isCode(f)) flag("test-deleted", f, 0, "test file deleted");
}

const delta = new Map();
for (const { file: f, text } of removed) {
  if (isTest(f) && isCode(f) && !deleted.includes(f) && ASSERTION.test(text)) {
    delta.set(f, (delta.get(f) || 0) - 1);
  }
}
for (const { file: f, text } of added) {
  if (delta.has(f) && ASSERTION.test(text)) {
    delta.set(f, delta.get(f) + 1);
  }
}
for (const [f, d] of delta) {
  if (d < 0) {
    const sample = removed.find((r) => r.file === f && ASSERTION.test(r.text));
    flag("assertion-removed", f, sample?.line ?? 0, `assertions decreased by ${-d}: ${sample?.text ?? ""}`);
  }
}

const ruleKey = (t) => {
  const s = t.trim();
  if (s.startsWith("|")) return s.split("|").map((c) => c.trim()).filter(Boolean)[0] ?? "";
  if (/^[-*] /.test(s)) return s.slice(2).split(":")[0].trim();
  return null;
};
const isException = (t) => /^\| *(W|E)\d+ *\|/.test(t.trim());
const MIN_BEFORE = /(>=|>|≥|at least|minimum|\bmin\b|no less than|not fall|not drop)\s*$/;
const MAX_BEFORE = /(<=|<|≤|at most|maximum|\bmax\b|no more than|under|below|not grow|not exceed)\s*$/;
const MIN_AFTER = /^\s*\S*\s*(or more|or higher|must not fall|must not drop)/;
const MAX_AFTER = /^\s*\S*\s*(or less|or lower|must not grow|must not exceed)/;
const thresholds = (t) => {
  const out = [];
  const re = /\d+(?:\.\d+)?/g;
  let m;
  while ((m = re.exec(t))) {
    const before = t.slice(Math.max(0, m.index - 24), m.index).toLowerCase();
    const after = t.slice(m.index + m[0].length, m.index + m[0].length + 40).toLowerCase();
    const dir =
      MIN_BEFORE.test(before) || MIN_AFTER.test(after)
        ? "min"
        : MAX_BEFORE.test(before) || MAX_AFTER.test(after)
          ? "max"
          : null;
    out.push({ n: Number(m[0]), dir });
  }
  return out;
};

const removedRules = removed.filter((l) => isConstraints(l.file) && ruleKey(l.text) !== null);
const addedRules = added.filter((l) => isConstraints(l.file) && ruleKey(l.text) !== null);
for (const r of removedRules) {
  const a = addedRules.find((x) => ruleKey(x.text) === ruleKey(r.text));
  if (!a) {
    if (!isException(r.text)) flag("rule-removed", r.file, r.line, r.text);
    continue;
  }
  const was0 = thresholds(r.text);
  const now0 = thresholds(a.text);
  let verdict = null;
  for (const dir of ["min", "max", null]) {
    const was = was0.filter((x) => x.dir === dir);
    const now = now0.filter((x) => x.dir === dir);
    was.forEach((b, i) => {
      const n = now[i];
      if (verdict) return;
      if (!n) verdict = "threshold-removed";
      else if (n.n === b.n) return;
      else if (dir === "min" ? n.n < b.n : dir === "max" ? n.n > b.n : true) {
        verdict = dir ? "threshold-loosened" : "threshold-changed";
      }
    });
  }
  if (verdict) flag(verdict, r.file, r.line, r.text + "  ->  " + a.text);
}

const where = (x) => x.file + (x.line ? ":" + x.line : "");
const scope = head ? `${mergeBase.slice(0, 8)}..${head}` : `${mergeBase.slice(0, 8)}..working-tree`;
for (const n of notes) {
  console.log(`  note [${n.rule}] ${where(n)}: ${n.text}`);
}

if (findings.length === 0) {
  console.log(`floor-guard: PASS (${scope})`);
  process.exitCode = 0;
} else {
  console.error(`floor-guard: FAIL - ${findings.length} finding(s) (${scope}):`);
  for (const f of findings) {
    console.error(`  [${f.rule}] ${where(f)}: ${f.text}`);
  }
  process.exitCode = 2;
}
