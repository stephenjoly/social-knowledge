import { ReprocessStore } from "./reprocess-store.js";
import { executeReprocess } from "./reprocess-runner.js";
import type { FastifyBaseLogger } from "fastify";
import type { AppConfig } from "./config.js";
import type { JobStore } from "./db.js";
import type { MediaDownloader } from "./downloader.js";
import type { MediaProcessor } from "./media-processor.js";
import type { Transcriber } from "./transcriber.js";
import type { Analyzer } from "./analyzer.js";
import type { FrameGalleryStore } from "./frame-gallery-store.js";
import { resolveSavedVideo, videoMimeType, type MediaArchive } from "./archive.js";
import type { VaultWriter } from "./vault-writer.js";
import { rmSync } from "node:fs";
import { mkdir, readdir, realpath, rm, stat } from "node:fs/promises";
import path from "node:path";
import type { EventHub } from "./events.js";
import type { Notifier } from "./notifier.js";
import { normalizeFailure, safeErrorMeta, type FailureCode } from "./failures.js";
import type { Translator } from "./translator.js";
import type { LibraryPublisher } from "./library-publisher.js";
import type { AiProviderService } from "./ai-providers.js";
import { safeVideoProgressMessage } from "./activity.js";
import type { DownloadResult, JobStatus } from "./types.js";
import { DownloadNetworkPaused, type DownloadNetworkService } from "./download-network.js";
import { WorkerLock } from "./worker-lock.js";
import { normalizeSocialUrl } from "./url.js";
import type { SocialPlatform } from "./platform-connections.js";

const SIX_HOURS_MS = 6 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

function platformForUrl(url: string): SocialPlatform | undefined {
  try {
    return normalizeSocialUrl(url).platform;
  } catch {
    return undefined;
  }
}

interface WorkerServices {
  store: JobStore;
  downloader: MediaDownloader;
  processor: MediaProcessor;
  transcriber: Transcriber;
  translator: Translator;
  analyzer: Analyzer;
  archive: MediaArchive;
  frameGalleries: Pick<FrameGalleryStore, "create">;
  vaultWriter: VaultWriter;
  events: EventHub;
  notifier: Notifier;
  libraryPublisher: LibraryPublisher;
  aiProviders: AiProviderService;
  downloadNetwork?: DownloadNetworkService;
}

export class JobWorker {
  private timer: NodeJS.Timeout | null = null;
  private active: Promise<void> | undefined;
  private preferReprocess = true;
  private stopping = false;
  private waiting: "busy" | "blocked" | undefined;
  private nextHousekeeping = 0;
  private readonly failureStreak = new Map<SocialPlatform, number>();
  private readonly lastWarning = new Map<SocialPlatform, number>();

  constructor(
    private readonly config: AppConfig,
    private readonly services: WorkerServices,
    private readonly logger: FastifyBaseLogger,
    private readonly lock = new WorkerLock(path.join(config.dataDir, "worker.lock.sqlite")),
  ) {}

  start() {
    if (!this.timer && !this.active) this.schedule(0);
  }

  /** False means the caller must exit or wait; the active tick still owns the lock. */
  async stop(timeoutMs?: number): Promise<boolean> {
    this.stopping = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    if (!this.active) {
      this.lock.release();
      return true;
    }
    if (timeoutMs === undefined) {
      await this.active;
      return true;
    }
    let timeout: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([
        this.active.then(() => true),
        new Promise<false>((resolve) => { timeout = setTimeout(() => resolve(false), timeoutMs); }),
      ]);
    } finally {
      clearTimeout(timeout);
    }
  }

  private schedule(delay: number) {
    if (this.stopping) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.active = this.tick().finally(() => {
        this.active = undefined;
        if (this.stopping) this.lock.release();
        else this.schedule(this.config.workerPollMs);
      });
    }, delay);
    this.timer.unref();
  }

  private async ready() {
    if (this.lock.isHeld()) return true;
    const result = this.lock.tryAcquire();
    if (result !== "acquired") {
      if (result !== this.waiting) {
        if (result === "busy") this.logger.info("Worker waiting for previous worker to release its lock");
        else this.logger.warn("Worker lock unavailable; check storage and lock permissions");
      }
      this.waiting = result;
      return false;
    }
    this.waiting = undefined;
    try {
      this.services.downloadNetwork?.recoverInterruptedDownloads();
      this.services.store.recoverInterruptedJobs();
      new ReprocessStore(this.services.store).recover();
    } catch (error) {
      this.lock.release();
      throw error;
    }
    this.nextHousekeeping = 0;
    await this.cleanScratch().catch(() => this.logger.warn("Could not clean worker scratch directories"));
    return true;
  }

  private async cleanScratch() {
    const parent = await realpath(path.dirname(this.config.workDir)).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    if (parent === null) return;
    const root = path.join(parent, path.basename(this.config.workDir));
    const entries = await readdir(root, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return [];
      throw error;
    });
    if (!entries.length) return;
    if (await realpath(root) !== root) throw new Error("unsafe_worker_scratch");
    const protectedRoots = await Promise.all([this.config.mediaDir, this.config.vaultDir].map(
      async dir => realpath(dir).catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return path.resolve(dir);
        throw error;
      }),
    ));
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const directory = path.join(root, entry.name);
      if (protectedRoots.some(dir =>
        dir === directory || dir.startsWith(directory + path.sep) || directory.startsWith(dir + path.sep)))
        continue;
      await rm(directory, { recursive: true, force: true });
    }
  }

  private async housekeeping(now: number) {
    this.nextHousekeeping = now + SIX_HOURS_MS;
    const { store } = this.services;
    try {
      store.pruneExpiredAuth(new Date(now).toISOString());
    } catch {
      this.logger.warn("Could not prune expired authentication records");
    }
    if (this.config.savedVideoRetentionDays <= 0) return;
    const cutoff = new Date(now - this.config.savedVideoRetentionDays * DAY_MS).toISOString();
    for (const candidate of store.listExpiredSavedJobVideos(cutoff)) {
      if (this.stopping) break;
      try {
        const job = store.getOwned(candidate.ownerUserId, candidate.jobId);
        const saved = store.savedVideo(candidate.ownerUserId, candidate.jobId);
        if (!job || saved?.fileName !== candidate.fileName) continue;
        const file = await resolveSavedVideo(this.config.mediaDir, job, saved);
        if (file && !this.stopping)
          store.pruneSavedJobVideo(candidate, cutoff, file, () => rmSync(file, { force: true }));
      } catch {
        this.logger.warn("Could not prune an expired saved video");
      }
    }
  }

  private async downloadFailed(platform: SocialPlatform, code: FailureCode) {
    if (code !== "platform_temporary" && code !== "authentication_required") {
      this.failureStreak.delete(platform);
      return;
    }
    const streak = (this.failureStreak.get(platform) ?? 0) + 1;
    this.failureStreak.set(platform, streak);
    const now = Date.now();
    if (streak < 3 || now - (this.lastWarning.get(platform) ?? -Infinity) < SIX_HOURS_MS) return;
    this.lastWarning.set(platform, now);
    try {
      await this.services.notifier.sendPlatformWarning(platform);
    } catch {
      this.logger.warn({ platform }, "Platform warning notification failed");
    }
  }

  private async tick() {
    try {
      if (this.stopping || !(await this.ready()) || this.stopping) return;
      if (Date.now() >= this.nextHousekeeping)
        await this.housekeeping(Date.now()).catch(() => this.logger.warn("Saved video housekeeping failed"));
      if (this.stopping) return;
      const reprocess = () =>
        executeReprocess(
          this.services.store,
          this.config,
          this.services.aiProviders,
          {
            processor: this.services.processor,
            analyzer: this.services.analyzer,
          },
          this.services.libraryPublisher,
        );
      if (this.preferReprocess && (await reprocess())) {
        this.preferReprocess = false;
        return;
      }
      if (this.stopping) return;
      const downloadsAllowed = !this.services.downloadNetwork || await this.services.downloadNetwork.canDownload();
      if (this.stopping) return;
      const job = this.services.store.claimNext(downloadsAllowed);
      if (!job) {
        await reprocess();
        return;
      }
      this.preferReprocess = true;
      this.services.aiProviders.enterUser(
        job.ownerUserId,
        job.analysisProvider,
        job.analysisModel ??
          (job.analysisProvider === "cerebras"
            ? this.config.cerebrasAnalysisModel
            : this.config.analysisModel),
        job.analysisThinkingLevel,
      );

      const log = this.logger.child({
        jobId: job.id,
      });
      const platform = platformForUrl(job.normalizedUrl);
      let downloading = false;
      let savedVideoPath: string | null = null;
      let savingVideo = false;
      try {
        log.info("processing job");
        const savedVideo = this.services.store.savedVideo(job.ownerUserId, job.id);
        savedVideoPath = savedVideo
          ? await resolveSavedVideo(this.config.mediaDir, job, savedVideo)
          : null;
        let download: DownloadResult;
        if (savedVideo && savedVideoPath) {
          const workDir = path.join(this.config.workDir, job.id);
          await rm(workDir, { recursive: true, force: true });
          await mkdir(workDir, { recursive: true });
          download = {
            workDir,
            videoPath: savedVideoPath,
            thumbnailPath: null,
            metadata: savedVideo.metadata,
          };
        } else {
          if (job.status === "processing") {
            this.services.store.clearSavedVideo(job.ownerUserId, job.id, savedVideo?.fileName);
            this.services.store.setStatus(job.id, "downloading");
            this.services.events.publish("job", { id: job.id, status: "downloading" });
          }
          downloading = true;
          download = await this.services.downloader.download(
            job.id,
            job.normalizedUrl,
            job.ownerUserId,
          );
          downloading = false;
          if (platform) this.failureStreak.delete(platform);
        }
        this.services.store.setDisplayTitle(job.id, download.metadata.title);
        const existingCapture = this.services.store.getCaptureBySource(
          job.ownerUserId,
          download.metadata.platform,
          download.metadata.id,
        );
        if (existingCapture) {
          this.services.store.setDisplayTitle(job.id, existingCapture.title);
          if (savedVideo && savedVideoPath && existingCapture.jobId !== job.id &&
              !existingCapture.assets.some((asset) => asset.path === savedVideoPath) &&
              this.services.store.assetPathReferenceCount(savedVideoPath) === 0) {
            this.services.store.clearSavedVideo(job.ownerUserId, job.id, savedVideo.fileName);
            await rm(savedVideoPath, { force: true }).catch(() => undefined);
            savedVideoPath = null;
          }
          this.services.store.complete(job.id, existingCapture.notePath);
          await rm(download.workDir, { recursive: true, force: true });
          this.services.events.publish("capture", {
            id: existingCapture.id,
            jobId: job.id,
            status: "complete",
            deduplicated: true,
          });
          log.info(
            { captureId: existingCapture.id },
            "source already archived; linked job to existing capture",
          );
          return;
        }
        if (!savedVideoPath) this.services.store.setStatus(job.id, "processing");
        this.services.events.publish("job", {
          id: job.id,
          status: "processing",
        });
        const media = await this.services.processor.process(download);
        if (!savedVideoPath) {
          savingVideo = true;
          const video = await this.services.archive.saveVideo(job, media);
          try {
            this.services.store.saveJobVideo(job.ownerUserId, job.id, video.saved);
          } catch (error) {
            await rm(video.videoPath, { force: true }).catch(() => undefined);
            throw new Error("Could not record saved video", { cause: error });
          }
          savedVideoPath = video.videoPath;
          savingVideo = false;
          this.services.events.publish("job", { id: job.id, status: "processing" });
        }
        const progress = (status: JobStatus, message: string) => {
          if (!safeVideoProgressMessage(message)) throw new Error("Invalid video progress event");
          this.services.store.addEvent(job.id, status, message);
          this.services.events.publish("job", { id: job.id, status });
        };
        if (media.sampling) progress("processing", `video_frames:${media.sampling.sampledFrameCount}:${media.sampling.retainedFrameCount}:${media.sampling.framesPerSecond}`);
        let transcript = "";
        let sourceLanguage: string | null = null;
        let translatedTranscript: string | null = null;
        let translationLanguage: string | null = null;
        if (media.audioPath) {
          this.services.store.setStatus(job.id, "transcribing");
          this.services.events.publish("job", {
            id: job.id,
            status: "transcribing",
          });
          transcript = await this.services.transcriber.transcribe(
            media.audioPath,
            job.ownerUserId,
            job.transcriptionModel ?? this.config.transcriptionModel,
            media.audioDurationSeconds,
          );

          this.services.store.setStatus(job.id, "translating");
          this.services.events.publish("job", {
            id: job.id,
            status: "translating",
          });
          const preferences = this.services.store.preferences(job.ownerUserId);
          const translation = await this.services.translator.translate(
            transcript,
            preferences.defaultLanguage,
            preferences.translateForeign,
          );
          sourceLanguage = translation.sourceLanguage;
          translatedTranscript = translation.translatedTranscript;
          translationLanguage = translatedTranscript
            ? preferences.defaultLanguage
            : null;
        } else {
          log.info("downloaded media has no extractable audio stream; skipping transcription");
        }

        this.services.store.setStatus(job.id, "analyzing");
        this.services.events.publish("job", {
          id: job.id,
          status: "analyzing",
        });
        // A transcript-only early title can mistake background lyrics for the
        // subject. Publish the title after visual evidence has been considered.
        const analysis = await this.services.analyzer.analyze(
          media,
          translatedTranscript || transcript,
          job.userNote,
          event => {
            switch (event.kind) {
              case "observation": progress("analyzing", `video_observation:${event.completed}:${event.total}`); break;
              case "audio": progress("analyzing", `video_audio:${event.classification}`); break;
              case "items": progress("analyzing", `video_items:${event.count}`); break;
              case "summary": progress("analyzing", "video_summary:ready"); break;
            }
          },
        );
        this.services.store.setDisplayTitle(job.id, analysis.title);
        const representative = media.frames?.find(
          frame => frame.timestampSeconds === analysis.videoUnderstanding?.representativeTimestampSeconds,
        );
        if (representative) media.thumbnailPath = representative.path;

        this.services.store.setStatus(job.id, "writing");
        this.services.events.publish("job", { id: job.id, status: "writing" });
        // Gallery references are assigned by the runtime, never by model output.
        delete analysis.frameGalleryId;
        if (media.frameGallery) {
          analysis.frameGalleryId = await this.services.frameGalleries.create(
            { ownerUserId: job.ownerUserId, jobId: job.id },
            media.frameGallery,
            analysis.videoUnderstanding,
          );
        }
        const archived = await this.services.archive.store(job.id, media, savedVideoPath);
        const resultNotePath = await this.services.vaultWriter.write({
          job,
          media,
          transcript,
          sourceLanguage,
          translatedTranscript,
          translationLanguage,
          analysis,
          archivedVideoPath: archived.videoPath,
          archivedAudioPath: archived.audioPath,
          archivedThumbnailPath: archived.thumbnailPath,
        });

        const assetInputs = await Promise.all(
          [
            {
              kind: "video" as const,
              path: archived.videoPath,
              mimeType: videoMimeType(archived.videoPath),
              position: 0,
            },
            ...(archived.audioPath
              ? [
                  {
                    kind: "audio" as const,
                    path: archived.audioPath,
                    mimeType: "audio/mpeg",
                    position: 1,
                  },
                ]
              : []),
            ...(archived.thumbnailPath
              ? [
                  {
                    kind: "thumbnail" as const,
                    path: archived.thumbnailPath,
                    mimeType: `image/${path.extname(archived.thumbnailPath).slice(1).replace("jpg", "jpeg")}`,
                    position: archived.audioPath ? 2 : 1,
                  },
                ]
              : []),
          ].map(async (asset) => ({
            ...asset,
            sizeBytes: (await stat(asset.path)).size,
          })),
        );
        const capture = this.services.store.createCapture({
          job,
          sourceType: "video",
          sourceId: media.metadata.id,
          platform: media.metadata.platform,
          title: analysis.title,
          creator: media.metadata.uploader,
          creatorUrl: media.metadata.uploaderUrl,
          description: media.metadata.description,
          transcript,
          sourceLanguage,
          translatedTranscript,
          translationLanguage,
          comments: media.metadata.comments,
          analysis,
          publishedAt: media.metadata.uploadDate,
          durationSeconds: media.metadata.durationSeconds,
          notePath: resultNotePath,
          assets: assetInputs,
        });
        if (capture) {
          this.services.store.assignClassification(
            capture.id,
            analysis.classification,
          );
          await this.services.libraryPublisher.refreshCapture(capture.id);
          await this.services.libraryPublisher.regenerateAll();
        }
        this.services.store.complete(job.id, resultNotePath);
        await rm(download.workDir, { recursive: true, force: true });
        this.services.events.publish("capture", {
          id: capture?.id,
          jobId: job.id,
          status: "complete",
        });
        await this.services.notifier
          .send({
            kind: "complete",
            title: analysis.title,
            platform: media.metadata.platform,
            jobId: job.id,
          })
          .catch(() => log.warn("notification failed"));
        log.info("job complete");
      } catch (error) {
        if (error instanceof DownloadNetworkPaused && this.services.downloadNetwork) {
          await this.services.downloadNetwork.deferDownload(job.id);
          this.services.events.publish("job", { id: job.id, status: "queued" });
          log.info("download waiting for protected network");
          return;
        }
        const stage = this.services.store.get(job.id)?.status;
        const failure = normalizeFailure(error, stage ?? undefined);
        this.services.store.fail(job.id, failure, this.config.maxAttempts);
        const failed = this.services.store.get(job.id)?.status === "failed";
        this.services.events.publish("job", {
          id: job.id,
          status: failed ? "failed" : "queued",
        });
        const warning = downloading && platform
          ? this.downloadFailed(platform, failure.code)
          : undefined;
        const notification = failed && platform
          ? this.services.notifier
            .send({
              kind: "failed",
              title: failure.title,
              platform,
              jobId: job.id,
            })
            .catch(() => log.warn("notification failed"))
          : undefined;
        await Promise.all([warning, notification]);
        if (savedVideoPath)
          await rm(path.join(this.config.workDir, job.id), { recursive: true, force: true })
            .catch(() => log.warn("Could not clean saved video work files"));
        if (savingVideo) {
          // Only the controlled wrapper and tightly bounded cause metadata.
          const cause = error instanceof Error ? error.cause : undefined;
          const code = cause && typeof cause === "object" && "code" in cause ? cause.code : undefined;
          const name = cause instanceof Error ? cause.name : undefined;
          const causeCode = typeof code === "string" && /^[A-Z0-9_]{1,40}$/.test(code) ? code : undefined;
          const causeName = typeof name === "string" && /^[A-Za-z][A-Za-z0-9_]{0,40}$/.test(name) ? name : undefined;
          log.error({
            diagnostic: error instanceof Error && error.message === "Could not record saved video"
              ? "Could not record saved video" : "Could not save validated video",
            ...(causeCode ? { causeCode } : {}),
            ...(causeName ? { causeName } : {}),
          }, "job failed");
        } else {
          log.error({ code: failure.code, stage, ...safeErrorMeta(error) }, "job failed");
        }
      }
    } catch {
      this.logger.warn("Worker tick failed");
    }
  }
}
