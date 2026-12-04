import { mkdtemp, mkdir, readdir, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { execa } from "execa";
import { afterEach, describe, expect, it } from "vitest";
import { videoFrameArgs } from "../src/video-frames.js";

const roots: string[] = [];
const hasFfmpeg = spawnSync("ffmpeg", ["-version"]).status === 0;

afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
  );
});

async function extract(duration: number) {
  const root = await mkdtemp(path.join(os.tmpdir(), "video-frames-"));
  roots.push(root);
  const videoPath = path.join(root, "video.mp4");
  const framesDir = path.join(root, "frames");
  await mkdir(framesDir);
  await execa("ffmpeg", [
    "-hide_banner",
    "-loglevel",
    "error",
    "-f",
    "lavfi",
    "-i",
    `testsrc2=s=320x240:r=1:d=${duration}`,
    "-c:v",
    "libx264",
    "-pix_fmt",
    "yuv420p",
    videoPath,
  ]);
  await execa(
    "ffmpeg",
    videoFrameArgs(videoPath, path.join(framesDir, "%03d.jpg"), 12),
  );
  return (await readdir(framesDir)).filter((file) => file.endsWith(".jpg"));
}

describe.runIf(hasFfmpeg)("videoFrameArgs", () => {
  it("always extracts frame zero from a short video", async () => {
    await expect(extract(2)).resolves.toHaveLength(1);
  });

  it("keeps the initial frame and 15-second cadence", async () => {
    await expect(extract(31)).resolves.toHaveLength(3);
  });
});

// These exercise the production processor (including probing and batch extraction),
// rather than asserting only the shape of a command array.
import { MediaProcessor } from "../src/media-processor.js";
import { parsePpm } from "../src/video-frames.js";
import { readFile } from "node:fs/promises";
import type { DownloadResult } from "../src/types.js";
async function sample(
  duration: number,
  size = "96x64",
  rate = 10,
  extraFilter = "",
  inputFilter?: string,
) {
  const root = await mkdtemp(path.join(os.tmpdir(), "video-sampler-"));
  roots.push(root);
  const videoPath = path.join(root, "video.mp4");
  await execa("ffmpeg", [
    "-hide_banner",
    "-loglevel",
    "error",
    "-threads",
    "1",
    "-f",
    "lavfi",
    "-i",
    inputFilter ?? `testsrc2=s=${size}:r=${rate}:d=${duration}`,
    ...(extraFilter ? ["-vf", extraFilter, "-fps_mode", "vfr"] : []),
    "-c:v",
    "libx264",
    "-threads",
    "1",
    "-pix_fmt",
    "yuv420p",
    videoPath,
  ]);
  const download: DownloadResult = {
    workDir: root,
    videoPath,
    thumbnailPath: null,
    metadata: {
      id: "synthetic",
      platform: "facebook",
      title: null,
      description: null,
      uploader: null,
      uploaderUrl: null,
      webpageUrl: "https://www.facebook.com/reel/synthetic",
      uploadDate: null,
      durationSeconds: duration,
      comments: [],
    },
  };
  return new MediaProcessor().process(download);
}
describe.runIf(hasFfmpeg)("whole-video frame sampling", () => {
  it("saves real thumbnails for similarity-dropped samples and final anchors", async () => {
    const result = await sample(
      4,
      "96x64",
      10,
      "",
      "color=c=black:s=96x64:r=10:d=4",
    );
    const gallery = result.frameGallery!;
    expect(gallery.frames.map((frame) => frame.reason)).toEqual([
      "anchor",
      "similar",
      "similar",
      "similar",
      "similar",
      "similar",
      "similar",
      "anchor",
    ]);
    expect(gallery.frames.map((frame) => frame.timestampSeconds)).toEqual([
      0, 0.5, 1, 1.5, 2, 2.5, 3, 3.5,
    ]);
    expect(gallery.frames.every((frame) => frame.thumbnailAvailable)).toBe(
      true,
    );
    expect(gallery.retainedFrameCount).toBe(2);
    expect(await readdir(gallery.directory)).toHaveLength(8);
    expect(
      gallery.frames.every(
        (frame) =>
          frame.relatedSampleId === null ||
          gallery.frames.some(
            (candidate) => candidate.sampleId === frame.relatedSampleId,
          ),
      ),
    ).toBe(true);
  }, 30_000);
  it.each([0.2, 2.3, 10.3, 21.2])(
    "covers every half-second sample of a %s-second clip including batch boundaries",
    async (duration) => {
      const result = await sample(duration);
      expect(result.frames?.map((frame) => frame.timestampSeconds)).toEqual(
        Array.from({ length: Math.ceil(duration * 2) }, (_, i) => i / 2),
      );
      expect(result.framePaths).toEqual(
        result.frames?.map((frame) => frame.path),
      );
      const gallery = result.frameGallery!;
      expect(gallery.sampledFrameCount).toBe(Math.ceil(duration * 2));
      expect(gallery.retainedFrameCount).toBe(result.frames!.length);
      expect(
        gallery.frames
          .filter((frame) => frame.retained)
          .map((frame) => frame.timestampSeconds),
      ).toEqual(result.frames!.map((frame) => frame.timestampSeconds));
      expect(gallery.frames.every((frame) => frame.thumbnailAvailable)).toBe(
        true,
      );
      expect(await readdir(gallery.directory)).toHaveLength(
        gallery.sampledFrameCount,
      );
      expect(
        (await readdir(result.workDir)).some((file) =>
          file.startsWith(".frame-scratch"),
        ),
      ).toBe(false);
    },
    30_000,
  );
  it("retains a subsecond event between the legacy integer-second samples", async () => {
    const result = await sample(
      2,
      "96x64",
      10,
      "drawbox=x=32:y=16:w=32:h=32:color=white:t=fill:enable='between(t,0.4,0.6)'",
      "color=c=black:s=96x64:r=10:d=2",
    );
    expect(result.sampling).toEqual({
      framesPerSecond: 2,
      sampledFrameCount: 4,
      retainedFrameCount: 4,
    });
    expect(result.frames!.map((frame) => frame.timestampSeconds)).toEqual([
      0, 0.5, 1, 1.5,
    ]);
    for (const frame of result.frames!) {
      const output = path.join(
        result.workDir,
        `check-${frame.timestampSeconds}.ppm`,
      );
      await execa("ffmpeg", [
        "-hide_banner",
        "-loglevel",
        "error",
        "-i",
        frame.path,
        "-frames:v",
        "1",
        output,
      ]);
      const image = parsePpm(await readFile(output));
      const center = image.pixels[(32 * image.width + 48) * 3]!;
      if (frame.timestampSeconds === 0.5) expect(center).toBeGreaterThan(240);
      else expect(center).toBeLessThan(10);
    }
  }, 30_000);

  it("covers motion beyond the former 165-second cutoff", async () => {
    const result = await sample(172, "64x48", 1);
    expect(result.frames?.at(-1)?.timestampSeconds).toBe(171);
    expect(result.frames?.some((frame) => frame.timestampSeconds === 169)).toBe(
      true,
    );
  }, 60_000);
  it("samples variable frame timing without losing the late batch", async () => {
    const result = await sample(
      12.3,
      "96x64",
      10,
      "select='not(mod(n,3))+gt(t,10)'",
    );
    expect(result.frames?.[0]?.timestampSeconds).toBe(0);
    expect(result.frames?.at(-1)?.timestampSeconds).toBe(12);
  }, 30_000);
  it.each(["96x1600", "1600x96"])(
    "bounds both axes for %s video",
    async (size) => {
      const result = await sample(0.2, size);
      const ppm = path.join(result.workDir, "selected.ppm");
      await execa("ffmpeg", [
        "-hide_banner",
        "-loglevel",
        "error",
        "-i",
        result.framePaths[0]!,
        "-frames:v",
        "1",
        ppm,
      ]);
      const raster = parsePpm(await readFile(ppm));
      expect(Math.max(raster.width, raster.height)).toBe(1280);
      const gallery = result.frameGallery!;
      expect(gallery.frames[0]).toMatchObject({
        sampleId: "sample-000000",
        timestampSeconds: 0,
        retained: true,
        thumbnailAvailable: true,
      });
      const thumbnail = path.join(gallery.directory, "sample-000000.jpg");
      expect((await stat(thumbnail)).size).toBeLessThanOrEqual(64 * 1024);
      const probe = await execa("ffprobe", [
        "-v",
        "error",
        "-show_entries",
        "stream=width,height,codec_name",
        "-of",
        "json",
        thumbnail,
      ]);
      const image = JSON.parse(probe.stdout).streams[0];
      expect(image.codec_name).toBe("mjpeg");
      expect(Math.max(image.width, image.height)).toBe(384);
      const [width, height] = size.split("x").map(Number);
      expect(image.width / image.height).toBeCloseTo(width! / height!, 1);
      expect(await readdir(gallery.directory)).toEqual(["sample-000000.jpg"]);
    },
    30_000,
  );
});

describe.runIf(hasFfmpeg)("video and container timelines", () => {
  it("does not demand a nonexistent video sample from a longer audio tail", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "audio-tail-"));
    roots.push(root);
    const videoPath = path.join(root, "tail.mp4");
    await execa("ffmpeg", [
      "-hide_banner",
      "-loglevel",
      "error",
      "-f",
      "lavfi",
      "-i",
      "testsrc2=s=96x64:r=10:d=1.9",
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=440:duration=2.043447",
      "-c:v",
      "libx264",
      "-threads",
      "1",
      "-c:a",
      "aac",
      videoPath,
    ]);
    const result = await new MediaProcessor().process({
      workDir: root,
      videoPath,
      thumbnailPath: null,
      metadata: {
        id: "tail",
        platform: "facebook",
        title: null,
        description: null,
        uploader: null,
        uploaderUrl: null,
        webpageUrl: "https://www.facebook.com/reel/test",
        uploadDate: null,
        durationSeconds: 2.043447,
        comments: [],
      },
    });
    expect(result.frames?.map((frame) => frame.timestampSeconds)).toEqual([
      0, 0.5, 1, 1.5,
    ]);
    expect(result.sampling?.sampledFrameCount).toBe(4);
    expect(result.audioPath).not.toBeNull();
  }, 30_000);
  it("normalizes a nonzero native start time to relative sampling seconds", async () => {
    const result = await sample(2.3, "96x64", 10, "setpts=PTS+5/TB");
    expect(result.frames?.map((frame) => frame.timestampSeconds)).toEqual([
      0, 0.5, 1, 1.5, 2,
    ]);
  }, 30_000);
});

describe.runIf(hasFfmpeg)("sparse VFR batch timestamps", () => {
  it("does not shift a delayed first decoded frame onto the batch start", async () => {
    const result = await sample(
      21.2,
      "96x64",
      10,
      "select='lt(t,9)+gte(t,13)'",
    );
    expect(result.frames?.[0]?.timestampSeconds).toBe(0);
    expect(result.frames?.at(-1)?.timestampSeconds).toBe(21);
  }, 30_000);
});

describe.runIf(hasFfmpeg)("maximum supported video coverage", () => {
  it("processes the full 1800-second timeline with real bounded extraction batches", async () => {
    const result = await sample(1800, "32x24", 1);
    expect(result.frames?.[0]?.timestampSeconds).toBe(0);
    expect(result.frames?.at(-1)?.timestampSeconds).toBe(1799);
    expect(
      result.frames?.some((frame) => frame.timestampSeconds === 1700),
    ).toBe(true);
  }, 60_000);
});
