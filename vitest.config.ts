import path from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

const rootDir = path.dirname(fileURLToPath(import.meta.url));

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
    environment: "node"
  }
});
