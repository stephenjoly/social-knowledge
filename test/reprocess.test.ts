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

import { ReprocessStore } from "../src/reprocess-store.js";
import { executeReprocess, checkSavedVideo } from "../src/reprocess-runner.js";
import { LibraryPublisher } from "../src/library-publisher.js";
import { AiProviderService } from "../src/ai-providers.js";
import { testConfig } from "./helpers.js";
const selection = {
  provider: "openai" as const,
  model: "synthetic-model",
  thinkingLevel: null,
};
const providers = {
  validAskSelection: () => true,
  runForUser: (_owner: string, action: () => unknown) => action(),
} as unknown as AiProviderService;
function setup() {
  const f = fixture();
  f.store.complete(f.job.id, f.capture.notePath);
  const config = { ...testConfig(f.root), workDir: f.deps.workDir };
  return {
    ...f,
    config,
    queue: new ReprocessStore(f.store),
    publisher: new LibraryPublisher(f.store, f.deps.vaultDir),
  };
}
describe("durable video reprocess", () => {
  it("deduplicates active submissions, isolates owners, preserves capture job, and permits a new numbered run", async () => {
    const f = setup();
    const first = f.queue.enqueue(f.owner.id, f.capture.id, selection);
    expect(f.queue.enqueue(f.owner.id, f.capture.id, selection)).toEqual({
      ...first,
      reused: true,
    });
    expect(f.queue.list(f.other.id)).toEqual([]);
    await executeReprocess(f.store, f.config, providers, f.deps, f.publisher);
    expect(f.queue.list(f.owner.id)[0]!.status).toBe("complete");
    expect(f.store.getOwned(f.owner.id, f.job.id)?.status).toBe("complete");
    expect(f.store.getOwnedCapture(f.owner.id, f.capture.id)?.title).toBe(
      f.revised.title,
    );
    expect(
      f.queue.enqueue(f.owner.id, f.capture.id, selection).run.runNumber,
    ).toBe(2);
  });
  it("fails interrupted analysis without automatically repeating paid work", async () => {
    const f = setup();
    const { run } = f.queue.enqueue(f.owner.id, f.capture.id, selection);
    f.queue.update(run, "reviewing_video", "Reviewing saved video.");
    f.queue.recover();
    expect(f.queue.list(f.owner.id)[0]!.errorCode).toBe("interrupted");
    expect(
      await executeReprocess(f.store, f.config, providers, f.deps, f.publisher),
    ).toBe(false);
    expect(f.analyze).not.toHaveBeenCalled();
  });
  it("resumes failed publication from journal without another analysis", async () => {
    const f = setup();
    f.queue.enqueue(f.owner.id, f.capture.id, selection);
    const regenerate = vi
      .spyOn(f.publisher, "regenerateAll")
      .mockRejectedValueOnce(new Error("private path/token"));
    await executeReprocess(f.store, f.config, providers, f.deps, f.publisher);
    expect(f.queue.list(f.owner.id)[0]!.phase).toBe("updating_note");
    expect(f.queue.list(f.owner.id)[0]!.errorMessage).not.toContain("token");
    await executeReprocess(f.store, f.config, providers, f.deps, f.publisher);
    expect(f.analyze).toHaveBeenCalledTimes(1);
    expect(regenerate).toHaveBeenCalledTimes(2);
    expect(f.queue.list(f.owner.id)[0]!.status).toBe("complete");
  });
  it("rejects stale queued state without overwriting the existing note", async () => {
    const f = setup();
    f.queue.enqueue(f.owner.id, f.capture.id, selection);
    f.store.setDisplayTitle(f.job.id, "new user change");
    await executeReprocess(f.store, f.config, providers, f.deps, f.publisher);
    expect(f.queue.list(f.owner.id)[0]!.status).toBe("failed");
    expect(f.analyze).not.toHaveBeenCalled();
    expect(readFileSync(f.note)).toEqual(f.originalNote);
  });
  it("checks ownership before media and rejects missing saved video", async () => {
    const f = setup();
    await expect(
      checkSavedVideo(f.store, f.config, f.other.id, f.capture.id),
    ).rejects.toThrow("not_found");
    rmSync(f.video);
    await expect(
      checkSavedVideo(f.store, f.config, f.owner.id, f.capture.id),
    ).rejects.toThrow("saved_video_missing");
  });
});

import { buildApp } from "../src/app.js";
import { AuthService, SESSION_COOKIE } from "../src/auth.js";
import { EventHub } from "../src/events.js";
it("enforces session ownership, validates body, snapshots settings and reuses an active run before media preflight", async () => {
  const f = setup();
  const ai = new AiProviderService(f.store, f.config);
  const settings = ai.settings(f.owner.id);
  vi.spyOn(ai, "settings").mockReturnValue({
    ...settings,
    selections: { ...settings.selections, analysis: selection },
  });
  vi.spyOn(ai, "validAskSelection").mockReturnValue(selection);
  const app = buildApp(f.config, f.store, new EventHub(), undefined, ai);
  const session = new AuthService(f.store, f.config).issueSession(f.owner)!;
  const other = new AuthService(f.store, f.config).issueSession(f.other)!;
  const url = "/api/v1/captures/" + f.capture.id + "/reprocess";
  const headers = { cookie: SESSION_COOKIE + "=" + session.token };
  try {
    expect(
      (
        await app.inject({
          method: "POST",
          url,
          headers: { cookie: SESSION_COOKIE + "=" + other.token },
          payload: {},
        })
      ).statusCode,
    ).toBe(404);
    expect(
      (
        await app.inject({
          method: "POST",
          url,
          headers,
          payload: { unexpected: true },
        })
      ).statusCode,
    ).toBe(400);
    const result = await app.inject({
      method: "POST",
      url,
      headers,
      payload: {},
    });
    expect(result.statusCode).toBe(202);
    rmSync(f.video);
    expect(
      (await app.inject({ method: "POST", url, headers, payload: {} }))
        .statusCode,
    ).toBe(200);
    expect(
      (await app.inject({ method: "GET", url, headers })).json().runs,
    ).toHaveLength(1);
    expect(
      (
        await app.inject({
          method: "GET",
          url: "/api/v1/reprocess-runs",
          headers,
        })
      ).json().runs,
    ).toHaveLength(1);
    expect(JSON.stringify(result.json())).not.toContain(f.root);
    const persisted = JSON.parse(
      (
        f.store.database
          .prepare("SELECT selection_json FROM reprocess_runs")
          .get() as { selection_json: string }
      ).selection_json,
    );
    expect(persisted.model).toBe(selection.model);
  } finally {
    await app.close();
  }
});

it("fails safely when capture changes during analysis", async () => {
  const f = setup();
  f.queue.enqueue(f.owner.id, f.capture.id, selection);
  f.analyze.mockImplementationOnce(async () => {
    f.store.setDisplayTitle(f.job.id, "Changed while analyzing");
    return structuredClone(f.revised);
  });
  await executeReprocess(f.store, f.config, providers, f.deps, f.publisher);
  expect(f.queue.list(f.owner.id)[0]!.status).toBe("failed");
  expect(readFileSync(f.note)).toEqual(f.originalNote);
  expect(
    await executeReprocess(f.store, f.config, providers, f.deps, f.publisher),
  ).toBe(false);
});
it("fails stale apply before publication rather than replaying forever", async () => {
  const f = setup();
  f.queue.enqueue(f.owner.id, f.capture.id, selection);
  const original = ReprocessStore.prototype.update;
  const spy = vi
    .spyOn(ReprocessStore.prototype, "update")
    .mockImplementation(function (this: ReprocessStore, run, phase, message) {
      original.call(this, run, phase, message);
      if (phase === "updating_note")
        f.store.setDisplayTitle(f.job.id, "Changed before apply");
    });
  try {
    await executeReprocess(f.store, f.config, providers, f.deps, f.publisher);
  } finally {
    spy.mockRestore();
  }
  expect(f.queue.list(f.owner.id)[0]!.status).toBe("failed");
  expect(readFileSync(f.note)).toEqual(f.originalNote);
  expect(
    await executeReprocess(f.store, f.config, providers, f.deps, f.publisher),
  ).toBe(false);
});

it("preserves a note edited while source hashing is suspended after queued digest preflight", async () => {
  const f = setup();
  const digest = createHash("sha256").update(f.originalNote).digest("hex");
  f.queue.enqueue(f.owner.id, f.capture.id, selection, digest);
  // Pause the real hashing boundary after the runner's preflight, before the
  // planner captures the exact note bytes that will be journaled.
  const hashing = Reanalysis.prototype as unknown as {
    sourceFiles(state: ReturnType<typeof f.state>): Promise<unknown>;
  };
  const original = hashing.sourceFiles;
  let entered!: () => void;
  let resume!: () => void;
  const suspended = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const gate = new Promise<void>((resolve) => {
    resume = resolve;
  });
  const spy = vi
    .spyOn(hashing, "sourceFiles")
    .mockImplementationOnce(async function (this: typeof hashing, state) {
      const files = await original.call(this, state);
      entered();
      await gate;
      return files;
    });
  const editedNote =
    "---\nuser_custom: keep\n---\n# Later manual edit\nPreserve this text.\n";
  const execute = executeReprocess(
    f.store,
    f.config,
    providers,
    f.deps,
    f.publisher,
  );
  try {
    await suspended;
    writeFileSync(f.note, editedNote);
  } finally {
    resume();
    await execute;
    spy.mockRestore();
  }
  expect(f.queue.list(f.owner.id)[0]).toMatchObject({
    status: "failed",
    errorCode: "stale_capture",
  });
  expect(readFileSync(f.note, "utf8")).toBe(editedNote);
  expect(f.analyze).not.toHaveBeenCalled();
  expect(f.process).not.toHaveBeenCalled();
  expect(f.store.getOwnedCapture(f.owner.id, f.capture.id)?.title).toBe(
    f.capture.title,
  );
});
