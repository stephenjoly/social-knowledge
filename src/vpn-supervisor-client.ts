import { connect } from "node:net";
import { z } from "zod";
import type { WireGuardProfile } from "./wireguard-profile.js";

export const supervisorStatusSchema = z.object({
  available: z.boolean(),
  ready: z.boolean(),
  exitIp: z.string().ip().nullable(),
  lastTestAt: z.number().nullable(),
  error: z.string().nullable(),
  generation: z.number().int(),
}).strict();
export type SupervisorStatus = z.infer<typeof supervisorStatusSchema>;
const downloadResultSchema = z.object({
  returncode: z.number().int(), stdout: z.string().max(16384), stderr: z.string().max(16384),
}).strict();
const probeResultSchema = z.object({ exitIp: z.string().ip() }).strict();
export interface VpnSupervisor {
  status(): Promise<SupervisorStatus>;
  test(profile: WireGuardProfile): Promise<{ exitIp: string }>;
  activate(profile: WireGuardProfile): Promise<SupervisorStatus>;
  disable(): Promise<SupervisorStatus>;
  cancel(): Promise<SupervisorStatus>;
  download(args: string[], generation: number): Promise<z.infer<typeof downloadResultSchema>>;
}

export class VpnSupervisorClient implements VpnSupervisor {
  constructor(private readonly socketPath = "/tmp/social-knowledge-vpn.sock") {}
  private call(operation: string, payload: Record<string, unknown> = {}, timeout = 30_000): Promise<unknown> {
    return new Promise((resolve, reject) => {
      const socket = connect(this.socketPath);
      let data = "";
      const fail = () => {
        socket.destroy();
        reject(new Error("vpn_unavailable"));
      };
      socket.setTimeout(timeout, fail);
      socket.on("error", fail);
      socket.on("connect", () => socket.write(JSON.stringify({ operation, ...payload }) + "\n"));
      socket.on("data", chunk => {
        data += chunk.toString();
        if (Buffer.byteLength(data) > 131072) return fail();
        if (!data.includes("\n")) return;
        socket.destroy();
        try {
          const response = z.object({ ok: z.boolean(), result: z.unknown().optional(), error: z.string().optional() }).parse(JSON.parse(data));
          if (!response.ok) return reject(new Error(
            response.error === "docker_dns_required" || response.error === "vpn_setup_required"
              ? response.error : "vpn_unavailable",
          ));
          resolve(response.result);
        } catch { fail(); }
      });
      socket.on("end", () => { if (!data.includes("\n")) fail(); });
    });
  }
  async status() { return supervisorStatusSchema.parse(await this.call("status", {}, 3_000)); }
  async test(profile: WireGuardProfile) { return probeResultSchema.parse(await this.call("test", { profile })); }
  async activate(profile: WireGuardProfile) { return supervisorStatusSchema.parse(await this.call("activate", { profile })); }
  async disable() { return supervisorStatusSchema.parse(await this.call("disable")); }
  async cancel() { return supervisorStatusSchema.parse(await this.call("cancel")); }
  async download(args: string[], generation: number) {
    return downloadResultSchema.parse(await this.call("download", { args, generation }, 920_000));
  }
}
