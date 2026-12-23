import fs from "node:fs/promises";
import path from "node:path";

export interface DiskPreflightResult {
  ok: boolean;
  freeGb: number;
  minFreeDiskGb: number;
}

export async function checkFreeDiskSpaceGb(
  targetPath: string,
  minFreeDiskGb = 20
): Promise<DiskPreflightResult> {
  // Walk up until an existing directory is found for statfs
  let probe = path.resolve(targetPath);
  for (let i = 0; i < 8; i += 1) {
    try {
      await fs.access(probe);
      break;
    } catch {
      const parent = path.dirname(probe);
      if (parent === probe) break;
      probe = parent;
    }
  }

  const stat = await fs.statfs(probe);
  const freeBytes = Number(stat.bavail) * Number(stat.bsize);
  const freeGb = freeBytes / (1024 ** 3);
  return {
    ok: freeGb >= minFreeDiskGb,
    freeGb,
    minFreeDiskGb
  };
}
