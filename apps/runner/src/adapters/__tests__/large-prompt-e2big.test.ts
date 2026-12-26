import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createAgyAdapter } from "../agy.js";
import { createClaudeAdapter } from "../claude.js";
import { createCodexAdapter } from "../codex.js";
import { createOpenCodeAdapter } from "../opencode.js";
import { HarnessRunner } from "../../engine/harness.js";
import { createInMemoryRunnerApi, createTempGitRepoWithPlan } from "../../__tests__/test-helpers.js";

describe("Oversized prompt (>128 KiB MAX_ARG_STRLEN) E2BIG protection and AUDIT_FAILED diagnostics", () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    for (const dir of tempDirs.splice(0)) {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("1. spills >128 KiB prompts into ephemeral AGENT_HOME/tmp without Linux spawn E2BIG or dirtying cwd across all 4 CLI adapters", async () => {
    const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), "sq-e2big-test-"));
    tempDirs.push(rootDir);
    const cwd = path.join(rootDir, "clean-cwd");
    await fs.mkdir(cwd, { recursive: true });

    const binPath = path.join(rootDir, "mock-cli.mjs");
    await fs.writeFile(
      binPath,
      [
        "#!/usr/bin/env node",
        "import fs from 'node:fs';",
        "const args = process.argv.slice(2);",
        "const fullArgs = args.join(' ');",
        "const match = fullArgs.match(/Read the complete prompt instructions from file \"([^\"]+)\"/);",
        "if (!match) { process.stderr.write('missing spill file directive'); process.exit(2); }",
        "const content = fs.readFileSync(match[1], 'utf8');",
        "const cwdEntries = fs.readdirSync(process.cwd());",
        "if (cwdEntries.length !== 0) { process.stderr.write('cwd polluted: ' + cwdEntries.join(',')); process.exit(3); }",
        "process.stdout.write(JSON.stringify({ status: 'SUCCESS', response: 'LEN=' + content.length, result: 'LEN=' + content.length }));"
      ].join("\n"),
      { mode: 0o755 }
    );
    await fs.chmod(binPath, 0o755);

    // 180 KiB > Linux kernel MAX_ARG_STRLEN (131,072 bytes)
    const hugePrompt = "Plan line: verify canvas zoom and snapping.\n".repeat(4200);
    expect(Buffer.byteLength(hugePrompt, "utf8")).toBeGreaterThan(150_000);

    const agyRes = await createAgyAdapter({ binary: binPath }).run({
      role: "audit",
      model: "gemini-4-carbon-high",
      cwd,
      prompt: hugePrompt,
      readOnly: true
    });
    expect(agyRes.exitCode).toBe(0);
    expect(agyRes.stdout).toContain(`LEN=${hugePrompt.length}`);

    const claudeRes = await createClaudeAdapter(binPath).run({
      role: "review",
      model: "claude-sonnet-5-5-medium",
      cwd,
      prompt: hugePrompt,
      readOnly: true
    });
    expect(claudeRes.exitCode).toBe(0);
    expect(claudeRes.stdout).toContain(`LEN=${hugePrompt.length}`);

    const codexRes = await createCodexAdapter(binPath).run({
      role: "audit",
      model: "gpt-6.1-sol",
      cwd,
      prompt: hugePrompt,
      readOnly: true
    });
    expect(codexRes.exitCode).toBe(0);

    const opencodeRes = await createOpenCodeAdapter({ binary: binPath }).run({
      role: "review",
      model: "llama.cpp/coder",
      cwd,
      prompt: hugePrompt,
      readOnly: true
    });
    expect(opencodeRes.exitCode).toBe(0);

    expect(await fs.readdir(cwd)).toEqual([]);
  });

  it("2. includes redacted stderr detail in AUDIT_FAILED block reason instead of opaque exit=1", async () => {
    const repo = await createTempGitRepoWithPlan({
      planMarkdown: "# Plan\n\n## Фаза 1. Audit diag - `[ ]`\n"
    });
    tempDirs.push(repo.rootDir);

    const api = createInMemoryRunnerApi({
      projectSlug: "acme-app",
      planPath: repo.planRelPath
    });
    const adapters = repo.makeMockAdapters({ planPath: repo.planRelPath });
    adapters.set("mock-deepseek", {
      name: "mock-deepseek",
      capabilities: ["audit", "review"],
      async run() {
        return {
          stdout: "",
          stderr: "ModelError: invalid JSON schema parameter using token secret-tok-999",
          exitCode: 1,
          durationMs: 5
        };
      }
    });

    const harness = new HarnessRunner({
      apiClient: api.client,
      config: repo.makeRunnerConfig("acme-app"),
      adapters,
      secretsToRedact: ["secret-tok-999"]
    });
    const res = await harness.runOnce();
    expect(res.status).toBe("BLOCKED");
    expect(res.reason).toContain("AUDIT_FAILED: exit=1");
    expect(res.reason).toContain("ModelError: invalid JSON schema parameter");
    expect(res.reason).not.toContain("secret-tok-999");
  });
});
