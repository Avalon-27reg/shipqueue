import path from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

const webDir = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(webDir, "../..");

export default defineConfig({
  resolve: {
    alias: {
      "@shipqueue/contracts/runtime-git-sha": path.join(
        rootDir,
        "packages/contracts/src/runtime-git-sha.ts"
      ),
      "@shipqueue/contracts": path.join(rootDir, "packages/contracts/src/index.ts"),
      "@shipqueue/db": path.join(rootDir, "packages/db/src/index.ts")
    }
  },
  test: {
    environment: "node",
    // DB integration tests share an isolated PostgreSQL instance and global tables (e.g. system_state.draining);
    // run test files sequentially so global state toggles never race across parallel workers.
    fileParallelism: false
  }
});
