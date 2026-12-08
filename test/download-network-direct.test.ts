import { mkdtemp, mkdir, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { execa } from "execa";
import { JobStore } from "../src/db.js";
import { DownloadNetworkService, DownloadNetworkPaused } from "../src/download-network.js";
import { SyntheticVpnSupervisor, syntheticVpnProfile } from "./vpn-fixtures.js";
import { testConfig } from "./helpers.js";

vi.mock("execa", () => ({ execa: vi.fn() }));
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  vi.mocked(execa).mockReset();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});
async function fixture() {
  const root = await mkdtemp(path.join(os.tmpdir(), "vpn-direct-test-"));
  const config = testConfig(root);
  await mkdir(config.dataDir, { recursive: true });
  const store = new JobStore(config.databasePath);
  const admin = store.createInitialUser("vpn-direct-admin", "hash")!;
  const supervisor = new SyntheticVpnSupervisor();
  const service = new DownloadNetworkService(config, store, supervisor);
  cleanups.push(async () => { store.close(); await rm(root, { recursive: true, force: true }); });
  return { service, supervisor, admin };
}

describe("download execution boundary", () => {
  it("strips inherited credentials from direct downloads too", async () => {
    const { service } = await fixture();
    vi.mocked(execa).mockReturnValue(Promise.resolve({}) as ReturnType<typeof execa>);
    await service.run(["synthetic-args"]);
    expect(execa).toHaveBeenCalledWith("yt-dlp", ["synthetic-args"], expect.objectContaining({
      extendEnv: false, env: { PATH: process.env.PATH, HOME: "/tmp", LANG: "C.UTF-8" },
    }));
  });
  it("never executes directly after enabled protection loses its helper", async () => {
    const { service, supervisor, admin } = await fixture();
    await service.enable(admin.id, { profile: syntheticVpnProfile });
    supervisor.status.mockRejectedValue(new Error("supervisor disappeared"));
    await expect(service.run(["synthetic-args"])).rejects.toBeInstanceOf(DownloadNetworkPaused);
    expect(execa).not.toHaveBeenCalled();
    expect(supervisor.download).not.toHaveBeenCalled();
  });
  it("cancels an existing direct process before enabling protected execution", async () => {
    const { service, admin, supervisor } = await fixture();
    let rejectDirect: (reason: Error) => void = () => {};
    const pending = new Promise((_resolve, reject) => { rejectDirect = reject; });
    const kill = vi.fn(() => { rejectDirect(new Error("synthetic cancellation")); });
    vi.mocked(execa).mockReturnValue(Object.assign(pending, { kill }) as unknown as ReturnType<typeof execa>);
    const download = service.run(["synthetic-args"]).catch(error => error as unknown);
    await vi.waitFor(() => expect(execa).toHaveBeenCalledOnce());
    await service.enable(admin.id, { profile: syntheticVpnProfile });
    expect(await download).toBeInstanceOf(DownloadNetworkPaused);
    expect(kill).toHaveBeenCalledOnce();
    expect(supervisor.activate).toHaveBeenCalledOnce();
  });
});
