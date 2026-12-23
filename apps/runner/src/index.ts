import { PACKAGE_RUN_STATUSES } from "@shipqueue/contracts";

export * from "./config.js";
export * from "./adapters/index.js";
export * from "./security/redactor.js";
export * from "./security/sandbox.js";
export * from "./security/protected-paths.js";
export * from "./engine/api-client.js";
export * from "./engine/build-semaphore.js";
export * from "./engine/pool-semaphore.js";
export * from "./engine/shared-merge.js";
export * from "./engine/git.js";
export * from "./engine/heartbeat.js";
export * from "./engine/phase-parser.js";
export * from "./engine/preflight.js";
export * from "./engine/quota-patterns.js";
export * from "./engine/model-router.js";
export * from "./engine/quota-manager.js";
export * from "./engine/harness.js";
export * from "./deploy/index.js";
export * from "./telegram/index.js";
export * from "./daemon.js";
export * from "./cli.js";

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
    phase: "wave-1-harness-core",
    supportedStatusCount: PACKAGE_RUN_STATUSES.length
  };
}
