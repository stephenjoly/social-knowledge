import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  mkdtemp,
  mkdir,
  writeFile,
  rm,
  unlink,
  symlink,
} from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import { buildApp } from "../src/app.js";
import { JobStore } from "../src/db.js";
import { AuthService, SESSION_COOKIE } from "../src/auth.js";
import { EventHub } from "../src/events.js";
import { FrameGalleryStore } from "../src/frame-gallery-store.js";
import type {
  FrameGalleryResponse,
  ProcessedFrameGallery,
} from "../src/frame-gallery.js";
import { testConfig } from "./helpers.js";

const jpeg = Buffer.from(
  "/9j/4AAQSkZJRgABAgAAAQABAAD//gAPTGF2YzYxLjMuMTAwAP/bAEMACAQEBAQEBQUFBQUFBgYGBgYGBgYGBgYGBgcHBwgICAcHBwYGBwcICAgICQkJCAgICAkJCgoKDAwLCw4ODhERFP/EAEwAAQEAAAAAAAAAAAAAAAAAAAAHAQEBAAAAAAAAAAAAAAAAAAAFBxABAAAAAAAAAAAAAAAAAAAAABEBAAAAAAAAAAAAAAAAAAAAAP/AABEIABAAEAMBIgACEQADEQD/2gAMAwEAAhEDEQA/AI4Av4t//9k=",
  "base64",
);
let root: string;
let store: JobStore;
let app: ReturnType<typeof buildApp>;
let galleries: FrameGalleryStore;
let capture: NonNullable<ReturnType<JobStore["getCapture"]>>;
let source: ProcessedFrameGallery;
let ownerHeaders: { cookie: string };
let otherHeaders: { cookie: string };
let galleryId: string;
let mediaDir: string;
const framesUrl = () => `/api/v1/captures/${capture.id}/frames`;
const thumbnailUrl = (id = galleryId, sample = "sample-000000") =>
  `/api/v1/captures/${capture.id}/frame-galleries/${id}/frames/${sample}`;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "gallery-api-test-"));
  const config = testConfig(root);
  mediaDir = config.mediaDir;
  await mkdir(join(root, "data"));
  store = new JobStore(config.databasePath);
  const owner = store.createUser("gallery-owner", "hash");
  const other = store.createUser("gallery-other", "hash");
  // Session credentials follow the existing protected capture/media scope.
  const ownerToken = "gallery-owner-test-session-token";
  const otherToken = "gallery-other-test-session-token";
  store.createSession(
    owner.id,
    AuthService.hashToken(ownerToken),
    new Date(Date.now() + 60_000).toISOString(),
  );
  store.createSession(
    other.id,
    AuthService.hashToken(otherToken),
    new Date(Date.now() + 60_000).toISOString(),
  );
  ownerHeaders = { cookie: `${SESSION_COOKIE}=${ownerToken}` };
  otherHeaders = { cookie: `${SESSION_COOKIE}=${otherToken}` };
  const { job } = store.createOrGet({
    ownerUserId: owner.id,
    sourceUrl: "https://www.facebook.com/reel/gallery-synthetic/",
    normalizedUrl: "https://www.facebook.com/reel/gallery-synthetic",
    sourceHash: "gallery-synthetic",
  });
  const directory = join(root, "source");
  await mkdir(directory);
  source = {
    version: 1,
    framesPerSecond: 2,
    sampledFrameCount: 3,
    retainedFrameCount: 2,
    directory,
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
        thumbnailAvailable: false,
      },
    ],
  };
  for (const frame of source.frames.filter((frame) => frame.thumbnailAvailable))
    await writeFile(join(directory, `${frame.sampleId}.jpg`), jpeg);
  galleries = new FrameGalleryStore(mediaDir);
  galleryId = await galleries.create(
    { ownerUserId: owner.id, jobId: job.id },
    source,
    undefined,
  );
  capture = store.createCapture({
    job,
    sourceType: "video",
    sourceId: "gallery-synthetic",
    platform: "facebook",
    title: "Synthetic gallery",
    creator: null,
    creatorUrl: null,
    description: null,
    transcript: "",
    sourceLanguage: null,
    translatedTranscript: null,
    translationLanguage: null,
    comments: [],
    analysis: {
      frameGalleryId: galleryId,
      title: "Synthetic gallery",
      synopsis: "Synthetic",
      whyUseful: null,
      takeaways: [],
      topics: [],
      entities: [],
      recommendations: [],
      claimsNeedingVerification: [],
      evidence: [],
      classification: {
        primaryDomain: "Other",
        country: null,
        city: null,
        subcategory: "Other",
        secondaryTopics: [],
        confidence: 0.5,
      },
    },
    publishedAt: null,
    durationSeconds: 1.5,
    notePath: "Synthetic/gallery.md",
    assets: [],
  })!;
  app = buildApp(config, store, new EventHub());
});
afterEach(async () => {
  await app?.close();
  store?.close();
  await rm(root, { recursive: true, force: true });
});
function setActive(id: string | undefined) {
  const analysis = { ...capture.analysis };
  if (id === undefined) delete analysis.frameGalleryId;
  else analysis.frameGalleryId = id;
  store.database
    .prepare("UPDATE captures SET analysis_json=? WHERE id=?")
    .run(JSON.stringify(analysis), capture.id);
}

describe("capture frame gallery API", () => {
  it("requires authentication and denies a different owner for metadata and thumbnails", async () => {
    for (const url of [framesUrl(), thumbnailUrl()]) {
      expect((await app.inject({ url })).statusCode).toBe(401);
      expect(
        (await app.inject({ url, headers: otherHeaders })).statusCode,
      ).toBe(404);
    }
  });
  it("returns retained chronology by default without paths, scope, or digests", async () => {
    const response = await app.inject({
      url: framesUrl(),
      headers: ownerHeaders,
    });
    expect(response.statusCode).toBe(200);
    const body = response.json<FrameGalleryResponse>();
    expect(body).toMatchObject({
      gallery: {
        id: galleryId,
        view: "retained",
        sampledFrameCount: 3,
        retainedFrameCount: 2,
        coverage: "unknown",
        observedFrameCount: null,
        nextOffset: null,
        frames: [
          {
            timestampSeconds: 0,
            observed: null,
            summaryFrame: false,
            thumbnailUrl: thumbnailUrl(),
          },
          {
            timestampSeconds: 1,
            thumbnailAvailable: false,
            thumbnailUrl: null,
          },
        ],
      },
    });
    for (const secret of [
      root,
      "imageHash",
      "imageBytes",
      "ownerUserId",
      "jobId",
      "directory",
    ])
      expect(response.body).not.toContain(secret);
    expect(response.headers["cache-control"]).toBe("private, no-store");
  });
  it("paginates all samples including exact half seconds and accurate skipped reasons", async () => {
    const first = await app.inject({
      url: `${framesUrl()}?view=all&limit=1`,
      headers: ownerHeaders,
    });
    expect(first.json()).toMatchObject({
      gallery: {
        view: "all",
        frames: [{ sampleId: "sample-000000" }],
        nextOffset: 1,
      },
    });
    const second = await app.inject({
      url: `${framesUrl()}?view=all&offset=1&limit=1`,
      headers: ownerHeaders,
    });
    expect(second.json()).toMatchObject({
      gallery: {
        frames: [{ timestampSeconds: 0.5, retained: false, reason: "similar" }],
        nextOffset: 2,
      },
    });
    const beyond = await app.inject({
      url: `${framesUrl()}?view=all&offset=3`,
      headers: ownerHeaders,
    });
    expect(beyond.json()).toMatchObject({
      gallery: { frames: [], nextOffset: null },
    });
  });
  it.each([
    "limit=0",
    "limit=61",
    "offset=-1",
    "offset=1801",
    "offset=1.5",
    "view=native",
  ])("rejects invalid bounded query %s", async (query) => {
    expect(
      (
        await app.inject({
          url: `${framesUrl()}?${query}`,
          headers: ownerHeaders,
        })
      ).statusCode,
    ).toBe(400);
  });
  it("serves bounded JPEGs with private cache and nosniff", async () => {
    const response = await app.inject({
      url: thumbnailUrl(),
      headers: ownerHeaders,
    });
    expect(response.statusCode).toBe(200);
    expect(response.rawPayload).toEqual(jpeg);
    expect(response.headers).toMatchObject({
      "content-type": "image/jpeg",
      "cache-control": "private, no-store",
      "x-content-type-options": "nosniff",
    });
    expect(
      (
        await app.inject({
          url: thumbnailUrl(galleryId, "sample-000002"),
          headers: ownerHeaders,
        })
      ).statusCode,
    ).toBe(404);
  });
  it("denies inactive gallery versions while preserving rollback assets", async () => {
    const previous = galleryId;
    const next = await galleries.create(
      { ownerUserId: capture.ownerUserId, jobId: capture.jobId },
      source,
      undefined,
    );
    setActive(next);
    expect(
      (await app.inject({ url: thumbnailUrl(previous), headers: ownerHeaders }))
        .statusCode,
    ).toBe(404);
    expect(
      (await app.inject({ url: thumbnailUrl(next), headers: ownerHeaders }))
        .statusCode,
    ).toBe(200);
    expect(
      await galleries.read(
        { ownerUserId: capture.ownerUserId, jobId: capture.jobId },
        previous,
      ),
    ).not.toBeNull();
  });
  it("distinguishes legacy history from unavailable active versions", async () => {
    setActive(undefined);
    expect(
      (await app.inject({ url: framesUrl(), headers: ownerHeaders })).json(),
    ).toEqual({ gallery: null, reason: "not_recorded" });
    setActive(randomUUID());
    expect(
      (await app.inject({ url: framesUrl(), headers: ownerHeaders })).json(),
    ).toEqual({ gallery: null, reason: "unavailable" });
    setActive("../../private");
    expect(
      (await app.inject({ url: framesUrl(), headers: ownerHeaders })).json(),
    ).toEqual({ gallery: null, reason: "unavailable" });
  });
  it("returns controlled unavailable/404 for missing, modified, and symlinked assets", async () => {
    const file = join(
      mediaDir,
      "frame-galleries",
      capture.ownerUserId,
      capture.jobId,
      galleryId,
      "sample-000000.jpg",
    );
    await writeFile(file, "private filesystem diagnostic must never appear");
    let response = await app.inject({
      url: thumbnailUrl(),
      headers: ownerHeaders,
    });
    expect(response.statusCode).toBe(404);
    expect(response.body).not.toContain("filesystem");
    expect(
      (await app.inject({ url: framesUrl(), headers: ownerHeaders })).json(),
    ).toEqual({ gallery: null, reason: "unavailable" });
    await unlink(file);
    expect(
      (await app.inject({ url: thumbnailUrl(), headers: ownerHeaders }))
        .statusCode,
    ).toBe(404);
    await symlink(join(source.directory, "sample-000000.jpg"), file);
    response = await app.inject({ url: thumbnailUrl(), headers: ownerHeaders });
    expect(response.statusCode).toBe(404);
    expect(response.body).not.toContain(root);
  });
  it("rejects malformed gallery/sample identifiers before filesystem access", async () => {
    for (const url of [
      thumbnailUrl("not-a-uuid"),
      thumbnailUrl(galleryId, "sample-999999.jpg"),
      thumbnailUrl(galleryId, "..%2Fsecret"),
    ]) {
      expect(
        (await app.inject({ url, headers: ownerHeaders })).statusCode,
      ).toBe(400);
    }
  });
  it("caps the initial response at 60 cards for long galleries", async () => {
    source.frames = Array.from({ length: 121 }, (_, index) => ({
      sampleId: `sample-${String(index).padStart(6, "0")}`,
      timestampSeconds: index / 2,
      retained: true,
      reason: "distinct" as const,
      relatedSampleId: null,
      thumbnailAvailable: false,
    }));
    source.sampledFrameCount = source.retainedFrameCount = source.frames.length;
    const id = await galleries.create(
      { ownerUserId: capture.ownerUserId, jobId: capture.jobId },
      source,
      undefined,
    );
    setActive(id);
    const body = (
      await app.inject({ url: framesUrl(), headers: ownerHeaders })
    ).json<FrameGalleryResponse>();
    expect(body.gallery?.frames).toHaveLength(60);
    expect(body.gallery?.nextOffset).toBe(60);
  });

  it("serves v2 curated galleries with supportingNote, scannedFrameCount, and pruned skip reasons", async () => {
    source = {
      version: 1,
      framesPerSecond: 2,
      sampledFrameCount: 3,
      retainedFrameCount: 3,
      directory: source.directory,
      frames: [
        { sampleId: "sample-000000", timestampSeconds: 0, retained: true, reason: "anchor", relatedSampleId: null, thumbnailAvailable: true },
        { sampleId: "sample-000001", timestampSeconds: 0.5, retained: true, reason: "distinct", relatedSampleId: null, thumbnailAvailable: true },
        { sampleId: "sample-000002", timestampSeconds: 1, retained: true, reason: "anchor", relatedSampleId: null, thumbnailAvailable: true },
      ],
    };
    for (const frame of source.frames)
      await writeFile(join(source.directory, `${frame.sampleId}.jpg`), jpeg);

    const curatedId = await galleries.create(
      { ownerUserId: capture.ownerUserId, jobId: capture.jobId },
      source,
      {
        version: 1,
        playbookVersion: "video-understanding/3",
        coverage: {
          mode: "curated",
          retainedFrameCount: 3,
          scannedFrameCount: 3,
          observedFrameCount: 2,
          sampledTimestamps: [0.5, 1],
          durationSeconds: 1.5,
          warnings: [],
        },
        items: [
          {
            id: "item-1",
            name: "Abrasamar",
            function: "Seafood restaurant",
            actions: [],
            visibleText: ["Abrasamar"],
            supportingFrames: [{ frameId: "frame-2", timestampSeconds: 1 }],
            representativeFrame: { frameId: "frame-2", timestampSeconds: 1 },
            resourceIntent: "none",
            resourceEvidence: "",
            uncertainties: [],
          },
        ],
        transcriptRelevance: { kind: "relevant", explanation: "Mexico City food", basis: "cross_modal_inference" },
        audio: { kind: "speech", description: "Narration", basis: "audio_model", sampledRanges: [] },
        representativeTimestampSeconds: 1,
        limitations: [],
        frameCuration: {
          reelType: "visual_list",
          selectedFrames: [{ timestampSeconds: 1, supports: "Abrasamar restaurant" }],
          droppedFrames: [
            { timestampSeconds: 0, stage: "triage", reason: "unneeded", coveredByTimestampSeconds: null },
            { timestampSeconds: 0.5, stage: "curation", reason: "redundant", coveredByTimestampSeconds: 1 },
          ],
        },
      },
    );
    setActive(curatedId);

    const retainedRes = await app.inject({ url: framesUrl(), headers: ownerHeaders });
    expect(retainedRes.statusCode).toBe(200);
    expect(retainedRes.json()).toMatchObject({
      gallery: {
        version: 2,
        sampledFrameCount: 3,
        retainedFrameCount: 1,
        scannedFrameCount: 3,
        observedFrameCount: 2,
        coverage: "curated",
        view: "retained",
        frames: [
          {
            sampleId: "sample-000002",
            retained: true,
            summaryFrame: true,
            supportingNote: "Abrasamar restaurant",
          },
        ],
      },
    });
    expect(retainedRes.body).not.toContain("candidateFrameCount");

    const allRes = await app.inject({ url: `${framesUrl()}?view=all`, headers: ownerHeaders });
    expect(allRes.json()).toMatchObject({
      gallery: {
        frames: [
          { sampleId: "sample-000000", retained: false, reason: "unneeded", observed: false, supportingNote: null },
          { sampleId: "sample-000001", retained: false, reason: "redundant", relatedSampleId: "sample-000002", observed: true, supportingNote: null },
          { sampleId: "sample-000002", retained: true, observed: true, supportingNote: "Abrasamar restaurant" },
        ],
      },
    });
  });
});
