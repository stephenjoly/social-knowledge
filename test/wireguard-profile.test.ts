import { describe, expect, it } from "vitest";
import { parseWireGuardInput, publicWireGuardProfile } from "../src/wireguard-profile.js";
import { syntheticVpnFile, syntheticVpnProfile } from "./vpn-fixtures.js";

describe("WireGuard profile import", () => {
  it("uses the same validated configuration for upload and manual entry", () => {
    expect(parseWireGuardInput({ profileText: syntheticVpnFile })).toEqual(syntheticVpnProfile);
    expect(parseWireGuardInput({ profile: syntheticVpnProfile })).toEqual(syntheticVpnProfile);
    expect(parseWireGuardInput({ profileText: "\uFEFF" + syntheticVpnFile.replaceAll("\n", "\r\n") })).toEqual(syntheticVpnProfile);
  });
  it("projects only safe connection details", () => {
    const result = publicWireGuardProfile({ ...syntheticVpnProfile, presharedKey: Buffer.alloc(32, 33).toString("base64") });
    expect(result).toMatchObject({ hasPrivateKey: true, hasPresharedKey: true, endpoint: syntheticVpnProfile.endpoint });
    expect(JSON.stringify(result)).not.toContain(syntheticVpnProfile.privateKey);
    expect(result).not.toHaveProperty("privateKey");
    expect(result).not.toHaveProperty("presharedKey");
  });
  it.each([
    syntheticVpnFile + "PostUp = echo unsafe\n",
    syntheticVpnFile.replace("Address =", "Table ="),
    syntheticVpnFile + "\n[Peer]\nPublicKey=x",
    syntheticVpnFile.replace("0.0.0.0/0, ::/0", "10.0.0.0/8"),
    syntheticVpnFile.replace("10.73.0.1, fd73::1", "127.0.0.11"),
    syntheticVpnFile.replace("10.73.0.1, fd73::1", "0:0:0:0:0:0:0:1"),
    syntheticVpnFile.replace("10.73.0.1, fd73::1", "::ffff:7f00:b"),
    syntheticVpnFile.replace("10.73.0.2/32", "10.73.0.999/32"),
    syntheticVpnFile.replace("10.73.0.2/32", "10.73.0.2/33"),
    syntheticVpnFile.replace(syntheticVpnProfile.privateKey, "not-a-key"),
    syntheticVpnFile.replace("vpn.example.test:51820", "vpn.example.test:0"),
    syntheticVpnFile.replace("vpn.example.test:51820", "user@vpn.example.test:51820"),
    syntheticVpnFile.replace("vpn.example.test:51820", "$(echo unsafe):51820"),
    "x".repeat(65537),
  ])("rejects unsupported or unsafe input with a controlled error", value => {
    expect(() => parseWireGuardInput({ profileText: value })).toThrow("invalid_wireguard_profile");
  });
  it("rejects unknown manual fields and missing IPv6 interface addresses", () => {
    expect(() => parseWireGuardInput({ profile: { ...syntheticVpnProfile, PostUp: "unsafe" } })).toThrow("invalid_wireguard_profile");
    expect(() => parseWireGuardInput({ profile: { ...syntheticVpnProfile, addresses: ["10.73.0.2/32"] } })).toThrow("invalid_wireguard_profile");
  });
  it("supports IPv4-only profiles with IPv6 left without a route", () => {
    expect(parseWireGuardInput({ profile: { ...syntheticVpnProfile,
      addresses: ["10.73.0.2/32"], dns: ["10.73.0.1"], allowedIps: ["0.0.0.0/0"],
    } }).allowedIps).toEqual(["0.0.0.0/0"]);
  });
});
