// Bundled only in the disposable vpn-proof image target. Invoke through Dokploy's
// saved Compose command, as UID 1000. Never pass profiles or credentials as args.
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { readFile, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";

const require = createRequire("/app/package.json");
const { execa } = await import(pathToFileURL(require.resolve("execa")).href);
const { loadConfig } = await import("/app/dist/config.js");
const { JobStore } = await import("/app/dist/db.js");
const { DownloadNetworkStore } = await import("/app/dist/download-network-store.js");
const { DownloadNetworkPaused, DownloadNetworkService } = await import("/app/dist/download-network.js");
const { MediaDownloader } = await import("/app/dist/downloader.js");
const { normalizeSocialUrl } = await import("/app/dist/url.js");
const { failureCodes } = await import("/app/dist/failures.js");
let phase = "startup";

async function main() {
  assert.match(process.env.VPN_PROOF_RUN_ID ?? "", /^[a-zA-Z0-9-]{16,80}$/);
  assert.equal(process.getuid(), 1000);
  const privileges = await readFile("/proc/self/status", "utf8");
  assert.match(privileges, /^CapEff:\s+0+$/m);
  assert.match(privileges, /^NoNewPrivs:\s+1$/m);
  const mode = process.argv[2] ?? "status";
  assert.ok(["status", "download", "assert-waiting", "cleanup"].includes(mode));
  for (let attempt = 0; ; attempt++) {
    const healthy = await fetch("http://127.0.0.1:8787/health").then(r => r.ok).catch(() => false);
    if (healthy) break;
    assert.ok(attempt < 60, "app_start_timeout");
    await new Promise(resolve => setTimeout(resolve, 1000));
  }
  const config = loadConfig();
  const receiptPath = path.join(config.dataDir, "vpn-proof-receipt.json");
  let receipt;
  try {
    receipt = JSON.parse(await readFile(receiptPath, "utf8"));
  } catch (error) {
    if (error.code !== "ENOENT" || mode !== "status") throw error;
    receipt = { run: process.env.VPN_PROOF_RUN_ID, id: randomUUID() };
    await writeFile(receiptPath, JSON.stringify(receipt), { mode: 0o600, flag: "wx" });
  }
  assert.equal(receipt.run, process.env.VPN_PROOF_RUN_ID);
  assert.match(receipt.id, /^[a-f0-9-]{36}$/);
  phase = "state";
  const store = new JobStore(config.databasePath);
  try {
    const saved = new DownloadNetworkStore(store).read();
    const network = new DownloadNetworkService(config, store);
    const state = await network.state();
    const summary = {
      mode, receipt: receipt.id, uid: process.getuid(), capabilities: 0, noNewPrivileges: true,
      enabled: state.enabled, available: state.available, ready: state.ready,
      errorCode: state.errorCode, exitIp: state.exitIp,
      encryptedProfileHash: saved.encrypted_profile
        ? createHash("sha256").update(saved.encrypted_profile).digest("hex") : null,
      users: store.userCount(),
    };
    if (mode === "assert-waiting") {
      assert.equal(state.enabled, true);
      assert.equal(state.ready, false);
      assert.equal(await network.canDownload(), false);
      await assert.rejects(network.run(["--version"]), DownloadNetworkPaused);
      summary.downloadBlocked = true;
    }
    if (mode === "download") {
      phase = "download";
      assert.equal(state.enabled, true);
      assert.equal(state.ready, true);
      const url = normalizeSocialUrl(process.env.VPN_PROOF_SOURCE_URL ?? "").normalized;
      // Match real queue IDs: the privileged broker accepts UUID workdirs only.
      const jobId = randomUUID();
      const workDir = path.join(config.workDir, jobId);
      try {
        const result = await new MediaDownloader(config, undefined, network).download(jobId, url);
        phase = "media-validation";
        const options = {
          extendEnv: false, env: { PATH: process.env.PATH, HOME: "/tmp", LANG: "C.UTF-8" },
          timeout: 30_000, maxBuffer: 1024 * 1024,
        };
        const probe = await execa("ffprobe", ["-v", "error", "-protocol_whitelist", "file,pipe",
          "-show_entries", "format=duration:stream=codec_type", "-of", "json", result.videoPath], options);
        const media = JSON.parse(probe.stdout);
        const duration = Number(media.format?.duration);
        assert.ok(Number.isFinite(duration) && duration > 0);
        assert.ok(media.streams.some(stream => stream.codec_type === "video"));
        await execa("ffmpeg", ["-v", "error", "-protocol_whitelist", "file,pipe", "-i",
          result.videoPath, "-t", "2", "-map", "0:v:0", "-f", "null", "-"], options);
        summary.download = { bytes: (await stat(result.videoPath)).size, duration,
          audio: media.streams.some(stream => stream.codec_type === "audio"), decodePassed: true };
      } finally { await rm(workDir, { force: true, recursive: true }); }
    }
    if (mode === "cleanup") {
      assert.equal(state.enabled, false);
      assert.equal(saved.encrypted_profile, null);
      assert.equal(store.database.prepare("SELECT COUNT(*) AS n FROM jobs").get().n, 0);
      assert.equal(store.database.prepare("SELECT COUNT(*) AS n FROM captures").get().n, 0);
      const users = store.database.prepare("SELECT username,role FROM users").all();
      assert.equal(users.length, 1);
      assert.equal(users[0].username, "vpn-proof-admin");
      assert.equal(users[0].role, "admin");
      store.database.prepare("DELETE FROM download_network_settings").run();
      store.deleteUser("vpn-proof-admin");
      store.database.exec("VACUUM");
      store.database.pragma("wal_checkpoint(TRUNCATE)");
      summary.users = store.userCount();
      summary.cleaned = summary.users === 0;
    }
    console.log(JSON.stringify({ vpnProof: summary }));
  } finally { store.close(); }
}

// Avoid printing exception objects: subprocess failures can contain remote text.
if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => {
    const code = failureCodes.includes(error?.code) ? error.code
      : error instanceof DownloadNetworkPaused ? "download_network_waiting" : "check_failed";
    console.error(JSON.stringify({ vpnProofFailure: { phase, code } }));
    process.exitCode = 1;
  });
}
