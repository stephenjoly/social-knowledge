import { readFileSync } from "node:fs";
import path from "node:path";
import { z } from "zod";

const overrideSchema = z.object({
  namespace: z.string().regex(/^preview-[a-z0-9][a-z0-9-]{0,63}$/),
}).strict();

/** Operator-owned, exact-host override for Dokploy previews sharing base mounts. */
export function previewStorageNamespace(dataDir: string, deploymentHost: string | undefined): string | null {
  if (!deploymentHost || !/^preview-[a-z0-9-]+(?:\.[a-z0-9-]+)+$/.test(deploymentHost)) return null;
  try {
    const bytes = readFileSync(path.join(dataDir, "preview-storage", `${deploymentHost}.json`));
    if (bytes.length > 2048) throw new Error("oversized override");
    return overrideSchema.parse(JSON.parse(bytes.toString("utf8"))).namespace;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw new Error("Invalid preview storage configuration");
  }
}
