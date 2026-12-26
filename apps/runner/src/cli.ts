#!/usr/bin/env node
import crypto from "node:crypto";
import { realpathSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  getDefaultConfigPath,
  loadRunnerConfig,
  normalizeProviderPools,
  resolvePoolHostEnv,
  type RunnerConfig
} from "./config.js";

const ADMIN_SCRYPT_N = 16384;
const ADMIN_SCRYPT_R = 8;
const ADMIN_SCRYPT_P = 1;
const ADMIN_SCRYPT_KEYLEN = 64;
const ADMIN_SCRYPT_SALT_BYTES = 16;

export function hashAdminPassword(password: string): string {
  if (!password || password.length === 0) {
    throw new Error("Admin password must be a non-empty string");
  }
  const salt = crypto.randomBytes(ADMIN_SCRYPT_SALT_BYTES);
  const derived = crypto.scryptSync(password, salt, ADMIN_SCRYPT_KEYLEN, {
    N: ADMIN_SCRYPT_N,
    r: ADMIN_SCRYPT_R,
    p: ADMIN_SCRYPT_P
  });
  return `scrypt$${salt.toString("hex")}$${derived.toString("hex")}`;
}
import { ShipQueueDaemon } from "./daemon.js";
import { HttpBridgeApiClient, HttpRunnerApiClient } from "./engine/api-client.js";

export interface DaemonRunInvocation {
  configPath: string;
  config: RunnerConfig;
  runnerToken: string;
  bridgeToken?: string;
  telegramToken?: string;
  forbiddenTelegramTokens: string[];
  pollIntervalMs: number;
}

export interface CliDependencies {
  fetchImpl?: typeof fetch;
  writeStdout?: (text: string) => void;
  writeStderr?: (text: string) => void;
  readStdin?: () => Promise<string>;
  env?: NodeJS.ProcessEnv;
  runDaemonImpl?: (options: DaemonRunInvocation) => Promise<void>;
}

interface ParsedFlags {
  positional: string[];
  flags: Record<string, string>;
}

function parseArgv(argv: readonly string[]): ParsedFlags {
  const positional: string[] = [];
  const flags: Record<string, string> = {};

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]!;
    if (token.startsWith("--")) {
      const eqIdx = token.indexOf("=");
      if (eqIdx !== -1) {
        flags[token.slice(2, eqIdx)] = token.slice(eqIdx + 1);
      } else {
        const key = token.slice(2);
        const next = argv[i + 1];
        if (next === undefined || next.startsWith("--")) {
          flags[key] = "true";
        } else {
          flags[key] = next;
          i += 1;
        }
      }
    } else {
      positional.push(token);
    }
  }

  return { positional, flags };
}

function collectForbiddenTelegramTokens(
  config: RunnerConfig,
  env: NodeJS.ProcessEnv
): string[] {
  const tokens = new Set<string>();
  const tgEnvName = config.telegram?.bot_token_env;

  for (const envName of config.telegram?.forbidden_bot_token_envs ?? []) {
    const val = env[envName]?.trim();
    if (val) tokens.add(val);
  }

  if (tgEnvName && tgEnvName !== "TELEGRAM_BOT_TOKEN") {
    const sharedTg = env.TELEGRAM_BOT_TOKEN?.trim();
    if (sharedTg) tokens.add(sharedTg);
  }

  const extraList = env.SHIPQUEUE_FORBIDDEN_TELEGRAM_TOKENS?.trim();
  if (extraList) {
    for (const part of extraList.split(/[\s,]+/)) {
      const cleaned = part.trim();
      if (cleaned) tokens.add(cleaned);
    }
  }

  return Array.from(tokens);
}

function usageText(): string {
  return [
    "ShipQueue CLI",
    "",
    "Usage:",
    "  shipqueue daemon [--config <path>] [--poll-interval-ms <ms>]",
    "  shipqueue admin hash-password [--password <val>]",
    "  shipqueue project register --slug <slug> --name <name> [--stage-url-template <url>]",
    "  shipqueue import-packages <file.json>",
    "  shipqueue package cancel (<package_id> | --project <slug> --key <key>)",
    "  shipqueue portal mint-ticket --project <slug> --uid <uid> [--role <label>] [--ttl <sec>]",
    "  shipqueue gate satisfy <gate_id> [--by <actor>] [--note <text>]",
    "  shipqueue queue pause [--reason <text>] [--by <actor>]",
    "  shipqueue queue resume [--by <actor>]",
    "  shipqueue decide <run_id> <action> [--commit-sha <sha>] [--confirm-nonce <nonce>] [--idempotency-key <key>] [--target-status <status>] [--comment <text>] [--actor <actor>]",
    "    (actions: ship, approve_protected_paths, approve_data_migration, apply_expand_migrations, release_staging, resume, retry, pause, cancel, request_revision, rescope_restart, submit_owner_input, mark_shipped, rollback)",
    "",
    "Common flags / env:",
    "  --api-url <url>   (env: SHIPQUEUE_API_URL, default: http://127.0.0.1:3200)",
    "  --token <token>   (env: SHIPQUEUE_CLI_TOKEN, or SHIPQUEUE_BRIDGE_TOKEN for decide / gate satisfy)"
  ].join("\n");
}

async function postCliJson(
  fetchImpl: typeof fetch,
  apiUrl: string,
  token: string,
  urlPath: string,
  body: unknown
): Promise<{ status: number; data: unknown }> {
  const url = `${apiUrl.replace(/\/+$/, "")}${urlPath}`;
  const res = await fetchImpl(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${token}`
    },
    body: JSON.stringify(body)
  });

  const text = await res.text();
  let data: unknown = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = { raw: text };
  }
  return { status: res.status, data };
}

export async function runCli(
  argv: readonly string[],
  deps: CliDependencies = {}
): Promise<number> {
  const fetchImpl = deps.fetchImpl ?? fetch;
  const writeStdout = deps.writeStdout ?? ((s: string) => process.stdout.write(s));
  const writeStderr = deps.writeStderr ?? ((s: string) => process.stderr.write(s));
  const env = deps.env ?? process.env;

  const { positional, flags } = parseArgv(argv);
  const cmd = positional[0];

  if (!cmd || cmd === "help" || flags.help === "true") {
    writeStdout(`${usageText()}\n`);
    return 0;
  }

  if (cmd === "admin" && positional[1] === "hash-password") {
    try {
      let password = flags.password ?? env.SHIPQUEUE_ADMIN_PASSWORD ?? "";
      if (!password) {
        if (deps.readStdin) {
          password = (await deps.readStdin()).replace(/[\r\n]+$/, "");
        } else if (!process.stdin.isTTY) {
          const chunks: Buffer[] = [];
          for await (const chunk of process.stdin) {
            chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
          }
          password = Buffer.concat(chunks).toString("utf8").replace(/[\r\n]+$/, "");
        }
      }
      if (!password) {
        writeStderr(
          "Missing admin password: pass --password <val>, set SHIPQUEUE_ADMIN_PASSWORD, or pipe via stdin\n"
        );
        return 1;
      }
      const hashed = hashAdminPassword(password);
      writeStdout(`${hashed}\n`);
      return 0;
    } catch (err) {
      writeStderr(
        `Failed to hash admin password: ${err instanceof Error ? err.message : String(err)}\n`
      );
      return 1;
    }
  }

  if (cmd === "daemon") {
    try {
      const configPath = path.resolve(flags.config ?? getDefaultConfigPath());
      const pollRaw = flags["poll-interval-ms"];
      const pollIntervalMs = pollRaw !== undefined ? Number(pollRaw) : 5_000;
      if (!Number.isFinite(pollIntervalMs) || pollIntervalMs <= 0) {
        writeStderr("--poll-interval-ms must be a positive number\n");
        return 1;
      }

      const config = await loadRunnerConfig(configPath);
      const runnerToken = flags.token ?? env[config.api.token_env] ?? "";
      if (!runnerToken) {
        writeStderr(
          `Missing runner token: pass --token or set ${config.api.token_env}\n`
        );
        return 1;
      }

      const bridgeTokenEnv = config.api.bridge_token_env ?? "SHIPQUEUE_BRIDGE_TOKEN";
      const bridgeToken = env[bridgeTokenEnv]?.trim() || undefined;
      const tgEnvName = config.telegram?.bot_token_env;
      const telegramToken = tgEnvName ? env[tgEnvName]?.trim() || undefined : undefined;
      const forbiddenTelegramTokens = collectForbiddenTelegramTokens(config, env);

      if (deps.runDaemonImpl) {
        await deps.runDaemonImpl({
          configPath,
          config,
          runnerToken,
          bridgeToken,
          telegramToken,
          forbiddenTelegramTokens,
          pollIntervalMs
        });
        return 0;
      }

      const apiClient = new HttpRunnerApiClient({
        baseUrl: config.api.base_url,
        token: runnerToken,
        fetchImpl
      });
      const bridgeApiClient = bridgeToken
        ? new HttpBridgeApiClient({
            baseUrl: config.api.base_url,
            token: bridgeToken,
            fetchImpl
          })
        : undefined;

      const poolHostSecrets = normalizeProviderPools(config).flatMap(
        (pool) => resolvePoolHostEnv(pool, env).secretValues
      );

      const secretsToRedact = [
        runnerToken,
        bridgeToken,
        env.SHIPQUEUE_CLI_TOKEN?.trim(),
        telegramToken,
        ...forbiddenTelegramTokens,
        ...poolHostSecrets
      ].filter((s): s is string => Boolean(s));

      const daemon = new ShipQueueDaemon({
        config,
        apiClient,
        bridgeApiClient,
        telegramToken,
        forbiddenTelegramTokens,
        fetchImpl,
        pollIntervalMs,
        secretsToRedact
      });

      const onSignal = () => {
        daemon.stop();
      };
      process.on("SIGTERM", onSignal);
      process.on("SIGINT", onSignal);
      try {
        await daemon.start();
      } finally {
        process.off("SIGTERM", onSignal);
        process.off("SIGINT", onSignal);
      }
      return 0;
    } catch (err) {
      writeStderr(`Daemon error: ${err instanceof Error ? err.message : String(err)}\n`);
      return 1;
    }
  }

  const apiUrl = flags["api-url"] ?? env.SHIPQUEUE_API_URL ?? "http://127.0.0.1:3200";
  const allowBridgeFallback =
    cmd === "decide" ||
    (cmd === "gate" && positional[1] === "satisfy") ||
    (cmd === "queue" && (positional[1] === "pause" || positional[1] === "resume"));
  const token =
    flags.token ??
    env.SHIPQUEUE_CLI_TOKEN ??
    (allowBridgeFallback ? env.SHIPQUEUE_BRIDGE_TOKEN : undefined) ??
    "";
  if (!token) {
    writeStderr(
      allowBridgeFallback
        ? "Missing Bearer token: pass --token or set SHIPQUEUE_CLI_TOKEN / SHIPQUEUE_BRIDGE_TOKEN\n"
        : "Missing Bearer token: pass --token or set SHIPQUEUE_CLI_TOKEN\n"
    );
    return 1;
  }

  try {
    if (cmd === "project" && positional[1] === "register") {
      const slug = flags.slug;
      const name = flags.name;
      if (!slug || !name) {
        writeStderr("project register requires --slug and --name\n");
        return 1;
      }
      const payload: Record<string, unknown> = { slug, name };
      if (flags["stage-url-template"]) {
        payload.stage_url_template = flags["stage-url-template"];
      }
      const res = await postCliJson(fetchImpl, apiUrl, token, "/api/cli/projects/register", payload);
      writeStdout(`${JSON.stringify(res.data, null, 2)}\n`);
      return res.status >= 200 && res.status < 300 ? 0 : 1;
    }

    if (cmd === "import-packages") {
      const fileArg = positional[1];
      if (!fileArg) {
        writeStderr("import-packages requires <file.json>\n");
        return 1;
      }
      const raw = await fs.readFile(path.resolve(fileArg), "utf8");
      const payload = JSON.parse(raw) as unknown;
      const res = await postCliJson(fetchImpl, apiUrl, token, "/api/cli/packages/import", payload);
      writeStdout(`${JSON.stringify(res.data, null, 2)}\n`);
      return res.status >= 200 && res.status < 300 ? 0 : 1;
    }

    if (cmd === "package" && positional[1] === "cancel") {
      const pkgId = positional[2];
      const projectSlug = flags.project;
      const packageKey = flags.key;
      let payload: Record<string, unknown>;
      if (pkgId) {
        payload = { package_id: pkgId };
      } else if (projectSlug && packageKey) {
        payload = { project_slug: projectSlug, package_key: packageKey };
      } else {
        writeStderr("package cancel requires <package_id> or --project <slug> --key <key>\n");
        return 1;
      }
      const res = await postCliJson(fetchImpl, apiUrl, token, "/api/cli/packages/cancel", payload);
      writeStdout(`${JSON.stringify(res.data, null, 2)}\n`);
      return res.status >= 200 && res.status < 300 ? 0 : 1;
    }

    if (cmd === "portal" && positional[1] === "mint-ticket") {
      const projectSlug = flags.project;
      const actorUid = flags.uid;
      if (!projectSlug || !actorUid) {
        writeStderr("portal mint-ticket requires --project <slug> --uid <uid>\n");
        return 1;
      }
      const payload: Record<string, unknown> = {
        project_slug: projectSlug,
        actor_uid: actorUid
      };
      if (flags.role !== undefined) {
        payload.role_label = flags.role;
      }
      if (flags.ttl !== undefined) {
        const ttl = Number(flags.ttl);
        if (!Number.isInteger(ttl) || ttl < 10 || ttl > 300) {
          writeStderr("--ttl must be an integer between 10 and 300 seconds\n");
          return 1;
        }
        payload.ttl_sec = ttl;
      }
      const res = await postCliJson(fetchImpl, apiUrl, token, "/api/cli/portal/mint-ticket", payload);
      writeStdout(`${JSON.stringify(res.data, null, 2)}\n`);
      return res.status >= 200 && res.status < 300 ? 0 : 1;
    }

    if (cmd === "gate" && positional[1] === "satisfy") {
      const gateId = positional[2];
      if (!gateId) {
        writeStderr("gate satisfy requires <gate_id>\n");
        return 1;
      }
      const payload: Record<string, unknown> = {
        gate_id: gateId,
        satisfied_by: flags.by ?? "owner"
      };
      if (flags.note !== undefined) {
        payload.resolution_note = flags.note;
      }
      const res = await postCliJson(fetchImpl, apiUrl, token, "/api/cli/gates/satisfy", payload);
      writeStdout(`${JSON.stringify(res.data, null, 2)}\n`);
      return res.status >= 200 && res.status < 300 ? 0 : 1;
    }

    if (cmd === "queue" && (positional[1] === "pause" || positional[1] === "resume")) {
      const paused = positional[1] === "pause";
      const payload: Record<string, unknown> = { paused };
      if (flags.reason !== undefined) {
        payload.reason = flags.reason;
      }
      if (flags.by !== undefined) {
        payload.actor = flags.by;
      }
      const res = await postCliJson(fetchImpl, apiUrl, token, "/api/cli/queue/pause", payload);
      writeStdout(`${JSON.stringify(res.data, null, 2)}\n`);
      return res.status >= 200 && res.status < 300 ? 0 : 1;
    }

    if (cmd === "decide") {
      const runId = positional[1];
      const action = positional[2];
      if (!runId || !action) {
        writeStderr("decide requires <run_id> <action>\n");
        return 1;
      }
      const payload: Record<string, unknown> = {
        run_id: runId,
        action,
        idempotency_key: flags["idempotency-key"] ?? `cli-${runId}-${action}-${crypto.randomUUID()}`,
        source: "cli"
      };
      if (flags["commit-sha"]) payload.expected_commit_sha = flags["commit-sha"];
      if (flags["confirm-nonce"]) payload.confirm_nonce = flags["confirm-nonce"];
      if (flags["target-status"]) payload.target_status = flags["target-status"];
      if (flags.comment) payload.comment = flags.comment;
      if (flags.actor) payload.actor = flags.actor;

      const res = await postCliJson(fetchImpl, apiUrl, token, "/api/cli/runs/decide", payload);
      writeStdout(`${JSON.stringify(res.data, null, 2)}\n`);
      return res.status >= 200 && res.status < 300 ? 0 : 1;
    }

    writeStderr(`Unknown command: ${positional.join(" ")}\n${usageText()}\n`);
    return 1;
  } catch (err) {
    writeStderr(`CLI error: ${err instanceof Error ? err.message : String(err)}\n`);
    return 1;
  }
}

function isDirectCliInvocation(): boolean {
  if (!process.argv[1]) return false;
  try {
    return import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href;
  } catch {
    return import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
  }
}

if (isDirectCliInvocation()) {
  runCli(process.argv.slice(2)).then((code) => {
    process.exit(code);
  });
}
