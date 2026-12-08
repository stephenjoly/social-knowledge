import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rename,
  rm,
  stat,
} from "node:fs/promises";
import path from "node:path";
import { execa } from "execa";
import { z } from "zod";
import type { DownloadResult, ProcessedMedia } from "./types.js";
import {
  areNearDuplicate,
  frameQuality,
  FRAME_BATCH_SECONDS,
  MAX_RASTER_BYTES,
  parsePpm,
  sampleBatchArgs,
  type RgbRaster,
  type VideoFrame,
} from "./video-frames.js";
import {
  FRAME_GALLERY_MAX_IMAGE_BYTES,
  FRAME_GALLERY_MAX_TOTAL_BYTES,
  FRAME_GALLERY_MAX_SAMPLES,
  type FrameSample,
} from "./frame-gallery.js";

type CommandRunner = (
  command: string,
  args: string[],
) => Promise<{ stdout: string }>;
const defaultRunner: CommandRunner = async (command, args) => {
  const result = await execa(command, args, { timeout: 10 * 60_000 });
  return { stdout: String(result.stdout) };
};
const streamTopologySchema = z
  .object({
    streams: z.array(
      z
        .object({
          codec_type: z.enum([
            "video",
            "audio",
            "subtitle",
            "data",
            "attachment",
          ]),
        })
        .passthrough(),
    ),
  })
  .passthrough();

export function inspectStreamTopology(output: string) {
  const { streams } = streamTopologySchema.parse(JSON.parse(output));
  const streamTypes = streams.map((stream) => stream.codec_type);
  if (!streamTypes.includes("video"))
    throw new Error("ffprobe found no video stream");
  return { hasAudio: streamTypes.includes("audio") };
}
export function selectThumbnailPath(
  downloadedThumbnailPath: string | null,
  framePaths: string[],
) {
  return downloadedThumbnailPath ?? framePaths[0] ?? null;
}

export class MediaProcessor {
  constructor(
    private readonly runCommand: CommandRunner = defaultRunner,
    private readonly options: { maxDurationSeconds?: number } = {},
  ) {
    const limit = options.maxDurationSeconds ?? 1800;
    if (!Number.isFinite(limit) || limit <= 0 || limit > 1800)
      throw new Error(
        "Video duration limit must be positive and at most 1800 seconds",
      );
  }

  async process(download: DownloadResult): Promise<ProcessedMedia> {
    // Total deadline covers probing, audio and all batches. Default runner kills timed-out children.
    const deadline = Date.now() + 10 * 60_000;
    const run: CommandRunner = async (command, args) => {
      const remaining = deadline - Date.now();
      if (remaining <= 0)
        throw new Error("Video processing exceeded total timeout");
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        if (this.runCommand === defaultRunner) {
          const result = await execa(command, args, { timeout: remaining });
          return { stdout: String(result.stdout) };
        }
        // Injected runners own their subprocess cancellation; callers still get an explicit deadline.
        return await Promise.race([
          this.runCommand(command, args),
          new Promise<never>((_, reject) => {
            timer = setTimeout(
              () =>
                reject(new Error("Video processing exceeded total timeout")),
              remaining,
            );
          }),
        ]);
      } catch (error) {
        if (Date.now() >= deadline)
          throw new Error("Video processing exceeded total timeout");
        throw error;
      } finally {
        if (timer) clearTimeout(timer);
      }
    };
    const probe = await run("ffprobe", [
      "-v",
      "error",
      "-show_entries",
      "stream=codec_type,width,height,duration:format=duration",
      "-of",
      "json",
      download.videoPath,
    ]);
    const topology = inspectStreamTopology(probe.stdout);
    const parsed = z
      .object({
        format: z.object({ duration: z.coerce.number().finite().positive() }),
        streams: z.array(
          z.object({
            codec_type: z.string(),
            width: z.number().optional(),
            height: z.number().optional(),
            duration: z.unknown().optional(),
          }),
        ),
      })
      .safeParse(JSON.parse(probe.stdout));
    if (!parsed.success)
      throw new Error("Video actual duration or dimensions unavailable");
    const containerDuration = parsed.data.format.duration;
    if (containerDuration > (this.options.maxDurationSeconds ?? 1800))
      throw new Error("Video actual duration exceeds processing limit");
    const video = parsed.data.streams.find(
      (stream) => stream.codec_type === "video",
    )!;
    // Container duration can include an audio tail after the final video frame.
    const videoDuration = z.coerce
      .number()
      .finite()
      .positive()
      .safeParse(video.duration);
    const duration = videoDuration.success
      ? videoDuration.data
      : containerDuration;
    if (duration > (this.options.maxDurationSeconds ?? 1800))
      throw new Error("Video actual duration exceeds processing limit");
    if (
      !Number.isInteger(video.width) ||
      !Number.isInteger(video.height) ||
      video.width! <= 0 ||
      video.height! <= 0 ||
      video.width! > 16384 ||
      video.height! > 16384 ||
      video.width! * video.height! > 67_108_864
    )
      throw new Error("Video source dimensions exceed processing limit");
    const audioPath = topology.hasAudio
      ? path.join(download.workDir, "audio.mp3")
      : null;
    const audioDuration = z.coerce.number().finite().positive().safeParse(
      parsed.data.streams.find(stream => stream.codec_type === "audio")?.duration,
    );
    const framesDir = path.join(download.workDir, "frames");
    await mkdir(framesDir, { recursive: true });
    if (audioPath)
      await run("ffmpeg", [
        "-hide_banner",
        "-loglevel",
        "error",
        "-y",
        "-threads",
        "1",
        "-i",
        download.videoPath,
        "-map",
        "0:a:0",
        "-vn",
        "-ac",
        "1",
        "-ar",
        "16000",
        "-b:a",
        "64k",
        audioPath,
      ]);

    const frames: VideoFrame[] = [];
    const selectedPaths = new Set<string>();
    let reference: RgbRaster | undefined;
    let representativeQuality = 0;
    let totalBytes = 0;
    const framesPerSecond = duration <= 120 ? 2 : 1;
    const count = Math.ceil(duration * framesPerSecond);
    if (count > FRAME_GALLERY_MAX_SAMPLES)
      throw new Error("Video gallery sample count exceeds limit");
    const samples: FrameSample[] = [];
    let galleryBytes = 0;
    const galleryDir = await mkdtemp(
      path.join(download.workDir, "frame-gallery-"),
    );
    const samplesPerBatch = FRAME_BATCH_SECONDS * framesPerSecond;
    // Unique scratch prevents an interrupted extraction's files being adopted on retry.
    const scratch = await mkdtemp(
      path.join(download.workDir, ".frame-scratch-"),
    );
    const boundedRead = async (file: string, max: number) => {
      const info = await stat(file);
      if (!info.isFile() || info.size <= 0 || info.size > max)
        throw new Error("Video frame exceeds byte limit or is empty");
      return readFile(file);
    };
    try {
      for (let start = 0; start < count; start += samplesPerBatch) {
        const batch = path.join(scratch, String(start));
        await mkdir(batch);
        const batchCount = Math.min(samplesPerBatch, count - start);
        await run(
          "ffmpeg",
          sampleBatchArgs({
            videoPath: download.videoPath,
            outputDir: batch,
            startSeconds: start / framesPerSecond,
            durationSeconds: Math.min(
              FRAME_BATCH_SECONDS,
              duration - start / framesPerSecond,
            ),
            framesPerSecond,
            sampleCount: batchCount,
          }),
        );
        const files = await readdir(batch);
        const rasters = files.filter((file) => file.endsWith(".ppm")).sort();
        const jpegs = files.filter((file) => /^\d{6}\.jpg$/.test(file)).sort();
        if (!rasters.length)
          throw new Error("ffmpeg extracted no video frames");
        if (rasters.length !== batchCount || jpegs.length !== batchCount)
          throw new Error(
            "Video sampling incomplete; refusing partial coverage",
          );
        for (let index = 0; index < batchCount; index++) {
          if (Date.now() >= deadline)
            throw new Error("Video processing exceeded total timeout");
          const name = String(index + 1).padStart(6, "0");
          if (
            rasters[index] !== `${name}.ppm` ||
            jpegs[index] !== `${name}.jpg`
          )
            throw new Error("Invalid video sample sequence");
          const rasterPath = path.join(batch, `${name}.ppm`);
          const jpg = path.join(batch, `${name}.jpg`);
          const raster = parsePpm(
            await boundedRead(rasterPath, MAX_RASTER_BYTES),
          );
          const size = (await boundedRead(jpg, 5 * 1024 * 1024)).length;
          // Global integer sample indices keep timestamps exact across batches.
          const sampleIndex = start + index;
          const timestampSeconds = sampleIndex / framesPerSecond;
          const sampleId = `sample-${String(sampleIndex).padStart(6, "0")}`;
          const thumbnail = path.join(batch, `thumbnail-${name}.jpg`);
          let thumbnailAvailable = false;
          // Optional images may be absent or over budget; metadata stays complete.
          try {
            const info = await stat(thumbnail);
            if (
              info.isFile() &&
              info.size > 0 &&
              info.size <= FRAME_GALLERY_MAX_IMAGE_BYTES &&
              galleryBytes + info.size <= FRAME_GALLERY_MAX_TOTAL_BYTES
            ) {
              await rename(thumbnail, path.join(galleryDir, `${sampleId}.jpg`));
              galleryBytes += info.size;
              thumbnailAvailable = true;
            }
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
          }
          await rm(thumbnail, { force: true });
          const anchor =
            sampleIndex % samplesPerBatch === 0 || sampleIndex === count - 1;
          const duplicate = reference && areNearDuplicate(reference, raster);
          const quality = frameQuality(raster);
          const last = frames.at(-1);
          const replace =
            duplicate &&
            !anchor &&
            last &&
            last.timestampSeconds % 10 !== 0 &&
            quality > representativeQuality;
          const previousSample = last
            ? samples[Math.round(last.timestampSeconds * framesPerSecond)]
            : undefined;
          samples.push({
            sampleId,
            timestampSeconds,
            retained: Boolean(!duplicate || anchor || replace),
            reason: anchor
              ? "anchor"
              : replace
                ? "sharper"
                : duplicate
                  ? "similar"
                  : "distinct",
            relatedSampleId: duplicate
              ? (previousSample?.sampleId ?? null)
              : null,
            thumbnailAvailable,
          });
          if (!duplicate || anchor || replace) {
            if (replace) {
              previousSample!.retained = false;
              previousSample!.reason = "replaced_by_sharper";
              previousSample!.relatedSampleId = sampleId;
              totalBytes -= (await stat(last.path)).size;
              await rm(last.path);
              selectedPaths.delete(last.path);
              frames.pop();
            }
            if (totalBytes + size > 512 * 1024 * 1024)
              throw new Error("Retained video frames exceed total byte limit");
            const target = path.join(
              framesDir,
              `${String(sampleIndex).padStart(6, "0")}.jpg`,
            );
            await rename(jpg, target);
            selectedPaths.add(target);
            totalBytes += size;
            frames.push({ path: target, timestampSeconds });
            representativeQuality = quality;
            // Keep the run's original reference: repeated small drift must accumulate.
            if (!duplicate || anchor) reference = raster;
          } else await rm(jpg);
          await rm(rasterPath);
        }
        await rm(batch, { recursive: true, force: true });
      }
    } catch (error) {
      await rm(galleryDir, { recursive: true, force: true });
      await Promise.all(
        [...selectedPaths].map((file) => rm(file, { force: true })),
      );
      throw error;
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
    const framePaths = frames.map((frame) => frame.path);
    return {
      ...download,
      audioPath,
      videoShortEdgePixels: Math.min(video.width!, video.height!),
      ...(audioPath
        ? { audioDurationSeconds: Math.min(audioDuration.data ?? containerDuration, containerDuration) }
        : {}),
      framePaths,
      frames,
      sampling: {
        framesPerSecond,
        sampledFrameCount: count,
        retainedFrameCount: frames.length,
      },
      frameGallery: {
        version: 1,
        framesPerSecond,
        sampledFrameCount: count,
        retainedFrameCount: frames.length,
        directory: galleryDir,
        frames: samples,
      },
      thumbnailPath: selectThumbnailPath(download.thumbnailPath, framePaths),
    };
  }
}
