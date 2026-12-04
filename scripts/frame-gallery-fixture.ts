import { copyFile, mkdir, mkdtemp, rm, stat } from "node:fs/promises";
import path from "node:path";
import { execa } from "execa";
import type { AppConfig } from "../src/config.js";
import type { JobStore } from "../src/db.js";
import type {
  AnalysisResult,
  CaptureRecord,
  ProcessedMedia,
} from "../src/types.js";
import { MediaProcessor } from "../src/media-processor.js";
import { MediaArchive } from "../src/archive.js";
import { FrameGalleryStore } from "../src/frame-gallery-store.js";
import { videoUnderstandingSchema } from "../src/video-observer.js";
import { normalizeSubmissionUrl } from "../src/url.js";
import { VaultWriter } from "../src/vault-writer.js";
import { videoReviewAccount } from "./video-review-fixture.js";

const syntheticNotice =
  "Explicitly synthetic review fixture. Scenes and observations are hand-authored; no model was called and this is not evidence of model accuracy.";
const sampleId = (index: number) => `sample-${String(index).padStart(6, "0")}`;

function observations(media: ProcessedMedia, overview: boolean) {
  const frames = media.frames!;
  const selected = overview
    ? [frames[0]!, frames[30]!, frames.at(-1)!]
    : frames;
  const representatives = overview
    ? selected
    : frames.filter((frame) => [0, 2, 4].includes(frame.timestampSeconds));
  return videoUnderstandingSchema.parse({
    version: 1,
    playbookVersion: "video-understanding/1",
    sampling: media.sampling,
    coverage: {
      mode: overview ? "sampled_overview" : "complete_retained",
      retainedFrameCount: frames.length,
      observedFrameCount: selected.length,
      sampledTimestamps: selected.map((frame) => frame.timestampSeconds),
      durationSeconds: media.metadata.durationSeconds,
      warnings: overview
        ? [
            "Synthetic authored subset for coverage UI review; most retained samples are deliberately marked unobserved.",
          ]
        : [],
    },
    items: representatives.map((frame, index) => {
      const reference = {
        frameId: `frame-${frames.indexOf(frame)}`,
        timestampSeconds: frame.timestampSeconds,
      };
      return {
        id: `synthetic-scene-${index + 1}`,
        name: `Synthetic scene ${index + 1}`,
        function: "Hand-authored representative for gallery badge review.",
        actions: [],
        visibleText: [],
        supportingFrames: [reference],
        representativeFrame: reference,
        resourceIntent: "none",
        resourceEvidence: "",
        uncertainties: [syntheticNotice],
      };
    }),
    transcriptRelevance: {
      kind: "unrelated",
      explanation: syntheticNotice,
      basis: "cross_modal_inference",
    },
    audio: {
      kind: "silence",
      description: "Generated video has no audio stream.",
      basis: "no_audio",
      sampledRanges: [],
    },
    representativeTimestampSeconds: 0,
    limitations: [syntheticNotice],
  });
}

/** Local-only deterministic fixture. Requires the existing synthetic review account. */
export async function seedFrameGalleryFixture(
  store: JobStore,
  config: AppConfig,
) {
  const user = store.getUserByUsername(videoReviewAccount.username);
  if (!user)
    throw new Error(
      "Seed the synthetic video review account before the frame gallery fixture",
    );
  const galleries = new FrameGalleryStore(config.mediaDir);
  await mkdir(config.workDir, { recursive: true });
  const scratch = await mkdtemp(
    path.join(config.workDir, "synthetic-frame-gallery-"),
  );
  try {
    async function seed(long: boolean): Promise<CaptureRecord> {
      const sourceId = long
        ? "synthetic-frame-gallery-pagination-v1"
        : "synthetic-frame-gallery-selection-v1";
      const existing = store.getCaptureBySource(user!.id, "facebook", sourceId);
      if (existing) return existing;
      const sourceUrl = `https://www.facebook.com/reel/${sourceId}`;
      const { job } = store.createOrGet({
        ownerUserId: user!.id,
        sourceUrl,
        normalizedUrl: sourceUrl,
        sourceHash: normalizeSubmissionUrl(sourceUrl).hash,
        userNote: syntheticNotice,
      });
      const workDir = path.join(scratch, sourceId);
      await mkdir(workDir);
      const videoPath = path.join(workDir, "video.mp4");
      // Lossless static scenes keep duplicate raster decisions deterministic across codecs.
      const scenes =
        "color=c=red:s=320x240:r=2:d=2[a];color=c=blue:s=320x240:r=2:d=2[b];color=c=yellow:s=320x240:r=2:d=2[c];[a][b][c]concat=n=3:v=1:a=0";
      await execa(
        "ffmpeg",
        [
          "-hide_banner",
          "-loglevel",
          "error",
          "-y",
          "-f",
          "lavfi",
          "-i",
          scenes,
          "-c:v",
          "libx264",
          "-threads",
          "1",
          "-crf",
          "0",
          "-pix_fmt",
          "yuv420p",
          videoPath,
        ],
        { timeout: 60_000 },
      );
      const title = long
        ? "Frame selection — synthetic long demo"
        : "Frame selection — synthetic demo";
      const media = await new MediaProcessor().process({
        workDir,
        videoPath,
        thumbnailPath: null,
        metadata: {
          id: sourceId,
          platform: "facebook",
          title,
          description: syntheticNotice,
          uploader: "Synthetic gallery demo",
          uploaderUrl: null,
          webpageUrl: sourceUrl,
          uploadDate: null,
          durationSeconds: 6,
          comments: [],
        },
      });
      if (long) {
        // Deliberately authored selection history, not purported sampler output.
        // Repeated color thumbnails follow the looped playable source chronology.
        const directory = path.join(workDir, "authored-gallery");
        await mkdir(directory);
        const frames = Array.from({ length: 62 }, (_, index) => ({
          sampleId: sampleId(index),
          timestampSeconds: index / 2,
          retained: true,
          reason: "distinct" as const,
          relatedSampleId: null,
          thumbnailAvailable: true,
        }));
        for (const [index, frame] of frames.entries())
          await copyFile(
            path.join(
              media.frameGallery!.directory,
              `${sampleId(index % 12)}.jpg`,
            ),
            path.join(directory, `${frame.sampleId}.jpg`),
          );
        const loopPath = path.join(workDir, "loop.mp4");
        await execa(
          "ffmpeg",
          [
            "-hide_banner",
            "-loglevel",
            "error",
            "-y",
            "-stream_loop",
            "-1",
            "-i",
            videoPath,
            "-t",
            "31",
            "-c",
            "copy",
            loopPath,
          ],
          { timeout: 60_000 },
        );
        media.videoPath = loopPath;
        media.metadata.durationSeconds = 31;
        media.metadata.description = `${syntheticNotice} This pagination manifest explicitly authors every sample as retained, independent of similarity decisions.`;
        media.frameGallery = {
          version: 1,
          framesPerSecond: 2,
          sampledFrameCount: 62,
          retainedFrameCount: 62,
          directory,
          frames,
        };
        media.frames = frames.map((frame) => ({
          path: path.join(directory, `${frame.sampleId}.jpg`),
          timestampSeconds: frame.timestampSeconds,
        }));
        media.framePaths = media.frames.map((frame) => frame.path);
        media.sampling = {
          framesPerSecond: 2,
          sampledFrameCount: 62,
          retainedFrameCount: 62,
        };
      } else if (
        media.frameGallery!.sampledFrameCount !== 12 ||
        media.frameGallery!.retainedFrameCount !== 4 ||
        media.frameGallery!.frames.filter((frame) => frame.reason === "similar")
          .length !== 8
      ) {
        throw new Error(
          "Synthetic static scenes did not produce the expected actual selection decisions",
        );
      }
      const understanding = observations(media, long);
      const frameGalleryId = await galleries.create(
        { ownerUserId: user!.id, jobId: job.id },
        media.frameGallery!,
        understanding,
      );
      const analysis: AnalysisResult = {
        title,
        synopsis: media.metadata.description!,
        whyUseful:
          "Review gallery selection, badges, and playback using generated media.",
        takeaways: [
          long
            ? "Authored manifest: 62 retained samples; three hand-authored observations for coverage review."
            : "Actual sampler output: 12 samples, four retained, eight similarity drops.",
        ],
        topics: ["synthetic review"],
        entities: [],
        recommendations: [],
        claimsNeedingVerification: [],
        evidence: [],
        classification: {
          primaryDomain: "Home & Design",
          subcategory: "Home & Design",
          country: null,
          city: null,
          secondaryTopics: [],
          confidence: 1,
        },
        videoUnderstanding: understanding,
        frameGalleryId,
      };
      const archived = await new MediaArchive(config).store(job.id, media);
      const notePath = await new VaultWriter(config.vaultDir).write({
        job,
        media,
        analysis,
        transcript: syntheticNotice,
        sourceLanguage: "en",
        translatedTranscript: null,
        translationLanguage: null,
        archivedVideoPath: archived.videoPath,
        archivedAudioPath: null,
        archivedThumbnailPath: archived.thumbnailPath,
      });
      const assets = await Promise.all(
        [
          {
            kind: "video" as const,
            path: archived.videoPath,
            mimeType: "video/mp4",
            position: 0,
          },
          ...(archived.thumbnailPath
            ? [
                {
                  kind: "thumbnail" as const,
                  path: archived.thumbnailPath,
                  mimeType: "image/jpeg",
                  position: 1,
                },
              ]
            : []),
        ].map(async (asset) => ({
          ...asset,
          sizeBytes: (await stat(asset.path)).size,
        })),
      );
      const capture = store.createCapture({
        job,
        sourceType: "video",
        sourceId,
        platform: "facebook",
        title,
        creator: media.metadata.uploader,
        creatorUrl: null,
        description: media.metadata.description,
        transcript: syntheticNotice,
        sourceLanguage: "en",
        translatedTranscript: null,
        translationLanguage: null,
        comments: [],
        analysis,
        publishedAt: null,
        durationSeconds: media.metadata.durationSeconds,
        notePath,
        assets,
      });
      if (!capture) throw new Error("Synthetic gallery capture was not saved");
      store.complete(job.id, notePath);
      store.assignClassification(capture.id, analysis.classification);
      return capture;
    }
    async function result(capture: CaptureRecord) {
      const gallery = await galleries.read(
        { ownerUserId: user!.id, jobId: capture.jobId },
        capture.analysis.frameGalleryId!,
      );
      if (!gallery) throw new Error("Synthetic gallery fixture is unavailable");
      return {
        captureId: capture.id,
        jobId: capture.jobId,
        galleryId: gallery.id,
        sampledFrameCount: gallery.sampledFrameCount,
        retainedFrameCount: gallery.retainedFrameCount,
        similarFrameCount: gallery.frames.filter(
          (frame) => frame.reason === "similar",
        ).length,
        observedFrameCount: gallery.observedFrameCount,
        summarySampleIds: gallery.frames
          .filter((frame) => frame.summaryFrame)
          .map((frame) => frame.sampleId),
      };
    }
    return {
      userId: user.id,
      selection: await result(await seed(false)),
      pagination: await result(await seed(true)),
    };
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}
