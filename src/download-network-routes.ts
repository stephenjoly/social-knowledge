import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import type { DownloadNetworkService } from "./download-network.js";
import { parseWireGuardInput, publicWireGuardProfile } from "./wireguard-profile.js";

export function registerDownloadNetworkRoutes(
  app: FastifyInstance,
  service: DownloadNetworkService,
  user: (request: FastifyRequest) => { id: string; role: string },
) {
  const root = "/api/v1/admin/download-network";
  const errors = new Set([
    "invalid_wireguard_profile", "wireguard_profile_required", "vpn_unavailable",
    "vpn_credentials_unavailable", "download_network_busy", "disable_vpn_first", "docker_dns_required",
    "vpn_setup_required",
  ]);
  for (const [method, suffix, action] of [
    ["GET", "", () => service.state()],
    ["POST", "/parse", (request: FastifyRequest) => publicWireGuardProfile(parseWireGuardInput(request.body))],
    ["POST", "/test", (request: FastifyRequest) => service.test(request.body)],
    ["PUT", "", (request: FastifyRequest) => service.enable(user(request).id, request.body)],
    ["POST", "/disable", (request: FastifyRequest) => {
      if (!z.object({ confirmDirectDownloads: z.literal(true) }).strict().safeParse(request.body).success)
        throw new Error("invalid_request");
      return service.disable(user(request).id);
    }],
    ["DELETE", "", (request: FastifyRequest) => service.remove(user(request).id)],
  ] as const) {
    app.route({
      method, url: root + suffix,
      ...(method !== "GET" ? { config: { rateLimit: { max: 20, timeWindow: "1 hour" } } } : {}),
      handler: async (request, reply) => {
        if (user(request).role !== "admin") return reply.code(403).send({ error: "forbidden" });
        reply.header("Cache-Control", "no-store");
        try { return await action(request); }
        catch (error) {
          const message = error instanceof Error ? error.message : "";
          const code = errors.has(message) || message === "invalid_request" ? message : "vpn_unavailable";
          return reply.code(code.startsWith("invalid_") ? 400 : code === "vpn_unavailable" ? 503 : 409)
            .send({ error: code });
        }
      },
    });
  }
  app.get("/api/v1/download-network", async (_request, reply) => {
    reply.header("Cache-Control", "no-store");
    const state = await service.state();
    return { protected: state.enabled, waiting: state.enabled && !state.ready };
  });
}
