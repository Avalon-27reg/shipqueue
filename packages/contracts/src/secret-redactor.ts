export interface RedactionRule {
  name: string;
  regex: RegExp;
  replacement: string;
}

const REDACTED = "[REDACTED]";

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function buildBuiltinRedactionRules(): RedactionRule[] {
  return [
    {
      name: "pem_private_key",
      regex: new RegExp(
        "-----BEGIN [A-Z0-9 ]*" +
          "PRIVATE KEY-----[\\s\\S]*?-----END [A-Z0-9 ]*" +
          "PRIVATE KEY-----",
        "g"
      ),
      replacement: REDACTED
    },
    {
      name: "url_credentials",
      regex: /((?:postgres(?:ql)?|mysql|redis|amqps?|https?):\/\/)([^:\s/@]+):([^@\s/]+)@/gi,
      replacement: `$1$2:${REDACTED}@`
    },
    {
      name: "url_query_secret",
      regex: /([?&](?:token|access[_-]?token|refresh[_-]?token|api[_-]?key|apikey|secret|auth|password|passwd)=)([^&#\s"']+)/gi,
      replacement: `$1${REDACTED}`
    },
    {
      name: "bearer_token",
      regex: /\b(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi,
      replacement: `$1${REDACTED}`
    },
    {
      name: "auth_header_token",
      regex: /\b(Authorization\s*:\s*(?:Basic|Token|ApiKey)\s+)[A-Za-z0-9._~+/=-]{6,}/gi,
      replacement: `$1${REDACTED}`
    },
    {
      name: "telegram_bot_token",
      regex: /\b\d{8,10}:[A-Za-z0-9_-]{35}\b/g,
      replacement: REDACTED
    },
    {
      name: "github_token",
      regex: new RegExp("\\b(?:gh" + "p_|gh" + "o_|gh" + "s_|github_" + "pat_)[A-Za-z0-9_]{20,}\\b", "g"),
      replacement: REDACTED
    },
    {
      name: "ai_api_key",
      regex: new RegExp("\\b(?:sk-" + "ant-[A-Za-z0-9_-]{20,}|sk-(?:proj-)?[A-Za-z0-9_-]{20,})\\b", "g"),
      replacement: REDACTED
    },
    {
      name: "aws_access_key",
      regex: new RegExp("\\bAK" + "IA[0-9A-Z]{16}\\b", "g"),
      replacement: REDACTED
    },
    {
      name: "kv_secret_assignment",
      regex:
        /\b((?:[A-Za-z0-9_]*[_-](?:token|secret)|api[_-]?key|access[_-]?token|refresh[_-]?token|secret[_-]?key|password|passwd|bot[_-]?token)\s*["']?\s*[:=]\s*["']?)([^\s"',;}\]]{6,})(["']?)/gi,
      replacement: `$1${REDACTED}$3`
    }
  ];
}

export class SecretRedactor {
  private readonly rules: RedactionRule[];
  private readonly explicitSecretRegexes: RegExp[];

  constructor(explicitSecrets: readonly string[] = []) {
    this.rules = buildBuiltinRedactionRules();
    const cleaned = Array.from(
      new Set(
        explicitSecrets
          .map((s) => s.trim())
          .filter((s) => s.length >= 4)
      )
    ).sort((a, b) => b.length - a.length);

    this.explicitSecretRegexes = cleaned.map((secret) => new RegExp(escapeRegExp(secret), "g"));
  }

  redactString(input: string): string {
    let out = input;
    for (const secretRegex of this.explicitSecretRegexes) {
      out = out.replace(secretRegex, REDACTED);
    }
    for (const rule of this.rules) {
      out = out.replace(rule.regex, rule.replacement);
    }
    return out;
  }

  redactValue<T>(value: T): T {
    const seen = new WeakSet<object>();

    const walk = (node: unknown): unknown => {
      if (typeof node === "string") {
        return this.redactString(node);
      }
      if (node === null || node === undefined || typeof node !== "object") {
        return node;
      }
      if (seen.has(node)) {
        return "[Circular]";
      }
      seen.add(node);

      if (Array.isArray(node)) {
        return node.map((item) => walk(item));
      }

      const result: Record<string, unknown> = {};
      for (const [key, val] of Object.entries(node as Record<string, unknown>)) {
        result[key] = walk(val);
      }
      return result;
    };

    return walk(value) as T;
  }
}

export const defaultSecretRedactor = new SecretRedactor();
