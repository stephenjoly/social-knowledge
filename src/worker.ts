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
import { mkdir, rm, stat } from "node:fs/promises";
import path from "node:path";
import type { EventHub } from "./events.js";
import type { Notifier } from "./notifier.js";
import { normalizeFailure } from "./failures.js";
import type { Translator } from "./translator.js";
import type { LibraryPublisher } from "./library-publisher.js";
import type { AiProviderService } from "./ai-providers.js";
import { safeVideoProgressMessage } from "./activity.js";
import type { DownloadResult, JobStatus } from "./types.js";
import { DownloadNetworkPaused, type DownloadNetworkService } from "./download-network.js";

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
  private running = false;
  private preferReprocess = true;
  private stopping = false;

  constructor(
    private readonly config: AppConfig,
    private readonly services: WorkerServices,
    private readonly logger: FastifyBaseLogger,
  ) {}

  start() {
    this.services.store.recoverInterruptedJobs();
    new ReprocessStore(this.services.store).recover();
    this.schedule(0);
  }

  async stop() {
    this.stopping = true;
    if (this.timer) clearTimeout(this.timer);
    while (this.running)
      await new Promise((resolve) => setTimeout(resolve, 50));
  }

  private schedule(delay: number) {
    if (this.stopping) return;
    this.timer = setTimeout(() => void this.tick(), delay);
    this.timer.unref();
  }

  private async tick() {
    if (this.running || this.stopping) return;
    this.running = true;
    try {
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
      const downloadsAllowed = !this.services.downloadNetwork || await this.services.downloadNetwork.canDownload();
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
        sourceUrl: job.normalizedUrl,
      });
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
          download = await this.services.downloader.download(
            job.id,
            job.normalizedUrl,
            job.ownerUserId,
          );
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
          .catch((error) => log.warn({ err: error }, "notification failed"));
        log.info({ resultNotePath }, "job complete");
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
        if (failed)
          await this.services.notifier
            .send({
              kind: "failed",
              title: failure.title,
              platform: new URL(job.normalizedUrl).hostname.includes(
                "instagram",
              )
                ? "instagram"
                : "facebook",
              jobId: job.id,
            })
            .catch((notificationError) =>
              log.warn({ err: notificationError }, "notification failed"),
            );
        if (savedVideoPath)
          await rm(path.join(this.config.workDir, job.id), { recursive: true, force: true })
            .catch(() => log.warn("Could not clean saved video work files"));
        // The logger expands Error.cause; filesystem and SQLite details stay internal.
        if (savingVideo) {
          const cause = error instanceof Error ? error.cause : undefined;
          const code = cause && typeof cause === "object" && "code" in cause ? cause.code : undefined;
          const name = cause instanceof Error ? cause.name : undefined;
          const causeCode = typeof code === "string" && /^[A-Z0-9_]{1,40}$/.test(code) ? code : undefined;
          const causeName = typeof name === "string" && /^[A-Za-z][A-Za-z0-9_]{0,40}$/.test(name) ? name : undefined;
          log.error({
            diagnostic: failure.diagnostic,
            ...(causeCode ? { causeCode } : {}),
            ...(causeName ? { causeName } : {}),
          }, "job failed");
        } else {
          log.error({ err: error }, "job failed");
        }
      }
    } finally {
      this.running = false;
      this.schedule(this.config.workerPollMs);
    }
  }
}
