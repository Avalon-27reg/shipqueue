export interface ParsedPhase {
  index: number;
  title: string;
  rawLine: string;
  lineIndex: number;
}

/**
 * Matches open phase headings like:
 *   ## Фаза 1. Core API - `[ ]`
 *   ### Фаза 2. CLI runner - [ ]
 *   ### [ ] Фаза 1 - Fix parser
 *   ## Phase 1. Core API - `[ ]`
 *   ### Phase 2. CLI runner - [ ]
 */
const OPEN_PHASE_SUFFIX_RE = /^(#{2,4})\s+((?:Фаза|Phase)\s+[^\n]+?)\s+-\s+(`?)\[\s\]\3\s*$/i;
const OPEN_PHASE_PREFIX_RE = /^(#{2,4})\s+(`?)\[\s\]\2\s+((?:Фаза|Phase)\s+[^\n]+?)\s*$/i;
const CLOSED_PHASE_SUFFIX_RE = /^(#{2,4})\s+((?:Фаза|Phase)\s+[^\n]+?)\s+-\s+(`?)\[[xX]\]\3\s*$/i;
const CLOSED_PHASE_PREFIX_RE = /^(#{2,4})\s+(`?)\[[xX]\]\2\s+((?:Фаза|Phase)\s+[^\n]+?)\s*$/i;

function isClosedPhaseLine(line: string): boolean {
  return CLOSED_PHASE_SUFFIX_RE.test(line) || CLOSED_PHASE_PREFIX_RE.test(line);
}

function matchOpenPhaseTitle(line: string): string | null {
  const suffix = OPEN_PHASE_SUFFIX_RE.exec(line);
  if (suffix?.[2]) return suffix[2].trim();
  const prefix = OPEN_PHASE_PREFIX_RE.exec(line);
  if (prefix?.[3]) return prefix[3].trim();
  return null;
}

export function countClosedPhases(markdown: string): number {
  let count = 0;
  for (const line of markdown.split(/\r?\n/)) {
    if (isClosedPhaseLine(line)) {
      count += 1;
    }
  }
  return count;
}

export function parseOpenPhases(markdown: string): ParsedPhase[] {
  const lines = markdown.split(/\r?\n/);
  const phases: ParsedPhase[] = [];
  let phaseOrdinal = 0;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? "";
    if (isClosedPhaseLine(line)) {
      phaseOrdinal += 1;
      continue;
    }
    const title = matchOpenPhaseTitle(line);
    if (!title) continue;
    phaseOrdinal += 1;
    phases.push({
      index: phaseOrdinal,
      title,
      rawLine: line,
      lineIndex: i
    });
  }

  return phases;
}

export function markPhaseCompleted(markdown: string, phase: ParsedPhase): string {
  const eol = markdown.includes("\r\n") ? "\r\n" : "\n";
  const lines = markdown.split(/\r?\n/);
  const target = lines[phase.lineIndex];
  if (target === undefined) {
    throw new Error(`Phase line index ${phase.lineIndex} out of range`);
  }

  let updated = target;
  if (OPEN_PHASE_SUFFIX_RE.test(target)) {
    updated = target.replace(/(`?)\[\s\]\1(\s*)$/, "$1[x]$1$2");
  } else if (OPEN_PHASE_PREFIX_RE.test(target)) {
    updated = target.replace(/^(#{2,4}\s+)(`?)\[\s\]\2(\s+)/, "$1$2[x]$2$3");
  }
  if (updated === target) {
    throw new Error(`Phase line did not contain an open [ ] marker: ${target}`);
  }

  lines[phase.lineIndex] = updated;
  return lines.join(eol);
}
