export type PiiKind = "phone" | "email" | "snils" | "passport";

export interface PiiMatch {
  kind: PiiKind;
  start: number;
  end: number;
}

export interface PiiDetectionResult {
  hasPii: boolean;
  kinds: PiiKind[];
  matches: PiiMatch[];
}

export interface PiiMaskResult {
  masked: string;
  hasPii: boolean;
  kinds: PiiKind[];
  replacementsCount: number;
}

const MASK_LABELS: Record<PiiKind, string> = {
  phone: "[ТЕЛЕФОН СКРЫТ]",
  email: "[EMAIL СКРЫТ]",
  snils: "[СНИЛС СКРЫТ]",
  passport: "[ПАСПОРТ СКРЫТ]"
};

// Email address: standard local@domain.tld (does not match scoped @pkg/name)
const EMAIL_RE = /(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,24}(?![A-Za-z0-9_-])/g;

// International phone with explicit '+' prefix (10..15 digits total)
const PHONE_INTL_RE =
  /(?<![A-Za-z0-9_+])\+\d{1,3}[\s.-]?(?:\(\d{2,5}\)[\s.-]?)?(?:\d[\s.-]?){5,12}\d(?![A-Za-z0-9_])/g;

// Russian national phone starting with 7 or 8 with formatting separators or parens (11 digits)
const PHONE_RU_FORMATTED_RE =
  /(?<![A-Za-z0-9_+-])[78](?:[\s.-]+\(?\d{3}\)?[\s.-]+\d{3}[\s.-]+\d{2}[\s.-]?\d{2}|\s*\(\d{3}\)\s*\d{3}[\s.-]?\d{2}[\s.-]?\d{2})(?![A-Za-z0-9_])/g;

// Bare 11-digit Russian mobile number (79XXXXXXXXX / 89XXXXXXXXX), isolated from hex/long numeric tokens.
// Intentionally limited to mobile prefixes (79.../89...) when unformatted so bare 11-digit order/reference
// IDs do not false-positive; landlines and 8-800 numbers are matched when written with separators or `+`.
const PHONE_RU_BARE_MOBILE_RE = /(?<![A-Za-z0-9_+-])[78]9\d{9}(?![A-Za-z0-9_])/g;

// Canonical formatted SNILS: NNN-NNN-NNN CC or NNN-NNN-NNN-CC (validated with mod-101 checksum
// to avoid false positives on arbitrary hyphenated numeric IDs)
const SNILS_HYPHEN_RE = /(?<![A-Za-z0-9_-])\d{3}-\d{3}-\d{3}[\s-]\d{2}(?![A-Za-z0-9_-])/g;

// Space-separated SNILS: NNN NNN NNN CC (validated with mod-101 checksum)
const SNILS_SPACE_RE = /(?<![A-Za-z0-9_-])\d{3}\s\d{3}\s\d{3}\s\d{2}(?![A-Za-z0-9_-])/g;

// Keyword-prefixed SNILS (bare 11 digits or hyphen/space-formatted, even if check digit has a typo)
const SNILS_KEYWORD_RE =
  /(?<![A-Za-zА-Яа-я0-9_])(?:снилс|snils)[\s:№#-]+(\d{11}|\d{3}[-\s]\d{3}[-\s]\d{3}[-\s]\d{2})(?![A-Za-z0-9_])/gi;

// Keyword-prefixed Russian passport (series + number)
const PASSPORT_KEYWORD_RE =
  /(?<![A-Za-zА-Яа-я0-9_])(?:паспорт(?:а|у|ом|е)?|passport|серия)\s*(?:№|#|N|:)?\s*(\d{2}\s?\d{2}\s*(?:(?:номер|№|#|N)\s*)?\d{6})(?![A-Za-z0-9_])/gi;

// Unambiguous formatted Russian passport: SS SS NNNNNN (or SS SS № NNNNNN)
const PASSPORT_SPACED_RE =
  /(?<![A-Za-z0-9_.:/-])\d{2}\s\d{2}\s(?:№\s*)?\d{6}(?![A-Za-z0-9_.:/-])/g;

// Formatted Russian passport with №: SSSS № NNNNNN
const PASSPORT_NUMERO_RE = /(?<![A-Za-z0-9_])\d{4}\s*№\s*\d{6}(?![A-Za-z0-9_])/g;

function countDigits(value: string): number {
  let count = 0;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 48 && code <= 57) count += 1;
  }
  return count;
}

export function isValidSnilsChecksum(digitsOnly: string): boolean {
  if (!/^\d{11}$/.test(digitsOnly)) return false;
  const numPart = Number(digitsOnly.slice(0, 9));
  const check = Number(digitsOnly.slice(9, 11));
  if (numPart <= 1_001_998) {
    return true;
  }
  let sum = 0;
  for (let i = 0; i < 9; i += 1) {
    sum += Number(digitsOnly[i]) * (9 - i);
  }
  let expected: number;
  if (sum < 100) {
    expected = sum;
  } else if (sum === 100 || sum === 101) {
    expected = 0;
  } else {
    const mod = sum % 101;
    expected = mod === 100 ? 0 : mod;
  }
  return check === expected;
}

function collectMatches(text: string): PiiMatch[] {
  const raw: PiiMatch[] = [];

  for (const m of text.matchAll(EMAIL_RE)) {
    if (m.index !== undefined) {
      raw.push({ kind: "email", start: m.index, end: m.index + m[0].length });
    }
  }

  for (const m of text.matchAll(PHONE_INTL_RE)) {
    if (m.index !== undefined) {
      const digits = countDigits(m[0]);
      if (digits >= 10 && digits <= 15) {
        raw.push({ kind: "phone", start: m.index, end: m.index + m[0].length });
      }
    }
  }

  for (const m of text.matchAll(PHONE_RU_FORMATTED_RE)) {
    if (m.index !== undefined && countDigits(m[0]) === 11) {
      raw.push({ kind: "phone", start: m.index, end: m.index + m[0].length });
    }
  }

  for (const m of text.matchAll(PHONE_RU_BARE_MOBILE_RE)) {
    if (m.index !== undefined) {
      raw.push({ kind: "phone", start: m.index, end: m.index + m[0].length });
    }
  }

  for (const m of text.matchAll(SNILS_HYPHEN_RE)) {
    if (m.index !== undefined) {
      const digits = m[0].replace(/\D/g, "");
      if (isValidSnilsChecksum(digits)) {
        raw.push({ kind: "snils", start: m.index, end: m.index + m[0].length });
      }
    }
  }

  for (const m of text.matchAll(SNILS_SPACE_RE)) {
    if (m.index !== undefined) {
      const digits = m[0].replace(/\D/g, "");
      if (isValidSnilsChecksum(digits)) {
        raw.push({ kind: "snils", start: m.index, end: m.index + m[0].length });
      }
    }
  }

  for (const m of text.matchAll(SNILS_KEYWORD_RE)) {
    if (m.index !== undefined && m[1]) {
      const numOffset = m[0].lastIndexOf(m[1]);
      if (numOffset >= 0) {
        raw.push({
          kind: "snils",
          start: m.index + numOffset,
          end: m.index + numOffset + m[1].length
        });
      }
    }
  }

  for (const m of text.matchAll(PASSPORT_KEYWORD_RE)) {
    if (m.index !== undefined && m[1]) {
      const numOffset = m[0].lastIndexOf(m[1]);
      if (numOffset >= 0) {
        raw.push({
          kind: "passport",
          start: m.index + numOffset,
          end: m.index + numOffset + m[1].length
        });
      }
    }
  }

  for (const m of text.matchAll(PASSPORT_SPACED_RE)) {
    if (m.index !== undefined) {
      raw.push({ kind: "passport", start: m.index, end: m.index + m[0].length });
    }
  }

  for (const m of text.matchAll(PASSPORT_NUMERO_RE)) {
    if (m.index !== undefined) {
      raw.push({ kind: "passport", start: m.index, end: m.index + m[0].length });
    }
  }

  // Sort by start ascending, then longest match first; drop overlapping spans
  raw.sort((a, b) => a.start - b.start || (b.end - b.start) - (a.end - a.start));
  const resolved: PiiMatch[] = [];
  let cursor = -1;
  for (const match of raw) {
    if (match.start < cursor) continue;
    resolved.push(match);
    cursor = match.end;
  }

  return resolved;
}

export function detectPersonalData(text: string): PiiDetectionResult {
  if (!text) {
    return { hasPii: false, kinds: [], matches: [] };
  }
  const matches = collectMatches(text);
  const kinds = Array.from(new Set(matches.map((m) => m.kind)));
  return {
    hasPii: matches.length > 0,
    kinds,
    matches
  };
}

export function maskPersonalData(text: string): PiiMaskResult {
  const detected = detectPersonalData(text);
  if (!detected.hasPii) {
    return {
      masked: text,
      hasPii: false,
      kinds: [],
      replacementsCount: 0
    };
  }

  let out = "";
  let pos = 0;
  for (const match of detected.matches) {
    out += text.slice(pos, match.start);
    out += MASK_LABELS[match.kind];
    pos = match.end;
  }
  out += text.slice(pos);

  return {
    masked: out,
    hasPii: true,
    kinds: detected.kinds,
    replacementsCount: detected.matches.length
  };
}
