import { vi } from "vitest";
import type { WireGuardProfile } from "../src/wireguard-profile.js";
import type { SupervisorStatus, VpnSupervisor } from "../src/vpn-supervisor-client.js";

export const syntheticVpnProfile: WireGuardProfile = {
  privateKey: Buffer.alloc(32, 11).toString("base64"),
  publicKey: Buffer.alloc(32, 22).toString("base64"),
  addresses: ["10.73.0.2/32", "fd73::2/128"],
  dns: ["10.73.0.1", "fd73::1"],
  allowedIps: ["0.0.0.0/0", "::/0"],
  endpoint: "vpn.example.test:51820",
  persistentKeepalive: 25,
};
export const syntheticVpnFile = [
  "# Synthetic fixture. Never a provider credential.",
  "[Interface]", "PrivateKey = " + syntheticVpnProfile.privateKey,
  "Address = 10.73.0.2/32, fd73::2/128", "DNS = 10.73.0.1, fd73::1",
  "[Peer]", "PublicKey = " + syntheticVpnProfile.publicKey,
  "Endpoint = vpn.example.test:51820", "AllowedIPs = 0.0.0.0/0, ::/0",
  "PersistentKeepalive = 25", "",
].join("\n");

export class SyntheticVpnSupervisor implements VpnSupervisor {
  runtime: SupervisorStatus = {
    available: true, ready: false, exitIp: null, lastTestAt: null, error: null, generation: 0,
  };
  status = vi.fn(async () => ({ ...this.runtime }));
  test = vi.fn(async (_profile: WireGuardProfile) => ({ exitIp: "198.51.100.42" }));
  activate = vi.fn(async (_profile: WireGuardProfile) => {
    this.runtime = { available: true, ready: true, exitIp: "198.51.100.42",
      lastTestAt: Date.now() / 1000, error: null, generation: this.runtime.generation + 1 };
    return { ...this.runtime };
  });
  disable = vi.fn(async () => {
    this.runtime = { ...this.runtime, ready: false, exitIp: null, generation: this.runtime.generation + 1 };
    return { ...this.runtime };
  });
  cancel = vi.fn(async () => ({ ...this.runtime }));
  download = vi.fn(async (_args: string[], _generation: number) => ({ returncode: 0, stdout: "", stderr: "" }));
}
