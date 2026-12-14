import { afterEach, describe, expect, it, vi } from "vitest";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { FrameGalleryStore } from "../src/frame-gallery-store.js";
import { JobStore } from "../src/db.js";
import { Reanalysis, type ReanalysisDependencies } from "../src/reanalysis.js";
import { parseReprocessArgs, runReprocessCli } from "../src/reprocess.js";
import { unclassified } from "../src/library.js";
import type { AnalysisResult } from "../src/types.js";

const resources: Array<{ root: string; store: JobStore }> = [];
afterEach(() => {
  for (const item of resources.splice(0)) {
    item.store.close();
    rmSync(item.root, { recursive: true, force: true });
  }
});

function fixture() {
  const root = mkdtempSync(path.join(tmpdir(), "reanalysis-test-"));
  const mediaDir = path.join(root, "media");
  const vaultDir = path.join(root, "vault");
  const workDir = path.join(root, "scratch");
  for (const dir of [mediaDir, vaultDir, workDir]) mkdirSync(dir);
  const store = new JobStore(path.join(root, "test.sqlite"));
  resources.push({ root, store });
  const owner = store.createUser("owner", "synthetic-password-hash");
  const other = store.createUser("other", "synthetic-password-hash");
  const sourceUrl = "https://www.instagram.com/reel/synthetic/";
  const job = store.createOrGet({
    ownerUserId: owner.id,
    sourceUrl,
    normalizedUrl: sourceUrl,
    sourceHash: "synthetic-source",
    userNote: "Gift for my parents",
  }).job;
  const video = path.join(mediaDir, "2026", "12", job.id, "video.mp4");
  mkdirSync(path.dirname(video), { recursive: true });
  writeFileSync(video, "synthetic-original-video");
  const analysis: AnalysisResult = {
    title: "Old music title",
    synopsis: "Original summary",
    whyUseful: null,
    takeaways: ["Original takeaway"],
    topics: ["music"],
    entities: [],
    recommendations: [],
    claimsNeedingVerification: [],
    evidence: [],
    classification: {
      primaryDomain: "Music",
      country: null,
      city: null,
      subcategory: "Artists & Tracks",
      secondaryTopics: ["old-facet"],
      confidence: 0.9,
    },
  };
  const notePath = path.join(
    "Social Knowledge",
    "Users",
    owner.id,
    "Captures",
    "instagram-synthetic.md",
  );
  const note = path.join(vaultDir, notePath);
  mkdirSync(path.dirname(note), { recursive: true });
  const originalNote = Buffer.from(
    "---\nuser_custom: keep\n---\n# Original note\nUser edits must restore exactly.\n",
  );
  writeFileSync(note, originalNote);
  const capture = store.createCapture({
    job,
    sourceType: "video",
    sourceId: "synthetic",
    platform: "instagram",
    title: analysis.title,
    creator: "Synthetic creator",
    creatorUrl: null,
    description: "Synthetic description",
    transcript: "Background lyrics",
    sourceLanguage: "en",
    translatedTranscript: null,
    translationLanguage: null,
    comments: [],
    analysis,
    publishedAt: null,
    durationSeconds: 4,
    notePath,
    assets: [
      {
        kind: "video",
        path: video,
        mimeType: "video/mp4",
        sizeBytes: 24,
        position: 0,
      },
    ],
  })!;
  store.assignClassification(capture.id, analysis.classification);
  const revised: AnalysisResult = {
    ...analysis,
    title: "Printed drawer organizer",
    synopsis: "A visible drawer organizer is demonstrated.",
    takeaways: ["A removable divider fits inside the drawer."],
    topics: ["organizer"],
    classification: {
      primaryDomain: "Home & Design",
      country: null,
      city: null,
      subcategory: "Home & Design",
      secondaryTopics: ["new-facet"],
      confidence: 0.95,
    },
  };
  revised.videoUnderstanding = {
    version: 1,
    playbookVersion: "video-understanding/1",
    items: [
      {
        id: "synthetic-item",
        name: "Drawer organizer",
        function: "Divides a drawer",
        actions: ["Fits a drawer"],
        visibleText: [],
        supportingFrames: [{ frameId: "frame-0", timestampSeconds: 0 }],
        representativeFrame: { frameId: "frame-0", timestampSeconds: 0 },
        resourceIntent: "printable_model",
        resourceEvidence: "Synthetic explicitly shown model file",
        uncertainties: [],
      },
    ],
    coverage: {
      mode: "complete_retained",
      retainedFrameCount: 1,
      observedFrameCount: 1,
      sampledTimestamps: [0],
      durationSeconds: 4,
      warnings: [],
    },
    transcriptRelevance: {
      kind: "unrelated",
      explanation: "Background music is unrelated to the visible organizer.",
      basis: "cross_modal_inference",
    },
    audio: {
      kind: "music_only",
      description: "Synthetic music",
      basis: "unavailable",
      sampledRanges: [],
    },
    representativeTimestampSeconds: 0,
    limitations: [],
    resources: {
      status: "found",
      message: "Similar model found",
      resources: [
        {
          itemId: "synthetic-item",
          title: "Synthetic organizer",
          url: "https://www.printables.com/model/123-synthetic",
          match: "similar",
          query: "organizer",
          retrievedAt: "2026-12-03T00:00:00Z",
          sources: [
            {
              url: "https://www.printables.com/model/123-synthetic",
              title: "Synthetic organizer",
            },
          ],
        },
      ],
    },
  };
  const process = vi.fn<
    NonNullable<ReanalysisDependencies["processor"]>["process"]
  >(async (download) => {
    const frame = path.join(download.workDir, "frame.jpg");
    writeFileSync(frame, "synthetic-frame");
    return {
      ...download,
      audioPath: null,
      thumbnailPath: frame,
      framePaths: [frame],
    };
  });
  const analyze = vi.fn<
    NonNullable<ReanalysisDependencies["analyzer"]>["analyze"]
  >(async () => structuredClone(revised));
  const deps: ReanalysisDependencies = {
    store,
    mediaDir,
    vaultDir,
    workDir,
    processor: { process },
    analyzer: { analyze },
  };
  const service = new Reanalysis(deps);
  const scope = {
    ownerUserId: owner.id,
    captureId: capture.id,
    manifestPath: path.join(root, "repair.json"),
  };
  const state = () => store.ownedReanalysisState(owner.id, capture.id);
  return {
    root,
    store,
    owner,
    other,
    job,
    capture,
    video,
    note,
    originalNote,
    revised,
    process,
    analyze,
    deps,
    service,
    scope,
    state,
  };
}

describe("scoped reversible reanalysis", () => {
  it("dry-runs real regenerated frames without changing notes, SQLite or original media; preserves additive metadata", async () => {
    const f = fixture();
    const before = f.state();
    const result = await f.service.dryRun(f.scope);
    expect(result.status).toBe("planned");
    expect(f.state()).toEqual(before);
    expect(readFileSync(f.note)).toEqual(f.originalNote);
    expect(readFileSync(f.video, "utf8")).toBe("synthetic-original-video");
    expect(f.process).toHaveBeenCalledWith(
      expect.objectContaining({ videoPath: f.video }),
    );
    expect(f.analyze).toHaveBeenCalledWith(
      expect.objectContaining({
        framePaths: [expect.stringContaining("frame.jpg")],
      }),
      "Background lyrics",
    );
    const manifest = JSON.parse(readFileSync(f.scope.manifestPath, "utf8"));
    expect(manifest.plan.analysis.videoUnderstanding).toEqual(
      f.revised.videoUnderstanding,
    );
    expect(
      manifest.plan.analysis.videoUnderstanding.resources.resources,
    ).toHaveLength(1);
    expect(Buffer.from(manifest.plan.beforeNote, "base64")).toEqual(
      f.originalNote,
    );
    expect(lstatSync(f.scope.manifestPath).mode & 0o777).toBe(0o600);
    expect(existsSync(f.process.mock.calls[0]![0].workDir)).toBe(false);
  });

  it("applies the recorded plan once, updates title/search/library/note, and restores exact before state rerunnably", async () => {
    const f = fixture();
    const before = f.state();
    await f.service.dryRun(f.scope);
    f.analyze.mockRejectedValue(new Error("must not analyze on apply"));
    await f.service.apply(f.scope);
    expect(f.state().capture.analysis).toEqual(f.revised);
    expect(f.state().job.displayTitle).toBe(f.revised.title);
    expect(
      f.store
        .libraryBreadcrumb(f.state().assignment!.nodeId)
        .map((node) => node.label),
    ).toEqual(["Home & Design", "Home & Design"]);
    expect(f.state().facets).toEqual(["new-facet"]);
    expect(
      f.store
        .listCaptures({ userId: f.owner.id, search: "organizer", limit: 10 })
        .captures.map((capture) => capture.id),
    ).toContain(f.capture.id);
    expect(readFileSync(f.note, "utf8")).toContain(
      "# Printed drawer organizer",
    );
    expect(existsSync(`${f.scope.manifestPath}.backup.json`)).toBe(true);
    const after = f.state();
    await f.service.apply(f.scope);
    expect(f.state()).toEqual(after);
    await f.service.rollback(f.scope);
    expect(f.state()).toEqual(before);
    expect(readFileSync(f.note)).toEqual(f.originalNote);
    await f.service.rollback(f.scope);
    expect(f.state()).toEqual(before);
    expect(f.analyze).toHaveBeenCalledTimes(1);
    await expect(f.service.apply(f.scope)).rejects.toThrow("entered rollback");
  });

  it("preserves manual classification and facets, including the note breadcrumb", async () => {
    const f = fixture();
    f.store.moveCapture(f.capture.id, f.state().assignment!.nodeId);
    const before = f.state();
    await f.service.dryRun(f.scope);
    await f.service.apply(f.scope);
    expect(f.state().assignment).toEqual(before.assignment);
    expect(f.state().facets).toEqual(before.facets);
    expect(readFileSync(f.note, "utf8")).toContain(
      "classification_source: manual",
    );
    expect(readFileSync(f.note, "utf8")).toContain(before.assignment!.nodeId);
    await f.service.rollback(f.scope);
    expect(f.state()).toEqual(before);
  });

  it("clears automatic facets when a repaired capture becomes unclassified", async () => {
    const f = fixture();
    f.analyze.mockResolvedValue({ ...f.revised, classification: unclassified });
    await f.service.dryRun(f.scope);
    await f.service.apply(f.scope);
    expect(f.state().assignment).toBeNull();
    expect(f.state().facets).toEqual([]);
    await f.service.rollback(f.scope);
    expect(f.state().facets).toEqual(["old-facet"]);
  });

  it("rejects wrong owners for planning, apply, rollback and direct owned DB writes", async () => {
    const f = fixture();
    const wrong = { ...f.scope, ownerUserId: f.other.id };
    await expect(f.service.dryRun(wrong)).rejects.toThrow(
      "Owned capture not found",
    );
    await f.service.dryRun(f.scope);
    await expect(f.service.apply(wrong)).rejects.toThrow("ownership mismatch");
    await expect(f.service.rollback(wrong)).rejects.toThrow(
      "ownership mismatch",
    );
    expect(() =>
      f.store.commitOwnedReanalysis(
        f.other.id,
        f.capture.id,
        f.state(),
        { analysis: f.revised },
        () => {},
      ),
    ).toThrow("Owned capture not found");
    expect(readFileSync(f.note)).toEqual(f.originalNote);
  });

  it.each(["analysis", "note", "media", "assignment"] as const)(
    "rejects stale %s instead of overwriting later edits",
    async (kind) => {
      const f = fixture();
      await f.service.dryRun(f.scope);
      if (kind === "analysis")
        f.store.replaceCaptureAnalysis(
          f.capture.id,
          { ...f.revised, title: "Someone else's edit" },
          f.capture.notePath,
        );
      if (kind === "note") writeFileSync(f.note, "A manual note edit");
      if (kind === "media") writeFileSync(f.video, "replacement-original");
      if (kind === "assignment")
        f.store.moveCapture(f.capture.id, f.state().assignment!.nodeId);
      const state = f.state();
      const note = readFileSync(f.note);
      await expect(f.service.apply(f.scope)).rejects.toThrow(/Stale|changed/);
      expect(f.state()).toEqual(state);
      expect(readFileSync(f.note)).toEqual(note);
    },
  );

  it("rejects checksum tampering and traversal even if the checksum is recomputed", async () => {
    const f = fixture();
    await f.service.dryRun(f.scope);
    const manifest = JSON.parse(readFileSync(f.scope.manifestPath, "utf8"));
    manifest.plan.analysis.title = "Tampered";
    writeFileSync(f.scope.manifestPath, JSON.stringify(manifest));
    await expect(f.service.apply(f.scope)).rejects.toThrow("checksum");
    manifest.plan.before.capture.notePath = "../outside.md";
    manifest.planHash = createHash("sha256")
      .update(JSON.stringify(manifest.plan))
      .digest("hex");
    manifest.journalHash = createHash("sha256")
      .update(
        JSON.stringify({
          planHash: manifest.planHash,
          phase: manifest.phase,
          after: manifest.after,
        }),
      )
      .digest("hex");
    writeFileSync(f.scope.manifestPath, JSON.stringify(manifest));
    await expect(f.service.apply(f.scope)).rejects.toThrow();
    expect(readFileSync(f.note)).toEqual(f.originalNote);
  });

  it("covers recovery state as well as the immutable plan with checksums", async () => {
    const f = fixture();
    await f.service.dryRun(f.scope);
    await f.service.apply(f.scope);
    const manifest = JSON.parse(readFileSync(f.scope.manifestPath, "utf8"));
    manifest.after.assignment.assignedBy = "manual";
    writeFileSync(f.scope.manifestPath, JSON.stringify(manifest));
    await expect(f.service.rollback(f.scope)).rejects.toThrow(
      "journal checksum",
    );
    expect(f.state().capture.analysis).toEqual(f.revised);
  });

  it("restores from a durable journal after closing and reopening SQLite", async () => {
    const f = fixture();
    const before = f.state();
    await f.service.dryRun(f.scope);
    const interrupted = new Reanalysis({
      ...f.deps,
      checkpoint: (point) => {
        if (point === "committed")
          throw new Error("process exited after commit");
      },
    });
    await expect(interrupted.apply(f.scope)).rejects.toThrow("process exited");
    f.store.close();
    const restarted = new JobStore(path.join(f.root, "test.sqlite"));
    resources.find((resource) => resource.root === f.root)!.store = restarted;
    const service = new Reanalysis({
      store: restarted,
      mediaDir: f.deps.mediaDir,
      vaultDir: f.deps.vaultDir,
      workDir: f.deps.workDir,
    });
    await service.rollback(f.scope);
    expect(restarted.ownedReanalysisState(f.owner.id, f.capture.id)).toEqual(
      before,
    );
    expect(readFileSync(f.note)).toEqual(f.originalNote);
  });

  it("rejects symlink destinations and manifest/backup paths without following them", async () => {
    const f = fixture();
    await f.service.dryRun(f.scope);
    const outside = path.join(f.root, "outside.md");
    writeFileSync(outside, "must remain unchanged");
    rmSync(f.note);
    symlinkSync(outside, f.note);
    await expect(f.service.apply(f.scope)).rejects.toThrow("Unsafe note path");
    expect(readFileSync(outside, "utf8")).toBe("must remain unchanged");
    rmSync(f.note);
    writeFileSync(f.note, f.originalNote);
    symlinkSync(outside, `${f.scope.manifestPath}.backup.json`);
    await expect(f.service.apply(f.scope)).rejects.toThrow("backup");
    expect(readFileSync(outside, "utf8")).toBe("must remain unchanged");
    const link = path.join(f.root, "manifest-link.json");
    symlinkSync(f.scope.manifestPath, link);
    await expect(
      f.service.rollback({ ...f.scope, manifestPath: link }),
    ).rejects.toThrow("Unsafe");
  });

  it.each(["journaled", "note-written", "committed"] as const)(
    "recovers interrupted apply after %s using only the manifest",
    async (point) => {
      const f = fixture();
      const before = f.state();
      await f.service.dryRun(f.scope);
      let once = true;
      const interrupted = new Reanalysis({
        ...f.deps,
        checkpoint: (stage) => {
          if (stage === point && once) {
            once = false;
            throw new Error("simulated interruption");
          }
        },
      });
      await expect(interrupted.apply(f.scope)).rejects.toThrow(
        "simulated interruption",
      );
      await f.service.apply(f.scope);
      expect(f.state().capture.analysis).toEqual(f.revised);
      await f.service.rollback(f.scope);
      expect(f.state()).toEqual(before);
      expect(readFileSync(f.note)).toEqual(f.originalNote);
    },
  );

  it.each(["journaled", "note-written", "committed"] as const)(
    "reruns interrupted restore after %s without losing its backup",
    async (point) => {
      const f = fixture();
      const before = f.state();
      await f.service.dryRun(f.scope);
      await f.service.apply(f.scope);
      const interrupted = new Reanalysis({
        ...f.deps,
        checkpoint: (stage) => {
          if (stage === point) throw new Error("restore interrupted");
        },
      });
      await expect(interrupted.rollback(f.scope)).rejects.toThrow(
        "restore interrupted",
      );
      await f.service.rollback(f.scope);
      await f.service.rollback(f.scope);
      expect(f.state()).toEqual(before);
      expect(readFileSync(f.note)).toEqual(f.originalNote);
    },
  );

  it("can roll back a failed apply directly and refuses to overwrite post-apply edits", async () => {
    const f = fixture();
    const before = f.state();
    await f.service.dryRun(f.scope);
    await expect(
      new Reanalysis({
        ...f.deps,
        checkpoint: (point) => {
          if (point === "note-written") throw new Error("failure");
        },
      }).apply(f.scope),
    ).rejects.toThrow("failure");
    await f.service.rollback(f.scope);
    expect(f.state()).toEqual(before);
    expect(readFileSync(f.note)).toEqual(f.originalNote);
    const scope = {
      ...f.scope,
      manifestPath: path.join(f.root, "second.json"),
    };
    await f.service.dryRun(scope);
    await f.service.apply(scope);
    f.store.moveCapture(f.capture.id, f.state().assignment!.nodeId);
    await expect(f.service.rollback(scope)).rejects.toThrow("Stale");
  });

  it("fails closed on analyzer errors or absent frames, without leaving a plan or scratch artifacts", async () => {
    const f = fixture();
    f.analyze.mockRejectedValue(new Error("synthetic analyzer failure"));
    await expect(f.service.dryRun(f.scope)).rejects.toThrow(
      "synthetic analyzer failure",
    );
    expect(existsSync(f.scope.manifestPath)).toBe(false);
    expect(existsSync(f.process.mock.calls[0]![0].workDir)).toBe(false);
    expect(readFileSync(f.note)).toEqual(f.originalNote);
    f.process.mockImplementation(async (download) => ({
      ...download,
      audioPath: null,
      framePaths: [],
    }));
    await expect(f.service.dryRun(f.scope)).rejects.toThrow(
      "regenerated video frames",
    );
  });

  it("validates additive visual metadata while accepting older analysis without it", async () => {
    const f = fixture();
    const invalid = structuredClone(f.revised);
    invalid.videoUnderstanding!.representativeTimestampSeconds = 999;
    f.analyze.mockResolvedValue(invalid);
    await expect(f.service.dryRun(f.scope)).rejects.toThrow("representative");
    expect(existsSync(f.scope.manifestPath)).toBe(false);
    const legacy = structuredClone(f.revised);
    delete legacy.videoUnderstanding;
    f.analyze.mockResolvedValue(legacy);
    await f.service.dryRun(f.scope);
    await f.service.apply(f.scope);
    expect(f.state().capture.analysis).toEqual(legacy);
  });

  it("rejects an owned capture whose asset points to another job's archive", async () => {
    const f = fixture();
    const job = f.store.createOrGet({
      ownerUserId: f.other.id,
      sourceUrl: f.job.sourceUrl,
      normalizedUrl: f.job.normalizedUrl,
      sourceHash: f.job.sourceHash,
    }).job;
    const notePath = path.join(
      "Social Knowledge",
      "Users",
      f.other.id,
      "Captures",
      "instagram-synthetic.md",
    );
    mkdirSync(path.dirname(path.join(f.deps.vaultDir, notePath)), {
      recursive: true,
    });
    writeFileSync(
      path.join(f.deps.vaultDir, notePath),
      "Other owner's synthetic note",
    );
    const capture = f.store.createCapture({ ...f.capture, job, notePath })!;
    const scope = {
      ...f.scope,
      ownerUserId: f.other.id,
      captureId: capture.id,
    };
    await expect(f.service.dryRun(scope)).rejects.toThrow(
      "Unsafe archived asset path",
    );
    expect(f.process).not.toHaveBeenCalled();
    expect(readFileSync(f.note)).toEqual(f.originalNote);
  });

  it("rejects archive-located or existing manifests", async () => {
    const f = fixture();
    await expect(
      f.service.dryRun({
        ...f.scope,
        manifestPath: path.join(f.deps.mediaDir, "plan.json"),
      }),
    ).rejects.toThrow("outside the archive");
    await f.service.dryRun(f.scope);
    await expect(f.service.dryRun(f.scope)).rejects.toThrow(
      "existing manifest",
    );
  });

  it("serializes one manifest's operations and recovers a dead-process lock", async () => {
    const f = fixture();
    await f.service.dryRun(f.scope);
    const first = f.service.apply(f.scope);
    const second = f.service.apply(f.scope);
    await expect(second).rejects.toThrow("reanalysis_lock_busy");
    await first;
    const backup = readFileSync(`${f.scope.manifestPath}.backup.json`);
    // Linux PID_MAX is bounded below this value; there is no process to signal.
    writeFileSync(
      `${f.scope.manifestPath}.lock`,
      "2147483647:00000000-0000-0000-0000-000000000000",
      { mode: 0o600 },
    );
    await f.service.rollback(f.scope);
    expect(readFileSync(f.note)).toEqual(f.originalNote);
    expect(readFileSync(`${f.scope.manifestPath}.backup.json`)).toEqual(backup);
    expect(existsSync(`${f.scope.manifestPath}.lock`)).toBe(false);
  });

  it("parses only explicit single-owner single-capture modes and closes injected runtimes on failure", async () => {
    for (const args of [
      [],
      ["--apply", "plan.json"],
      ["--owner", "owner", "--owner", "capture", "--apply", "plan.json"],
      ["--owner", "../owner", "--capture", "capture", "--apply", "plan.json"],
      ["--owner", "owner", "--dry-run", "a.json", "--apply", "b.json"],
    ])
      expect(() => parseReprocessArgs(args)).toThrow("reprocess --owner");
    const f = fixture();
    const close = vi.fn();
    const factory = vi.fn(async () => ({ reanalysis: f.service, close }));
    const argv = [
      "--owner",
      f.owner.id,
      "--capture",
      f.capture.id,
      "--dry-run",
      f.scope.manifestPath,
    ];
    await expect(runReprocessCli(argv, factory)).resolves.toMatchObject({
      status: "planned",
    });
    await expect(runReprocessCli(argv, factory)).rejects.toThrow();
    expect(close).toHaveBeenCalledTimes(2);
    await expect(runReprocessCli([], factory)).rejects.toThrow();
    expect(factory).toHaveBeenCalledTimes(2);
  });
});

function withGallery(f: ReturnType<typeof fixture>) {
  const original = f.process.getMockImplementation()!;
  f.process.mockImplementation(async (download) => ({
    ...(await original(download)),
    frameGallery: {
      version: 1,
      framesPerSecond: 2,
      sampledFrameCount: 2,
      retainedFrameCount: 1,
      directory: download.workDir,
      frames: [
        {
          sampleId: "sample-000000",
          timestampSeconds: 0,
          retained: true,
          reason: "anchor",
          relatedSampleId: null,
          thumbnailAvailable: false,
        },
        {
          sampleId: "sample-000001",
          timestampSeconds: 0.5,
          retained: false,
          reason: "similar",
          relatedSampleId: "sample-000000",
          thumbnailAvailable: false,
        },
      ],
    },
  }));
}

describe("reanalysis gallery versions", () => {
  it("stages privately, publishes on apply, and restores the previous reference on rollback", async () => {
    const f = fixture();
    withGallery(f);
    const initial = f.state();
    await f.service.dryRun(f.scope);
    const journal = JSON.parse(readFileSync(f.scope.manifestPath, "utf8"));
    const id = journal.plan.frameGallery.id as string;
    const galleries = new FrameGalleryStore(f.deps.mediaDir);
    const scope = { ownerUserId: f.owner.id, jobId: f.job.id };
    expect(f.state()).toEqual(initial);
    expect(await galleries.read(scope, id)).toBeNull();
    expect(existsSync(`${f.scope.manifestPath}.frames/manifest.json`)).toBe(
      true,
    );
    await f.service.apply(f.scope);
    expect(f.state().capture.analysis.frameGalleryId).toBe(id);
    expect((await galleries.read(scope, id))?.frames).toMatchObject([
      { retained: true, observed: true, summaryFrame: true },
      { retained: false, observed: false, summaryFrame: false },
    ]);
    await f.service.apply(f.scope);
    await f.service.rollback(f.scope);
    expect(f.state()).toEqual(initial);
    // Immutable version survives for recovery but is no longer the active pointer.
    expect(await galleries.read(scope, id)).not.toBeNull();
  });

  it("rejects corrupt prepared galleries before changing capture or note", async () => {
    const f = fixture();
    withGallery(f);
    const initial = f.state();
    await f.service.dryRun(f.scope);
    writeFileSync(`${f.scope.manifestPath}.frames/manifest.json`, "{}");
    await expect(f.service.apply(f.scope)).rejects.toThrow(
      "Frame gallery unavailable",
    );
    expect(f.state()).toEqual(initial);
    expect(readFileSync(f.note)).toEqual(f.originalNote);
  });

  it("recovers an interrupted apply with an already published immutable gallery", async () => {
    const f = fixture();
    withGallery(f);
    await f.service.dryRun(f.scope);
    f.deps.checkpoint = (point) => {
      if (point === "note-written") throw new Error("interruption");
    };
    await expect(f.service.apply(f.scope)).rejects.toThrow("interruption");
    delete f.deps.checkpoint;
    await f.service.apply(f.scope);
    const id = f.state().capture.analysis.frameGalleryId!;
    expect(
      await new FrameGalleryStore(f.deps.mediaDir).read(
        { ownerUserId: f.owner.id, jobId: f.job.id },
        id,
      ),
    ).not.toBeNull();
    await f.service.rollback(f.scope);
    expect(f.state().capture.analysis.frameGalleryId).toBeUndefined();
  });

  it("preserves a preexisting sidecar and refuses to overwrite it", async () => {
    const f = fixture();
    withGallery(f);
    mkdirSync(`${f.scope.manifestPath}.frames`);
    const sentinel = `${f.scope.manifestPath}.frames/keep.txt`;
    writeFileSync(sentinel, "keep");
    await expect(f.service.dryRun(f.scope)).rejects.toThrow(
      "Frame gallery unavailable",
    );
    expect(readFileSync(sentinel, "utf8")).toBe("keep");
    expect(existsSync(f.scope.manifestPath)).toBe(false);
  });
});

it.each([false, true])(
  "preserves late note edits after gallery publication (replay=%s)",
  async (replay) => {
    const f = fixture();
    withGallery(f);
    await f.service.dryRun(f.scope);
    if (replay) await f.service.apply(f.scope);
    const original = FrameGalleryStore.prototype.publish;
    const edited = "# Later manual edit\nPreserve this text.\n";
    const spy = vi
      .spyOn(FrameGalleryStore.prototype, "publish")
      .mockImplementationOnce(async function (
        this: FrameGalleryStore,
        ...args
      ) {
        const result = await original.apply(this, args);
        writeFileSync(f.note, edited);
        return result;
      });
    try {
      await expect(f.service.apply(f.scope)).rejects.toThrow(
        "Note changed during apply",
      );
      expect(readFileSync(f.note, "utf8")).toBe(edited);
      expect(f.analyze).toHaveBeenCalledTimes(1);
    } finally {
      spy.mockRestore();
    }
  },
);

it.each([false, true])(
  "preserves late capture edits after gallery publication (replay=%s)",
  async (replay) => {
    const f = fixture();
    withGallery(f);
    await f.service.dryRun(f.scope);
    if (replay) await f.service.apply(f.scope);
    const original = FrameGalleryStore.prototype.publish;
    const before = readFileSync(f.note);
    const spy = vi
      .spyOn(FrameGalleryStore.prototype, "publish")
      .mockImplementationOnce(async function (
        this: FrameGalleryStore,
        ...args
      ) {
        const result = await original.apply(this, args);
        f.store.setDisplayTitle(f.job.id, "Later manual title");
        return result;
      });
    try {
      await expect(f.service.apply(f.scope)).rejects.toThrow(
        "Stale reanalysis state",
      );
      expect(readFileSync(f.note)).toEqual(before);
      expect(f.store.getOwned(f.owner.id, f.job.id)?.displayTitle).toBe(
        "Later manual title",
      );
      expect(f.analyze).toHaveBeenCalledTimes(1);
    } finally {
      spy.mockRestore();
    }
  },
);
