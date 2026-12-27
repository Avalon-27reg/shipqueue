export type SafeDdlRule =
  | "SET_SESSION_GUARD"
  | "CREATE_TABLE_IF_NOT_EXISTS"
  | "CREATE_INDEX_ON_NEW_TABLE"
  | "CREATE_INDEX_CONCURRENTLY"
  | "CREATE_TYPE_ENUM"
  | "ALTER_TYPE_ADD_VALUE"
  | "ADD_COLUMN_NULLABLE"
  | "ADD_COLUMN_WITH_DEFAULT"
  | "ADD_CONSTRAINT"
  | "ENABLE_OR_FORCE_RLS"
  | "RLS_POLICY_UPSERT"
  | "TRIGGER_UPSERT"
  | "GRANT_PRIVILEGES"
  | "INSERT_ON_CONFLICT_DO_NOTHING"
  | "UPDATE_BOUNDED_WHERE"
  | "DO_PLPGSQL_ADDITIVE"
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

const SET_SESSION_GUARD_RE =
  /^SET\s+(?:LOCAL\s+)?(?:lock_timeout|statement_timeout|idle_in_transaction_session_timeout|client_min_messages)\s*(?:=|TO\s+)\s*(?:'(?:''|[^'])*'|\d+)\s*$/i;

const CREATE_TABLE_HEADER_RE = new RegExp(
  `^CREATE\\s+TABLE\\s+(?:IF\\s+NOT\\s+EXISTS\\s+)?(${QUALIFIED_IDENT})\\s*\\(`,
  "i"
);

const ALTER_TABLE_HEADER_RE = new RegExp(
  `^ALTER\\s+TABLE\\s+(?:IF\\s+EXISTS\\s+)?(?:ONLY\\s+)?(${QUALIFIED_IDENT})\\s+([\\s\\S]+)$`,
  "i"
);

const CREATE_INDEX_CONCURRENTLY_RE = new RegExp(
  `^CREATE\\s+INDEX\\s+CONCURRENTLY\\s+(?:IF\\s+NOT\\s+EXISTS\\s+)?(?:${IDENT}\\s+)?ON\\s+(?:ONLY\\s+)?${QUALIFIED_IDENT}\\s+(?:USING\\s+[A-Za-z_][A-Za-z0-9_]*\\s+)?\\([\\s\\S]+\\)(?:\\s+INCLUDE\\s*\\([\\s\\S]+\\))?(?:\\s+WITH\\s*\\([\\s\\S]+\\))?(?:\\s+TABLESPACE\\s+${IDENT})?(?:\\s+WHERE\\s+[\\s\\S]+)?$`,
  "i"
);

const CREATE_INDEX_REGULAR_RE = new RegExp(
  `^CREATE\\s+(?:UNIQUE\\s+)?INDEX\\s+(?:IF\\s+NOT\\s+EXISTS\\s+)?(?:${IDENT}\\s+)?ON\\s+(?:ONLY\\s+)?(${QUALIFIED_IDENT})\\s+(?:USING\\s+[A-Za-z_][A-Za-z0-9_]*\\s+)?\\([\\s\\S]+\\)(?:\\s+INCLUDE\\s*\\([\\s\\S]+\\))?(?:\\s+WITH\\s*\\([\\s\\S]+\\))?(?:\\s+TABLESPACE\\s+${IDENT})?(?:\\s+WHERE\\s+[\\s\\S]+)?$`,
  "i"
);

const CREATE_TYPE_ENUM_HEADER_RE = new RegExp(
  `^CREATE\\s+TYPE\\s+${QUALIFIED_IDENT}\\s+AS\\s+ENUM\\s*\\(`,
  "i"
);

const ALTER_TYPE_ADD_VALUE_RE = new RegExp(
  `^ALTER\\s+TYPE\\s+${QUALIFIED_IDENT}\\s+ADD\\s+VALUE\\s+(?:IF\\s+NOT\\s+EXISTS\\s+)?'(?:''|[^'])*'(?:\\s+(?:BEFORE|AFTER)\\s+'(?:''|[^'])*')?$`,
  "i"
);

const CREATE_POLICY_RE = new RegExp(
  `^CREATE\\s+POLICY\\s+(${IDENT})\\s+ON\\s+(${QUALIFIED_IDENT})(?:\\s+[\\s\\S]+)?$`,
  "i"
);

const DROP_POLICY_IF_EXISTS_RE = new RegExp(
  `^DROP\\s+POLICY\\s+IF\\s+EXISTS\\s+(${IDENT})\\s+ON\\s+(${QUALIFIED_IDENT})$`,
  "i"
);

const CREATE_TRIGGER_RE = new RegExp(
  `^CREATE\\s+(?:OR\\s+REPLACE\\s+)?TRIGGER\\s+(${IDENT})\\s+(?:BEFORE|AFTER|INSTEAD\\s+OF)\\s+[\\s\\S]+?\\s+ON\\s+(${QUALIFIED_IDENT})\\s+[\\s\\S]*?EXECUTE\\s+(?:FUNCTION|PROCEDURE)\\s+${QUALIFIED_IDENT}\\s*\\([^)]*\\)$`,
  "i"
);

const DROP_TRIGGER_IF_EXISTS_RE = new RegExp(
  `^DROP\\s+TRIGGER\\s+IF\\s+EXISTS\\s+(${IDENT})\\s+ON\\s+(${QUALIFIED_IDENT})$`,
  "i"
);

const GRANT_TABLE_RE = new RegExp(
  `^GRANT\\s+(?:SELECT|INSERT|UPDATE|DELETE|TRUNCATE|REFERENCES|TRIGGER|USAGE)(?:\\s*,\\s*(?:SELECT|INSERT|UPDATE|DELETE|TRUNCATE|REFERENCES|TRIGGER|USAGE))*\\s+ON\\s+(?:TABLE\\s+|SEQUENCE\\s+)?${QUALIFIED_IDENT}\\s+TO\\s+${IDENT}(?:\\s*,\\s*${IDENT})*$`,
  "i"
);

const COMMENT_ON_RE = new RegExp(
  `^COMMENT\\s+ON\\s+(?:(?:TABLE|INDEX|TYPE|SCHEMA|VIEW|MATERIALIZED\\s+VIEW|EXTENSION|SEQUENCE)\\s+${QUALIFIED_IDENT}|COLUMN\\s+${QUALIFIED_IDENT}\\.${IDENT}|CONSTRAINT\\s+${IDENT}\\s+ON\\s+${QUALIFIED_IDENT})\\s+IS\\s+(?:'(?:''|[^'])*'|NULL)$`,
  "i"
);

const INSERT_INTO_HEADER_RE = new RegExp(
  `^INSERT\\s+INTO\\s+(${QUALIFIED_IDENT})\\s+[\\s\\S]+$`,
  "i"
);

const UPDATE_BOUNDED_HEADER_RE = new RegExp(
  `^UPDATE\\s+(?:ONLY\\s+)?(${QUALIFIED_IDENT})(?:\\s+(?:AS\\s+)?(?!SET\\b)${IDENT})?\\s+SET\\b([\\s\\S]+)$`,
  "i"
);

const DISALLOWED_ADD_COLUMN_KEYWORDS_RE =
  /\b(?:DROP|RENAME|ALTER|GENERATED|VALIDATE|SMALLSERIAL|BIGSERIAL|SERIAL2|SERIAL4|SERIAL8|SERIAL)\b/i;

const ADD_COLUMN_ACTION_RE = new RegExp(
  `^ADD\\s+(?:COLUMN\\s+)?(?:IF\\s+NOT\\s+EXISTS\\s+)?(${IDENT})\\s+([\\s\\S]+)$`,
  "i"
);

const ADD_CONSTRAINT_ACTION_RE = new RegExp(
  `^ADD\\s+CONSTRAINT\\s+${IDENT}\\s+([\\s\\S]+)$`,
  "i"
);

const VALIDATE_CONSTRAINT_ACTION_RE = new RegExp(
  `^VALIDATE\\s+CONSTRAINT\\s+${IDENT}$`,
  "i"
);

const ENABLE_OR_FORCE_RLS_ACTION_RE =
  /^(?:ENABLE|FORCE)\s+ROW\s+LEVEL\s+SECURITY$/i;

interface MigrationContext {
  newlyCreatedTables: ReadonlySet<string>;
  createdPolicies: ReadonlySet<string>;
  createdTriggers: ReadonlySet<string>;
  allowReviewedDataBackfill?: boolean;
}

interface SplitResult {
  ok: true;
  statements: string[];
}

interface SplitError {
  ok: false;
  error: string;
}

function normalizeSingleIdent(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) {
    return trimmed.slice(1, -1).replace(/""/g, '"').toLowerCase();
  }
  return trimmed.toLowerCase();
}

function normalizeQualifiedTable(raw: string): string {
  const trimmed = raw.trim();
  const parts: string[] = [];
  let current = "";
  let inDouble = false;

  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i] ?? "";
    const next = trimmed[i + 1] ?? "";
    if (inDouble) {
      current += ch;
      if (ch === '"' && next === '"') {
        current += next;
        i += 1;
      } else if (ch === '"') {
        inDouble = false;
      }
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      current += ch;
    } else if (ch === ".") {
      parts.push(normalizeSingleIdent(current));
      current = "";
    } else {
      current += ch;
    }
  }
  if (current.trim()) {
    parts.push(normalizeSingleIdent(current));
  }
  if (parts.length === 1) {
    return `public.${parts[0]}`;
  }
  return parts.join(".");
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

function splitTopLevelCommas(segment: string): string[] {
  const parts: string[] = [];
  let start = 0;
  let i = 0;
  const len = segment.length;
  let inSingle = false;
  let inEscapeSingle = false;
  let inDouble = false;
  let dollarTag: string | null = null;
  let parenDepth = 0;
  let bracketDepth = 0;

  while (i < len) {
    const ch = segment[i] ?? "";
    const next = segment[i + 1] ?? "";

    if (dollarTag !== null) {
      if (segment.startsWith(dollarTag, i)) {
        i += dollarTag.length;
        dollarTag = null;
      } else {
        i += 1;
      }
      continue;
    }

    if (inEscapeSingle) {
      if (ch === "\\") i += 2;
      else if (ch === "'" && next === "'") i += 2;
      else if (ch === "'") {
        inEscapeSingle = false;
        i += 1;
      } else i += 1;
      continue;
    }

    if (inSingle) {
      if (ch === "'" && next === "'") i += 2;
      else if (ch === "'") {
        inSingle = false;
        i += 1;
      } else i += 1;
      continue;
    }

    if (inDouble) {
      if (ch === '"' && next === '"') i += 2;
      else if (ch === '"') {
        inDouble = false;
        i += 1;
      } else i += 1;
      continue;
    }

    if (isEscapeStringStart(segment, i)) {
      inEscapeSingle = true;
      i += 2;
      continue;
    }

    if (isIdentStart(ch)) {
      let end = i + 1;
      while (end < len && isIdentCont(segment[end] ?? "")) {
        end += 1;
      }
      i = end;
      continue;
    }

    if (ch === "'") {
      inSingle = true;
      i += 1;
      continue;
    }

    if (ch === '"') {
      inDouble = true;
      i += 1;
      continue;
    }

    if (ch === "$") {
      const tag = matchDollarTag(segment, i);
      if (tag !== null) {
        dollarTag = tag;
        i += tag.length;
        continue;
      }
    }

    if (ch === "(") parenDepth += 1;
    else if (ch === ")") parenDepth = Math.max(0, parenDepth - 1);
    else if (ch === "[") bracketDepth += 1;
    else if (ch === "]") bracketDepth = Math.max(0, bracketDepth - 1);
    else if (ch === "," && parenDepth === 0 && bracketDepth === 0) {
      parts.push(segment.slice(start, i).trim());
      start = i + 1;
    }
    i += 1;
  }

  parts.push(segment.slice(start).trim());
  return parts.filter((p) => p.length > 0);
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

function stripForeignKeyReferentialActions(scanned: string): string {
  return scanned.replace(
    /\bON\s+(?:DELETE|UPDATE)\s+(?:NO\s+ACTION|RESTRICT|CASCADE|SET\s+NULL(?:\s*\([^)]*\))?|SET\s+DEFAULT)\b/gi,
    " "
  );
}

function classifyAddConstraintClause(clause: string): boolean {
  const trimmed = clause.trim();
  const scanned = stripForeignKeyReferentialActions(stripQuotedLiteralsForScan(trimmed));
  if (/\b(?:DROP|DELETE|UPDATE|INSERT|TRUNCATE|RENAME|ALTER|EXECUTE)\b/i.test(scanned)) {
    return false;
  }
  if (/^CHECK\s*\([\s\S]+\)(?:\s+NOT\s+VALID)?$/i.test(trimmed)) {
    return true;
  }
  if (
    new RegExp(
      `^UNIQUE\\s*\\([\\s\\S]+\\)$`,
      "i"
    ).test(trimmed)
  ) {
    return true;
  }
  if (
    new RegExp(
      `^FOREIGN\\s+KEY\\s*\\([\\s\\S]+\\)\\s+REFERENCES\\s+${QUALIFIED_IDENT}(?:\\s*\\([\\s\\S]+\\))?(?:\\s+ON\\s+(?:DELETE|UPDATE)\\s+(?:NO\\s+ACTION|RESTRICT|CASCADE|SET\\s+NULL(?:\\s*\\([^)]+\\))?|SET\\s+DEFAULT))*(?:\\s+NOT\\s+VALID)?$`,
      "i"
    ).test(trimmed)
  ) {
    return true;
  }
  return false;
}

function classifyAlterTableSingleAction(action: string): {
  safe: boolean;
  matchedRule?: SafeDdlRule;
  reason: string;
} {
  const trimmed = action.trim();
  if (!trimmed) {
    return { safe: false, reason: "Empty ALTER TABLE action (fail-closed)" };
  }

  if (ENABLE_OR_FORCE_RLS_ACTION_RE.test(trimmed)) {
    return {
      safe: true,
      matchedRule: "ENABLE_OR_FORCE_RLS",
      reason: "Allowed additive ENABLE/FORCE ROW LEVEL SECURITY"
    };
  }

  if (VALIDATE_CONSTRAINT_ACTION_RE.test(trimmed)) {
    return {
      safe: true,
      matchedRule: "ADD_CONSTRAINT",
      reason: "Allowed VALIDATE CONSTRAINT"
    };
  }

  const constraintMatch = ADD_CONSTRAINT_ACTION_RE.exec(trimmed);
  if (constraintMatch) {
    const constraintBody = constraintMatch[1] ?? "";
    if (classifyAddConstraintClause(constraintBody)) {
      return {
        safe: true,
        matchedRule: "ADD_CONSTRAINT",
        reason: "Allowed additive ALTER TABLE ADD CONSTRAINT"
      };
    }
    return {
      safe: false,
      reason: "ALTER TABLE ADD CONSTRAINT body is outside the additive allowlist (fail-closed)"
    };
  }

  const addColMatch = ADD_COLUMN_ACTION_RE.exec(trimmed);
  if (!addColMatch) {
    return {
      safe: false,
      reason: "ALTER TABLE action is outside the additive DDL allowlist (fail-closed)"
    };
  }

  const colRest = (addColMatch[2] ?? "").trim();
  const scannedRest = stripQuotedLiteralsForScan(colRest);

  if (DISALLOWED_ADD_COLUMN_KEYWORDS_RE.test(scannedRest)) {
    return {
      safe: false,
      reason: "ADD COLUMN contains non-allowlist modifier (e.g. SERIAL, GENERATED, DROP, or RENAME)"
    };
  }

  const hasNotNull = /\bNOT\s+NULL\b/i.test(scannedRest);
  const hasDefault = /\bDEFAULT\b/i.test(scannedRest);
  if (hasNotNull && !hasDefault) {
    return {
      safe: false,
      reason: "ADD COLUMN NOT NULL without DEFAULT is not backward-compatible (fail-closed)"
    };
  }

  // Column definition must start with a valid PostgreSQL type (built-in or qualified enum/domain)
  const startsWithType = new RegExp(`^${QUALIFIED_IDENT}`, "i").test(colRest);
  if (!startsWithType) {
    return {
      safe: false,
      reason: "Unrecognized ADD COLUMN data type (fail-closed)"
    };
  }

  // Forbid dangerous keywords or subqueries anywhere in column modifiers (allowing FK ON DELETE/ON UPDATE)
  const scannedWithoutFkActions = stripForeignKeyReferentialActions(scannedRest);
  if (
    /\b(?:SELECT|INSERT|UPDATE|DELETE|TRUNCATE|UNION|EXECUTE|PRIMARY\s+KEY)\b/i.test(
      scannedWithoutFkActions
    )
  ) {
    return {
      safe: false,
      reason: "ADD COLUMN contains disallowed SQL keyword or subquery (fail-closed)"
    };
  }

  return {
    safe: true,
    matchedRule: hasDefault ? "ADD_COLUMN_WITH_DEFAULT" : "ADD_COLUMN_NULLABLE",
    reason: hasDefault
      ? "Allowed additive ADD COLUMN with DEFAULT"
      : "Allowed additive nullable ADD COLUMN"
  };
}

function classifyInsertOnConflictDoNothing(
  statement: string,
  context: MigrationContext
): SqlStatementClassification | null {
  const match = INSERT_INTO_HEADER_RE.exec(statement);
  if (!match) return null;

  const targetTable = normalizeQualifiedTable(match[1] ?? "");
  const scanned = stripQuotedLiteralsForScan(statement).trim();

  // Must end strictly with ON CONFLICT [...] DO NOTHING (no DO UPDATE, no RETURNING)
  if (!/\bON\s+CONFLICT(?:\s*\([^)]+\)|\s+ON\s+CONSTRAINT\s+"?[A-Za-z0-9_$]*"?)?\s+DO\s+NOTHING$/i.test(scanned)) {
    return {
      statement,
      safe: false,
      reason: "INSERT in migration is only allowed with ON CONFLICT ... DO NOTHING (fail-closed)"
    };
  }

  if (/\b(?:DELETE|UPDATE|DROP|TRUNCATE|ALTER|EXECUTE|RETURNING)\b/i.test(scanned)) {
    return {
      statement,
      safe: false,
      reason: "INSERT ON CONFLICT DO NOTHING contains disallowed keyword (fail-closed)"
    };
  }

  if (!context.newlyCreatedTables.has(targetTable) && !context.allowReviewedDataBackfill) {
    return {
      statement,
      safe: false,
      reason: `INSERT backfill into existing table "${targetTable}" requires manual review (only tables created in the same migration auto-pass)`
    };
  }

  return {
    statement,
    safe: true,
    matchedRule: "INSERT_ON_CONFLICT_DO_NOTHING",
    reason: context.newlyCreatedTables.has(targetTable)
      ? "Allowed idempotent INSERT ... ON CONFLICT DO NOTHING into newly created table"
      : "Allowed reviewed idempotent INSERT ... ON CONFLICT DO NOTHING backfill"
  };
}

function classifyReviewedBoundedUpdate(
  statement: string,
  context: MigrationContext
): SqlStatementClassification | null {
  if (!context.allowReviewedDataBackfill) return null;
  const match = UPDATE_BOUNDED_HEADER_RE.exec(statement);
  if (!match) return null;

  const afterSet = (match[2] ?? "").trim();
  const scanned = stripQuotedLiteralsForScan(statement).trim();
  if (
    /\b(?:DROP|DELETE|TRUNCATE|ALTER|CREATE|GRANT|REVOKE|EXECUTE|COPY|RETURNING)\b/i.test(scanned)
  ) {
    return {
      statement,
      safe: false,
      reason: "Reviewed UPDATE contains disallowed DDL/DML keyword (fail-closed)"
    };
  }

  const whereIdx = findKeywordAtTopLevel(afterSet, "WHERE");
  if (whereIdx === -1) {
    return {
      statement,
      safe: false,
      reason: "Unbounded UPDATE without top-level WHERE clause is disallowed (fail-closed)"
    };
  }

  const setClause = afterSet.slice(0, whereIdx).trim();
  const whereClause = afterSet.slice(whereIdx + 5).trim();
  if (!setClause || !whereClause) {
    return {
      statement,
      safe: false,
      reason: "UPDATE missing non-empty SET or WHERE clause (fail-closed)"
    };
  }

  let coreWhere = stripQuotedLiteralsForScan(whereClause).trim();
  while (
    coreWhere.startsWith("(") &&
    coreWhere.endsWith(")") &&
    isSingleOuterParenGroup(coreWhere)
  ) {
    coreWhere = coreWhere.slice(1, -1).trim();
  }

  if (
    !coreWhere ||
    /^(?:true|not\s+false)$/i.test(coreWhere) ||
    /^(\d+|''|""|[A-Za-z_][A-Za-z0-9_$]*)\s*=\s*\1$/i.test(coreWhere)
  ) {
    return {
      statement,
      safe: false,
      reason: "Tautological UPDATE WHERE clause is disallowed (fail-closed)"
    };
  }

  return {
    statement,
    safe: true,
    matchedRule: "UPDATE_BOUNDED_WHERE",
    reason: "Allowed reviewed bounded UPDATE ... WHERE backfill"
  };
}

function extractDoDollarBody(statement: string): string | null {
  let rest = statement.trim();
  if (!/^DO\b/i.test(rest)) return null;
  rest = rest.slice(2).trim();

  const leadingLang = /^LANGUAGE\s+(?:plpgsql|'plpgsql'|"plpgsql")\b/i.exec(rest);
  if (leadingLang) {
    rest = rest.slice(leadingLang[0].length).trim();
  }

  const tag = matchDollarTag(rest, 0);
  if (!tag) return null;

  // Find matching closing dollar tag
  const closeIdx = rest.indexOf(tag, tag.length);
  if (closeIdx === -1) return null;

  const body = rest.slice(tag.length, closeIdx);
  const afterClose = rest.slice(closeIdx + tag.length).trim();
  if (
    afterClose.length > 0 &&
    !/^LANGUAGE\s+(?:plpgsql|'plpgsql'|"plpgsql")$/i.test(afterClose)
  ) {
    return null;
  }

  return body;
}

function isSafeCatalogGuardCondition(
  condition: string,
  allowReviewedDataBackfill = false
): boolean {
  const trimmed = condition.trim();
  if (!trimmed || !hasBalancedParens(trimmed)) {
    return false;
  }
  const scanned = stripQuotedLiteralsForScan(trimmed);
  if (/\b(?:DROP|DELETE|UPDATE|INSERT|TRUNCATE|ALTER|CREATE|GRANT|REVOKE|EXECUTE)\b/i.test(scanned)) {
    return false;
  }
  if (/^(?:NOT\s+)?EXISTS\s*\(\s*SELECT\b[\s\S]*\)$/i.test(trimmed)) {
    return true;
  }
  if (allowReviewedDataBackfill) {
    if (/\bSELECT\b/i.test(scanned)) {
      return false;
    }
    return /^[A-Za-z0-9_$"'\s(),=<>!+\-*]+$/.test(scanned);
  }
  return false;
}

function extractSqlCommentsOnly(sql: string): string {
  const comments: string[] = [];
  let i = 0;
  const len = sql.length;
  let inSingle = false;
  let inEscapeSingle = false;
  let inDouble = false;
  let dollarTag: string | null = null;
  let blockCommentDepth = 0;
  let blockStart = 0;

  while (i < len) {
    const ch = sql[i] ?? "";
    const next = sql[i + 1] ?? "";

    if (blockCommentDepth > 0) {
      if (ch === "/" && next === "*") {
        blockCommentDepth += 1;
        i += 2;
      } else if (ch === "*" && next === "/") {
        blockCommentDepth -= 1;
        if (blockCommentDepth === 0) {
          comments.push(sql.slice(blockStart, i));
        }
        i += 2;
      } else {
        i += 1;
      }
      continue;
    }

    if (dollarTag !== null) {
      if (sql.startsWith(dollarTag, i)) {
        i += dollarTag.length;
        dollarTag = null;
      } else {
        i += 1;
      }
      continue;
    }

    if (inEscapeSingle) {
      if (ch === "\\") i += 2;
      else if (ch === "'" && next === "'") i += 2;
      else if (ch === "'") {
        inEscapeSingle = false;
        i += 1;
      } else i += 1;
      continue;
    }

    if (inSingle) {
      if (ch === "'" && next === "'") i += 2;
      else if (ch === "'") {
        inSingle = false;
        i += 1;
      } else i += 1;
      continue;
    }

    if (inDouble) {
      if (ch === '"' && next === '"') i += 2;
      else if (ch === '"') {
        inDouble = false;
        i += 1;
      } else i += 1;
      continue;
    }

    if (ch === "-" && next === "-") {
      const lineStart = i + 2;
      i += 2;
      while (i < len && sql[i] !== "\n" && sql[i] !== "\r") {
        i += 1;
      }
      comments.push(sql.slice(lineStart, i));
      continue;
    }

    if (ch === "/" && next === "*") {
      blockCommentDepth = 1;
      blockStart = i + 2;
      i += 2;
      continue;
    }

    if (isEscapeStringStart(sql, i)) {
      inEscapeSingle = true;
      i += 2;
      continue;
    }

    if (isIdentStart(ch)) {
      let end = i + 1;
      while (end < len && isIdentCont(sql[end] ?? "")) {
        end += 1;
      }
      i = end;
      continue;
    }

    if (ch === "'") {
      inSingle = true;
      i += 1;
      continue;
    }

    if (ch === '"') {
      inDouble = true;
      i += 1;
      continue;
    }

    if (ch === "$") {
      const tag = matchDollarTag(sql, i);
      if (tag !== null) {
        dollarTag = tag;
        i += tag.length;
        continue;
      }
    }

    i += 1;
  }

  return comments.join("\n");
}

/**
 * Detects whether a SQL migration explicitly declares post-deploy execution
 * inside SQL comments (never inspecting string literals or data payloads).
 */
export function isPostDeploySqlMigration(sql: string): boolean {
  const commentText = extractSqlCommentsOnly(sql);
  if (!commentText.trim()) {
    return false;
  }
  if (/\bshipqueue\s*:\s*(?:apply|timing)\s*=\s*post[-_]deploy\b/i.test(commentText)) {
    return true;
  }
  if (
    /(?:применяется[^\r\n]*после\s+`?deploy(?:\.sh)?`?|apply[^\r\n]*after\s+`?deploy(?:\.sh)?`?)/i.test(
      commentText
    )
  ) {
    return true;
  }
  return false;
}

function isSafePlpgsqlDeclaration(decl: string): boolean {
  const trimmed = decl.trim();
  if (!trimmed) return true;
  const scanned = stripQuotedLiteralsForScan(trimmed);
  if (/\b(?:DROP|DELETE|UPDATE|INSERT|TRUNCATE|ALTER|CREATE|GRANT|REVOKE|EXECUTE)\b/i.test(scanned)) {
    return false;
  }
  return new RegExp(`^${IDENT}\\s+(?:CONSTANT\\s+)?[A-Za-z_][\\s\\S]*$`, "i").test(trimmed);
}

function isSafePlpgsqlHousekeeping(stmt: string): boolean {
  const trimmed = stmt.trim();
  const scanned = stripQuotedLiteralsForScan(trimmed);
  if (/\b(?:DROP|DELETE|UPDATE|INSERT|TRUNCATE|ALTER|CREATE|GRANT|REVOKE|EXECUTE)\b/i.test(scanned)) {
    return false;
  }
  if (/^NULL$/i.test(trimmed)) return true;
  if (/^PERFORM\s+set_config\s*\([\s\S]+\)$/i.test(trimmed)) return true;
  if (new RegExp(`^GET\\s+DIAGNOSTICS\\s+${IDENT}\\s*(?:=|:=)\\s*ROW_COUNT$`, "i").test(trimmed)) {
    return true;
  }
  if (/^RAISE\s+(?:NOTICE|INFO|LOG|DEBUG)\b[\s\S]*$/i.test(trimmed)) return true;
  if (new RegExp(`^${IDENT}\\s*:=\\s*[\\s\\S]+$`, "i").test(trimmed)) return true;
  return false;
}

function findKeywordAtTopLevel(text: string, keyword: string): number {
  const upperKw = keyword.toUpperCase();
  let i = 0;
  const len = text.length;
  let inSingle = false;
  let inEscapeSingle = false;
  let inDouble = false;
  let dollarTag: string | null = null;
  let parenDepth = 0;

  while (i < len) {
    const ch = text[i] ?? "";
    const next = text[i + 1] ?? "";

    if (dollarTag !== null) {
      if (text.startsWith(dollarTag, i)) {
        i += dollarTag.length;
        dollarTag = null;
      } else i += 1;
      continue;
    }
    if (inEscapeSingle) {
      if (ch === "\\") i += 2;
      else if (ch === "'" && next === "'") i += 2;
      else if (ch === "'") {
        inEscapeSingle = false;
        i += 1;
      } else i += 1;
      continue;
    }
    if (inSingle) {
      if (ch === "'" && next === "'") i += 2;
      else if (ch === "'") {
        inSingle = false;
        i += 1;
      } else i += 1;
      continue;
    }
    if (inDouble) {
      if (ch === '"' && next === '"') i += 2;
      else if (ch === '"') {
        inDouble = false;
        i += 1;
      } else i += 1;
      continue;
    }
    if (isEscapeStringStart(text, i)) {
      inEscapeSingle = true;
      i += 2;
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      i += 1;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      i += 1;
      continue;
    }
    if (ch === "$") {
      const tag = matchDollarTag(text, i);
      if (tag !== null) {
        dollarTag = tag;
        i += tag.length;
        continue;
      }
    }
    if (ch === "(") {
      parenDepth += 1;
      i += 1;
      continue;
    }
    if (ch === ")") {
      parenDepth = Math.max(0, parenDepth - 1);
      i += 1;
      continue;
    }

    if (isIdentStart(ch)) {
      let end = i + 1;
      while (end < len && isIdentCont(text[end] ?? "")) {
        end += 1;
      }
      const word = text.slice(i, end).toUpperCase();
      if (parenDepth === 0 && word === upperKw) {
        return i;
      }
      i = end;
      continue;
    }

    i += 1;
  }

  return -1;
}

function validatePlpgsqlBlockBody(
  rawBody: string,
  context: MigrationContext,
  depth = 0
): { ok: true } | { ok: false; reason: string } {
  if (depth > 8) {
    return { ok: false, reason: "PL/pgSQL block nesting exceeds maximum depth (fail-closed)" };
  }

  let body = rawBody.trim();
  if (body.endsWith(";")) {
    body = body.slice(0, -1).trim();
  }

  if (/^DECLARE\b/i.test(body)) {
    const afterDeclare = body.slice(7).trim();
    const beginIdx = findKeywordAtTopLevel(afterDeclare, "BEGIN");
    if (beginIdx === -1) {
      return { ok: false, reason: "PL/pgSQL DECLARE block missing BEGIN (fail-closed)" };
    }
    const declText = afterDeclare.slice(0, beginIdx).trim();
    const declSplit = splitSqlStatements(declText);
    if (!declSplit.ok) {
      return { ok: false, reason: declSplit.error };
    }
    for (const decl of declSplit.statements) {
      if (!isSafePlpgsqlDeclaration(decl)) {
        return { ok: false, reason: "Unsafe PL/pgSQL DECLARE statement (fail-closed)" };
      }
    }
    body = afterDeclare.slice(beginIdx).trim();
  }

  if (/^BEGIN\b/i.test(body)) {
    const endMatch = /\bEND(?:\s+[A-Za-z_][A-Za-z0-9_$]*)?$/i.exec(body);
    if (!endMatch) {
      return { ok: false, reason: "PL/pgSQL BEGIN block missing closing END (fail-closed)" };
    }
    const inner = body.slice(5, endMatch.index).trim();
    return validatePlpgsqlStatementList(inner, context, depth + 1);
  }

  return { ok: false, reason: "PL/pgSQL DO block must contain a BEGIN ... END block (fail-closed)" };
}

function validatePlpgsqlStatementList(
  listSql: string,
  context: MigrationContext,
  depth: number
): { ok: true } | { ok: false; reason: string } {
  if (depth > 8) {
    return { ok: false, reason: "PL/pgSQL statement nesting exceeds maximum depth (fail-closed)" };
  }
  const split = splitSqlStatements(listSql);
  if (!split.ok) {
    return { ok: false, reason: split.error };
  }

  const stmts = split.statements;
  let idx = 0;
  while (idx < stmts.length) {
    const stmt = (stmts[idx] ?? "").trim();
    if (!stmt) {
      idx += 1;
      continue;
    }

    // Hard ban on dynamic SQL EXECUTE
    const firstWord = (/^[A-Za-z_]+/.exec(stmt)?.[0] ?? "").toUpperCase();
    if (firstWord === "EXECUTE") {
      return { ok: false, reason: "Dynamic SQL EXECUTE inside DO block is disallowed (fail-closed)" };
    }

    if (firstWord === "IF") {
      // Because splitSqlStatements splits on ';', `IF cond THEN first_inner` is stmt[idx],
      // followed by zero or more inner statements until `END IF`!
      const thenIdx = findKeywordAtTopLevel(stmt.slice(2), "THEN");
      if (thenIdx === -1) {
        return { ok: false, reason: "PL/pgSQL IF statement missing THEN (fail-closed)" };
      }
      const cond = stmt.slice(2, 2 + thenIdx).trim();
      if (!isSafeCatalogGuardCondition(cond, Boolean(context.allowReviewedDataBackfill))) {
        return {
          ok: false,
          reason: "PL/pgSQL IF condition is outside catalog EXISTS guard allowlist (fail-closed)"
        };
      }

      const collectedInner: string[] = [];
      const firstInner = stmt.slice(2 + thenIdx + 4).trim();
      if (firstInner) {
        collectedInner.push(firstInner);
      }

      let ifDepth = 1;
      idx += 1;
      while (idx < stmts.length && ifDepth > 0) {
        const cur = (stmts[idx] ?? "").trim();
        if (/^IF\b/i.test(cur)) {
          ifDepth += 1;
          collectedInner.push(cur);
        } else if (/^END\s+IF$/i.test(cur)) {
          ifDepth -= 1;
          if (ifDepth > 0) {
            collectedInner.push(cur);
          }
        } else if (ifDepth === 1 && /^ELSIF\b/i.test(cur)) {
          const elsifThen = findKeywordAtTopLevel(cur.slice(5), "THEN");
          if (elsifThen === -1) {
            return { ok: false, reason: "PL/pgSQL ELSIF missing THEN (fail-closed)" };
          }
          const elsifCond = cur.slice(5, 5 + elsifThen).trim();
          if (!isSafeCatalogGuardCondition(elsifCond, Boolean(context.allowReviewedDataBackfill))) {
            return { ok: false, reason: "PL/pgSQL ELSIF condition is not allowed (fail-closed)" };
          }
          const afterElsifThen = cur.slice(5 + elsifThen + 4).trim();
          if (afterElsifThen) collectedInner.push(afterElsifThen);
        } else if (ifDepth === 1 && /^ELSE\b/i.test(cur)) {
          const afterElse = cur.slice(4).trim();
          if (afterElse) collectedInner.push(afterElse);
        } else {
          collectedInner.push(cur);
        }
        idx += 1;
      }

      if (ifDepth !== 0) {
        return { ok: false, reason: "Unclosed PL/pgSQL IF ... END IF block (fail-closed)" };
      }

      const innerRes = validatePlpgsqlStatementList(
        `${collectedInner.join(";\n")};`,
        context,
        depth + 1
      );
      if (!innerRes.ok) return innerRes;
      continue;
    }

    if (firstWord === "FOR") {
      const loopIdx = findKeywordAtTopLevel(stmt, "LOOP");
      if (loopIdx === -1) {
        return { ok: false, reason: "PL/pgSQL FOR loop missing LOOP keyword (fail-closed)" };
      }
      const header = stmt.slice(0, loopIdx).trim();
      const scannedHeader = stripQuotedLiteralsForScan(header);
      const forHeaderPattern = context.allowReviewedDataBackfill
        ? new RegExp(`^FOR\\s+${IDENT}(?:\\s*,\\s*${IDENT})*\\s+IN\\s+SELECT\\b[\\s\\S]*$`, "i")
        : /^FOR\s+[A-Za-z_][A-Za-z0-9_$]*\s+IN\s+SELECT\b[\s\S]*$/i;
      if (
        !forHeaderPattern.test(header) ||
        /\b(?:DROP|DELETE|UPDATE|INSERT|TRUNCATE|ALTER|CREATE|GRANT|REVOKE|EXECUTE)\b/i.test(
          scannedHeader
        )
      ) {
        return { ok: false, reason: "PL/pgSQL FOR loop header is outside SELECT allowlist" };
      }

      const collectedLoop: string[] = [];
      const firstLoopStmt = stmt.slice(loopIdx + 4).trim();
      if (firstLoopStmt) {
        collectedLoop.push(firstLoopStmt);
      }

      let loopDepth = 1;
      idx += 1;
      while (idx < stmts.length && loopDepth > 0) {
        const cur = (stmts[idx] ?? "").trim();
        if (/^(?:FOR|WHILE)\b[\s\S]*\bLOOP\b/i.test(cur) || /^LOOP\b/i.test(cur)) {
          loopDepth += 1;
          collectedLoop.push(cur);
        } else if (/^END\s+LOOP$/i.test(cur)) {
          loopDepth -= 1;
          if (loopDepth > 0) {
            collectedLoop.push(cur);
          }
        } else {
          collectedLoop.push(cur);
        }
        idx += 1;
      }

      if (loopDepth !== 0) {
        return { ok: false, reason: "Unclosed PL/pgSQL FOR ... END LOOP block (fail-closed)" };
      }

      const loopRes = validatePlpgsqlStatementList(
        `${collectedLoop.join(";\n")};`,
        context,
        depth + 1
      );
      if (!loopRes.ok) return loopRes;
      continue;
    }

    if (isSafePlpgsqlHousekeeping(stmt)) {
      idx += 1;
      continue;
    }

    const innerClassified = classifySingleStatement(stmt, context);
    if (!innerClassified.safe) {
      return {
        ok: false,
        reason: `Disallowed statement inside DO block: ${innerClassified.reason}`
      };
    }

    idx += 1;
  }

  return { ok: true };
}

function buildMigrationContext(
  statements: readonly string[],
  allowReviewedDataBackfill = false
): MigrationContext {
  const newlyCreatedTables = new Set<string>();
  const createdPolicies = new Set<string>();
  const createdTriggers = new Set<string>();

  for (const stmt of statements) {
    if (!hasBalancedParens(stmt)) continue;

    const ctMatch = CREATE_TABLE_HEADER_RE.exec(stmt);
    if (ctMatch) {
      const bodyFromOpenParen = stmt.slice(ctMatch[0].length - 1);
      if (isSingleOuterParenGroup(bodyFromOpenParen)) {
        newlyCreatedTables.add(normalizeQualifiedTable(ctMatch[1] ?? ""));
      }
      continue;
    }

    const cpMatch = CREATE_POLICY_RE.exec(stmt);
    if (cpMatch) {
      const pol = normalizeSingleIdent(cpMatch[1] ?? "");
      const tbl = normalizeQualifiedTable(cpMatch[2] ?? "");
      createdPolicies.add(`${tbl}::${pol}`);
      continue;
    }

    const ctrgMatch = CREATE_TRIGGER_RE.exec(stmt);
    if (ctrgMatch) {
      const trg = normalizeSingleIdent(ctrgMatch[1] ?? "");
      const tbl = normalizeQualifiedTable(ctrgMatch[2] ?? "");
      createdTriggers.add(`${tbl}::${trg}`);
    }
  }

  return {
    newlyCreatedTables,
    createdPolicies,
    createdTriggers,
    allowReviewedDataBackfill
  };
}

function classifySingleStatement(
  statement: string,
  context: MigrationContext
): SqlStatementClassification {
  // Handle DO $$ ... $$ before paren check on raw SQL (dollar body has its own inner parser)
  const doBody = extractDoDollarBody(statement);
  if (doBody !== null) {
    const doRes = validatePlpgsqlBlockBody(doBody, context);
    if (!doRes.ok) {
      return {
        statement,
        safe: false,
        reason: doRes.reason
      };
    }
    return {
      statement,
      safe: true,
      matchedRule: "DO_PLPGSQL_ADDITIVE",
      reason: "Allowed additive PL/pgSQL DO block"
    };
  }

  if (!hasBalancedParens(statement)) {
    return {
      statement,
      safe: false,
      reason: "Unbalanced parentheses in SQL statement"
    };
  }

  if (SET_SESSION_GUARD_RE.test(statement)) {
    return {
      statement,
      safe: true,
      matchedRule: "SET_SESSION_GUARD",
      reason: "Allowed session lock/statement timeout guard"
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
      reason: "Allowed additive CREATE TABLE"
    };
  }

  const createTypeMatch = CREATE_TYPE_ENUM_HEADER_RE.exec(statement);
  if (createTypeMatch) {
    const bodyFromOpenParen = statement.slice(createTypeMatch[0].length - 1);
    if (!isSingleOuterParenGroup(bodyFromOpenParen)) {
      return {
        statement,
        safe: false,
        reason: "CREATE TYPE AS ENUM contains trailing clauses (fail-closed)"
      };
    }
    return {
      statement,
      safe: true,
      matchedRule: "CREATE_TYPE_ENUM",
      reason: "Allowed additive CREATE TYPE AS ENUM"
    };
  }

  const alterTableMatch = ALTER_TABLE_HEADER_RE.exec(statement);
  if (alterTableMatch) {
    const actionsRaw = (alterTableMatch[2] ?? "").trim();
    const actions = splitTopLevelCommas(actionsRaw);
    if (actions.length === 0) {
      return {
        statement,
        safe: false,
        reason: "Empty ALTER TABLE statement (fail-closed)"
      };
    }

    let primaryRule: SafeDdlRule = "ADD_COLUMN_NULLABLE";
    for (const action of actions) {
      const actionRes = classifyAlterTableSingleAction(action);
      if (!actionRes.safe) {
        return {
          statement,
          safe: false,
          reason: actionRes.reason
        };
      }
      if (actionRes.matchedRule) {
        primaryRule = actionRes.matchedRule;
      }
    }

    return {
      statement,
      safe: true,
      matchedRule: primaryRule,
      reason: "Allowed additive ALTER TABLE action(s)"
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

  const regularIdxMatch = CREATE_INDEX_REGULAR_RE.exec(statement);
  if (regularIdxMatch) {
    const targetTable = normalizeQualifiedTable(regularIdxMatch[1] ?? "");
    if (!context.newlyCreatedTables.has(targetTable)) {
      return {
        statement,
        safe: false,
        reason: `Non-concurrent CREATE INDEX on existing table "${targetTable}" locks writes; use CREATE INDEX CONCURRENTLY in a separate migration file`
      };
    }
    return {
      statement,
      safe: true,
      matchedRule: "CREATE_INDEX_ON_NEW_TABLE",
      reason: "Allowed transactional CREATE INDEX on table created in the same migration"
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

  if (CREATE_POLICY_RE.test(statement)) {
    const scanned = stripQuotedLiteralsForScan(statement);
    if (/\b(?:DROP|DELETE|UPDATE|INSERT|TRUNCATE|ALTER|EXECUTE)\b/i.test(scanned)) {
      return {
        statement,
        safe: false,
        reason: "CREATE POLICY contains disallowed DDL/DML keyword (fail-closed)"
      };
    }
    return {
      statement,
      safe: true,
      matchedRule: "RLS_POLICY_UPSERT",
      reason: "Allowed additive CREATE POLICY"
    };
  }

  const dropPolicyMatch = DROP_POLICY_IF_EXISTS_RE.exec(statement);
  if (dropPolicyMatch) {
    const pol = normalizeSingleIdent(dropPolicyMatch[1] ?? "");
    const tbl = normalizeQualifiedTable(dropPolicyMatch[2] ?? "");
    if (!context.createdPolicies.has(`${tbl}::${pol}`)) {
      return {
        statement,
        safe: false,
        reason: "Standalone DROP POLICY without matching CREATE POLICY in the same migration is disallowed (fail-closed)"
      };
    }
    return {
      statement,
      safe: true,
      matchedRule: "RLS_POLICY_UPSERT",
      reason: "Allowed idempotent DROP POLICY IF EXISTS paired with CREATE POLICY"
    };
  }

  if (CREATE_TRIGGER_RE.test(statement)) {
    return {
      statement,
      safe: true,
      matchedRule: "TRIGGER_UPSERT",
      reason: "Allowed additive CREATE TRIGGER"
    };
  }

  const dropTriggerMatch = DROP_TRIGGER_IF_EXISTS_RE.exec(statement);
  if (dropTriggerMatch) {
    const trg = normalizeSingleIdent(dropTriggerMatch[1] ?? "");
    const tbl = normalizeQualifiedTable(dropTriggerMatch[2] ?? "");
    if (!context.createdTriggers.has(`${tbl}::${trg}`)) {
      return {
        statement,
        safe: false,
        reason: "Standalone DROP TRIGGER without matching CREATE TRIGGER in the same migration is disallowed (fail-closed)"
      };
    }
    return {
      statement,
      safe: true,
      matchedRule: "TRIGGER_UPSERT",
      reason: "Allowed idempotent DROP TRIGGER IF EXISTS paired with CREATE TRIGGER"
    };
  }

  if (GRANT_TABLE_RE.test(statement)) {
    return {
      statement,
      safe: true,
      matchedRule: "GRANT_PRIVILEGES",
      reason: "Allowed additive GRANT privileges"
    };
  }

  const insertRes = classifyInsertOnConflictDoNothing(statement, context);
  if (insertRes !== null) {
    return insertRes;
  }

  const updateRes = classifyReviewedBoundedUpdate(statement, context);
  if (updateRes !== null) {
    return updateRes;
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

function classifySqlMigrationInternal(
  sql: string,
  allowReviewedDataBackfill: boolean
): MigrationClassification {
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

  const context = buildMigrationContext(split.statements, allowReviewedDataBackfill);
  const classified = split.statements.map((stmt) => classifySingleStatement(stmt, context));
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

export function classifySqlMigration(sql: string): MigrationClassification {
  return classifySqlMigrationInternal(sql, false);
}

export function classifyReviewedDataMigration(sql: string): MigrationClassification {
  return classifySqlMigrationInternal(sql, true);
}

function classifySqlMigrationsInternal(
  files: readonly { path: string; sql: string }[],
  allowReviewedDataBackfill: boolean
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
    const result = classifySqlMigrationInternal(file.sql, allowReviewedDataBackfill);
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

export function classifySqlMigrations(
  files: readonly { path: string; sql: string }[]
): MultiMigrationClassification {
  return classifySqlMigrationsInternal(files, false);
}

export function classifyReviewedDataMigrations(
  files: readonly { path: string; sql: string }[]
): MultiMigrationClassification {
  return classifySqlMigrationsInternal(files, true);
}
