import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { z } from "zod";

const productionCompose = z.object({
  services: z.object({ "social-knowledge": z.object({
    image: z.string(), user: z.string(), command: z.array(z.string()),
    build: z.never().optional(), privileged: z.never().optional(),
    network_mode: z.never().optional(), ports: z.never().optional(),
    cap_drop: z.array(z.string()), cap_add: z.array(z.string()),
    security_opt: z.array(z.string()), read_only: z.boolean(),
    volumes: z.array(z.union([z.string(), z.object({
      type: z.literal("bind"), source: z.string(), target: z.string(),
      read_only: z.boolean(), bind: z.object({ create_host_path: z.boolean() }),
    })])),
  }).passthrough() }),
  volumes: z.record(z.object({ external: z.literal(true), name: z.string() })),
}).parse(parse(readFileSync("compose.dokploy-production-vpn.yaml", "utf8")));

describe("production VPN deployment boundary", () => {
  it("requires an immutable image and existing storage instead of building or creating empty volumes", () => {
    const app = productionCompose.services["social-knowledge"];
    expect(app.image).toContain("@sha256:${RELEASE_IMAGE_SHA256:?");
    expect(app.image).toContain("${RELEASE_IMAGE_REPOSITORY:?");
    expect(app.build).toBeUndefined();
    expect(Object.keys(productionCompose.volumes).sort()).toEqual(["data", "media", "vault"]);
    for (const volume of Object.values(productionCompose.volumes)) {
      expect(volume.external).toBe(true);
      expect(volume.name).toContain(":?");
    }
    expect(app.volumes.slice(0, 3)).toEqual(["data:/data", "vault:/vault", "media:/media"]);
  });
  it("retains restricted supervisor startup and a read-only cookie bind for native Start", () => {
    const app = productionCompose.services["social-knowledge"];
    expect(app.user).toBe("0:0");
    expect(app.command).toEqual(["python3", "/opt/social-knowledge/vpn-supervisor.py"]);
    expect(app.cap_drop).toEqual(["ALL"]);
    expect(app.cap_add.slice().sort()).toEqual(["KILL", "NET_ADMIN", "NET_BIND_SERVICE", "SETGID", "SETUID", "SYS_ADMIN"]);
    expect(app.security_opt).toContain("no-new-privileges:true");
    expect(app.read_only).toBe(true);
    expect(app.volumes[3]).toMatchObject({ type: "bind", read_only: true, bind: { create_host_path: false } });
    expect(app.privileged).toBeUndefined();
    expect(app.network_mode).toBeUndefined();
    expect(app.ports).toBeUndefined();
  });
});
