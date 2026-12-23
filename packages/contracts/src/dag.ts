export interface DagNodeInput {
  key: string;
  depends_on: readonly string[];
}

export type DagValidationResult =
  | {
      ok: true;
      order: string[];
    }
  | {
      ok: false;
      code: "DAG_CYCLE";
      cycle: string[];
      message: string;
    };

const UNVISITED = 0;
const VISITING = 1;
const VISITED = 2;

export function validatePackageDag(nodes: readonly DagNodeInput[]): DagValidationResult {
  const adj = new Map<string, readonly string[]>();
  for (const node of nodes) {
    adj.set(node.key, node.depends_on);
  }

  const state = new Map<string, number>();
  const stack: string[] = [];
  const order: string[] = [];

  function dfs(key: string): string[] | null {
    state.set(key, VISITING);
    stack.push(key);

    const deps = adj.get(key) ?? [];
    for (const dep of deps) {
      if (!adj.has(dep)) {
        // Unknown dependency keys are handled as external gates outside the DAG.
        continue;
      }
      if (dep === key) {
        return [key, key];
      }
      const depState = state.get(dep) ?? UNVISITED;
      if (depState === VISITING) {
        const startIdx = stack.indexOf(dep);
        return [...stack.slice(startIdx), dep];
      }
      if (depState === UNVISITED) {
        const found = dfs(dep);
        if (found) {
          return found;
        }
      }
    }

    stack.pop();
    state.set(key, VISITED);
    order.push(key);
    return null;
  }

  for (const node of nodes) {
    if ((state.get(node.key) ?? UNVISITED) === UNVISITED) {
      const cycle = dfs(node.key);
      if (cycle) {
        return {
          ok: false,
          code: "DAG_CYCLE",
          cycle,
          message: `Dependency cycle detected: ${cycle.join(" -> ")}`
        };
      }
    }
  }

  return { ok: true, order };
}
