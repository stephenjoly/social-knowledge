import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { hash } from "@node-rs/argon2";
import { buildApp } from "../src/app.js";
import { JobStore } from "../src/db.js";
import { EventHub } from "../src/events.js";
import { DownloadNetworkService } from "../src/download-network.js";
import { AuthService } from "../src/auth.js";
import { testConfig } from "../test/helpers.js";
import { ReviewVpnSupervisor, reviewVpnFile } from "./vpn-review-fixture.js";

const root = await mkdtemp(path.join(os.tmpdir(), "sk-vpn-review-"));
const config = testConfig(root);
const port = 4196;
config.appUrl = "http://127.0.0.1:" + port;
await mkdir(config.dataDir, { recursive: true });
const store = new JobStore(config.databasePath);
const password = "Synthetic-Vpn-Review-2026!";
const admin = store.createInitialUser("vpn-review-admin", await hash(password))!;
const member = store.createUser("vpn-review-member", await hash(password), "member");
for (const [index, user] of [admin, member].entries())
  store.createOrGet({ ownerUserId: user.id,
    sourceUrl: "https://www.facebook.com/reel/synthetic-vpn-review-" + index,
    normalizedUrl: "https://www.facebook.com/reel/synthetic-vpn-review-" + index,
    sourceHash: "synthetic-vpn-review-" + index });
const supervisor = new ReviewVpnSupervisor();
const service = new DownloadNetworkService(config, store, supervisor);
const app = buildApp(config, store, new EventHub(), undefined, undefined, undefined, undefined, service);
// Review controls exist only in this loopback-only, disposable script.
app.addHook("onSend", async (request, _reply, payload) => {
  if (!request.url.startsWith("/api/v1/admin/download-network") || typeof payload !== "string") return payload;
  const body: unknown = JSON.parse(payload);
  if (body && typeof body === "object" && "enabled" in body)
    return JSON.stringify({ ...body, syntheticReview: true });
  return payload;
});
const auth = new AuthService(store, config);
app.get("/__review/profile.conf", async (request, reply) => {
  if (auth.user(request)?.role !== "admin") return reply.code(403).send();
  return reply.header("Content-Disposition", 'attachment; filename="synthetic-wireguard.conf"')
    .type("text/plain").send(reviewVpnFile);
});
app.post("/__review/tunnel/:state", async (request, reply) => {
  if (auth.user(request)?.role !== "admin" || request.headers.origin !== config.appUrl)
    return reply.code(403).send();
  const state = (request.params as { state?: string }).state;
  if (state !== "up" && state !== "down") return reply.code(400).send();
  supervisor.runtime.ready = state === "up";
  return { synthetic: true, ready: supervisor.runtime.ready };
});
let stopping = false;
async function stop() {
  if (stopping) return;
  stopping = true;
  await app.close();
  store.close();
  await rm(root, { recursive: true, force: true });
}
for (const signal of ["SIGINT", "SIGTERM"] as const)
  process.once(signal, () => { void stop().then(() => process.exit(0)); });
await app.listen({ host: "127.0.0.1", port });
await writeFile(path.join(root, "synthetic-profile.conf"), reviewVpnFile, { mode: 0o600 });
console.log("Synthetic UI review: " + config.appUrl + "/app?settings=network");
console.log("Demo users: vpn-review-admin / vpn-review-member; password: " + password);
console.log("Synthetic profile: " + path.join(root, "synthetic-profile.conf"));
console.log("This fixture never connects a real VPN or runs capture downloads.");
