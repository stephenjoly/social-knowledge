import { access, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import type { FastifyBaseLogger, FastifyInstance } from "fastify";
import type { AiProviderService } from "../src/ai-providers.js";
import type { Analyzer } from "../src/analyzer.js";
import { buildApp } from "../src/app.js";
import { MediaArchive, resolveSavedVideo } from "../src/archive.js";
import { AuthService, SESSION_COOKIE } from "../src/auth.js";
import { JobStore } from "../src/db.js";
import type { MediaDownloader } from "../src/downloader.js";
import { EventHub } from "../src/events.js";
import { FrameGalleryStore } from "../src/frame-gallery-store.js";
import { LibraryPublisher } from "../src/library-publisher.js";
import type { MediaProcessor } from "../src/media-processor.js";
import type { Notifier } from "../src/notifier.js";
import type { Transcriber } from "../src/transcriber.js";
import type { Translator } from "../src/translator.js";
import type { AnalysisResult, DownloadResult, ProcessedMedia } from "../src/types.js";
import { VaultWriter } from "../src/vault-writer.js";
import { JobWorker } from "../src/worker.js";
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

it.each(["present", "missing", "symlink"])(
  "keeps video through terminal AI failure and retries after reopening SQLite (%s)",
  async (savedFile) => {
    const root = await mkdtemp(path.join(os.tmpdir(), "saved-video-worker-"));
    roots.push(root);
    const config = { ...testConfig(root), maxAttempts: 1 };
    await mkdir(config.dataDir, { recursive: true });
    let store = new JobStore(config.databasePath);
    stores.add(store);
    const owner = store.createUser("fixture-owner", "unused");
    const other = store.createUser("fixture-other", "unused");
    const sourceUrl = "https://www.instagram.com/reel/synthetic-saved-video/?igsh=fixture";
    const { job } = store.createOrGet({
      ownerUserId: owner.id, sourceUrl,
      normalizedUrl: "https://www.instagram.com/reel/synthetic-saved-video",
      sourceHash: "synthetic-saved-video",
    });
    const bytes = Buffer.from("synthetic source video bytes");
    const workDir = path.join(config.workDir, job.id);
    const metadata = {
      id: "synthetic-saved-video", platform: "instagram", title: "Synthetic Reel",
      description: "Fixture caption", uploader: null, uploaderUrl: null,
      webpageUrl: sourceUrl, uploadDate: null, durationSeconds: 2, comments: [],
    };
    const download = vi.fn(async (): Promise<DownloadResult> => {
      await mkdir(workDir, { recursive: true });
      const videoPath = path.join(workDir, "source.mp4");
      await writeFile(videoPath, bytes);
      return { workDir, videoPath, thumbnailPath: null, metadata };
    });
    const process = vi.fn(async (input: DownloadResult): Promise<ProcessedMedia> =>
      ({ ...input, audioPath: null, framePaths: [] }));
    const analyze = vi.fn(async () => analysis).mockImplementationOnce(async () => {
      expect(store.hasSavedVideo(owner.id, job.id)).toBe(true);
      throw new Error("Video representative verification item limit exceeded");
    });
    async function tick() {
      const log = { child: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
      log.child.mockReturnValue(log);
      const worker = new JobWorker(config, {
        store, events: new EventHub(),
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
    }
    await tick();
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
    store = new JobStore(config.databasePath);
    stores.add(store);
    expect(store.savedVideo(owner.id, job.id)).toEqual(checkpoint);
    expect(store.database.pragma("foreign_key_check")).toEqual([]);
    const session = (userId: string) => {
      const token = `synthetic-browser-${userId}`;
      store.createSession(userId, AuthService.hashToken(token), new Date(Date.now() + 60000).toISOString());
      return { cookie: `${SESSION_COOKIE}=${token}`, origin: config.appUrl };
    };
    const ownerHeaders = session(owner.id);
    const otherHeaders = session(other.id);
    const token = "synthetic-shortcut-test-token";
    const bearer = { authorization: `Bearer ${token}` };
    store.createApiKey(owner.id, "Fixture Shortcut", AuthService.hashToken(token), "fixture", "capture");
    store.saveAiProviderConnection(owner.id, "openai", "synthetic-key-record", "fixture");
    store.saveAiTaskSelections(owner.id, {
      transcriptionProvider: "openai", transcriptionModel: config.transcriptionModel,
      analysisProvider: "openai", analysisModel: config.analysisModel,
    });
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
    await tick();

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
