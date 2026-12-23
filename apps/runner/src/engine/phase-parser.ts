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
 *   ## Phase 1. Core API - `[ ]`
 *   ### Phase 2. CLI runner - [ ]
 */
const OPEN_PHASE_LINE_RE = /^(#{2,4})\s+((?:Фаза|Phase)\s+[^\n]+?)\s+-\s+(`?)\[\s\]\3\s*$/i;
const CLOSED_PHASE_LINE_RE = /^(#{2,4})\s+((?:Фаза|Phase)\s+[^\n]+?)\s+-\s+(`?)\[[xX]\]\3\s*$/i;

export function countClosedPhases(markdown: string): number {
  let count = 0;
  for (const line of markdown.split(/\r?\n/)) {
    if (CLOSED_PHASE_LINE_RE.test(line)) {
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
    if (CLOSED_PHASE_LINE_RE.test(line)) {
      phaseOrdinal += 1;
      continue;
    }
    const match = OPEN_PHASE_LINE_RE.exec(line);
    if (!match) continue;
    phaseOrdinal += 1;
    const title = (match[2] ?? "").trim();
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

  const updated = target.replace(/(`?)\[\s\]\1(\s*)$/, "$1[x]$1$2");
  if (updated === target) {
    throw new Error(`Phase line did not contain an open [ ] marker: ${target}`);
  }

  lines[phase.lineIndex] = updated;
  return lines.join(eol);
}
