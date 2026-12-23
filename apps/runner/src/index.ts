import { PACKAGE_RUN_STATUSES } from "@shipqueue/contracts";

export interface RunnerStubInfo {
  name: string;
  version: string;
  phase: string;
  supportedStatusCount: number;
}

export function getRunnerStubInfo(): RunnerStubInfo {
  return {
    name: "@shipqueue/runner",
    version: "0.1.0",
    phase: "wave-1-scaffold",
    supportedStatusCount: PACKAGE_RUN_STATUSES.length
  };
}

if (process.argv[1]?.endsWith("index.js") || process.argv[1]?.endsWith("index.ts")) {
  const info = getRunnerStubInfo();
  console.log(`[shipqueue-runner] ${info.name}@${info.version} (${info.phase}) ready for Phase 2`);
}
