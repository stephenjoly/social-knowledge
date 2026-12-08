import type { SupervisorStatus, VpnSupervisor } from "../src/vpn-supervisor-client.js";
import type { WireGuardProfile } from "../src/wireguard-profile.js";

/** Synthetic UI fixture only. This does not establish a WireGuard tunnel. */
export class ReviewVpnSupervisor implements VpnSupervisor {
  runtime: SupervisorStatus = { available: true, ready: false, exitIp: null,
    lastTestAt: null, error: null, generation: 0 };
  rejectTest = false;
  async status() { return { ...this.runtime }; }
  async test(_profile: WireGuardProfile) {
    if (this.rejectTest) throw new Error("vpn_unavailable");
    return { exitIp: "198.51.100.42" };
  }
  async activate(profile: WireGuardProfile) {
    await this.test(profile);
    this.runtime = { available: true, ready: true, exitIp: "198.51.100.42",
      lastTestAt: Date.now() / 1000, error: null, generation: this.runtime.generation + 1 };
    return this.status();
  }
  async cancel() { return this.status(); }
  async disable() {
    this.runtime = { ...this.runtime, ready: false, exitIp: null, generation: this.runtime.generation + 1 };
    return this.status();
  }
  async download(_args: string[], _generation: number) { return { returncode: 0, stdout: "", stderr: "" }; }
}

export const reviewVpnProfile: WireGuardProfile = {
  privateKey: Buffer.alloc(32, 11).toString("base64"),
  publicKey: Buffer.alloc(32, 22).toString("base64"),
  addresses: ["10.73.0.2/32", "fd73::2/128"], dns: ["10.73.0.1", "fd73::1"],
  allowedIps: ["0.0.0.0/0", "::/0"], endpoint: "vpn.example.test:51820", persistentKeepalive: 25,
};
export const reviewVpnFile = [
  "# Synthetic review profile; not a real VPN credential.",
  "[Interface]", "PrivateKey = " + reviewVpnProfile.privateKey,
  "Address = 10.73.0.2/32, fd73::2/128", "DNS = 10.73.0.1, fd73::1",
  "[Peer]", "PublicKey = " + reviewVpnProfile.publicKey,
  "Endpoint = vpn.example.test:51820", "AllowedIPs = 0.0.0.0/0, ::/0", "PersistentKeepalive = 25", "",
].join("\n");
