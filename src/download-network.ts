import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { rm } from "node:fs/promises";
import path from "node:path";
import { execa } from "execa";
import type { AppConfig } from "./config.js";
import type { JobStore } from "./db.js";
import { DownloadNetworkStore } from "./download-network-store.js";
import { VpnSupervisorClient, type VpnSupervisor } from "./vpn-supervisor-client.js";
import { parseWireGuardInput, publicWireGuardProfile, wireGuardProfileSchema, type WireGuardProfile } from "./wireguard-profile.js";

export class DownloadNetworkPaused extends Error {
  constructor() { super("download_network_waiting"); }
}

export class DownloadNetworkService {
  private readonly storage: DownloadNetworkStore;
  private readonly key: Buffer;
  private switching = false;
  private revision = 0;
  private readonly active = new Set<{ cancel: () => void; done: Promise<unknown> }>();
  private connectionError: string | null = null;
  private lastReconnect = 0;

  constructor(
    private readonly config: AppConfig,
    store: JobStore,
    private readonly supervisor: VpnSupervisor = new VpnSupervisorClient(),
  ) {
    this.storage = new DownloadNetworkStore(store);
    this.key = createHash("sha256").update("social-knowledge-download-network\0")
      .update(config.platformCredentialsKey).digest();
  }
  private encrypt(profile: WireGuardProfile) {
    const nonce = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.key, nonce);
    const encrypted = Buffer.concat([cipher.update(JSON.stringify(profile), "utf8"), cipher.final()]);
    return ["v1", nonce.toString("base64"), cipher.getAuthTag().toString("base64"), encrypted.toString("base64")].join(".");
  }
  private decrypt(payload: string): WireGuardProfile {
    try {
      const [version, iv, tag, encrypted, extra] = payload.split(".");
      if (version !== "v1" || !iv || !tag || !encrypted || extra) throw new Error();
      const cipher = createDecipheriv("aes-256-gcm", this.key, Buffer.from(iv, "base64"));
      cipher.setAuthTag(Buffer.from(tag, "base64"));
      return wireGuardProfileSchema.parse(JSON.parse(Buffer.concat([
        cipher.update(Buffer.from(encrypted, "base64")), cipher.final(),
      ]).toString("utf8")));
    } catch { throw new Error("vpn_credentials_unavailable"); }
  }
  private savedProfile() {
    const encrypted = this.storage.read().encrypted_profile;
    if (!encrypted) throw new Error("wireguard_profile_required");
    return this.decrypt(encrypted);
  }
  private candidate(input?: unknown) {
    return input === undefined ? this.savedProfile() : parseWireGuardInput(input);
  }
  async initialize() {
    if (!this.storage.read().enabled) return;
    this.lastReconnect = Date.now();
    try {
      await this.supervisor.activate(this.savedProfile());
      this.connectionError = null;
    } catch (error) {
      this.connectionError = error instanceof Error && error.message === "vpn_credentials_unavailable"
        ? "vpn_credentials_unavailable" : "vpn_unavailable";
    }
  }
  /** Called by the worker only after it acquires the exclusive worker lock. */
  recoverInterruptedDownloads() {
    if (this.storage.read().enabled) this.storage.recoverDownloads();
  }
  async state() {
    const saved = this.storage.read();
    let profile: ReturnType<typeof publicWireGuardProfile> | null = null;
    let error = this.connectionError;
    if (saved.encrypted_profile) {
      try { profile = publicWireGuardProfile(this.decrypt(saved.encrypted_profile)); }
      catch { error = "vpn_credentials_unavailable"; }
    }
    const runtime = await this.supervisor.status().catch(() => null);
    if (runtime?.ready && error === "vpn_unavailable") error = null;
    const ready = !this.switching && Boolean(runtime?.available && runtime.ready) && !error;
    return {
      enabled: Boolean(saved.enabled), available: Boolean(runtime?.available),
      ready: Boolean(saved.enabled) && ready,
      state: this.switching ? "connecting" as const : !saved.enabled ? "disabled" as const
        : ready ? "connected" as const : "waiting" as const,
      profile,
      exitIp: saved.enabled && ready ? runtime?.exitIp ?? null : null,
      lastTestAt: runtime?.lastTestAt ? new Date(runtime.lastTestAt * 1000).toISOString() : saved.last_test_at,
      lastTestIp: runtime?.exitIp ?? saved.last_test_ip,
      errorCode: error ?? (saved.enabled ? runtime?.error ?? (runtime ? null : "vpn_setup_required") : null),
      updatedAt: saved.updated_at,
    };
  }
  async canDownload() {
    if (this.switching) return false;
    if (!this.storage.read().enabled) return true;
    if (this.connectionError === "vpn_credentials_unavailable") return false;
    try {
      const status = await this.supervisor.status();
      if (!status.available) return false;
      if (status.available && status.ready) {
        this.connectionError = null;
        return true;
      }
      if (Date.now() - this.lastReconnect > 30_000) {
        this.switching = true;
        this.lastReconnect = Date.now();
        try {
          await this.supervisor.activate(this.savedProfile());
          this.connectionError = null;
          return true;
        } finally { this.switching = false; }
      }
      return false;
    }
    catch { return false; }
  }
  async test(input?: unknown) {
    if (this.switching) throw new Error("download_network_busy");
    const profile = this.candidate(input);
    const protectedMode = Boolean(this.storage.read().enabled);
    if (protectedMode) { this.switching = true; this.revision++; }
    try {
      if (protectedMode) await this.stopDownloads();
      const result = await this.supervisor.test(profile);
      return { ...result, profile: publicWireGuardProfile(profile), testedAt: new Date().toISOString() };
    } finally { if (protectedMode) this.switching = false; }
  }
  private async stopDownloads() {
    const active = [...this.active];
    for (const operation of active) operation.cancel();
    await this.supervisor.cancel().catch(() => undefined);
    await Promise.allSettled(active.map(operation => operation.done));
  }
  async enable(actor: string, input?: unknown) {
    if (this.switching) throw new Error("download_network_busy");
    const profile = this.candidate(input);
    const previous = this.storage.read();
    this.switching = true;
    try {
      const runtime = await this.supervisor.status().catch(() => null);
      if (!runtime?.available) throw new Error("vpn_setup_required");
      this.revision++;
      this.lastReconnect = Date.now();
      if (previous.enabled) {
        await this.stopDownloads();
        await this.supervisor.test(profile);
      }
      this.storage.save(true, this.encrypt(profile), actor);
      await this.stopDownloads();
      try {
        const result = await this.supervisor.activate(profile);
        if (result.exitIp) this.storage.tested(result.exitIp);
        this.connectionError = null;
      } catch {
        this.connectionError = "vpn_unavailable";
        if (previous.enabled && previous.encrypted_profile) {
          this.storage.save(true, previous.encrypted_profile, actor);
          try {
            await this.supervisor.activate(this.decrypt(previous.encrypted_profile));
            this.connectionError = null;
          } catch { /* Protection remains required even when recovery fails. */ }
        }
        throw new Error("vpn_unavailable");
      }
    } finally { this.switching = false; }
    return this.state();
  }
  async disable(actor: string) {
    if (this.switching) throw new Error("download_network_busy");
    this.switching = true;
    this.revision++;
    try {
      await this.stopDownloads();
      await this.supervisor.disable().catch(() => undefined);
      this.storage.save(false, this.storage.read().encrypted_profile, actor);
      this.connectionError = null;
    } finally { this.switching = false; }
    return this.state();
  }
  async remove(actor: string) {
    if (this.switching || this.storage.read().enabled) throw new Error("disable_vpn_first");
    this.storage.save(false, null, actor);
    return this.state();
  }
  async run(args: string[]) {
    const revision = this.revision;
    const protectedMode = Boolean(this.storage.read().enabled);
    if (!(await this.canDownload()) || this.switching || revision !== this.revision)
      throw new DownloadNetworkPaused();
    let cancel = () => {};
    const done = protectedMode
      ? (async () => {
          const status = await this.supervisor.status();
          if (revision !== this.revision || this.switching) throw new DownloadNetworkPaused();
          const result = await this.supervisor.download(args, status.generation);
          if (result.returncode !== 0) {
            if (!(await this.canDownload())) throw new DownloadNetworkPaused();
            throw Object.assign(new Error("download_failed"), { stdout: result.stdout, stderr: result.stderr });
          }
        })()
      : (() => {
          const process = execa("yt-dlp", args, {
            timeout: 15 * 60_000, detached: processPlatformSupportsGroups(),
            maxBuffer: 16 * 1024 * 1024, extendEnv: false,
            env: { PATH: globalThis.process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin", HOME: "/tmp", LANG: "C.UTF-8" },
          });
          cancel = () => {
            try {
              if (processPlatformSupportsGroups() && process.pid) globalThis.process.kill(-process.pid, "SIGKILL");
              else process.kill("SIGKILL");
            } catch { /* Already exited. */ }
          };
          return process;
        })();
    const active = { cancel, done };
    this.active.add(active);
    try {
      await done;
      if (revision !== this.revision) throw new DownloadNetworkPaused();
    } catch (error) {
      if (revision !== this.revision || (protectedMode && (
        (error instanceof Error && error.message === "vpn_unavailable") || !(await this.canDownload())
      )))
        throw new DownloadNetworkPaused();
      throw error;
    } finally { this.active.delete(active); }
  }
  async deferDownload(id: string) {
    this.storage.deferDownload(id);
    await rm(path.join(this.config.workDir, id), { recursive: true, force: true });
  }
}

const processPlatformSupportsGroups = () => process.platform !== "win32";
