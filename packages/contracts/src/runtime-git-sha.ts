import fs from "node:fs";
import path from "node:path";

const VALID_GIT_SHA_RE = /^[0-9a-f]{7,40}$/i;

export interface ResolveRuntimeGitShaOptions {
  env?: Readonly<Record<string, string | undefined>>;
  startDirs?: readonly string[];
  maxDepth?: number;
}

function readValidGitShaFile(filePath: string): string | null {
  try {
    const raw = fs.readFileSync(filePath, "utf8").trim();
    return VALID_GIT_SHA_RE.test(raw) ? raw : null;
  } catch {
    return null;
  }
}

/**
 * Resolves the running release git SHA:
 * 1. `SHIPQUEUE_GIT_SHA` environment variable (trimmed), if non-empty.
 * 2. `SHIPQUEUE_GIT_SHA_FILE` explicit file path, if set and contains a valid hex SHA.
 * 3. Walks upward from `startDirs` (default: `[process.cwd()]`) up to `maxDepth` (default 6)
 *    levels looking for a `GIT_SHA` file written by `shipqueue-self-update-prepare.sh`.
 */
export function resolveRuntimeGitSha(options?: ResolveRuntimeGitShaOptions): string | null {
  const env = options?.env ?? process.env;
  const fromEnv = env.SHIPQUEUE_GIT_SHA?.trim();
  if (fromEnv) {
    return fromEnv;
  }

  const explicitFile = env.SHIPQUEUE_GIT_SHA_FILE?.trim();
  if (explicitFile) {
    return readValidGitShaFile(explicitFile);
  }

  const maxDepth = Math.max(0, options?.maxDepth ?? 6);
  const roots =
    options?.startDirs && options.startDirs.length > 0 ? options.startDirs : [process.cwd()];
  const visited = new Set<string>();

  for (const root of roots) {
    let current = path.resolve(root);
    for (let depth = 0; depth <= maxDepth; depth += 1) {
      if (visited.has(current)) break;
      visited.add(current);
      const found = readValidGitShaFile(path.join(current, "GIT_SHA"));
      if (found) return found;
      const parent = path.dirname(current);
      if (parent === current) break;
      current = parent;
    }
  }

  return null;
}
