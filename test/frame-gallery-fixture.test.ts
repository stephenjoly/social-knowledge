import { mkdir, mkdtemp, readdir, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execa } from "execa";
import { afterEach, expect, it, vi } from "vitest";
import { seedFrameGalleryFixture } from "../scripts/frame-gallery-fixture.js";
import { seedVideoReviewFixture } from "../scripts/video-review-fixture.js";
import { FrameGalleryStore } from "../src/frame-gallery-store.js";
import { JobStore } from "../src/db.js";
import { videoUnderstandingSchema } from "../src/video-observer.js";
import { testConfig } from "./helpers.js";

let root: string;
let store: JobStore | undefined;
afterEach(async () => {
  vi.unstubAllGlobals();
  store?.close();
  store = undefined;
  if (root) await rm(root, { recursive: true, force: true });
});

it("seeds real similarity drops, authored summary badges, playable assets, and pagination idempotently", async () => {
  root = await mkdtemp(path.join(os.tmpdir(), "frame-gallery-fixture-test-"));
  const config = testConfig(root);
  await mkdir(path.dirname(config.databasePath), { recursive: true });
  store = new JobStore(config.databasePath);
  const blockedFetch = vi.fn(() => {
    throw new Error("Fixture must never request remote data");
  });
  vi.stubGlobal("fetch", blockedFetch);
  const legacy = await seedVideoReviewFixture(store, config);
  const result = await seedFrameGalleryFixture(store, config);
  expect(result.userId).toBe(legacy.user.id);
  expect(result.selection).toMatchObject({
    sampledFrameCount: 12,
    retainedFrameCount: 4,
    similarFrameCount: 8,
    observedFrameCount: 4,
    summarySampleIds: ["sample-000000", "sample-000004", "sample-000008"],
  });
  expect(result.pagination).toMatchObject({
    sampledFrameCount: 62,
    retainedFrameCount: 62,
    similarFrameCount: 0,
    observedFrameCount: 3,
    summarySampleIds: ["sample-000000", "sample-000030", "sample-000061"],
  });
  const galleries = new FrameGalleryStore(config.mediaDir);
  for (const fixture of [result.selection, result.pagination]) {
    const capture = store.getCapture(fixture.captureId)!;
    expect(capture.title).toBe(
      fixture === result.selection
        ? "Frame selection — synthetic demo"
        : "Frame selection — synthetic long demo",
    );
    expect(
      videoUnderstandingSchema.safeParse(capture.analysis.videoUnderstanding)
        .success,
    ).toBe(true);
    const scope = { ownerUserId: result.userId, jobId: fixture.jobId };
    const gallery = (await galleries.read(scope, fixture.galleryId))!;
    expect(gallery.frames.every((frame) => frame.thumbnailAvailable)).toBe(
      true,
    );
    expect(gallery.frames[1]?.timestampSeconds).toBe(0.5);
    for (const frame of gallery.frames) {
      expect(
        await galleries.thumbnail(scope, fixture.galleryId, frame.sampleId),
      ).toBeInstanceOf(Buffer);
      if (frame.summaryFrame) expect(frame.observed).toBe(true);
    }
    const video = capture.assets.find((asset) => asset.kind === "video")!;
    expect((await stat(video.path)).size).toBe(video.sizeBytes);
    const probe = await execa("ffprobe", [
      "-v",
      "error",
      "-show_entries",
      "format=duration:stream=codec_name",
      "-of",
      "json",
      video.path,
    ]);
    const metadata = JSON.parse(probe.stdout);
    expect(Number(metadata.format.duration)).toBe(capture.durationSeconds);
    expect(metadata.streams[0].codec_name).toBe("h264");
  }
  const captureCount = store.listCaptures({ userId: result.userId, limit: 50 })
    .captures.length;
  expect(await seedFrameGalleryFixture(store, config)).toEqual(result);
  expect(
    store.listCaptures({ userId: result.userId, limit: 50 }).captures,
  ).toHaveLength(captureCount);
  expect(
    store.getCapture(legacy.capture!.id)?.analysis.frameGalleryId,
  ).toBeUndefined();
  expect(await readdir(config.workDir)).toEqual([]);
  expect(blockedFetch).not.toHaveBeenCalled();
}, 60_000);

it("requires the existing synthetic account instead of creating another account", async () => {
  root = await mkdtemp(path.join(os.tmpdir(), "frame-gallery-fixture-test-"));
  const config = testConfig(root);
  await mkdir(path.dirname(config.databasePath), { recursive: true });
  store = new JobStore(config.databasePath);
  await expect(seedFrameGalleryFixture(store, config)).rejects.toThrow(
    "Seed the synthetic video review account",
  );
  expect(
    store.database.prepare("SELECT COUNT(*) AS count FROM users").get(),
  ).toEqual({ count: 0 });
});
