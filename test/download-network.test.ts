import { mkdtemp, mkdir, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { JobStore } from "../src/db.js";
import { DownloadNetworkService, DownloadNetworkPaused } from "../src/download-network.js";
import { DownloadNetworkStore } from "../src/download-network-store.js";
import { buildApp } from "../src/app.js";
import { AuthService, SESSION_COOKIE } from "../src/auth.js";
import { EventHub } from "../src/events.js";
import { JobWorker } from "../src/worker.js";
import { WorkerLock } from "../src/worker-lock.js";
import { testConfig } from "./helpers.js";
import { SyntheticVpnSupervisor, syntheticVpnFile, syntheticVpnProfile } from "./vpn-fixtures.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
async function fixture() {
  const root = await mkdtemp(path.join(os.tmpdir(), "sk-vpn-test-"));
  const config = testConfig(root);
  await mkdir(config.dataDir, { recursive: true });
  const store = new JobStore(config.databasePath);
  const admin = store.createInitialUser("vpn-admin", "hash")!;
  const member = store.createUser("vpn-member", "hash", "member");
  const supervisor = new SyntheticVpnSupervisor();
  const service = new DownloadNetworkService(config, store, supervisor);
  cleanups.push(async () => { store.close(); await rm(root, { recursive: true, force: true }); });
  return { root, config, store, admin, member, supervisor, service };
}

describe("instance download networking", () => {
  it("defaults to direct networking and saves only encrypted secrets", async () => {
    const { service, supervisor, admin, store } = await fixture();
    expect(await service.canDownload()).toBe(true);
    expect(supervisor.status).not.toHaveBeenCalled();
    await service.enable(admin.id, { profileText: syntheticVpnFile });
    const state = await service.state();
    expect(state).toMatchObject({ enabled: true, ready: true, exitIp: "198.51.100.42" });
    const saved = new DownloadNetworkStore(store).read();
    expect(saved.encrypted_profile).not.toContain(syntheticVpnProfile.privateKey);
    expect(saved.encrypted_profile).not.toContain(syntheticVpnProfile.endpoint);
    expect(JSON.stringify(state)).not.toContain(syntheticVpnProfile.privateKey);
  });
  it("persists enabled intent after failed initial activation and never invokes downloads", async () => {
    const { service, supervisor, admin, store } = await fixture();
    supervisor.activate.mockRejectedValue(new Error("secret-provider-diagnostic"));
    await expect(service.enable(admin.id, { profile: syntheticVpnProfile })).rejects.toThrow("vpn_unavailable");
    expect(new DownloadNetworkStore(store).read().enabled).toBe(1);
    expect(await service.canDownload()).toBe(false);
    await expect(service.run(["unused"])).rejects.toBeInstanceOf(DownloadNetworkPaused);
    expect(supervisor.download).not.toHaveBeenCalled();
  });
  it("refuses unsupported installations before changing the default protection intent", async () => {
    const { service, supervisor, admin, store } = await fixture();
    supervisor.runtime.available = false;
    await expect(service.enable(admin.id, { profile: syntheticVpnProfile })).rejects.toThrow("vpn_setup_required");
    expect(new DownloadNetworkStore(store).read().enabled).toBe(0);
    expect(supervisor.activate).not.toHaveBeenCalled();
  });
  it("keeps the working profile when a replacement test fails", async () => {
    const { service, supervisor, admin, store } = await fixture();
    await service.enable(admin.id, { profile: syntheticVpnProfile });
    const previous = new DownloadNetworkStore(store).read().encrypted_profile;
    supervisor.test.mockRejectedValue(new Error("vpn_unavailable"));
    await expect(service.enable(admin.id, { profile: { ...syntheticVpnProfile, endpoint: "new.example.test:51820" } })).rejects.toThrow("vpn_unavailable");
    expect(new DownloadNetworkStore(store).read().encrypted_profile).toBe(previous);
    expect((await service.state()).ready).toBe(true);
  });
  it("recovers saved protection before downloads, blocking decryption failures", async () => {
    const { service, supervisor, admin, store, config } = await fixture();
    await service.enable(admin.id, { profile: syntheticVpnProfile });
    supervisor.runtime.ready = false;
    const restarted = new DownloadNetworkService(config, store, supervisor);
    await restarted.initialize();
    expect(await restarted.canDownload()).toBe(true);
    const wrongKey = new DownloadNetworkService({ ...config, platformCredentialsKey: "a-different-stable-encryption-secret" }, store, supervisor);
    await wrongKey.initialize();
    expect(await wrongKey.canDownload()).toBe(false);
    expect((await wrongKey.state()).errorCode).toBe("vpn_credentials_unavailable");
  });
  it("preserves attempts across download outages and interrupted startup recovery", async () => {
    const { service, admin, store, config, supervisor } = await fixture();
    await service.enable(admin.id, { profile: syntheticVpnProfile });
    const { job } = store.createOrGet({ ownerUserId: admin.id,
      sourceUrl: "https://www.facebook.com/reel/vpn", normalizedUrl: "https://www.facebook.com/reel/vpn", sourceHash: "vpn" });
    store.claimNext();
    expect(store.get(job.id)?.attempts).toBe(1);
    await service.deferDownload(job.id);
    expect(store.get(job.id)).toMatchObject({ status: "queued", attempts: 0, errorCode: null });
    store.claimNext();
    const restarted = new DownloadNetworkService(config, store, supervisor);
    await restarted.initialize();
    expect(store.get(job.id)).toMatchObject({ status: "downloading", attempts: 1 });
    restarted.recoverInterruptedDownloads();
    expect(store.get(job.id)).toMatchObject({ status: "queued", attempts: 0 });
    expect(store.events(job.id).some(event => event.status === "failed")).toBe(false);
  });
  it("does not recover another live worker's download while waiting for the lock", async () => {
    const { service, admin, store, config, supervisor } = await fixture();
    await service.enable(admin.id, { profile: syntheticVpnProfile });
    const previousWorker = new WorkerLock(path.join(config.dataDir, "worker.lock.sqlite"));
    expect(previousWorker.tryAcquire()).toBe("acquired");
    cleanups.push(async () => { previousWorker.release(); });
    const { job } = store.createOrGet({ ownerUserId: admin.id,
      sourceUrl: "https://www.facebook.com/reel/lock-vpn", normalizedUrl: "https://www.facebook.com/reel/lock-vpn", sourceHash: "lock-vpn" });
    store.claimNext();
    const restarted = new DownloadNetworkService(config, store, supervisor);
    await restarted.initialize();
    supervisor.runtime.ready = false;
    const download = vi.fn();
    const log = { child: () => log, info: vi.fn(), error: vi.fn(), warn: vi.fn() };
    const worker = new JobWorker(config, {
      store, downloadNetwork: restarted, downloader: { download }, aiProviders: { enterUser: vi.fn() }, events: new EventHub(),
    } as unknown as ConstructorParameters<typeof JobWorker>[1], log as unknown as ConstructorParameters<typeof JobWorker>[2]);
    cleanups.push(async () => { await worker.stop(); });
    const tick = () => (worker as unknown as { tick(): Promise<void> }).tick();
    await tick();
    expect(store.get(job.id)).toMatchObject({ status: "downloading", attempts: 1 });
    previousWorker.release();
    await tick();
    expect(store.get(job.id)).toMatchObject({ status: "queued", attempts: 0 });
    expect(download).not.toHaveBeenCalled();
  });
  it("does not claim a job if shutdown begins while VPN readiness is pending", async () => {
    const { service, admin, store, config } = await fixture();
    const { job } = store.createOrGet({ ownerUserId: admin.id,
      sourceUrl: "https://www.facebook.com/reel/stop-vpn", normalizedUrl: "https://www.facebook.com/reel/stop-vpn", sourceHash: "stop-vpn" });
    let entered!: () => void;
    const checking = new Promise<void>(resolve => { entered = resolve; });
    let release!: (ready: boolean) => void;
    const readiness = new Promise<boolean>(resolve => { release = resolve; });
    vi.spyOn(service, "canDownload").mockImplementation(() => { entered(); return readiness; });
    const claim = vi.spyOn(store, "claimNext");
    const log = { child: () => log, info: vi.fn(), error: vi.fn(), warn: vi.fn() };
    const worker = new JobWorker(config, {
      store, downloadNetwork: service, downloader: { download: vi.fn() }, events: new EventHub(),
    } as unknown as ConstructorParameters<typeof JobWorker>[1], log as unknown as ConstructorParameters<typeof JobWorker>[2]);
    cleanups.push(async () => { release(false); await worker.stop(); });
    worker.start();
    await checking;
    expect(await worker.stop(1)).toBe(false);
    release(true);
    await worker.stop();
    expect(claim).not.toHaveBeenCalled();
    expect(store.get(job.id)).toMatchObject({ status: "queued", attempts: 0 });
  });
  it("requires disabling before removal and retains no direct fallback after helper loss", async () => {
    const { service, admin, supervisor } = await fixture();
    await service.enable(admin.id, { profile: syntheticVpnProfile });
    await expect(service.remove(admin.id)).rejects.toThrow("disable_vpn_first");
    supervisor.status.mockRejectedValue(new Error("socket missing"));
    expect(await service.canDownload()).toBe(false);
    await service.disable(admin.id);
    expect(await service.canDownload()).toBe(true);
    expect((await service.remove(admin.id)).profile).toBeNull();
  });
  it("gates worker claims and requeues an interrupted attempt without a failure", async () => {
    const { service, admin, store, config, supervisor } = await fixture();
    await service.enable(admin.id, { profile: syntheticVpnProfile });
    const { job } = store.createOrGet({ ownerUserId: admin.id,
      sourceUrl: "https://www.facebook.com/reel/worker-vpn", normalizedUrl: "https://www.facebook.com/reel/worker-vpn", sourceHash: "worker-vpn" });
    const download = vi.fn(async () => { throw new DownloadNetworkPaused(); });
    const log = { child: () => log, info: vi.fn(), error: vi.fn(), warn: vi.fn() };
    const worker = new JobWorker(config, {
      store, downloadNetwork: service, downloader: { download }, aiProviders: { enterUser: vi.fn() }, events: new EventHub(),
    } as unknown as ConstructorParameters<typeof JobWorker>[1], log as unknown as ConstructorParameters<typeof JobWorker>[2]);
    supervisor.runtime.ready = false;
    await (worker as unknown as { tick(): Promise<void> }).tick();
    expect(store.get(job.id)).toMatchObject({ status: "queued", attempts: 0 });
    expect(download).not.toHaveBeenCalled();
    supervisor.runtime.ready = true;
    await (worker as unknown as { tick(): Promise<void> }).tick();
    await worker.stop();
    expect(download).toHaveBeenCalledOnce();
    expect(store.get(job.id)).toMatchObject({ status: "queued", attempts: 0 });
    expect(log.error).not.toHaveBeenCalled();
  });
  it("protects admin APIs and exposes only generic waiting state to members", async () => {
    const { service, admin, member, config, store } = await fixture();
    const app = buildApp(config, store, new EventHub(), undefined, undefined, undefined, undefined, service);
    cleanups.push(() => app.close());
    const auth = new AuthService(store, config);
    const adminCookie = SESSION_COOKIE + "=" + auth.issueSession(admin)!.token;
    const memberCookie = SESSION_COOKIE + "=" + auth.issueSession(member)!.token;
    const url = "/api/v1/admin/download-network";
    expect((await app.inject(url)).statusCode).toBe(401);
    for (const [method, suffix] of [["GET", ""], ["POST", "/parse"], ["POST", "/test"], ["PUT", ""], ["POST", "/disable"], ["DELETE", ""]] as const) {
      const response = await app.inject({ method, url: url + suffix,
        headers: { cookie: memberCookie }, ...(method === "POST" || method === "PUT" ? { payload: {} } : {}) });
      expect(response.statusCode).toBe(403);
    }
    const enabled = await app.inject({ method: "PUT", url, headers: { cookie: adminCookie }, payload: { profileText: syntheticVpnFile } });
    expect(enabled.statusCode).toBe(200);
    expect(enabled.body).not.toContain(syntheticVpnProfile.privateKey);
    expect((await app.inject({ url: "/api/v1/download-network", headers: { cookie: memberCookie } })).json())
      .toEqual({ protected: true, waiting: false });
    expect((await app.inject({ method: "POST", url: url + "/disable", headers: { cookie: adminCookie }, payload: {} })).statusCode).toBe(400);
    expect((await app.inject({ method: "POST", url: url + "/disable",
      headers: { cookie: adminCookie, origin: "https://untrusted.example" },
      payload: { confirmDirectDownloads: true } })).statusCode).toBe(403);
  });
});
