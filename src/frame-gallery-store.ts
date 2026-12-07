import { constants } from "node:fs";
import { lstat, mkdir, mkdtemp, open, rename, rm } from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";
import { dirname, join, parse, resolve, sep } from "node:path";
import { z } from "zod";
import {
  FRAME_GALLERY_MAX_EDGE,
  FRAME_GALLERY_MAX_IMAGE_BYTES,
  FRAME_GALLERY_MAX_SAMPLES,
  FRAME_GALLERY_MAX_TOTAL_BYTES,
  type ProcessedFrameGallery,
} from "./frame-gallery.js";
import {
  videoUnderstandingSchema,
  type VideoUnderstanding,
} from "./video-observer.js";

const segment = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/);
const uuid = z.string().uuid();
const sampleId = z.string().regex(/^sample-\d{6}$/);
const hash = z.string().regex(/^[a-f0-9]{64}$/);
const scopeSchema = z.object({ ownerUserId: segment, jobId: segment }).strict();
export type FrameGalleryScope = z.infer<typeof scopeSchema>;

const baseFrameFields = {
  sampleId,
  timestampSeconds: z.number().finite().nonnegative(),
  retained: z.boolean(),
  relatedSampleId: sampleId.nullable(),
  thumbnailAvailable: z.boolean(),
  observed: z.boolean().nullable(),
  summaryFrame: z.boolean(),
  imageHash: hash.nullable(),
  imageBytes: z
    .number()
    .int()
    .positive()
    .max(FRAME_GALLERY_MAX_IMAGE_BYTES)
    .nullable(),
};

const frameSchemaV1 = z
  .object({
    ...baseFrameFields,
    reason: z.enum([
      "distinct",
      "anchor",
      "sharper",
      "similar",
      "replaced_by_sharper",
    ]),
  })
  .strict();

const frameSchemaV2 = z
  .object({
    ...baseFrameFields,
    reason: z.enum([
      "distinct",
      "anchor",
      "sharper",
      "similar",
      "replaced_by_sharper",
      "redundant",
      "unneeded",
    ]),
    supportingNote: z.string().min(1).max(180).nullable(),
  })
  .strict();

const manifestSchemaV1 = z
  .object({
    version: z.literal(1),
    id: uuid,
    ownerUserId: segment,
    jobId: segment,
    framesPerSecond: z.union([z.literal(1), z.literal(2)]),
    sampledFrameCount: z.number().int().min(1).max(FRAME_GALLERY_MAX_SAMPLES),
    retainedFrameCount: z.number().int().min(1).max(FRAME_GALLERY_MAX_SAMPLES),
    observedFrameCount: z
      .number()
      .int()
      .min(1)
      .max(FRAME_GALLERY_MAX_SAMPLES)
      .nullable(),
    coverage: z.enum(["complete_retained", "sampled_overview", "unknown"]),
    frames: z.array(frameSchemaV1).min(1).max(FRAME_GALLERY_MAX_SAMPLES),
  })
  .strict();

const manifestSchemaV2 = z
  .object({
    version: z.literal(2),
    id: uuid,
    ownerUserId: segment,
    jobId: segment,
    framesPerSecond: z.union([z.literal(1), z.literal(2)]),
    sampledFrameCount: z.number().int().min(1).max(FRAME_GALLERY_MAX_SAMPLES),
    candidateFrameCount: z.number().int().min(1).max(FRAME_GALLERY_MAX_SAMPLES),
    scannedFrameCount: z.number().int().min(1).max(FRAME_GALLERY_MAX_SAMPLES),
    retainedFrameCount: z.number().int().min(1).max(FRAME_GALLERY_MAX_SAMPLES),
    observedFrameCount: z.number().int().min(1).max(FRAME_GALLERY_MAX_SAMPLES),
    coverage: z.enum(["curated", "curated_overview"]),
    frames: z.array(frameSchemaV2).min(1).max(FRAME_GALLERY_MAX_SAMPLES),
  })
  .strict();

const manifestSchema = z.discriminatedUnion("version", [
  manifestSchemaV1,
  manifestSchemaV2,
]);
export type StoredFrameGallery = z.infer<typeof manifestSchema>;
export interface PreparedFrameGallery {
  id: string;
  manifestHash: string;
}
const MAX_MANIFEST_BYTES = 1024 * 1024;
export class FrameGalleryError extends Error {
  constructor() {
    super("Frame gallery unavailable");
    this.name = "FrameGalleryError";
  }
}
const digest = (bytes: Buffer) =>
  createHash("sha256").update(bytes).digest("hex");
function assert(value: unknown): asserts value {
  if (!value) throw new FrameGalleryError();
}

/** Check every ancestor, including roots supplied by processing/reanalysis. */
async function directory(path: string, create = false): Promise<void> {
  const absolute = resolve(path);
  let current = parse(absolute).root;
  for (const part of absolute
    .slice(current.length)
    .split(sep)
    .filter(Boolean)) {
    current = join(current, part);
    if (create) {
      try {
        await mkdir(current, { mode: 0o700 });
        await syncDirectory(dirname(current));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      }
    }
    const stat = await lstat(current);
    assert(stat.isDirectory() && !stat.isSymbolicLink());
  }
}
async function boundedFile(path: string, max: number): Promise<Buffer> {
  await directory(dirname(path));
  const handle = await open(
    path,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const stat = await handle.stat();
    assert(stat.isFile() && stat.size > 0 && stat.size <= max);
    const bytes = Buffer.alloc(stat.size + 1);
    let length = 0;
    while (length <= max) {
      const result = await handle.read(
        bytes,
        length,
        bytes.length - length,
        length,
      );
      if (!result.bytesRead) break;
      length += result.bytesRead;
    }
    assert(length === stat.size && length <= max);
    return bytes.subarray(0, length);
  } finally {
    await handle.close();
  }
}
/** JPEG SOF dimensions prevent serving disguised files or uncapped originals. */
function validateJpeg(bytes: Buffer): void {
  assert(bytes.length <= FRAME_GALLERY_MAX_IMAGE_BYTES && bytes.length >= 12);
  assert(
    bytes.readUInt16BE(0) === 0xffd8 &&
      bytes.readUInt16BE(bytes.length - 2) === 0xffd9,
  );
  let offset = 2;
  let dimensions = false;
  while (offset + 3 < bytes.length) {
    assert(bytes[offset++] === 0xff);
    while (bytes[offset] === 0xff) offset++;
    const marker = bytes[offset++]!;
    if (marker === 0xda) {
      assert(dimensions);
      return;
    }
    assert(marker !== 0xd9 && marker !== 0x00);
    const length = bytes.readUInt16BE(offset);
    assert(length >= 2 && offset + length <= bytes.length);
    if ([0xc0, 0xc1, 0xc2].includes(marker)) {
      assert(length >= 8);
      const height = bytes.readUInt16BE(offset + 3),
        width = bytes.readUInt16BE(offset + 5);
      assert(
        height > 0 &&
          width > 0 &&
          Math.max(height, width) <= FRAME_GALLERY_MAX_EDGE,
      );
      dimensions = true;
    }
    offset += length;
  }
  throw new FrameGalleryError();
}

function validateManifest(
  value: unknown,
  scope: FrameGalleryScope,
  id: string,
): StoredFrameGallery {
  const manifest = manifestSchema.parse(value);
  assert(
    manifest.id === id &&
      manifest.ownerUserId === scope.ownerUserId &&
      manifest.jobId === scope.jobId,
  );
  assert(manifest.sampledFrameCount === manifest.frames.length);
  assert(
    manifest.retainedFrameCount ===
      manifest.frames.filter((frame) => frame.retained).length,
  );
  const byId = new Map(manifest.frames.map((frame) => [frame.sampleId, frame]));
  for (const [index, frame] of manifest.frames.entries()) {
    assert(frame.sampleId === `sample-${String(index).padStart(6, "0")}`);
    assert(frame.timestampSeconds === index / manifest.framesPerSecond);
    assert(
      index === 0 ||
        frame.timestampSeconds > manifest.frames[index - 1]!.timestampSeconds,
    );
    assert(
      frame.relatedSampleId === null ||
        (byId.has(frame.relatedSampleId) &&
          frame.relatedSampleId !== frame.sampleId),
    );
    assert(
      frame.retained ===
        ["distinct", "anchor", "sharper"].includes(frame.reason),
    );
    assert(
      !["similar", "replaced_by_sharper", "sharper", "redundant"].includes(
        frame.reason,
      ) || frame.relatedSampleId !== null,
    );
    if (frame.reason === "unneeded") {
      assert(frame.relatedSampleId === null);
    }
    if (frame.reason === "replaced_by_sharper") {
      const replacement = byId.get(frame.relatedSampleId!)!;
      assert(replacement.timestampSeconds > frame.timestampSeconds);
    }
    if (frame.reason === "redundant") {
      const target = byId.get(frame.relatedSampleId!)!;
      assert(target.retained);
    }
    assert(frame.thumbnailAvailable === (frame.imageHash !== null));
    assert(frame.thumbnailAvailable === (frame.imageBytes !== null));
    if (manifest.version === 1) {
      assert(frame.observed !== true || frame.retained);
      assert(!frame.summaryFrame || frame.observed === true);
      assert(
        manifest.coverage === "unknown"
          ? frame.observed === null
          : frame.observed !== null,
      );
    } else {
      assert(frame.observed !== null);
      assert(!frame.retained || frame.observed === true);
      assert(!frame.summaryFrame || (frame.retained && frame.observed === true));
      if ("supportingNote" in frame && frame.supportingNote !== null) {
        assert(frame.retained);
      }
    }
  }
  assert(
    manifest.frames.reduce(
      (total, frame) => total + (frame.imageBytes ?? 0),
      0,
    ) <= FRAME_GALLERY_MAX_TOTAL_BYTES,
  );
  const observed = manifest.frames.filter(
    (frame) => frame.observed === true,
  ).length;
  if (manifest.version === 1) {
    assert(
      manifest.coverage === "unknown"
        ? manifest.observedFrameCount === null
        : manifest.observedFrameCount === observed,
    );
    if (manifest.coverage === "complete_retained")
      assert(observed === manifest.retainedFrameCount);
    if (manifest.coverage === "sampled_overview")
      assert(observed < manifest.retainedFrameCount);
  } else {
    assert(manifest.observedFrameCount === observed);
    assert(manifest.retainedFrameCount <= manifest.observedFrameCount);
    assert(manifest.observedFrameCount <= manifest.scannedFrameCount);
    assert(manifest.scannedFrameCount <= manifest.candidateFrameCount);
    assert(manifest.candidateFrameCount <= manifest.sampledFrameCount);
  }
  return manifest;
}
async function syncDirectory(path: string): Promise<void> {
  const handle = await open(
    path,
    constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
  );
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}
async function writePrivate(path: string, bytes: Buffer): Promise<void> {
  const handle = await open(path, "wx", 0o600);
  try {
    await handle.writeFile(bytes);
    await handle.sync();
  } finally {
    await handle.close();
  }
}
async function writeVersion(
  path: string,
  manifestBytes: Buffer,
  images: Map<string, Buffer>,
): Promise<void> {
  for (const [id, bytes] of images)
    await writePrivate(join(path, `${id}.jpg`), bytes);
  const temporary = join(path, ".manifest.tmp");
  await writePrivate(temporary, manifestBytes);
  await rename(temporary, join(path, "manifest.json"));
  await syncDirectory(path);
}

export class FrameGalleryStore {
  private readonly root: string;
  constructor(mediaDir: string) {
    this.root = resolve(mediaDir, "frame-galleries");
  }
  private scopePath(scope: FrameGalleryScope): string {
    scopeSchema.parse(scope);
    return join(this.root, scope.ownerUserId, scope.jobId);
  }
  private async load(
    scope: FrameGalleryScope,
    path: string,
    id: string,
    expectedHash?: string,
    withImages = true,
  ) {
    scopeSchema.parse(scope);
    uuid.parse(id);
    const bytes = await boundedFile(
      join(path, "manifest.json"),
      MAX_MANIFEST_BYTES,
    );
    if (expectedHash !== undefined)
      assert(digest(bytes) === hash.parse(expectedHash));
    const manifest = validateManifest(
      JSON.parse(bytes.toString("utf8")),
      scope,
      id,
    );
    const images = new Map<string, Buffer>();
    let total = 0;
    if (withImages)
      for (const frame of manifest.frames) {
        if (!frame.thumbnailAvailable) continue;
        const image = await boundedFile(
          join(path, `${frame.sampleId}.jpg`),
          FRAME_GALLERY_MAX_IMAGE_BYTES,
        );
        validateJpeg(image);
        total += image.length;
        assert(
          total <= FRAME_GALLERY_MAX_TOTAL_BYTES &&
            digest(image) === frame.imageHash &&
            image.length === frame.imageBytes,
        );
        images.set(frame.sampleId, image);
      }
    return { manifest, bytes, images };
  }
  async stage(
    scope: FrameGalleryScope,
    source: ProcessedFrameGallery,
    understanding: VideoUnderstanding | undefined,
    destination: string,
  ): Promise<PreparedFrameGallery> {
    let created = false;
    try {
      scopeSchema.parse(scope);
      const id = randomUUID();
      const evidence =
        understanding === undefined
          ? undefined
          : videoUnderstandingSchema.parse(understanding);
      const observed = evidence
        ? new Set(evidence.coverage.sampledTimestamps)
        : null;
      const representatives = new Set(
        evidence?.items.map(
          (item) => item.representativeFrame.timestampSeconds,
        ) ?? [],
      );
      const images = new Map<string, Buffer>();

      let rawManifest: unknown;
      if (evidence?.frameCuration) {
        assert(
          evidence.coverage.retainedFrameCount === source.retainedFrameCount,
        );
        assert(observed!.size === evidence.coverage.observedFrameCount);
        for (const timestamp of observed!) {
          assert(
            source.frames.some(
              (frame) => frame.retained && frame.timestampSeconds === timestamp,
            ),
          );
        }
        if (evidence.sampling) {
          assert(
            evidence.sampling.framesPerSecond === source.framesPerSecond &&
              evidence.sampling.sampledFrameCount ===
                source.sampledFrameCount &&
              evidence.sampling.retainedFrameCount ===
                source.retainedFrameCount,
          );
        }
        const sampleIdByTimestamp = new Map(
          source.frames.map((frame) => [frame.timestampSeconds, frame.sampleId]),
        );
        const selectedByTimestamp = new Map(
          evidence.frameCuration.selectedFrames.map((frame) => [
            frame.timestampSeconds,
            frame.supports,
          ]),
        );
        const droppedByTimestamp = new Map(
          evidence.frameCuration.droppedFrames.map((frame) => [
            frame.timestampSeconds,
            frame,
          ]),
        );
        const frames = source.frames.map((frame) => {
          if (!frame.retained) {
            return {
              ...frame,
              observed: false,
              summaryFrame: false,
              supportingNote: null,
              imageHash: frame.thumbnailAvailable ? "0".repeat(64) : null,
              imageBytes: frame.thumbnailAvailable ? 1 : null,
            };
          }
          const supports = selectedByTimestamp.get(frame.timestampSeconds);
          if (supports !== undefined) {
            return {
              ...frame,
              retained: true,
              observed: true,
              summaryFrame: representatives.has(frame.timestampSeconds),
              supportingNote: supports,
              imageHash: frame.thumbnailAvailable ? "0".repeat(64) : null,
              imageBytes: frame.thumbnailAvailable ? 1 : null,
            };
          }
          const drop = droppedByTimestamp.get(frame.timestampSeconds);
          const coverSampleId =
            drop?.reason === "redundant" && drop.coveredByTimestampSeconds !== null
              ? (sampleIdByTimestamp.get(drop.coveredByTimestampSeconds) ?? null)
              : null;
          return {
            sampleId: frame.sampleId,
            timestampSeconds: frame.timestampSeconds,
            retained: false,
            reason: coverSampleId ? ("redundant" as const) : ("unneeded" as const),
            relatedSampleId: coverSampleId,
            thumbnailAvailable: frame.thumbnailAvailable,
            observed: observed!.has(frame.timestampSeconds),
            summaryFrame: false,
            supportingNote: null,
            imageHash: frame.thumbnailAvailable ? "0".repeat(64) : null,
            imageBytes: frame.thumbnailAvailable ? 1 : null,
          };
        });
        const finalRetainedCount = frames.filter((frame) => frame.retained).length;
        const coverage =
          evidence.coverage.mode === "curated_overview" ||
          evidence.coverage.mode === "sampled_overview"
            ? ("curated_overview" as const)
            : ("curated" as const);
        rawManifest = {
          id,
          ownerUserId: scope.ownerUserId,
          jobId: scope.jobId,
          version: 2 as const,
          framesPerSecond: source.framesPerSecond,
          sampledFrameCount: source.sampledFrameCount,
          candidateFrameCount: source.retainedFrameCount,
          scannedFrameCount:
            evidence.coverage.scannedFrameCount ??
            evidence.coverage.observedFrameCount,
          retainedFrameCount: finalRetainedCount,
          observedFrameCount: evidence.coverage.observedFrameCount,
          coverage,
          frames,
        };
      } else {
        rawManifest = {
          id,
          ownerUserId: scope.ownerUserId,
          jobId: scope.jobId,
          version: source.version,
          framesPerSecond: source.framesPerSecond,
          sampledFrameCount: source.sampledFrameCount,
          retainedFrameCount: source.retainedFrameCount,
          coverage: evidence?.coverage.mode ?? "unknown",
          observedFrameCount: evidence?.coverage.observedFrameCount ?? null,
          frames: source.frames.map((frame) => ({
            ...frame,
            observed: observed ? observed.has(frame.timestampSeconds) : null,
            summaryFrame: representatives.has(frame.timestampSeconds),
            imageHash: frame.thumbnailAvailable ? "0".repeat(64) : null,
            imageBytes: frame.thumbnailAvailable ? 1 : null,
          })),
        };
      }

      // Parse before opening paths: sample IDs are always fixed-format filenames.
      const manifest = validateManifest(rawManifest, scope, id);
      if (evidence && manifest.version === 1) {
        assert(
          evidence.coverage.retainedFrameCount === manifest.retainedFrameCount,
        );
        assert(observed!.size === evidence.coverage.observedFrameCount);
        for (const timestamp of observed!)
          assert(
            manifest.frames.some(
              (frame) => frame.retained && frame.timestampSeconds === timestamp,
            ),
          );
        for (const timestamp of representatives)
          assert(observed!.has(timestamp));
        if (evidence.sampling)
          assert(
            evidence.sampling.framesPerSecond === manifest.framesPerSecond &&
              evidence.sampling.sampledFrameCount ===
                manifest.sampledFrameCount &&
              evidence.sampling.retainedFrameCount ===
                manifest.retainedFrameCount,
          );
      }
      let total = 0;
      for (const frame of manifest.frames) {
        if (!frame.thumbnailAvailable) continue;
        const image = await boundedFile(
          join(source.directory, `${frame.sampleId}.jpg`),
          FRAME_GALLERY_MAX_IMAGE_BYTES,
        );
        validateJpeg(image);
        total += image.length;
        assert(total <= FRAME_GALLERY_MAX_TOTAL_BYTES);
        frame.imageHash = digest(image);
        frame.imageBytes = image.length;
        images.set(frame.sampleId, image);
      }
      const bytes = Buffer.from(JSON.stringify(manifest));
      assert(bytes.length <= MAX_MANIFEST_BYTES);
      await directory(dirname(destination));
      await mkdir(destination, { mode: 0o700 });
      created = true;
      await writeVersion(destination, bytes, images);
      await syncDirectory(dirname(destination));
      return { id, manifestHash: digest(bytes) };
    } catch {
      if (created) await rm(destination, { recursive: true, force: true });
      throw new FrameGalleryError();
    }
  }
  async publish(
    scope: FrameGalleryScope,
    preparedDirectory: string,
    reference: PreparedFrameGallery,
  ): Promise<string> {
    let temporary: string | undefined;
    try {
      const parent = this.scopePath(scope);
      uuid.parse(reference.id);
      hash.parse(reference.manifestHash);
      // Validate the complete prepared version before any publication side effects.
      const prepared = await this.load(
        scope,
        preparedDirectory,
        reference.id,
        reference.manifestHash,
      );
      await directory(parent, true);
      const target = join(parent, reference.id);
      try {
        await lstat(target);
        await this.load(scope, target, reference.id, reference.manifestHash);
        return reference.id;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
      // A corrupt existing version must never be replaced, including missing files.
      try {
        await lstat(target);
        throw new FrameGalleryError();
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
      temporary = await mkdtemp(join(parent, ".publish-"));
      await writeVersion(temporary, prepared.bytes, prepared.images);
      try {
        await rename(temporary, target);
        temporary = undefined;
      } catch (error) {
        if (
          !["EEXIST", "ENOTEMPTY"].includes(
            (error as NodeJS.ErrnoException).code ?? "",
          )
        )
          throw error;
        await this.load(scope, target, reference.id, reference.manifestHash);
      }
      await syncDirectory(parent);
      return reference.id;
    } catch {
      throw new FrameGalleryError();
    } finally {
      if (temporary) await rm(temporary, { recursive: true, force: true });
    }
  }
  async create(
    scope: FrameGalleryScope,
    source: ProcessedFrameGallery,
    understanding: VideoUnderstanding | undefined,
  ): Promise<string> {
    let scratch: string | undefined;
    try {
      this.scopePath(scope);
      await directory(this.root, true);
      scratch = await mkdtemp(join(this.root, ".stage-"));
      const preparedDirectory = join(scratch, "prepared");
      const reference = await this.stage(
        scope,
        source,
        understanding,
        preparedDirectory,
      );
      return await this.publish(scope, preparedDirectory, reference);
    } catch {
      throw new FrameGalleryError();
    } finally {
      if (scratch) await rm(scratch, { recursive: true, force: true });
    }
  }
  async read(
    scope: FrameGalleryScope,
    id: string,
  ): Promise<StoredFrameGallery | null> {
    try {
      return (
        await this.load(scope, join(this.scopePath(scope), uuid.parse(id)), id)
      ).manifest;
    } catch {
      return null;
    }
  }
  async thumbnail(
    scope: FrameGalleryScope,
    id: string,
    requestedSampleId: string,
  ): Promise<Buffer | null> {
    try {
      sampleId.parse(requestedSampleId);
      const path = join(this.scopePath(scope), uuid.parse(id));
      const { manifest } = await this.load(scope, path, id, undefined, false);
      const frame = manifest.frames.find(
        (candidate) => candidate.sampleId === requestedSampleId,
      );
      if (!frame?.thumbnailAvailable) return null;
      const image = await boundedFile(
        join(path, `${requestedSampleId}.jpg`),
        FRAME_GALLERY_MAX_IMAGE_BYTES,
      );
      validateJpeg(image);
      assert(
        digest(image) === frame.imageHash && image.length === frame.imageBytes,
      );
      return image;
    } catch {
      return null;
    }
  }
}
