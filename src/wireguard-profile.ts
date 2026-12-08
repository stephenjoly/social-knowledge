import { isIP } from "node:net";
import { z } from "zod";

const key = z.string().regex(/^[A-Za-z0-9+/]{43}=$/).refine(value =>
  Buffer.from(value, "base64").length === 32 &&
  Buffer.from(value, "base64").toString("base64") === value &&
  Buffer.from(value, "base64").some(byte => byte !== 0),
);
const address = z.string().max(80).refine(value => {
  const [host, prefix, extra] = value.split("/");
  const family = isIP(host ?? "");
  return Boolean(family && prefix !== undefined && extra === undefined &&
    /^\d+$/.test(prefix) && Number(prefix) <= (family === 4 ? 32 : 128));
});
const dnsAddress = z.string().max(80).refine(value => {
  const family = isIP(value);
  if (family === 4) {
    const first = Number(value.split(".")[0]);
    return first > 0 && first < 224 && first !== 127;
  }
  if (family !== 6) return false;
  const canonical = new URL("http://[" + value + "]").hostname.slice(1, -1);
  return canonical !== "::" && canonical !== "::1" &&
    !canonical.startsWith("ff") && !canonical.startsWith("::ffff:");
});
const endpoint = z.string().max(300).refine(value => {
  const match = /^(?:\[([0-9a-fA-F:]+)\]|([A-Za-z0-9.-]+)):(\d{1,5})$/.exec(value);
  if (!match || Number(match[3]) < 1 || Number(match[3]) > 65535) return false;
  if (match[1]) return isIP(match[1]) === 6;
  return Boolean(match[2] && !match[2].startsWith(".") && !match[2].includes(".."));
});

export const wireGuardProfileSchema = z.object({
  privateKey: key,
  publicKey: key,
  presharedKey: key.optional(),
  addresses: z.array(address).min(1).max(4),
  dns: z.array(dnsAddress).min(1).max(4),
  allowedIps: z.array(z.enum(["0.0.0.0/0", "::/0"])).min(1).max(2),
  endpoint,
  persistentKeepalive: z.number().int().min(0).max(65535).optional(),
  mtu: z.number().int().min(1280).max(9000).optional(),
}).strict().superRefine((profile, context) => {
  const ipv4 = profile.addresses.some(value => isIP(value.split("/")[0]!) === 4);
  const ipv6 = profile.addresses.some(value => isIP(value.split("/")[0]!) === 6);
  if (!ipv4 || !profile.allowedIps.includes("0.0.0.0/0") ||
      (profile.allowedIps.includes("::/0") && !ipv6) ||
      new Set(profile.allowedIps).size !== profile.allowedIps.length ||
      !profile.dns.some(value => isIP(value) === 4 || (ipv6 && profile.allowedIps.includes("::/0"))))
    context.addIssue({ code: z.ZodIssueCode.custom, message: "Full tunnel required" });
});

export type WireGuardProfile = z.infer<typeof wireGuardProfileSchema>;
export const wireGuardInputSchema = z.union([
  z.object({ profileText: z.string().min(1).max(65536) }).strict(),
  z.object({ profile: wireGuardProfileSchema }).strict(),
]);
export type WireGuardInput = z.infer<typeof wireGuardInputSchema>;

export function parseWireGuardInput(input: unknown): WireGuardProfile {
  try {
    const parsed = wireGuardInputSchema.parse(input);
    if ("profile" in parsed) return parsed.profile;
    return parseWireGuardFile(parsed.profileText);
  } catch {
    throw new Error("invalid_wireguard_profile");
  }
}

export function parseWireGuardFile(text: string): WireGuardProfile {
  if (Buffer.byteLength(text) > 65536) throw new Error("invalid_wireguard_profile");
  const interfaceFields = new Map<string, string>();
  const peerFields = new Map<string, string>();
  const seenSections = new Set<string>();
  let section: "Interface" | "Peer" | null = null;
  for (const raw of text.replace(/^\uFEFF/, "").split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#") || line.startsWith(";")) continue;
    if (line === "[Interface]" || line === "[Peer]") {
      section = line === "[Interface]" ? "Interface" : "Peer";
      if (seenSections.has(section)) throw new Error("invalid_wireguard_profile");
      seenSections.add(section);
      continue;
    }
    const separator = line.indexOf("=");
    if (!section || separator < 1) throw new Error("invalid_wireguard_profile");
    const field = line.slice(0, separator).trim();
    const value = line.slice(separator + 1).trim();
    const fields = section === "Interface" ? interfaceFields : peerFields;
    const allowed = section === "Interface"
      ? ["PrivateKey", "Address", "DNS", "MTU"]
      : ["PublicKey", "PresharedKey", "Endpoint", "AllowedIPs", "PersistentKeepalive"];
    if (!allowed.includes(field) || fields.has(field))
      throw new Error("invalid_wireguard_profile");
    fields.set(field, value);
  }
  const list = (value: string | undefined) => value?.split(",").map(item => item.trim());
  const profile = {
    privateKey: interfaceFields.get("PrivateKey"),
    publicKey: peerFields.get("PublicKey"),
    addresses: list(interfaceFields.get("Address")),
    dns: list(interfaceFields.get("DNS")),
    allowedIps: list(peerFields.get("AllowedIPs")),
    endpoint: peerFields.get("Endpoint"),
    ...(peerFields.has("PresharedKey") ? { presharedKey: peerFields.get("PresharedKey") } : {}),
    ...(interfaceFields.has("MTU") ? { mtu: Number(interfaceFields.get("MTU")) } : {}),
    ...(peerFields.has("PersistentKeepalive") ? { persistentKeepalive: Number(peerFields.get("PersistentKeepalive")) } : {}),
  };
  const result = wireGuardProfileSchema.safeParse(profile);
  if (!result.success) throw new Error("invalid_wireguard_profile");
  return result.data;
}

export function publicWireGuardProfile(profile: WireGuardProfile) {
  const { privateKey: _private, presharedKey: _preshared, ...publicFields } = profile;
  return { ...publicFields, hasPrivateKey: true, hasPresharedKey: Boolean(profile.presharedKey) };
}
