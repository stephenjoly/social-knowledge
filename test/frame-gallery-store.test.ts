import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createHash } from "node:crypto";
import { FrameGalleryStore } from "../src/frame-gallery-store.js";
import type { ProcessedFrameGallery } from "../src/frame-gallery.js";
import type { VideoUnderstanding } from "../src/video-observer.js";

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return { ...actual, rename: vi.fn(actual.rename) };
});

const actualFs =
  await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
const jpeg = Buffer.from(
  "/9j/4AAQSkZJRgABAgAAAQABAAD//gAPTGF2YzYxLjMuMTAwAP/bAEMACAQEBAQEBQUFBQUFBgYGBgYGBgYGBgYGBgcHBwgICAcHBwYGBwcICAgICQkJCAgICAkJCgoKDAwLCw4ODhERFP/EAEwAAQEAAAAAAAAAAAAAAAAAAAAHAQEBAAAAAAAAAAAAAAAAAAAFBxABAAAAAAAAAAAAAAAAAAAAABEBAAAAAAAAAAAAAAAAAAAAAP/AABEIABAAEAMBIgACEQADEQD/2gAMAwEAAhEDEQA/AI4Av4t//9k=",
  "base64",
);
const scope = { ownerUserId: "owner-1", jobId: "job-1" };
let root: string;
let source: ProcessedFrameGallery;
let store: FrameGalleryStore;
function understanding(
  mode: "complete_retained" | "sampled_overview" = "sampled_overview",
): VideoUnderstanding {
  return {
    version: 1,
    playbookVersion: "video-understanding/1",
    coverage: {
      mode,
      retainedFrameCount: 2,
      observedFrameCount: mode === "complete_retained" ? 2 : 1,
      sampledTimestamps: mode === "complete_retained" ? [0, 1] : [1],
      durationSeconds: 1.5,
      warnings: mode === "sampled_overview" ? ["Some frames unobserved"] : [],
    },
    items: [
      {
        id: "item-1",
        name: "Synthetic item",
        function: "test",
        actions: [],
        visibleText: [],
        supportingFrames: [{ frameId: "frame-1", timestampSeconds: 1 }],
        representativeFrame: { frameId: "frame-1", timestampSeconds: 1 },
        resourceIntent: "none",
        resourceEvidence: "",
        uncertainties: [],
      },
    ],
    transcriptRelevance: {
      kind: "uncertain",
      explanation: "Synthetic",
      basis: "cross_modal_inference",
    },
    audio: {
      kind: "unknown",
      description: "Synthetic",
      basis: "unavailable",
      sampledRanges: [],
    },
    representativeTimestampSeconds: 1,
    limitations: [],
  };
}
beforeEach(async () => {
  vi.mocked(fs.rename).mockReset().mockImplementation(actualFs.rename);
  root = await fs.mkdtemp(join(tmpdir(), "gallery-store-test-"));
  const directory = join(root, "source");
  await fs.mkdir(directory);
  source = {
    version: 1,
    directory,
    framesPerSecond: 2,
    sampledFrameCount: 3,
    retainedFrameCount: 2,
    frames: [
      {
        sampleId: "sample-000000",
        timestampSeconds: 0,
        retained: true,
        reason: "anchor",
        relatedSampleId: null,
        thumbnailAvailable: true,
      },
      {
        sampleId: "sample-000001",
        timestampSeconds: 0.5,
        retained: false,
        reason: "similar",
        relatedSampleId: "sample-000000",
        thumbnailAvailable: true,
      },
      {
        sampleId: "sample-000002",
        timestampSeconds: 1,
        retained: true,
        reason: "distinct",
        relatedSampleId: null,
        thumbnailAvailable: true,
      },
    ],
  };
  for (const frame of source.frames)
    await fs.writeFile(join(directory, `${frame.sampleId}.jpg`), jpeg);
  store = new FrameGalleryStore(join(root, "media"));
});
afterEach(async () => {
  vi.restoreAllMocks();
  await fs.rm(root, { recursive: true, force: true });
});
const galleryPath = (id: string) =>
  join(root, "media/frame-galleries", scope.ownerUserId, scope.jobId, id);

describe("immutable frame gallery persistence", () => {
  it("persists final decisions and observation subset with exact timestamps", async () => {
    const id = await store.create(scope, source, understanding());
    const gallery = await store.read(scope, id);
    expect(gallery).toMatchObject({
      sampledFrameCount: 3,
      retainedFrameCount: 2,
      observedFrameCount: 1,
      coverage: "sampled_overview",
    });
    expect(
      gallery?.frames.map((frame) => [
        frame.timestampSeconds,
        frame.retained,
        frame.observed,
        frame.summaryFrame,
      ]),
    ).toEqual([
      [0, true, false, false],
      [0.5, false, false, false],
      [1, true, true, true],
    ]);
    expect(await store.thumbnail(scope, id, "sample-000001")).toEqual(jpeg);
    expect(await fs.readdir(join(root, "media/frame-galleries"))).toEqual([
      scope.ownerUserId,
    ]);
  });
  it("records unknown coverage honestly and preserves explicitly absent thumbnails", async () => {
    source.frames[1]!.thumbnailAvailable = false;
    const id = await store.create(scope, source, undefined);
    expect(await store.read(scope, id)).toMatchObject({
      coverage: "unknown",
      observedFrameCount: null,
      frames: [
        { observed: null, summaryFrame: false },
        { observed: null, imageHash: null, imageBytes: null },
        { observed: null },
      ],
    });
    expect(await store.thumbnail(scope, id, "sample-000001")).toBeNull();
  });
  it("stages exclusively, keeps prepared artifacts, and publishes idempotently", async () => {
    const destination = join(root, "prepared");
    const ref = await store.stage(
      scope,
      source,
      understanding("complete_retained"),
      destination,
    );
    expect(await fs.stat(destination)).toMatchObject({
      mode: expect.any(Number),
    });
    expect((await fs.stat(destination)).mode & 0o777).toBe(0o700);
    await expect(
      store.stage(scope, source, undefined, destination),
    ).rejects.toThrow("Frame gallery unavailable");
    expect(await store.publish(scope, destination, ref)).toBe(ref.id);
    expect(await store.publish(scope, destination, ref)).toBe(ref.id);
    expect(await fs.readFile(join(destination, "manifest.json"))).toEqual(
      await fs.readFile(join(galleryPath(ref.id), "manifest.json")),
    );
    expect(
      (await fs.stat(join(destination, "manifest.json"))).mode & 0o777,
    ).toBe(0o600);
  });
  it("cleans its own partial stage directory after interrupted manifest rename", async () => {
    const destination = join(root, "interrupted");
    vi.mocked(fs.rename).mockRejectedValueOnce(new Error("interrupted"));
    await expect(
      store.stage(scope, source, undefined, destination),
    ).rejects.toThrow("Frame gallery unavailable");
    await expect(fs.lstat(destination)).rejects.toMatchObject({
      code: "ENOENT",
    });
  });
  it("validates prepared input before effects and supports retry after interrupted publication", async () => {
    const destination = join(root, "prepared");
    const ref = await store.stage(scope, source, undefined, destination);
    await expect(
      store.publish(scope, destination, {
        ...ref,
        manifestHash: "0".repeat(64),
      }),
    ).rejects.toThrow();
    await expect(fs.lstat(join(root, "media"))).rejects.toMatchObject({
      code: "ENOENT",
    });
    const rename = actualFs.rename;
    vi.mocked(fs.rename).mockImplementation(async (from, to) => {
      if (String(to).endsWith(ref.id)) throw new Error("interrupted publish");
      return rename(from, to);
    });
    await expect(store.publish(scope, destination, ref)).rejects.toThrow();
    expect(
      await fs.readdir(
        join(root, "media/frame-galleries", scope.ownerUserId, scope.jobId),
      ),
    ).toEqual([]);
    vi.mocked(fs.rename).mockReset().mockImplementation(actualFs.rename);
    expect(await store.publish(scope, destination, ref)).toBe(ref.id);
  });
  it("rejects corrupt existing versions without overwriting them", async () => {
    const destination = join(root, "prepared");
    const ref = await store.stage(scope, source, undefined, destination);
    await store.publish(scope, destination, ref);
    await fs.unlink(join(galleryPath(ref.id), "manifest.json"));
    await expect(store.publish(scope, destination, ref)).rejects.toThrow();
    await expect(
      fs.lstat(join(galleryPath(ref.id), "manifest.json")),
    ).rejects.toMatchObject({ code: "ENOENT" });
    expect(await fs.readdir(join(galleryPath(ref.id), ".."))).toEqual([ref.id]);
  });
  it("retains previous immutable versions for rollback", async () => {
    const first = await store.create(scope, source, undefined);
    const second = await store.create(scope, source, understanding());
    expect(first).not.toBe(second);
    expect(await store.read(scope, first)).not.toBeNull();
    expect(await store.read(scope, second)).not.toBeNull();
  });
  it("rejects altered staged files even if their JPEG shape remains valid", async () => {
    const destination = join(root, "prepared");
    const ref = await store.stage(scope, source, undefined, destination);
    const changed = Buffer.from(jpeg);
    changed[25] = changed[25]! ^ 1;
    await fs.writeFile(join(destination, "sample-000000.jpg"), changed);
    await expect(store.publish(scope, destination, ref)).rejects.toThrow();
    await expect(fs.lstat(join(root, "media"))).rejects.toMatchObject({
      code: "ENOENT",
    });
  });
  it("binds scope and rejects traversal and symlink paths at all boundaries", async () => {
    const id = await store.create(scope, source, undefined);
    expect(
      await store.read({ ...scope, ownerUserId: "owner-2" }, id),
    ).toBeNull();
    expect(await store.thumbnail(scope, id, "../sample-000000")).toBeNull();
    expect(await store.read(scope, "../x")).toBeNull();
    await expect(
      store.create({ ...scope, jobId: "../x" }, source, undefined),
    ).rejects.toThrow();
    await fs.unlink(join(galleryPath(id), "sample-000000.jpg"));
    await fs.symlink(
      join(source.directory, "sample-000000.jpg"),
      join(galleryPath(id), "sample-000000.jpg"),
    );
    expect(await store.read(scope, id)).toBeNull();
    expect(await store.thumbnail(scope, id, "sample-000000")).toBeNull();
    await fs.symlink(source.directory, join(root, "linked-source"));
    await expect(
      store.stage(
        scope,
        { ...source, directory: join(root, "linked-source") },
        undefined,
        join(root, "no-stage"),
      ),
    ).rejects.toThrow();
    await fs.symlink(join(root, "media"), join(root, "linked-media"));
    expect(
      await new FrameGalleryStore(join(root, "linked-media")).read(scope, id),
    ).toBeNull();
    await expect(
      new FrameGalleryStore(join(root, "linked-media")).create(
        scope,
        source,
        undefined,
      ),
    ).rejects.toThrow();
  });
  it("returns controlled missing/corrupt assets and no filesystem diagnostics", async () => {
    const id = await store.create(scope, source, undefined);
    await fs.unlink(join(galleryPath(id), "sample-000000.jpg"));
    expect(await store.read(scope, id)).toBeNull();
    expect(await store.thumbnail(scope, id, "sample-000000")).toBeNull();
    await fs.writeFile(join(galleryPath(id), "manifest.json"), "not json");
    expect(await store.read(scope, id)).toBeNull();
  });
  it.each([
    "counts",
    "reason",
    "relation",
    "chronology",
    "sample-id",
    "grid",
    "fps",
  ])("rejects invalid final decisions: %s", async (kind) => {
    if (kind === "counts") source.retainedFrameCount++;
    if (kind === "reason") source.frames[1]!.retained = true;
    if (kind === "relation")
      source.frames[1]!.relatedSampleId = "sample-999999";
    if (kind === "chronology") source.frames[1]!.timestampSeconds = 0;
    if (kind === "sample-id") source.frames[0]!.sampleId = "../../secret";
    if (kind === "grid") source.frames[1]!.timestampSeconds = 0.6;
    if (kind === "fps") source.framesPerSecond = 3;
    await expect(
      store.stage(scope, source, undefined, join(root, "invalid")),
    ).rejects.toThrow("Frame gallery unavailable");
    await expect(fs.lstat(join(root, "invalid"))).rejects.toMatchObject({
      code: "ENOENT",
    });
  });
  it("preserves final sharper-replacement decisions including replacement chains", async () => {
    source.frames[0] = {
      ...source.frames[0]!,
      retained: false,
      reason: "replaced_by_sharper",
      relatedSampleId: "sample-000001",
    };
    source.frames[1] = {
      ...source.frames[1]!,
      retained: false,
      reason: "replaced_by_sharper",
      relatedSampleId: "sample-000002",
    };
    source.frames[2] = {
      ...source.frames[2]!,
      reason: "sharper",
      relatedSampleId: "sample-000001",
    };
    source.retainedFrameCount = 1;
    const id = await store.create(scope, source, undefined);
    const gallery = await store.read(scope, id);
    expect(gallery?.retainedFrameCount).toBe(1);
    expect(
      gallery?.frames.map((frame) => [
        frame.retained,
        frame.reason,
        frame.relatedSampleId,
      ]),
    ).toEqual([
      [false, "replaced_by_sharper", "sample-000001"],
      [false, "replaced_by_sharper", "sample-000002"],
      [true, "sharper", "sample-000001"],
    ]);
  });
  it("rejects observation evidence for dropped frames and mismatched retained coverage", async () => {
    const evidence = understanding();
    evidence.coverage.sampledTimestamps = [0.5];
    evidence.representativeTimestampSeconds = 0.5;
    evidence.items = [];
    await expect(store.create(scope, source, evidence)).rejects.toThrow();
    const mismatch = understanding();
    mismatch.coverage.retainedFrameCount = 3;
    await expect(store.create(scope, source, mismatch)).rejects.toThrow();
  });
  it.each(["oversize", "mime", "dimensions"])(
    "rejects invalid JPEG %s",
    async (kind) => {
      const image =
        kind === "oversize"
          ? Buffer.alloc(65537)
          : kind === "mime"
            ? Buffer.from("<html>not a JPEG</html>")
            : Buffer.from(jpeg);
      if (kind === "dimensions") {
        const sof = image.indexOf(Buffer.from([0xff, 0xc0]));
        image.writeUInt16BE(385, sof + 7);
      }
      await fs.writeFile(join(source.directory, "sample-000000.jpg"), image);
      await expect(store.create(scope, source, undefined)).rejects.toThrow();
    },
  );
  it("rejects a manifest declaring a thumbnail budget beyond 32 MiB", async () => {
    const destination = join(root, "prepared");
    const ref = await store.stage(scope, source, undefined, destination);
    const path = join(destination, "manifest.json");
    const manifest = JSON.parse(await fs.readFile(path, "utf8"));
    manifest.frames = Array.from({ length: 513 }, (_, index) => ({
      ...manifest.frames[0],
      sampleId: `sample-${String(index).padStart(6, "0")}`,
      timestampSeconds: index,
      imageBytes: 65536,
    }));
    manifest.framesPerSecond = 1;
    manifest.sampledFrameCount = manifest.retainedFrameCount = 513;
    const bytes = Buffer.from(JSON.stringify(manifest));
    await fs.writeFile(path, bytes);
    await expect(
      store.publish(scope, destination, {
        id: ref.id,
        manifestHash: createHash("sha256").update(bytes).digest("hex"),
      }),
    ).rejects.toThrow();
  });

  it("persists v2 curated galleries with Stage-2/3 skip reasons and supporting notes alongside v1 galleries", async () => {
    // 5 sampled frames (0, 0.5, 1, 1.5, 2): 0.5 skipped by Stage 1; 0, 1, 1.5, 2 survive Stage 1.
    // Stage 2a drops 0 (unneeded) and 1.5 (redundant -> 2); Stage 3 drops 1 (redundant -> 2), keeps ONLY 2.
    source = {
      version: 1,
      directory: source.directory,
      framesPerSecond: 2,
      sampledFrameCount: 5,
      retainedFrameCount: 4,
      frames: [
        { sampleId: "sample-000000", timestampSeconds: 0, retained: true, reason: "anchor", relatedSampleId: null, thumbnailAvailable: true },
        { sampleId: "sample-000001", timestampSeconds: 0.5, retained: false, reason: "similar", relatedSampleId: "sample-000000", thumbnailAvailable: true },
        { sampleId: "sample-000002", timestampSeconds: 1, retained: true, reason: "distinct", relatedSampleId: null, thumbnailAvailable: true },
        { sampleId: "sample-000003", timestampSeconds: 1.5, retained: true, reason: "distinct", relatedSampleId: null, thumbnailAvailable: true },
        { sampleId: "sample-000004", timestampSeconds: 2, retained: true, reason: "anchor", relatedSampleId: null, thumbnailAvailable: true },
      ],
    };
    for (const frame of source.frames)
      await fs.writeFile(join(source.directory, `${frame.sampleId}.jpg`), jpeg);

    const curatedUnderstanding: VideoUnderstanding = {
      version: 1,
      playbookVersion: "video-understanding/3",
      sampling: { framesPerSecond: 2, sampledFrameCount: 5, retainedFrameCount: 4 },
      coverage: {
        mode: "curated",
        retainedFrameCount: 4,
        scannedFrameCount: 4,
        observedFrameCount: 2,
        sampledTimestamps: [1, 2],
        durationSeconds: 2.5,
        warnings: [],
      },
      items: [
        {
          id: "item-1",
          name: "Gotham",
          function: "Geometric sans-serif font sample",
          actions: [],
          visibleText: ["Gotham"],
          supportingFrames: [{ frameId: "frame-3", timestampSeconds: 2 }],
          representativeFrame: { frameId: "frame-3", timestampSeconds: 2 },
          resourceIntent: "none",
          resourceEvidence: "",
          uncertainties: [],
        },
      ],
      transcriptRelevance: { kind: "unrelated", explanation: "Music only", basis: "cross_modal_inference" },
      audio: { kind: "music_only", description: "Music", basis: "audio_model", sampledRanges: [] },
      representativeTimestampSeconds: 2,
      limitations: [],
      frameCuration: {
        reelType: "visual_list",
        selectedFrames: [{ timestampSeconds: 2, supports: "Gotham font sample" }],
        droppedFrames: [
          { timestampSeconds: 0, stage: "triage", reason: "unneeded", coveredByTimestampSeconds: null },
          { timestampSeconds: 1, stage: "curation", reason: "redundant", coveredByTimestampSeconds: 2 },
          { timestampSeconds: 1.5, stage: "triage", reason: "redundant", coveredByTimestampSeconds: 2 },
        ],
      },
    };

    const id = await store.create(scope, source, curatedUnderstanding);
    const gallery = await store.read(scope, id);
    expect(gallery).toMatchObject({
      version: 2,
      sampledFrameCount: 5,
      candidateFrameCount: 4,
      scannedFrameCount: 4,
      observedFrameCount: 2,
      retainedFrameCount: 1,
      coverage: "curated",
    });
    expect(
      gallery?.version === 2 &&
        gallery.frames.map((frame) => [
          frame.timestampSeconds,
          frame.retained,
          frame.reason,
          frame.relatedSampleId,
          frame.observed,
          frame.summaryFrame,
          frame.supportingNote,
        ]),
    ).toEqual([
      [0, false, "unneeded", null, false, false, null],
      [0.5, false, "similar", "sample-000000", false, false, null],
      [1, false, "redundant", "sample-000004", true, false, null],
      [1.5, false, "redundant", "sample-000004", false, false, null],
      [2, true, "anchor", null, true, true, "Gotham font sample"],
    ]);
  });
});
