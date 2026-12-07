import { randomUUID } from "node:crypto";
import { access, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { MediaArchive } from "../src/archive.js";
import type { ProcessedMedia } from "../src/types.js";
import { testConfig } from "./helpers.js";

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
  );
});

function videoOnlyMedia(root: string, fileName: string): ProcessedMedia {
  return {
    workDir: root,
    videoPath: path.join(root, fileName),
    audioPath: null,
    thumbnailPath: null,
    framePaths: [path.join(root, "frames", "001.jpg")],
    metadata: {
      id: "video-only",
      platform: "facebook",
      title: null,
      description: null,
      uploader: null,
      uploaderUrl: null,
      webpageUrl: "https://www.facebook.com/reel/video-only",
      uploadDate: null,
      durationSeconds: 15,
      comments: [],
    },
  };
}

describe("MediaArchive", () => {
  it("archives confirmed video-only media without creating an audio artifact", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "media-archive-no-audio-"));
    roots.push(root);
    const media = videoOnlyMedia(root, "source.mp4");
    await writeFile(media.videoPath, "video-bytes");

    const archived = await new MediaArchive(testConfig(root)).store(
      "job-video-only",
      media,
    );

    expect(archived.audioPath).toBeNull();
    await expect(readFile(archived.videoPath, "utf8")).resolves.toBe(
      "video-bytes",
    );
    await expect(
      access(path.join(path.dirname(archived.videoPath), "audio.mp3")),
    ).rejects.toMatchObject({ code: "ENOENT" });
  });

  it.each([
    { fileName: "source.avi", cause: expect.any(Error), exists: true },
    { fileName: "missing.mp4", cause: expect.objectContaining({ code: "ENOENT" }), exists: false },
  ])("preserves the cause of an unsuccessful video save ($fileName)", async ({ fileName, cause, exists }) => {
    const root = await mkdtemp(path.join(os.tmpdir(), "media-save-failure-"));
    roots.push(root);
    const media = videoOnlyMedia(root, fileName);
    if (exists) await writeFile(media.videoPath, "video-bytes");
    const archive = new MediaArchive(testConfig(root));

    await expect(
      archive.saveVideo({ id: randomUUID(), createdAt: new Date().toISOString() }, media),
    ).rejects.toMatchObject({ message: "Could not save validated video", cause });
  });
});
