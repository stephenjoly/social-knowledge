import { expect, it } from "vitest";
import { spawn } from "node:child_process";
import { once } from "node:events";
import {
  mkdtempSync,
  rmSync,
  writeFileSync,
  readFileSync,
  chmodSync,
  symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { withManifestLock } from "../src/reanalysis-lock.js";
import { JobStore } from "../src/db.js";

it("excludes live child writers, leaves catalog writable and recovers after SIGKILL", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "os-lock-"));
  const manifest = path.join(root, "repair.json");
  const script = `import {withManifestLock} from ${JSON.stringify(path.resolve("src/reanalysis-lock.ts"))}; await withManifestLock(${JSON.stringify(manifest)}, async () => {process.stdout.write('locked\\n'); await new Promise(() => {});});`;
  // A timer keeps the synthetic child alive while holding the awaited operation.
  const child = spawn(
    process.execPath,
    [
      "--import",
      "tsx",
      "--input-type=module",
      "-e",
      "setInterval(()=>{},1000);" + script,
    ],
    { stdio: ["ignore", "pipe", "pipe"] },
  );
  try {
    await Promise.race([
      once(child.stdout, "data"),
      once(child, "exit").then(() => {
        throw new Error("child exited before lock");
      }),
    ]);
    await expect(withManifestLock(manifest, async () => {})).rejects.toThrow(
      "reanalysis_lock_busy",
    );
    const store = new JobStore(path.join(root, "catalog.sqlite"));
    try {
      expect(store.createUser("synthetic", "hash").id).toBeTruthy();
    } finally {
      store.close();
    }
    const exit = once(child, "exit");
    child.kill("SIGKILL");
    await exit;
    await expect(
      withManifestLock(manifest, async () => "recovered"),
    ).resolves.toBe("recovered");
  } finally {
    child.kill("SIGKILL");
    rmSync(root, { recursive: true, force: true });
  }
}, 15000);

it("preserves ambiguous live legacy tokens and rejects unsafe lock sidecars", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "legacy-lock-"));
  const manifest = path.join(root, "repair.json");
  try {
    const token = `${process.pid}:11111111-1111-4111-8111-111111111111`;
    writeFileSync(manifest + ".lock", token, { mode: 0o600 });
    await expect(withManifestLock(manifest, async () => {})).rejects.toThrow(
      "reanalysis_lock_blocked",
    );
    expect(readFileSync(manifest + ".lock", "utf8")).toBe(token);
    rmSync(manifest + ".lock");
    writeFileSync(manifest + ".lock.sqlite", "", { mode: 0o600 });
    chmodSync(manifest + ".lock.sqlite", 0o644);
    await expect(withManifestLock(manifest, async () => {})).rejects.toThrow(
      "reanalysis_lock_blocked",
    );
    chmodSync(manifest + ".lock.sqlite", 0o600);
    symlinkSync(manifest + ".lock.sqlite", manifest + ".lock.sqlite-journal");
    await expect(withManifestLock(manifest, async () => {})).rejects.toThrow(
      "reanalysis_lock_blocked",
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
