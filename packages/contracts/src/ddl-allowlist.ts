export type SafeDdlRule =
  | "CREATE_TABLE_IF_NOT_EXISTS"
  | "ADD_COLUMN_NULLABLE"
  | "CREATE_INDEX_CONCURRENTLY"
  | "ALTER_TYPE_ADD_VALUE"
  | "COMMENT_ON";

export interface SqlStatementClassification {
  statement: string;
  safe: boolean;
  matchedRule?: SafeDdlRule;
  reason: string;
}

export interface MigrationClassification {
  safe: boolean;
  has_contract_migration: boolean;
  destructive_gate: boolean;
  requires_no_tx?: boolean;
  statements: SqlStatementClassification[];
  reasons: string[];
}

export interface MultiMigrationClassification extends MigrationClassification {
  tx_files: string[];
  no_tx_files: string[];
}

const IDENT = `(?:[A-Za-z_][A-Za-z0-9_$]*|"[^"]+")`;
const QUALIFIED_IDENT = `${IDENT}(?:\\.${IDENT})?`;

const CREATE_TABLE_HEADER_RE = new RegExp(
  `^CREATE\\s+TABLE\\s+IF\\s+NOT\\s+EXISTS\\s+${QUALIFIED_IDENT}\\s*\\(`,
  "i"
);

const ALTER_TABLE_ADD_COL_RE = new RegExp(
  `^ALTER\\s+TABLE\\s+(?:IF\\s+EXISTS\\s+)?${QUALIFIED_IDENT}\\s+ADD\\s+(?:COLUMN\\s+)?(?:IF\\s+NOT\\s+EXISTS\\s+)?([\\s\\S]+)$`,
  "i"
);

const CREATE_INDEX_CONCURRENTLY_RE = new RegExp(
  `^CREATE\\s+INDEX\\s+CONCURRENTLY\\s+(?:IF\\s+NOT\\s+EXISTS\\s+)?(?:${IDENT}\\s+)?ON\\s+(?:ONLY\\s+)?${QUALIFIED_IDENT}\\s+(?:USING\\s+[A-Za-z_][A-Za-z0-9_]*\\s+)?\\([\\s\\S]+\\)(?:\\s+INCLUDE\\s*\\([\\s\\S]+\\))?(?:\\s+WITH\\s*\\([\\s\\S]+\\))?(?:\\s+TABLESPACE\\s+${IDENT})?(?:\\s+WHERE\\s+[\\s\\S]+)?$`,
  "i"
);

const ALTER_TYPE_ADD_VALUE_RE = new RegExp(
  `^ALTER\\s+TYPE\\s+${QUALIFIED_IDENT}\\s+ADD\\s+VALUE\\s+(?:IF\\s+NOT\\s+EXISTS\\s+)?'(?:''|[^'])*'(?:\\s+(?:BEFORE|AFTER)\\s+'(?:''|[^'])*')?$`,
  "i"
);

const COMMENT_ON_RE = new RegExp(
  `^COMMENT\\s+ON\\s+(?:(?:TABLE|INDEX|TYPE|SCHEMA|VIEW|MATERIALIZED\\s+VIEW|EXTENSION|SEQUENCE)\\s+${QUALIFIED_IDENT}|COLUMN\\s+${QUALIFIED_IDENT}\\.${IDENT}|CONSTRAINT\\s+${IDENT}\\s+ON\\s+${QUALIFIED_IDENT})\\s+IS\\s+(?:'(?:''|[^'])*'|NULL)$`,
  "i"
);

const DISALLOWED_ADD_COLUMN_KEYWORDS_RE =
  /\b(?:NOT\s+NULL|DROP|RENAME|SET|ALTER|TYPE|UNIQUE|PRIMARY\s+KEY|FOREIGN\s+KEY|REFERENCES|CHECK|EXCLUDE|GENERATED|DEFAULT|USING|VALIDATE|SMALLSERIAL|BIGSERIAL|SERIAL2|SERIAL4|SERIAL8|SERIAL)\b/i;

const DISALLOWED_ADD_ACTION_START_RE =
  /^(?:CONSTRAINT|PRIMARY|UNIQUE|FOREIGN|CHECK|EXCLUDE)\b/i;

const COL_NAME_AND_TYPE_RE = new RegExp(
  `^${IDENT}\\s+[A-Za-z_][A-Za-z0-9_\\s(),\\[\\]"]*?(?:\\s+NULL)?$`,
  "i"
);

interface SplitResult {
  ok: true;
  statements: string[];
}

interface SplitError {
  ok: false;
  error: string;
}

function isIdentStart(ch: string): boolean {
  if (!ch) return false;
  return /[A-Za-z_]/.test(ch) || ch.charCodeAt(0) >= 0x80;
}

function isIdentCont(ch: string): boolean {
  if (!ch) return false;
  return /[A-Za-z0-9_$]/.test(ch) || ch.charCodeAt(0) >= 0x80;
}

function isDollarTagStart(ch: string): boolean {
  if (!ch) return false;
  return /[A-Za-z_]/.test(ch) || ch.charCodeAt(0) >= 0x80;
}

function isDollarTagCont(ch: string): boolean {
  if (!ch) return false;
  return /[A-Za-z0-9_]/.test(ch) || ch.charCodeAt(0) >= 0x80;
}

function matchDollarTag(sql: string, pos: number): string | null {
  if (sql[pos] !== "$") return null;
  if (pos > 0 && isIdentCont(sql[pos - 1] ?? "")) {
    return null;
  }
  let end = pos + 1;
  while (end < sql.length) {
    const ch = sql[end] ?? "";
    if (ch === "$") {
      return sql.slice(pos, end + 1);
    }
    if (end === pos + 1) {
      if (!isDollarTagStart(ch)) return null;
    } else if (!isDollarTagCont(ch)) {
      return null;
    }
    end += 1;
  }
  return null;
}

function isEscapeStringStart(sql: string, pos: number): boolean {
  const ch = sql[pos];
  const next = sql[pos + 1];
  if ((ch !== "E" && ch !== "e") || next !== "'") {
    return false;
  }
  if (pos === 0) return true;
  return !isIdentCont(sql[pos - 1] ?? "");
}

function splitSqlStatements(sql: string): SplitResult | SplitError {
  const statements: string[] = [];
  let current = "";
  let i = 0;
  const len = sql.length;

  let inSingle = false;
  let inEscapeSingle = false;
  let inDouble = false;
  let dollarTag: string | null = null;
  let blockCommentDepth = 0;

  while (i < len) {
    const ch = sql[i] ?? "";
    const next = sql[i + 1] ?? "";

    if (blockCommentDepth > 0) {
      if (ch === "/" && next === "*") {
        blockCommentDepth += 1;
        i += 2;
      } else if (ch === "*" && next === "/") {
        blockCommentDepth -= 1;
        i += 2;
        if (blockCommentDepth === 0) {
          current += " ";
        }
      } else {
        i += 1;
      }
      continue;
    }

    if (dollarTag !== null) {
      if (sql.startsWith(dollarTag, i)) {
        current += dollarTag;
        i += dollarTag.length;
        dollarTag = null;
      } else {
        current += ch;
        i += 1;
      }
      continue;
    }

    if (inEscapeSingle) {
      if (ch === "\\") {
        if (i + 1 >= len) {
          return {
            ok: false,
            error: "Unterminated escape sequence in PostgreSQL E'...' string literal"
          };
        }
        current += ch + next;
        i += 2;
      } else if (ch === "'" && next === "'") {
        current += "''";
        i += 2;
      } else if (ch === "'") {
        current += ch;
        inEscapeSingle = false;
        i += 1;
      } else {
        current += ch;
        i += 1;
      }
      continue;
    }

    if (inSingle) {
      current += ch;
      if (ch === "'" && next === "'") {
        current += next;
        i += 2;
      } else if (ch === "'") {
        inSingle = false;
        i += 1;
      } else {
        i += 1;
      }
      continue;
    }

    if (inDouble) {
      current += ch;
      if (ch === '"' && next === '"') {
        current += next;
        i += 2;
      } else if (ch === '"') {
        inDouble = false;
        i += 1;
      } else {
        i += 1;
      }
      continue;
    }

    // Outside quotes and comments
    if (ch === "-" && next === "-") {
      i += 2;
      while (i < len && sql[i] !== "\n" && sql[i] !== "\r") {
        i += 1;
      }
      current += " ";
      continue;
    }

    if (ch === "/" && next === "*") {
      blockCommentDepth = 1;
      i += 2;
      continue;
    }

    if (isEscapeStringStart(sql, i)) {
      inEscapeSingle = true;
      current += ch + next;
      i += 2;
      continue;
    }

    if (isIdentStart(ch)) {
      let end = i + 1;
      while (end < len && isIdentCont(sql[end] ?? "")) {
        end += 1;
      }
      current += sql.slice(i, end);
      i = end;
      continue;
    }

    if (ch === "'") {
      inSingle = true;
      current += ch;
      i += 1;
      continue;
    }

    if (ch === '"') {
      inDouble = true;
      current += ch;
      i += 1;
      continue;
    }

    if (ch === "$") {
      const tag = matchDollarTag(sql, i);
      if (tag !== null) {
        dollarTag = tag;
        current += tag;
        i += tag.length;
        continue;
      }
    }

    if (ch === ";") {
      const trimmed = current.trim();
      if (trimmed.length > 0) {
        statements.push(trimmed);
      }
      current = "";
      i += 1;
      continue;
    }

    current += ch;
    i += 1;
  }

  if (inSingle || inEscapeSingle || inDouble || dollarTag !== null || blockCommentDepth > 0) {
    return {
      ok: false,
      error: "Unterminated SQL string literal, dollar-quote, or block comment"
    };
  }

  const tail = current.trim();
  if (tail.length > 0) {
    statements.push(tail);
  }

  return { ok: true, statements };
}

function stripQuotedLiteralsForScan(statement: string): string {
  let out = "";
  let i = 0;
  const len = statement.length;
  let inSingle = false;
  let inEscapeSingle = false;
  let inDouble = false;
  let dollarTag: string | null = null;

  while (i < len) {
    const ch = statement[i] ?? "";
    const next = statement[i + 1] ?? "";

    if (dollarTag !== null) {
      if (statement.startsWith(dollarTag, i)) {
        out += "''";
        i += dollarTag.length;
        dollarTag = null;
      } else {
        i += 1;
      }
      continue;
    }

    if (inEscapeSingle) {
      if (ch === "\\") {
        i += 2;
      } else if (ch === "'" && next === "'") {
        i += 2;
      } else if (ch === "'") {
        inEscapeSingle = false;
        out += "'";
        i += 1;
      } else {
        i += 1;
      }
      continue;
    }

    if (inSingle) {
      if (ch === "'" && next === "'") {
        i += 2;
      } else if (ch === "'") {
        inSingle = false;
        out += "'";
        i += 1;
      } else {
        i += 1;
      }
      continue;
    }

    if (inDouble) {
      if (ch === '"' && next === '"') {
        i += 2;
      } else if (ch === '"') {
        inDouble = false;
        out += '"';
        i += 1;
      } else {
        i += 1;
      }
      continue;
    }

    if (isEscapeStringStart(statement, i)) {
      inEscapeSingle = true;
      out += "'";
      i += 2;
      continue;
    }

    if (isIdentStart(ch)) {
      let end = i + 1;
      while (end < len && isIdentCont(statement[end] ?? "")) {
        end += 1;
      }
      out += statement.slice(i, end);
      i = end;
      continue;
    }

    if (ch === "'") {
      inSingle = true;
      out += "'";
      i += 1;
      continue;
    }

    if (ch === '"') {
      inDouble = true;
      out += '"';
      i += 1;
      continue;
    }

    if (ch === "$") {
      const tag = matchDollarTag(statement, i);
      if (tag !== null) {
        dollarTag = tag;
        i += tag.length;
        continue;
      }
    }

    out += ch;
    i += 1;
  }

  return out;
}

function hasBalancedParens(segment: string): boolean {
  const scanned = stripQuotedLiteralsForScan(segment);
  let depth = 0;
  for (const ch of scanned) {
    if (ch === "(") depth += 1;
    if (ch === ")") {
      depth -= 1;
      if (depth < 0) return false;
    }
  }
  return depth === 0;
}

function hasTopLevelComma(segment: string): boolean {
  const scanned = stripQuotedLiteralsForScan(segment);
  let depth = 0;
  for (const ch of scanned) {
    if (ch === "(") depth += 1;
    else if (ch === ")") depth -= 1;
    else if (ch === "," && depth === 0) return true;
  }
  return false;
}

function isSingleOuterParenGroup(segment: string): boolean {
  const scanned = stripQuotedLiteralsForScan(segment).trim();
  if (!scanned.startsWith("(") || !scanned.endsWith(")")) {
    return false;
  }
  let depth = 0;
  for (let i = 0; i < scanned.length; i += 1) {
    const ch = scanned[i];
    if (ch === "(") depth += 1;
    else if (ch === ")") {
      depth -= 1;
      if (depth < 0) return false;
      if (depth === 0 && i < scanned.length - 1) {
        return false;
      }
    }
  }
  return depth === 0 && scanned.length > 2;
}

function classifySingleStatement(statement: string): SqlStatementClassification {
  if (!hasBalancedParens(statement)) {
    return {
      statement,
      safe: false,
      reason: "Unbalanced parentheses in SQL statement"
    };
  }

  const createTableMatch = CREATE_TABLE_HEADER_RE.exec(statement);
  if (createTableMatch) {
    const bodyFromOpenParen = statement.slice(createTableMatch[0].length - 1);
    if (!isSingleOuterParenGroup(bodyFromOpenParen)) {
      return {
        statement,
        safe: false,
        reason: "CREATE TABLE with trailing clauses (e.g. AS SELECT) is not in the additive DDL allowlist"
      };
    }
    return {
      statement,
      safe: true,
      matchedRule: "CREATE_TABLE_IF_NOT_EXISTS",
      reason: "Allowed additive CREATE TABLE IF NOT EXISTS"
    };
  }

  const addColMatch = ALTER_TABLE_ADD_COL_RE.exec(statement);
  if (addColMatch) {
    const action = (addColMatch[1] ?? "").trim();
    const scannedAction = stripQuotedLiteralsForScan(action);

    if (hasTopLevelComma(action)) {
      return {
        statement,
        safe: false,
        reason: "Multi-action ALTER TABLE statements are not in the additive DDL allowlist"
      };
    }

    if (DISALLOWED_ADD_ACTION_START_RE.test(scannedAction)) {
      return {
        statement,
        safe: false,
        reason: "ALTER TABLE ADD constraint is not in the additive DDL allowlist"
      };
    }

    if (DISALLOWED_ADD_COLUMN_KEYWORDS_RE.test(scannedAction)) {
      return {
        statement,
        safe: false,
        reason: "ADD COLUMN contains non-allowlist constraint or modifier (e.g. NOT NULL, DEFAULT, or secondary DDL)"
      };
    }

    if (COL_NAME_AND_TYPE_RE.test(action)) {
      return {
        statement,
        safe: true,
        matchedRule: "ADD_COLUMN_NULLABLE",
        reason: "Allowed additive nullable ADD COLUMN"
      };
    }

    return {
      statement,
      safe: false,
      reason: "Unrecognized ADD COLUMN definition (fail-closed)"
    };
  }

  if (CREATE_INDEX_CONCURRENTLY_RE.test(statement)) {
    return {
      statement,
      safe: true,
      matchedRule: "CREATE_INDEX_CONCURRENTLY",
      reason: "Allowed non-blocking CREATE INDEX CONCURRENTLY"
    };
  }

  if (ALTER_TYPE_ADD_VALUE_RE.test(statement)) {
    return {
      statement,
      safe: true,
      matchedRule: "ALTER_TYPE_ADD_VALUE",
      reason: "Allowed additive ALTER TYPE ... ADD VALUE"
    };
  }

  if (COMMENT_ON_RE.test(statement)) {
    return {
      statement,
      safe: true,
      matchedRule: "COMMENT_ON",
      reason: "Allowed metadata COMMENT ON"
    };
  }

  return {
    statement,
    safe: false,
    reason: "SQL statement is outside the additive DDL allowlist (fail-closed)"
  };
}

export function classifySqlMigration(sql: string): MigrationClassification {
  const split = splitSqlStatements(sql);
  if (!split.ok) {
    return {
      safe: false,
      has_contract_migration: true,
      destructive_gate: true,
      requires_no_tx: false,
      statements: [],
      reasons: [split.error]
    };
  }

  if (split.statements.length === 0) {
    return {
      safe: false,
      has_contract_migration: true,
      destructive_gate: true,
      requires_no_tx: false,
      statements: [],
      reasons: ["Empty or comment-only SQL migration (fail-closed)"]
    };
  }

  const classified = split.statements.map((stmt) => classifySingleStatement(stmt));
  const unsafe = classified.filter((item) => !item.safe);
  const hasConcurrently = classified.some(
    (item) => item.matchedRule === "CREATE_INDEX_CONCURRENTLY"
  );
  const hasNonConcurrently = classified.some(
    (item) => item.matchedRule !== "CREATE_INDEX_CONCURRENTLY"
  );

  const reasons = unsafe.map((item) => item.reason);
  const isMixedConcurrently = hasConcurrently && hasNonConcurrently;
  if (isMixedConcurrently) {
    reasons.push(
      "MIXED_CONCURRENTLY_MIGRATION: CREATE INDEX CONCURRENTLY cannot be mixed with other DDL statements in the same SQL file"
    );
  }

  const safe = unsafe.length === 0 && !isMixedConcurrently;
  const requiresNoTx = safe && hasConcurrently && !hasNonConcurrently;

  return {
    safe,
    has_contract_migration: !safe,
    destructive_gate: !safe,
    requires_no_tx: requiresNoTx,
    statements: classified,
    reasons
  };
}

export function classifySqlMigrations(
  files: readonly { path: string; sql: string }[]
): MultiMigrationClassification {
  if (files.length === 0) {
    return {
      safe: true,
      has_contract_migration: false,
      destructive_gate: false,
      requires_no_tx: false,
      tx_files: [],
      no_tx_files: [],
      statements: [],
      reasons: []
    };
  }

  const allStatements: SqlStatementClassification[] = [];
  const allReasons: string[] = [];
  const txFiles: string[] = [];
  const noTxFiles: string[] = [];
  let safe = true;

  for (const file of files) {
    const result = classifySqlMigration(file.sql);
    allStatements.push(...result.statements);
    if (!result.safe) {
      safe = false;
      for (const reason of result.reasons) {
        allReasons.push(`${file.path}: ${reason}`);
      }
    } else if (result.requires_no_tx) {
      noTxFiles.push(file.path);
    } else {
      txFiles.push(file.path);
    }
  }

  return {
    safe,
    has_contract_migration: !safe,
    destructive_gate: !safe,
    requires_no_tx: safe && noTxFiles.length > 0,
    tx_files: safe ? txFiles : [],
    no_tx_files: safe ? noTxFiles : [],
    statements: allStatements,
    reasons: allReasons
  };
}
