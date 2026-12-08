import { randomUUID } from "node:crypto";
import { access, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { afterEach, expect, it, vi } from "vitest";
import type { FastifyBaseLogger, FastifyInstance } from "fastify";
import type { AiProviderService } from "../src/ai-providers.js";
import type { Analyzer } from "../src/analyzer.js";
import { buildApp } from "../src/app.js";
import { MediaArchive, resolveSavedVideo } from "../src/archive.js";
import { AuthService, SESSION_COOKIE } from "../src/auth.js";
import type { AppConfig } from "../src/config.js";
import { JobStore } from "../src/db.js";
import type { MediaDownloader } from "../src/downloader.js";
import { EventHub } from "../src/events.js";
import * as failures from "../src/failures.js";
import { FrameGalleryStore } from "../src/frame-gallery-store.js";
import { LibraryPublisher } from "../src/library-publisher.js";
import type { MediaProcessor } from "../src/media-processor.js";
import type { Notifier } from "../src/notifier.js";
import type { Transcriber } from "../src/transcriber.js";
import type { Translator } from "../src/translator.js";
import type { AnalysisResult, DownloadResult, JobRecord, ProcessedMedia } from "../src/types.js";
import { VaultWriter } from "../src/vault-writer.js";
import { JobWorker } from "../src/worker.js";
import { DownloadNetworkService } from "../src/download-network.js";
import { SyntheticVpnSupervisor, syntheticVpnProfile } from "./vpn-fixtures.js";
import { testConfig } from "./helpers.js";

const roots: string[] = [];
const stores = new Set<JobStore>();
const apps: FastifyInstance[] = [];

afterEach(async () => {
  for (const app of apps.splice(0)) await app.close();
  for (const store of stores) store.close();
  stores.clear();
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

const analysis: AnalysisResult = {
  title: "Synthetic saved Reel",
  synopsis: "A reproducible archive fixture.",
  whyUseful: null,
  takeaways: ["Keep the original video."],
  topics: [],
  entities: [],
  recommendations: [],
  claimsNeedingVerification: [],
  evidence: [],
  classification: {
    primaryDomain: "Other", country: null, city: null, subcategory: "Other",
    secondaryTopics: [], confidence: 0.5,
  },
};

async function savedVideoConfig() {
  const root = await mkdtemp(path.join(os.tmpdir(), "saved-video-worker-"));
  roots.push(root);
  const config = { ...testConfig(root), maxAttempts: 1 };
  await mkdir(config.dataDir, { recursive: true });
  return { root, config };
}

function openStore(config: AppConfig) {
  const store = new JobStore(config.databasePath);
  stores.add(store);
  return store;
}

function sessionHeaders(store: JobStore, config: AppConfig, userId: string) {
  const token = `synthetic-browser-${userId}`;
  store.createSession(userId, AuthService.hashToken(token), new Date(Date.now() + 60000).toISOString());
  return { cookie: `${SESSION_COOKIE}=${token}`, origin: config.appUrl };
}

function enableCaptureAi(store: JobStore, config: AppConfig, userId: string) {
  store.saveAiProviderConnection(userId, "openai", "synthetic-key-record", "fixture");
  store.saveAiTaskSelections(userId, {
    transcriptionProvider: "openai", transcriptionModel: config.transcriptionModel,
    analysisProvider: "openai", analysisModel: config.analysisModel,
  });
}

function createReelJob(store: JobStore, ownerUserId: string, slug: string) {
  const url = `https://www.instagram.com/reel/${slug}`;
  return store.createOrGet({ ownerUserId, sourceUrl: url, normalizedUrl: url, sourceHash: slug }).job;
}

function workerFixture(config: AppConfig, job: JobRecord) {
  const bytes = Buffer.from("synthetic source video bytes");
  const workDir = path.join(config.workDir, job.id);
  const metadata = {
    id: "synthetic-saved-video", platform: "instagram", title: "Synthetic Reel",
    description: "Fixture caption", uploader: null, uploaderUrl: null,
    webpageUrl: job.sourceUrl, uploadDate: null, durationSeconds: 2, comments: [],
  };
  const download = vi.fn(async (): Promise<DownloadResult> => {
    await mkdir(workDir, { recursive: true });
    const videoPath = path.join(workDir, "source.mp4");
    await writeFile(videoPath, bytes);
    return { workDir, videoPath, thumbnailPath: null, metadata };
  });
  const process = vi.fn(async (input: DownloadResult): Promise<ProcessedMedia> =>
    ({ ...input, audioPath: null, framePaths: [] }));
  const analyze = vi.fn(async () => analysis);
  async function tick(store: JobStore, downloadNetwork?: DownloadNetworkService) {
    const log = { child: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    log.child.mockReturnValue(log);
    const worker = new JobWorker(config, {
      store, events: new EventHub(),
      ...(downloadNetwork ? { downloadNetwork } : {}),
      aiProviders: { enterUser: vi.fn() } as unknown as AiProviderService,
      downloader: { download } as unknown as MediaDownloader,
      processor: { process } as unknown as MediaProcessor,
      analyzer: { analyze } as unknown as Analyzer,
      archive: new MediaArchive(config),
      transcriber: {} as Transcriber, translator: {} as Translator,
      vaultWriter: new VaultWriter(config.vaultDir),
      libraryPublisher: new LibraryPublisher(store, config.vaultDir),
      frameGalleries: new FrameGalleryStore(config.mediaDir),
      notifier: { send: vi.fn(async () => {}) } as unknown as Notifier,
    }, log as unknown as FastifyBaseLogger);
    try {
      await (worker as unknown as { tick(): Promise<void> }).tick();
    } finally {
      await worker.stop();
    }
    return log;
  }
  return { bytes, workDir, metadata, download, process, analyze, tick };
}

it("continues saved-video retries during a VPN outage without claiming fresh downloads", async () => {
  const { config } = await savedVideoConfig();
  const store = openStore(config);
  const owner = store.createInitialUser("vpn-saved-video-owner", "unused")!;
  const job = createReelJob(store, owner.id, "vpn-saved-video");
  const fixture = workerFixture(config, job);
  fixture.analyze.mockRejectedValueOnce(new Error("synthetic analysis interruption"));
  await fixture.tick(store);
  expect(store.hasSavedVideo(owner.id, job.id)).toBe(true);
  expect(store.retry(job.id)).toBe(true);
  const pending = createReelJob(store, owner.id, "vpn-needs-download");
  store.database.prepare("UPDATE jobs SET created_at='2000-01-01T00:00:00.000Z' WHERE id=?").run(pending.id);
  const supervisor = new SyntheticVpnSupervisor();
  const network = new DownloadNetworkService(config, store, supervisor);
  await network.enable(owner.id, { profile: syntheticVpnProfile });
  supervisor.runtime.ready = false;
  await fixture.tick(store, network);
  expect(fixture.download).toHaveBeenCalledOnce();
  expect(fixture.analyze).toHaveBeenCalledTimes(2);
  expect(store.getOwned(owner.id, job.id)?.status).toBe("complete");
  expect(store.getOwned(owner.id, pending.id)).toMatchObject({ status: "queued", attempts: 0 });
});

it.each(["present", "missing", "symlink"])(
  "keeps video through terminal AI failure and retries after reopening SQLite (%s)",
  async (savedFile) => {
    const { root, config } = await savedVideoConfig();
    let store = openStore(config);
    const owner = store.createUser("fixture-owner", "unused");
    const other = store.createUser("fixture-other", "unused");
    const sourceUrl = "https://www.instagram.com/reel/synthetic-saved-video/?igsh=fixture";
    const { job } = store.createOrGet({
      ownerUserId: owner.id, sourceUrl,
      normalizedUrl: "https://www.instagram.com/reel/synthetic-saved-video",
      sourceHash: "synthetic-saved-video",
    });
    const { bytes, workDir, metadata, download, process, analyze, tick } = workerFixture(config, job);
    analyze.mockImplementationOnce(async () => {
      expect(store.hasSavedVideo(owner.id, job.id)).toBe(true);
      throw new Error("Video representative verification item limit exceeded");
    });
    await tick(store);
    expect(store.getOwned(owner.id, job.id)).toMatchObject({ status: "failed", errorCode: "ai_failed" });
    expect(store.getCaptureByJobId(job.id)).toBeNull();
    await expect(access(workDir)).rejects.toMatchObject({ code: "ENOENT" });
    const checkpoint = store.savedVideo(owner.id, job.id)!;
    const savedPath = (await resolveSavedVideo(config.mediaDir, job, checkpoint))!;
    expect(await readFile(savedPath)).toEqual(bytes);
    expect(store.savedVideo(other.id, job.id)).toBeNull();
    expect(() => store.saveJobVideo(other.id, job.id, checkpoint)).toThrow();

    store.close();
    stores.delete(store);
    store = openStore(config);
    expect(store.savedVideo(owner.id, job.id)).toEqual(checkpoint);
    expect(store.database.pragma("foreign_key_check")).toEqual([]);
    const ownerHeaders = sessionHeaders(store, config, owner.id);
    const otherHeaders = sessionHeaders(store, config, other.id);
    const token = "synthetic-shortcut-test-token";
    const bearer = { authorization: `Bearer ${token}` };
    store.createApiKey(owner.id, "Fixture Shortcut", AuthService.hashToken(token), "fixture", "capture");
    enableCaptureAi(store, config, owner.id);
    const app = buildApp(config, store, new EventHub());
    apps.push(app);
    const videoUrl = `/api/v1/jobs/${job.id}/video`;
    const range = await app.inject({ url: videoUrl, headers: { ...ownerHeaders, range: "bytes=2-7" } });
    expect(range.statusCode).toBe(206);
    expect(range.headers).toMatchObject({
      "content-type": "video/mp4",
      "content-range": `bytes 2-7/${bytes.length}`,
      "cache-control": "private, no-store",
    });
    expect(range.rawPayload).toEqual(bytes.subarray(2, 8));
    for (const header of ["bytes=2-99999", "bytes=2-"]) {
      const partial = await app.inject({ url: videoUrl, headers: { ...ownerHeaders, range: header } });
      expect(partial.statusCode, header).toBe(206);
      expect(partial.headers).toMatchObject({
        "content-range": `bytes 2-${bytes.length - 1}/${bytes.length}`,
        "content-length": String(bytes.length - 2),
      });
      expect(partial.rawPayload).toEqual(bytes.subarray(2));
    }
    for (const header of [
      `bytes=${bytes.length}-`, "bytes=10-5", "bytes=invalid",
      "bytes=9007199254740992-", "bytes=2-9007199254740992",
    ]) {
      const invalid = await app.inject({ url: videoUrl, headers: { ...ownerHeaders, range: header } });
      expect(invalid.statusCode, header).toBe(416);
      expect(invalid.headers).toMatchObject({
        "accept-ranges": "bytes",
        "cache-control": "private, no-store",
        "content-range": `bytes */${bytes.length}`,
        "x-content-type-options": "nosniff",
      });
      expect(invalid.headers["content-type"]).toBeUndefined();
    }
    const full = await app.inject({ url: videoUrl, headers: ownerHeaders });
    expect(full.statusCode).toBe(200);
    expect(full.headers).toMatchObject({
      "accept-ranges": "bytes",
      "cache-control": "private, no-store",
      "content-length": String(bytes.length),
      "content-type": "video/mp4",
      "x-content-type-options": "nosniff",
    });
    expect(full.rawPayload).toEqual(bytes);
    expect((await app.inject({ url: videoUrl, headers: otherHeaders })).statusCode).toBe(404);
    expect((await app.inject({ url: videoUrl, headers: bearer })).statusCode).toBe(401);
    const receipt = await app.inject({ url: `/api/v1/shortcut/jobs/${job.id}`, headers: bearer });
    expect(receipt.json()).toMatchObject({ job: { status: "failed", videoSaved: true } });
    expect(receipt.json().message).toContain("Video saved. Analysis needs attention.");
    expect(receipt.body).not.toContain(checkpoint.fileName);
    expect(receipt.body).not.toContain(metadata.description);
    const failures = await app.inject({ url: "/api/v1/jobs/failed", headers: ownerHeaders });
    expect(failures.json().failures[0]).toMatchObject({ id: job.id, videoSaved: true });

    if (savedFile !== "present") await rm(savedPath);
    if (savedFile === "symlink") {
      const unrelated = path.join(root, "different-file");
      await writeFile(unrelated, bytes);
      await symlink(unrelated, savedPath);
    }
    if (savedFile !== "present")
      expect((await app.inject({ url: videoUrl, headers: ownerHeaders })).statusCode).toBe(404);
    const retried = await app.inject({ method: "POST", url: `/api/v1/jobs/${job.id}/retry`, headers: ownerHeaders });
    expect(retried.statusCode).toBe(200);
    await tick(store);

    expect(download).toHaveBeenCalledTimes(savedFile === "present" ? 1 : 2);
    if (savedFile === "present") {
      expect(process).toHaveBeenLastCalledWith(expect.objectContaining({ videoPath: savedPath, metadata }));
      expect(store.events(job.id).filter((event) => event.status === "downloading")).toHaveLength(1);
    }
    expect(store.getOwned(owner.id, job.id)?.status).toBe("complete");
    const capture = store.getCaptureByJobId(job.id)!;
    expect(capture.sourceUrl).toBe(sourceUrl);
    const asset = capture.assets.find((entry) => entry.kind === "video")!;
    if (savedFile === "present") expect(asset.path).toBe(savedPath);
    expect(await readFile(asset.path)).toEqual(bytes);
    const completed = await app.inject({ url: `/api/v1/shortcut/jobs/${job.id}`, headers: bearer });
    expect(completed.json()).toMatchObject({ job: { id: job.id, status: "complete" } });
  },
);

it("migrates a pre-saved-video archive and saves the legacy failed job's video on retry", async () => {
  const { config } = await savedVideoConfig();
  const ownerId = randomUUID();
  const completedId = randomUUID();
  const failedId = randomUUID();
  const captureId = randomUUID();
  const completeUrl = "https://www.instagram.com/reel/legacy-completed";
  const failedUrl = "https://www.instagram.com/reel/synthetic-saved-video";
  const notedAt = "2026-01-01T00:00:00.000Z";
  const notePath = "Social Knowledge/Legacy Reel.md";
  const oldBytes = Buffer.from("legacy archived video");
  const oldVideoPath = path.join(config.mediaDir, "2026", "01", completedId, "video.mp4");
  await mkdir(path.dirname(oldVideoPath), { recursive: true });
  await writeFile(oldVideoPath, oldBytes);

  // Seed the owner-scoped legacy schema and its foreign keys without JobStore.
  const legacy = new Database(config.databasePath);
  try {
    legacy.exec(`
      CREATE TABLE users(
        id TEXT PRIMARY KEY, username TEXT NOT NULL UNIQUE, password_hash TEXT NOT NULL,
        role TEXT NOT NULL, created_at TEXT NOT NULL
      );
      CREATE TABLE jobs(
        id TEXT PRIMARY KEY, owner_user_id TEXT NOT NULL REFERENCES users(id),
        source_url TEXT NOT NULL, normalized_url TEXT NOT NULL, source_hash TEXT NOT NULL,
        user_note TEXT, status TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, error TEXT,
        result_note_path TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
        next_attempt_at TEXT NOT NULL, error_code TEXT, error_detail TEXT, display_title TEXT,
        ai_provider TEXT CHECK(ai_provider IN ('openai','cerebras')), archived_at TEXT,
        UNIQUE(owner_user_id, source_hash)
      );
      CREATE TABLE job_events(
        id TEXT PRIMARY KEY, job_id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
        status TEXT NOT NULL, message TEXT, failure_code TEXT, created_at TEXT NOT NULL
      );
      CREATE TABLE captures(
        id TEXT PRIMARY KEY, owner_user_id TEXT NOT NULL REFERENCES users(id),
        job_id TEXT NOT NULL UNIQUE REFERENCES jobs(id),
        source_hash TEXT NOT NULL, source_url TEXT NOT NULL, platform TEXT NOT NULL,
        source_type TEXT NOT NULL, source_id TEXT NOT NULL, title TEXT NOT NULL, creator TEXT,
        creator_url TEXT, description TEXT, transcript TEXT NOT NULL, synopsis TEXT NOT NULL,
        why_useful TEXT, analysis_json TEXT NOT NULL, topics_text TEXT NOT NULL,
        entities_text TEXT NOT NULL, published_at TEXT, duration_seconds REAL,
        note_path TEXT NOT NULL, created_at TEXT NOT NULL, UNIQUE(owner_user_id, source_hash)
      );
      CREATE UNIQUE INDEX idx_captures_platform_source ON captures(owner_user_id, platform, source_id);
      CREATE TABLE assets(
        id TEXT PRIMARY KEY, capture_id TEXT NOT NULL REFERENCES captures(id) ON DELETE CASCADE,
        kind TEXT NOT NULL, path TEXT NOT NULL, mime_type TEXT NOT NULL,
        size_bytes INTEGER NOT NULL, position INTEGER NOT NULL
      );
    `);
    legacy.prepare("INSERT INTO users VALUES (?, 'legacy-owner', 'unused', 'admin', ?)").run(ownerId, notedAt);
    const insertJob = legacy.prepare(`
      INSERT INTO jobs(id, owner_user_id, source_url, normalized_url, source_hash, status,
        attempts, result_note_path, created_at, updated_at, next_attempt_at, error_code, ai_provider)
      VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, 'openai')
    `);
    insertJob.run(completedId, ownerId, completeUrl, completeUrl, "legacy-completed", "complete",
      notePath, notedAt, notedAt, notedAt, null);
    insertJob.run(failedId, ownerId, failedUrl, failedUrl, "synthetic-saved-video", "failed",
      null, notedAt, notedAt, notedAt, "ai_failed");
    legacy.prepare("INSERT INTO job_events VALUES (?, ?, 'complete', 'Capture archived', NULL, ?)")
      .run(randomUUID(), completedId, notedAt);
    legacy.prepare("INSERT INTO job_events VALUES (?, ?, 'failed', NULL, 'ai_failed', ?)")
      .run(randomUUID(), failedId, notedAt);
    legacy.prepare(`
      INSERT INTO captures(id, owner_user_id, job_id, source_hash, source_url, platform,
        source_type, source_id, title, transcript, synopsis, analysis_json, topics_text,
        entities_text, note_path, created_at)
      VALUES (?, ?, ?, 'legacy-completed', ?, 'instagram', 'video', 'legacy-completed',
        ?, 'Legacy transcript', ?, ?, '', '', ?, ?)
    `).run(captureId, ownerId, completedId, completeUrl, analysis.title,
      analysis.synopsis, JSON.stringify(analysis), notePath, notedAt);
    legacy.prepare("INSERT INTO assets VALUES (?, ?, 'video', ?, 'video/mp4', ?, 0)")
      .run(randomUUID(), captureId, oldVideoPath, oldBytes.length);
    expect(legacy.prepare("SELECT name FROM sqlite_master WHERE name='saved_job_videos'").get()).toBeUndefined();
  } finally {
    legacy.close();
  }

  const store = openStore(config);
  expect(store.database.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='saved_job_videos'").get())
    .toEqual({ name: "saved_job_videos" });
  expect(store.database.pragma("foreign_key_check")).toEqual([]);
  expect(store.getOwned(ownerId, completedId)).toMatchObject({ status: "complete", resultNotePath: notePath });
  const completed = store.getOwnedCapture(ownerId, captureId);
  expect(completed).toMatchObject({
    jobId: completedId, sourceUrl: completeUrl, transcript: "Legacy transcript", notePath,
    assets: [{ kind: "video", path: oldVideoPath, mimeType: "video/mp4", sizeBytes: oldBytes.length }],
  });
  await expect(readFile(oldVideoPath)).resolves.toEqual(oldBytes);
  expect(store.events(completedId)).toMatchObject([{ status: "complete", message: "Capture archived" }]);
  expect(store.events(failedId)).toMatchObject([{ status: "failed", failureCode: "ai_failed" }]);
  const job = store.getOwned(ownerId, failedId)!;
  expect(job).toMatchObject({ status: "failed", sourceUrl: failedUrl });
  expect(store.hasSavedVideo(ownerId, failedId)).toBe(false);

  enableCaptureAi(store, config, ownerId);
  const headers = sessionHeaders(store, config, ownerId);
  const app = buildApp(config, store, new EventHub());
  apps.push(app);
  const jobUrl = `/api/v1/jobs/${failedId}`;
  const beforeRetry = await app.inject({ url: jobUrl, headers });
  expect(beforeRetry.statusCode).toBe(200);
  expect(beforeRetry.json().job).not.toHaveProperty("videoSaved");
  expect((await app.inject({ url: `${jobUrl}/video`, headers })).statusCode).toBe(404);

  const { tick, analyze, download, bytes, workDir } = workerFixture(config, job);
  analyze.mockRejectedValueOnce(new Error("Legacy retry analysis failed"));
  const retried = await app.inject({ method: "POST", url: `${jobUrl}/retry`, headers });
  expect(retried.statusCode).toBe(200);
  await tick(store);

  expect(download).toHaveBeenCalledExactlyOnceWith(failedId, failedUrl, ownerId);
  expect(analyze).toHaveBeenCalledTimes(1);
  expect(store.getOwned(ownerId, failedId)).toMatchObject({ status: "failed", errorCode: "ai_failed" });
  expect(store.getCaptureByJobId(failedId)).toBeNull();
  expect(store.hasSavedVideo(ownerId, failedId)).toBe(true);
  await expect(access(workDir)).rejects.toMatchObject({ code: "ENOENT" });
  const afterRetry = await app.inject({ url: jobUrl, headers });
  expect(afterRetry.json().job).toMatchObject({ status: "failed", videoSaved: true });
  const video = await app.inject({ url: `${jobUrl}/video`, headers });
  expect(video.statusCode).toBe(200);
  expect(video.rawPayload).toEqual(bytes);
  expect(store.getOwnedCapture(ownerId, captureId)).toEqual(completed);
  expect(store.database.pragma("foreign_key_check")).toEqual([]);
});

it.each([
  { scenario: "different job with an orphaned checkpoint", sameJob: false, usesCheckpoint: false, removeCheckpoint: true },
  { scenario: "different job whose asset uses the checkpoint", sameJob: false, usesCheckpoint: true, removeCheckpoint: false },
  { scenario: "different job with a checkpoint referenced by another owner's capture", sameJob: false, usesCheckpoint: false, referencedElsewhere: true, removeCheckpoint: false },
  { scenario: "same job whose asset uses the checkpoint", sameJob: true, usesCheckpoint: true, removeCheckpoint: false },
  { scenario: "same job with a separate asset", sameJob: true, usesCheckpoint: false, removeCheckpoint: false },
])("deduplicates failed jobs with saved video ($scenario)", async ({ sameJob, usesCheckpoint, referencedElsewhere, removeCheckpoint }) => {
  const { config } = await savedVideoConfig();
  const store = openStore(config);
  const owner = store.createUser("dedup-owner", "unused");
  const job = createReelJob(store, owner.id, "synthetic-saved-video");
  const { tick, analyze, process, download, bytes, metadata, workDir } = workerFixture(config, job);
  analyze.mockRejectedValueOnce(new Error("Initial analysis failed"));
  await tick(store);
  expect(store.getOwned(owner.id, job.id)?.status).toBe("failed");
  const checkpoint = store.savedVideo(owner.id, job.id)!;
  const savedPath = (await resolveSavedVideo(config.mediaDir, job, checkpoint))!;
  await expect(readFile(savedPath)).resolves.toEqual(bytes);

  // A different submission URL can resolve to the same Instagram media ID.
  const captureJob = sameJob ? job : createReelJob(store, owner.id, "alternate-reel-url");
  const assetPath = usesCheckpoint
    ? savedPath
    : path.join(config.mediaDir, "2026", "01", captureJob.id, "video.mp4");
  const assetBytes = usesCheckpoint ? bytes : Buffer.from("already archived video");
  if (!usesCheckpoint) {
    await mkdir(path.dirname(assetPath), { recursive: true });
    await writeFile(assetPath, assetBytes);
  }
  const captureInput: Parameters<JobStore["createCapture"]>[0] = {
    job: captureJob, sourceType: "video", sourceId: metadata.id, platform: metadata.platform,
    title: "Existing capture", creator: null, creatorUrl: null, description: null,
    transcript: "", sourceLanguage: null, translatedTranscript: null, translationLanguage: null,
    comments: [], analysis, publishedAt: null, durationSeconds: 2, notePath: "Social Knowledge/Existing.md",
    assets: [{ kind: "video", path: assetPath, mimeType: "video/mp4", sizeBytes: assetBytes.length, position: 0 }],
  };
  const capture = store.createCapture(captureInput)!;
  if (!sameJob) store.complete(captureJob.id, capture.notePath);
  if (referencedElsewhere) {
    const otherOwner = store.createUser("shared-asset-owner", "unused");
    const otherJob = createReelJob(store, otherOwner.id, "shared-video");
    const otherCapture = store.createCapture({
      ...captureInput, job: otherJob, sourceId: "shared-video", notePath: "Social Knowledge/Shared.md",
      assets: [{ kind: "video", path: savedPath, mimeType: "video/mp4", sizeBytes: bytes.length, position: 0 }],
    })!;
    store.complete(otherJob.id, otherCapture.notePath);
  }

  expect(store.retry(job.id)).toBe(true);
  await tick(store);
  expect(store.getOwned(owner.id, job.id)).toMatchObject({
    status: "complete", displayTitle: capture.title, resultNotePath: capture.notePath,
  });
  expect(store.getCaptureByJobId(job.id)).toEqual(sameJob ? capture : null);
  expect(store.getCaptureBySource(owner.id, metadata.platform, metadata.id)).toEqual(capture);
  expect(download).toHaveBeenCalledTimes(1);
  expect(process).toHaveBeenCalledTimes(1);
  expect(analyze).toHaveBeenCalledTimes(1);
  await expect(access(workDir)).rejects.toMatchObject({ code: "ENOENT" });
  await expect(readFile(assetPath)).resolves.toEqual(assetBytes);
  expect(store.savedVideo(owner.id, job.id)).toEqual(removeCheckpoint ? null : checkpoint);
  if (removeCheckpoint) {
    await expect(access(savedPath)).rejects.toMatchObject({ code: "ENOENT" });
  } else {
    await expect(readFile(savedPath)).resolves.toEqual(bytes);
  }
});

it.each([
  {
    scenario: "SQLite error", code: "SQLITE_FULL", name: "Error", plainObject: false,
    expectedMetadata: { causeCode: "SQLITE_FULL", causeName: "Error" },
  },
  {
    scenario: "unsafe fields", code: "/private/tmp/invalid-code", name: "Invalid/Error", plainObject: false,
    expectedMetadata: {},
  },
  {
    scenario: "plain object", code: "ENOSPC", name: "NotAnError", plainObject: true,
    expectedMetadata: { causeCode: "ENOSPC" },
  },
])("removes the copied video if its database record fails and keeps the cause out of logs ($scenario)", async ({
  code, name, plainObject, expectedMetadata,
}) => {
  const { config } = await savedVideoConfig();
  const store = openStore(config);
  const owner = store.createUser("record-owner", "unused");
  const job = createReelJob(store, owner.id, "synthetic-saved-video");
  const { tick, analyze } = workerFixture(config, job);
  const message = `Writing ${config.databasePath} failed`;
  const cause = Object.assign(plainObject ? { message } : new Error(message), {
    code, name, path: config.databasePath,
  });
  vi.spyOn(store, "saveJobVideo").mockImplementation(() => { throw cause; });
  const normalized = vi.spyOn(failures, "normalizeFailure");
  try {
    const log = await tick(store);
    expect(normalized).toHaveBeenCalledWith(
      expect.objectContaining({ message: "Could not record saved video", cause }), "processing",
    );
    expect(log.error).toHaveBeenCalledExactlyOnceWith({
      diagnostic: "Could not record saved video", ...expectedMetadata,
    }, "job failed");
    const serializedLog = JSON.stringify(log.error.mock.calls[0]?.[0]);
    expect(serializedLog).not.toContain(config.databasePath);
    expect(serializedLog).not.toContain(cause.message);
    expect(store.getOwned(owner.id, job.id)).toMatchObject({ status: "failed", errorCode: "processing_failed" });
    expect(store.hasSavedVideo(owner.id, job.id)).toBe(false);
    expect(analyze).not.toHaveBeenCalled();
    const [year, month] = job.createdAt.split("-") as [string, string, ...string[]];
    await expect(readdir(path.join(config.mediaDir, year, month, job.id))).resolves.toEqual([]);
  } finally {
    normalized.mockRestore();
  }
});
