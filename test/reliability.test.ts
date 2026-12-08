import { access, mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import type { FastifyBaseLogger } from "fastify";
import OpenAI from "openai";
import { buildApp } from "../src/app.js";
import { MediaArchive, resolveSavedVideo } from "../src/archive.js";
import { loadConfig, type AppConfig } from "../src/config.js";
import { JobStore } from "../src/db.js";
import { EventHub } from "../src/events.js";
import { CaptureFailure, safeErrorMeta } from "../src/failures.js";
import { ReprocessStore } from "../src/reprocess-store.js";
import type { AnalysisResult, DownloadResult } from "../src/types.js";
import { JobWorker } from "../src/worker.js";
import { WorkerLock } from "../src/worker-lock.js";
import { testConfig } from "./helpers.js";

const SIX_HOURS = 6 * 60 * 60 * 1000;
const roots: string[] = [];
const stores: JobStore[] = [];
afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  for (const store of stores.splice(0)) if (store.database.open) store.close();
  for (const root of roots.splice(0)) await rm(root, { force: true, recursive: true });
});

async function setup() {
  const root = await mkdtemp(path.join(await realpath(tmpdir()), "reliability-"));
  roots.push(root);
  const config = { ...testConfig(root), maxAttempts: 1, workerPollMs: 15 };
  await mkdir(config.dataDir);
  const store = new JobStore(config.databasePath);
  stores.push(store);
  return { config, store };
}

function fixture(config: AppConfig, store: JobStore) {
  const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), child: vi.fn() };
  log.child.mockReturnValue(log);
  const download = vi.fn<() => Promise<DownloadResult>>();
  const sendPlatformWarning = vi.fn(async (_platform: string) => {});
  const lock = new WorkerLock(path.join(config.dataDir, "worker.lock.sqlite"));
  const worker = new JobWorker(config, {
    store,
    events: new EventHub(),
    downloader: { download },
    processor: { process: vi.fn(async () => { throw new Error("synthetic processing failure"); }) },
    notifier: { send: vi.fn(async () => {}), sendPlatformWarning },
    aiProviders: { enterUser: vi.fn() },
  } as unknown as ConstructorParameters<typeof JobWorker>[1], log as unknown as FastifyBaseLogger, lock);
  const tick = () => (worker as unknown as { tick(): Promise<void> }).tick();
  return { worker, lock, tick, log, download, sendPlatformWarning };
}

function queue(store: JobStore, ownerUserId: string, slug: string, platform = "instagram") {
  const sourceUrl = `https://www.${platform}.com/reel/${slug}`;
  return store.createOrGet({ ownerUserId, sourceUrl, normalizedUrl: sourceUrl, sourceHash: slug }).job;
}

it("keeps a replacement healthy and prevents recovery or claim until the incumbent drains", async () => {
  const { config, store } = await setup();
  const secondStore = new JobStore(config.databasePath);
  stores.push(secondStore);
  const owner = store.createUser("owner", "synthetic");
  const job = queue(store, owner.id, "in-flight");
  const incumbent = fixture(config, store);
  const replacement = fixture(config, secondStore);
  const recovery = vi.spyOn(secondStore, "recoverInterruptedJobs");
  const reprocessRecovery = vi.spyOn(ReprocessStore.prototype, "recover");
  const attempts = vi.spyOn(replacement.lock, "tryAcquire");
  let unblock = () => {};
  const gate = new Promise<void>(resolve => { unblock = resolve; });
  incumbent.download.mockImplementation(async () => {
    await gate;
    throw new CaptureFailure("private_post", "synthetic");
  });
  const app = buildApp(config, secondStore, new EventHub());
  try {
    incumbent.worker.start();
    await vi.waitFor(() => expect(incumbent.download).toHaveBeenCalledOnce());
    replacement.worker.start();
    await vi.waitFor(() => expect(attempts.mock.calls.length).toBeGreaterThanOrEqual(3));
    expect(await incumbent.worker.stop(0)).toBe(false);
    expect(incumbent.lock.isHeld()).toBe(true);
    expect(replacement.log.info).toHaveBeenCalledExactlyOnceWith(
      "Worker waiting for previous worker to release its lock",
    );
    expect(recovery).not.toHaveBeenCalled();
    expect(reprocessRecovery).toHaveBeenCalledOnce();
    expect(replacement.download).not.toHaveBeenCalled();
    expect(secondStore.getOwned(owner.id, job.id)).toMatchObject({ status: "downloading", attempts: 1 });
    const health = await app.inject("/health");
    expect([health.statusCode, health.json()]).toEqual([200, { status: "ok" }]);
    unblock();
    await incumbent.worker.stop();
    expect(incumbent.lock.isHeld()).toBe(false);
    await vi.waitFor(() => expect(recovery).toHaveBeenCalledOnce());
    expect(reprocessRecovery).toHaveBeenCalledTimes(2);
    expect(replacement.lock.isHeld()).toBe(true);
    expect(replacement.download).not.toHaveBeenCalled();
  } finally {
    unblock();
    await Promise.all([incumbent.worker.stop(), replacement.worker.stop()]);
    await app.close();
  }
  expect(replacement.lock.isHeld()).toBe(false);
  expect(incumbent.lock.tryAcquire()).toBe("acquired");
  incumbent.lock.release();
});

it("retries blocked acquisition and only cleans direct scratch directories after it succeeds", async () => {
  const { config, store } = await setup();
  const { lock, worker, tick, log } = fixture(config, store);
  const recover = vi.spyOn(store, "recoverInterruptedJobs");
  const orphan = path.join(config.workDir, "orphan");
  const cliScratch = path.join(config.dataDir, "reprocess-cli-work", "active");
  await Promise.all([mkdir(orphan, { recursive: true }), mkdir(cliScratch, { recursive: true }),
    mkdir(config.mediaDir), mkdir(config.vaultDir)]);
  const workFile = path.join(config.workDir, "kept-file");
  await writeFile(workFile, "keep");
  await symlink(config.mediaDir, path.join(config.workDir, "not-a-directory-to-remove"));
  const lockPath = path.join(config.dataDir, "worker.lock.sqlite");
  await symlink(workFile, lockPath);
  try {
    await tick();
    await tick();
    expect(log.warn).toHaveBeenCalledExactlyOnceWith("Worker lock unavailable; check storage and lock permissions");
    expect(JSON.stringify(log.warn.mock.calls)).not.toContain(config.dataDir);
    expect(recover).not.toHaveBeenCalled();
    await expect(access(orphan)).resolves.toBeUndefined();
    await rm(lockPath);
    await tick();
    expect(lock.isHeld()).toBe(true);
    expect(recover).toHaveBeenCalledOnce();
    await expect(access(orphan)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(readFile(workFile, "utf8")).resolves.toBe("keep");
    for (const dir of [cliScratch, config.mediaDir, config.vaultDir])
      await expect(access(dir)).resolves.toBeUndefined();
  } finally {
    await worker.stop();
  }
});

it("treats a missing scratch parent as normal during recovery", async () => {
  const { config, store } = await setup();
  const { worker, tick, log, lock } = fixture({
    ...config, workDir: path.join(config.dataDir, "missing-parent", "scratch"),
  }, store);
  try {
    await tick();
    expect(lock.isHeld()).toBe(true);
    expect(log.warn).not.toHaveBeenCalled();
  } finally {
    await worker.stop();
  }
});

it.each([
  { name: "APIConnectionTimeoutError", status: 504, expected: { errorName: "APIConnectionTimeoutError", errorStatus: 504 } },
  { name: "/private/fixture-name", status: 600, expected: {} },
  { name: "SchemaError", status: 502.5, expected: { errorName: "SchemaError" } },
])("logs only validated error fields for a failed download ($name)", async ({ name, status, expected }) => {
  const { config, store } = await setup();
  const owner = store.createUser("failure-log-owner", "synthetic");
  const job = queue(store, owner.id, "failure-log");
  const { worker, tick, download, log } = fixture(config, store);
  const privatePath = "/private/provider/fixture";
  download.mockRejectedValueOnce(Object.assign(
    new Error(`synthetic private message at ${privatePath}`, { cause: new Error(privatePath) }),
    { name, status, path: privatePath },
  ));
  try {
    await tick();
    expect(store.getOwned(owner.id, job.id)?.status).toBe("failed");
    expect(log.error).toHaveBeenCalledExactlyOnceWith({
      code: "unknown", stage: "downloading", ...expected,
    }, "job failed");
  } finally {
    await worker.stop();
  }
});

it("identifies a real OpenAI SDK timeout even when it inherits the generic Error name", () => {
  const error = new OpenAI.APIConnectionTimeoutError({ message: "private SDK timeout detail" });
  expect(safeErrorMeta(error)).toEqual({ errorName: "APIConnectionTimeoutError" });
});

it("returns a generic 503 for a closed SQLite connection and truncates WAL on close", async () => {
  const { config, store } = await setup();
  // Keep a connection open so SQLite's implicit last-connection cleanup cannot explain truncation.
  const observer = new JobStore(config.databasePath);
  stores.push(observer);
  const app = buildApp(config, store, new EventHub());
  try {
    const healthy = await app.inject("/health");
    expect([healthy.statusCode, healthy.json()]).toEqual([200, { status: "ok" }]);
    expect(store.database.pragma("busy_timeout", { simple: true })).toBe(5000);
    store.createUser("wal-fixture", "synthetic");
    const wal = `${config.databasePath}-wal`;
    expect((await stat(wal)).size).toBeGreaterThan(0);
    expect(() => store.close()).not.toThrow();
    expect((await stat(wal)).size).toBe(0);
    expect(store.ping()).toBe(false);
    const failed = await app.inject("/health");
    expect([failed.statusCode, failed.json()]).toEqual([503, { status: "error" }]);
  } finally {
    await app.close();
  }
});

it("prunes expired auth rows at inclusive cutoffs without losing valid or consumed invitations", async () => {
  const { store } = await setup();
  const userId = store.createUser("expiry", "synthetic").id;
  const clientId = "synthetic-client";
  const redirectUri = "https://example.test/redirect";
  const resource = "https://example.test/mcp";
  store.registerOAuthClient({ clientId, name: "Synthetic client", redirectUris: [redirectUri] });
  const now = "2026-12-07T00:00:00.000Z";
  const future = "2026-12-07T00:00:00.001Z";
  for (const [label, expiresAt] of [["expired", now], ["active", future]] as const) {
    store.createSession(userId, `session-${label}`, expiresAt);
    store.createOAuthCode({ userId, clientId, redirectUri, resource, codeHash: `code-${label}`, codeChallenge: "synthetic", expiresAt });
    store.createOAuthTokens({ userId, clientId, resource, scope: "read",
      accessHash: `access-${label}`, refreshHash: `refresh-${label}`,
      accessExpiresAt: expiresAt, refreshExpiresAt: expiresAt });
  }
  const invite = (tokenHash: string, expiresAt: string) =>
    store.createInvitation({ createdByUserId: userId, role: "member", tokenHash, expiresAt });
  const old = invite("old", "2026-12-06T00:00:00.000Z");
  const recent = invite("recent", "2026-12-06T00:00:00.001Z");
  const active = invite("future", future);
  const consumed = invite("consumed", "2026-12-05T00:00:00.000Z");
  store.database.prepare("UPDATE invitations SET consumed_at=? WHERE id=?").run(now, consumed.id);
  expect(store.pruneExpiredAuth(now)).toEqual({ sessions: 1, oauthCodes: 1, oauthAccessTokens: 1, oauthRefreshTokens: 1, invitations: 1 });
  for (const [table, column, marker] of [
    ["sessions", "token_hash", "session"], ["oauth_authorization_codes", "code_hash", "code"],
    ["oauth_access_tokens", "token_hash", "access"], ["oauth_refresh_tokens", "token_hash", "refresh"],
  ] as const)
    expect(store.database.prepare(`SELECT ${column} FROM ${table}`).pluck().all()).toEqual([`${marker}-active`]);
  expect(store.listInvitations().map(item => item.id)).not.toContain(old.id);
  expect(store.listInvitations().map(item => item.id).sort()).toEqual([recent.id, active.id, consumed.id].sort());
  expect(store.pruneExpiredAuth(now)).toEqual({ sessions: 0, oauthCodes: 0, oauthAccessTokens: 0, oauthRefreshTokens: 0, invitations: 0 });
});

const analysis: AnalysisResult = {
  title: "Synthetic", synopsis: "Fixture", whyUseful: null, takeaways: [], topics: [],
  entities: [], recommendations: [], claimsNeedingVerification: [], evidence: [],
  classification: { primaryDomain: "Other", country: null, city: null, subcategory: "Other", secondaryTopics: [], confidence: 1 },
};

function mediaFor(sourceUrl: string, videoPath: string): DownloadResult {
  return {
    workDir: path.dirname(videoPath), videoPath, thumbnailPath: null,
    metadata: {
      id: sourceUrl, platform: "instagram", title: null, description: null, uploader: null,
      uploaderUrl: null, webpageUrl: sourceUrl, uploadDate: null, durationSeconds: null, comments: [],
    },
  };
}

it("prunes only expired unreferenced failed-job videos, including after six hours", async () => {
  const { config, store } = await setup();
  vi.useFakeTimers({ toFake: ["Date"] });
  const now = Date.parse("2026-12-07T00:00:00.000Z");
  vi.setSystemTime(now);
  const owner = store.createUser("retention", "synthetic");
  const source = path.join(config.dataDir, "video.mp4");
  await writeFile(source, "synthetic video");
  const archive = new MediaArchive(config);
  const video = async (slug: string, status: "failed" | "complete", updatedAt: string) => {
    const job = queue(store, owner.id, slug);
    const media = mediaFor(job.sourceUrl, source);
    store.setStatus(job.id, "processing");
    const { saved, videoPath } = await archive.saveVideo(job, { ...media, audioPath: null, framePaths: [] });
    store.saveJobVideo(owner.id, job.id, saved);
    store.setStatus(job.id, status);
    store.database.prepare("UPDATE jobs SET updated_at=? WHERE id=?").run(updatedAt, job.id);
    return { job, saved, videoPath };
  };
  const old = "2026-11-23T00:00:00.000Z";
  const abandoned = await video("expired", "failed", old);
  const recent = await video("recent", "failed", "2026-11-23T01:00:00.000Z");
  const complete = await video("complete", "complete", old);
  const referenced = await video("referenced", "failed", old);
  store.createCapture({
    job: complete.job, sourceType: "video", sourceId: "retained", platform: "instagram",
    title: "Referenced", creator: null, creatorUrl: null, description: null, transcript: "",
    comments: [], analysis, publishedAt: null, durationSeconds: null, notePath: "fixture.md",
    sourceLanguage: null, translatedTranscript: null, translationLanguage: null,
    assets: [{ kind: "video", path: referenced.videoPath, mimeType: "video/mp4", position: 0, sizeBytes: 15 }],
  });
  const { worker, tick } = fixture(config, store);
  const prune = vi.spyOn(store, "pruneExpiredAuth");
  try {
    const inventory = store.listExpiredSavedJobVideos(old);
    expect(inventory).toHaveLength(2);
    expect(inventory).toEqual(expect.arrayContaining(
      [abandoned, referenced].map(({ job, saved }) => ({ jobId: job.id, ownerUserId: owner.id, fileName: saved.fileName })),
    ));
    await tick();
    expect(prune).toHaveBeenCalledOnce();
    expect(store.savedVideo(owner.id, abandoned.job.id)).toBeNull();
    await expect(access(abandoned.videoPath)).rejects.toMatchObject({ code: "ENOENT" });
    for (const { job, saved, videoPath } of [recent, complete, referenced])
      await expect(resolveSavedVideo(config.mediaDir, job, saved)).resolves.toBe(videoPath);
    vi.setSystemTime(now + SIX_HOURS - 1);
    await tick();
    expect(prune).toHaveBeenCalledOnce();
    expect(store.savedVideo(owner.id, recent.job.id)).not.toBeNull();
    vi.setSystemTime(now + SIX_HOURS);
    await tick();
    expect(prune).toHaveBeenCalledTimes(2);
    expect(store.savedVideo(owner.id, recent.job.id)).toBeNull();
    expect(store.savedVideo(owner.id, referenced.job.id)).not.toBeNull();
    expect(store.savedVideo(owner.id, complete.job.id)).not.toBeNull();
    await expect(access(referenced.videoPath)).resolves.toBeUndefined();
  } finally {
    await worker.stop();
  }
});

it("revalidates video deletion against retries, ownership, and unlink failure", async () => {
  const { store } = await setup();
  const owner = store.createUser("prune-owner", "synthetic");
  const other = store.createUser("prune-other", "synthetic");
  const job = queue(store, owner.id, "prune-race");
  const fileName = "source-00000000-0000-4000-8000-000000000001.mp4";
  store.setStatus(job.id, "processing");
  store.saveJobVideo(owner.id, job.id, {
    fileName, sizeBytes: 15, metadata: mediaFor(job.sourceUrl, "fixture.mp4").metadata,
  });
  store.setStatus(job.id, "failed");
  const cutoff = "2099-01-01T00:00:00.000Z";
  const [candidate] = store.listExpiredSavedJobVideos(cutoff);
  expect(candidate).toEqual({ ownerUserId: owner.id, jobId: job.id, fileName });
  const remove = vi.fn();
  store.pruneSavedJobVideo({ ...candidate!, ownerUserId: other.id }, cutoff, "fixture.mp4", remove);
  store.pruneSavedJobVideo({ ...candidate!, fileName: "different.mp4" }, cutoff, "fixture.mp4", remove);
  expect(remove).not.toHaveBeenCalled();
  expect(() => store.pruneSavedJobVideo(candidate!, cutoff, "fixture.mp4", () => {
    throw new Error("synthetic unlink error");
  })).toThrow("synthetic unlink error");
  expect(store.savedVideo(owner.id, job.id)?.fileName).toBe(fileName);
  expect(store.retry(job.id)).toBe(true);
  expect(store.listExpiredSavedJobVideos(cutoff)).toEqual([]);
  store.pruneSavedJobVideo(candidate!, cutoff, "fixture.mp4", remove);
  expect(store.claimNext()?.status).toBe("processing");
  store.pruneSavedJobVideo(candidate!, cutoff, "fixture.mp4", remove);
  expect(remove).not.toHaveBeenCalled();
  expect(store.savedVideo(owner.id, job.id)?.fileName).toBe(fileName);
});

it("validates the retention config and skips video pruning when disabled", async () => {
  const env = { API_TOKEN: "synthetic-key-for-reliability-testing" };
  expect(loadConfig(env).savedVideoRetentionDays).toBe(14);
  expect(loadConfig({ ...env, SAVED_VIDEO_RETENTION_DAYS: "0" }).savedVideoRetentionDays).toBe(0);
  for (const invalid of ["-1", "3651", "0.5"])
    expect(() => loadConfig({ ...env, SAVED_VIDEO_RETENTION_DAYS: invalid })).toThrow();
  const { config, store } = await setup();
  const inventory = vi.spyOn(store, "listExpiredSavedJobVideos");
  const { tick, worker } = fixture({ ...config, savedVideoRetentionDays: 0 }, store);
  try {
    await tick();
    expect(inventory).not.toHaveBeenCalled();
  } finally {
    await worker.stop();
  }
});

it("alerts after consecutive eligible download failures, rate-limits per platform, and resets on success", async () => {
  const { config, store } = await setup();
  vi.useFakeTimers({ toFake: ["Date"] });
  const now = Date.now();
  const owner = store.createUser("alerts", "synthetic");
  const { tick, worker, download, sendPlatformWarning, log } = fixture(config, store);
  let sequence = 0;
  const run = async (platform: string, code?: "platform_temporary" | "authentication_required") => {
    const job = queue(store, owner.id, `alert-${++sequence}`, platform);
    if (code) download.mockRejectedValueOnce(new CaptureFailure(code, "https://private.test/fixture"));
    else download.mockResolvedValueOnce(mediaFor(job.sourceUrl, path.join(config.workDir, "fixture.mp4")));
    await tick();
    expect(store.getOwned(owner.id, job.id)?.status).toBe("failed");
  };
  const threeFailures = async (platform: string) => {
    await run(platform, "platform_temporary");
    await run(platform, "authentication_required");
    await run(platform, "platform_temporary");
  };
  try {
    await run("instagram", "platform_temporary");
    await run("instagram", "authentication_required");
    expect(sendPlatformWarning).not.toHaveBeenCalled();
    await run("instagram");
    await run("instagram", "platform_temporary");
    await run("instagram", "platform_temporary");
    expect(sendPlatformWarning).not.toHaveBeenCalled();
    await run("instagram", "authentication_required");
    expect(sendPlatformWarning.mock.calls).toEqual([["instagram"]]);
    vi.setSystemTime(now + SIX_HOURS - 1);
    await threeFailures("instagram");
    expect(sendPlatformWarning.mock.calls).toEqual([["instagram"]]);
    await threeFailures("facebook");
    expect(sendPlatformWarning.mock.calls).toEqual([["instagram"], ["facebook"]]);
    vi.setSystemTime(now + SIX_HOURS);
    sendPlatformWarning.mockRejectedValueOnce(new Error("/private/ntfy/credentials"));
    await run("instagram", "platform_temporary");
    expect(sendPlatformWarning.mock.calls).toEqual([["instagram"], ["facebook"], ["instagram"]]);
    expect(log.warn).toHaveBeenCalledExactlyOnceWith({ platform: "instagram" }, "Platform warning notification failed");
    await run("instagram", "platform_temporary");
    expect(sendPlatformWarning).toHaveBeenCalledTimes(3);
  } finally {
    await worker.stop();
  }
});
