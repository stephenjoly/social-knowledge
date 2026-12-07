import { mkdtemp, writeFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type OpenAI from "openai";
import { describe, it, expect, vi } from "vitest";
import type { ProcessedMedia } from "../src/types.js";
import { VideoObserver, observationFrames, videoUnderstandingSchema } from "../src/video-observer.js";
import { VIDEO_PLAYBOOK_VERSION } from "../src/video-playbook.js";

function media(framePath: string, count: number): ProcessedMedia {
  return { workDir: "/tmp", videoPath: "/tmp/video", audioPath: null, thumbnailPath: null,
    framePaths: Array(count).fill(framePath), frames: Array.from({ length: count }, (_, timestampSeconds) => ({ path: framePath, timestampSeconds })),
    metadata: { id: "test", platform: "instagram", title: null, description: null, uploader: null, uploaderUrl: null, webpageUrl: "https://instagram.com/reel/test", uploadDate: null, durationSeconds: count, comments: [] } };
}
const audio = { kind: "music_only" as const, description: "Singing over music.", basis: "audio_model" as const, sampledRanges: [{ startSeconds: 0, durationSeconds: 10 }] };
function answer(frameId = "frame-0", timestampSeconds = 0) {
  const frame = { frameId, timestampSeconds };
  return { items: [{ id: "x", name: "Demonstrated object", function: "Secures a load", actions: ["Fastens"], visibleText: [] as string[], supportingFrames: [frame], representativeFrame: frame, uncertainties: [] as string[], resourceIntent: "none", resourceEvidence: "" }], transcriptRelevance: { kind: "unrelated", explanation: "Lyrics differ from demonstration" }, limitations: [] };
}
describe("VideoObserver", () => {
  it("covers short retained timeline in high-detail timestamped batches with lazy client", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "video-observer-"));
    try {
      const file = path.join(directory, "frame.jpg"); await writeFile(file, "synthetic-image");
      const create = vi.fn().mockResolvedValueOnce({ output_text: JSON.stringify({ ...answer(), limitations: ["The remainder of this action is outside this batch."] }) }).mockResolvedValueOnce({ output_text: JSON.stringify(answer("frame-24", 24)) }).mockResolvedValueOnce({ output_text: JSON.stringify({ supportingFrames: [{ frameId: "frame-0", timestampSeconds: 0 }, { frameId: "frame-24", timestampSeconds: 24 }], representativeFrame: { frameId: "frame-0", timestampSeconds: 0 }, resourceIntent: "none", resourceEvidence: "" }) });
      const client = vi.fn(() => ({ responses: { create } }) as unknown as OpenAI);
      const observer = new VideoObserver(client, "vision", {
        audioObserver: { observe: async () => audio },
        triageMinCandidates: Number.POSITIVE_INFINITY,
      });
      expect(client).not.toHaveBeenCalled();
      const input = media(file, 25);
      input.sampling = { framesPerSecond: 2, sampledFrameCount: 50, retainedFrameCount: 25 };
      const progress = vi.fn();
      const callCounts: number[] = [];
      const result = await observer.observe(input, "Unrelated song", event => { progress(event); callCounts.push(create.mock.calls.length); });
      expect(progress.mock.calls.map(([event]) => event)).toEqual([
        { kind: "audio", classification: "music_only" },
        { kind: "observation", completed: 24, total: 25 },
        { kind: "observation", completed: 25, total: 25 },
        { kind: "items", count: 1 },
      ]);
      expect(callCounts).toEqual([0, 1, 2, 3]);
      expect(result.sampling).toEqual(input.sampling);
      expect(result.limitations).toContain("Batch 1 (0–23s): The remainder of this action is outside this batch.");
      expect(JSON.parse(create.mock.calls[0]![0].input[0].content[0].text)).toMatchObject({ totalBatches: 2, batchRangeSeconds: [0, 23] });
      const { sampling: _sampling, ...stored } = result;
      const url = "https://www.printables.com/model/123-synthetic";
      const resources = { status: "found", message: "Archived discovery", resources: [{ itemId: "item-1", title: "Synthetic", url, match: "similar", query: "synthetic", retrievedAt: "2026-12-01T00:00:00Z", sources: [{ url, title: "Synthetic" }] }] };
      const legacy = videoUnderstandingSchema.parse({ ...stored, playbookVersion: "video-understanding/1", resources });
      expect(legacy.sampling).toBeUndefined();
      expect(legacy.resources).toEqual(resources);
      for (const sampling of [
        { ...input.sampling, framesPerSecond: 0 },
        { ...input.sampling, framesPerSecond: Infinity },
        { ...input.sampling, framesPerSecond: 121 },
        { ...input.sampling, sampledFrameCount: 24 },
        { ...input.sampling, sampledFrameCount: 50.5 },
        { ...input.sampling, sampledFrameCount: Number.MAX_SAFE_INTEGER + 1 },
        { ...input.sampling, retainedFrameCount: 24 },
      ]) expect(videoUnderstandingSchema.safeParse({ ...result, sampling }).success).toBe(false);
      expect(result.playbookVersion).toBe(VIDEO_PLAYBOOK_VERSION);
      expect(result.coverage.observedFrameCount).toBe(25);
      expect(result.coverage.sampledTimestamps).toContain(24);
      expect(result.items[0]?.supportingFrames).toHaveLength(2);
      const requests = create.mock.calls.map(call => call[0]);
      expect(requests[0].instructions).toContain("Unrelated singing/rap lyrics");
      const content = requests.slice(0, 2).flatMap(request => request.input[0].content);
      expect(content.filter(part => part.type === "input_image")).toHaveLength(25);
      expect(content.filter(part => part.type === "input_image").every(part => part.detail === "high")).toBe(true);
      expect(JSON.stringify(result)).not.toContain(file);
    } finally { await rm(directory, { recursive: true, force: true }); }
  });
  it("samples the full long timeline including first and last", () => {
    const result = observationFrames(media("unused", 1800));
    expect(result.selected).toHaveLength(240);
    expect(result.selected[0]?.timestampSeconds).toBe(0);
    expect(result.selected.at(-1)?.timestampSeconds).toBe(1799);
  });
  it("rejects legacy missing timestamps and forged model references", async () => {
    const legacy = media("unused", 1); delete legacy.frames;
    expect(() => observationFrames(legacy)).toThrow("explicit sampled");
    const directory = await mkdtemp(path.join(os.tmpdir(), "video-forged-"));
    try {
      const file = path.join(directory, "frame.jpg"); await writeFile(file, "synthetic");
      const create = vi.fn().mockResolvedValue({ output_text: JSON.stringify(answer("frame-999", 999)) });
      await expect(new VideoObserver(() => ({ responses: { create } }) as unknown as OpenAI, "vision").observe(media(file, 1), "")).rejects.toThrow("unsupplied");
    } finally { await rm(directory, { recursive: true, force: true }); }
  });
  it("retains relevant speech with no demonstrated objects", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "video-speech-"));
    try {
      const file = path.join(directory, "frame.jpg"); await writeFile(file, "black-screen");
      const create = vi.fn().mockResolvedValue({ output_text: JSON.stringify({ items: [], transcriptRelevance: { kind: "relevant", explanation: "Spoken tutorial over static scene" }, limitations: [] }) });
      const observer = new VideoObserver(() => ({ responses: { create } }) as unknown as OpenAI, "vision", { audioObserver: { observe: async () => ({ ...audio, kind: "speech" }) } });
      expect((await observer.observe(media(file, 1), "Useful advice")).items).toEqual([]);
    } finally { await rm(directory, { recursive: true, force: true }); }
  });
});

it("corrects an in-range but visually wrong representative using item-specific candidate images", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "video-reference-drift-"));
  try {
    const file = path.join(directory, "frame.jpg"); await writeFile(file, "synthetic");
    const create = vi.fn().mockResolvedValueOnce({ output_text: JSON.stringify(answer("frame-3", 3)) })
      .mockResolvedValueOnce({ output_text: JSON.stringify({ supportingFrames: [{ frameId: "frame-2", timestampSeconds: 2 }], representativeFrame: { frameId: "frame-2", timestampSeconds: 2 }, resourceIntent: "printable_model", resourceEvidence: "A printer build plate is visible with this object" }) });
    const result = await new VideoObserver(() => ({ responses: { create } }) as unknown as OpenAI, "vision").observe(media(file, 5), "");
    expect(result.representativeTimestampSeconds).toBe(2);
    expect(result.items[0]?.supportingFrames).toEqual([{ frameId: "frame-2", timestampSeconds: 2 }]);
    expect(result.items[0]?.resourceIntent).toBe("printable_model");
    expect(create.mock.calls[1]?.[0].instructions).toContain("Earlier frame references are hypotheses");
    expect(JSON.stringify(create.mock.calls[1]?.[0].input)).toContain("FRAME_ID=frame-2 TIMESTAMP_SECONDS=2");
  } finally { await rm(directory, { recursive: true, force: true }); }
});

it("fails when the separate visual pass cannot verify any representative", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "video-unverified-"));
  try {
    const file = path.join(directory, "frame.jpg"); await writeFile(file, "synthetic");
    const create = vi.fn().mockResolvedValueOnce({ output_text: JSON.stringify(answer()) })
      .mockResolvedValueOnce({ output_text: JSON.stringify({ supportingFrames: [], representativeFrame: null, resourceIntent: "none", resourceEvidence: "" }) });
    const progress = vi.fn();
    await expect(new VideoObserver(() => ({ responses: { create } }) as unknown as OpenAI, "vision").observe(media(file, 1), "", progress)).rejects.toThrow("could not be visually verified");
    expect(progress.mock.calls.map(([event]) => event.kind)).toEqual(["audio", "observation"]);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

for (const withItems of [false, true]) it(`aggregates valid multi-batch fields without losing later evidence (items=${withItems})`, async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "video-aggregation-"));
  try {
    const file = path.join(directory, "frame.jpg"); await writeFile(file, "synthetic");
    const create = vi.fn();
    for (let batch = 0; batch < 3; batch++) {
      const value = answer(`frame-${batch * 24}`, batch * 24);
      value.transcriptRelevance = { kind: "relevant", explanation: String(batch).repeat(600) };
      if (withItems) {
        const item = value.items[0]!;
        item.actions = Array.from({ length: 20 }, (_, index) => `Action ${batch}-${index}`);
        item.visibleText = Array.from({ length: 20 }, (_, index) => `Label ${batch}-${index}`);
        item.uncertainties = Array.from({ length: 20 }, (_, index) => `Uncertainty ${batch}-${index}`);
      } else value.items = [];
      create.mockResolvedValueOnce({ output_text: JSON.stringify(value) });
    }
    if (withItems) create.mockResolvedValueOnce({ output_text: JSON.stringify({ supportingFrames: [{ frameId: "frame-0", timestampSeconds: 0 }], representativeFrame: { frameId: "frame-0", timestampSeconds: 0 }, resourceIntent: "none", resourceEvidence: "" }) });
    const observer = new VideoObserver(() => ({ responses: { create } }) as unknown as OpenAI, "vision", {
      audioObserver: { observe: async () => ({ ...audio, kind: "speech" }) },
      triageMinCandidates: Number.POSITIVE_INFINITY,
    });
    const result = await observer.observe(media(file, 49), "Useful narration");
    expect(result.transcriptRelevance.explanation).toHaveLength(1802);
    expect(result.coverage.sampledTimestamps.at(-1)).toBe(48);
    if (withItems) {
      expect(result.items[0]?.actions).toHaveLength(60);
      expect(result.items[0]?.visibleText).toContain("Label 2-19");
      expect(result.items[0]?.uncertainties).toContain("Uncertainty 2-19");
    }
  } finally { await rm(directory, { recursive: true, force: true }); }
});

it("reports bounded detail selection when repeated item observations exceed the aggregate budget", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "video-detail-budget-"));
  try {
    const file = path.join(directory, "frame.jpg"); await writeFile(file, "synthetic");
    const value = answer();
    value.items = Array.from({ length: 11 }, (_, occurrence) => ({ ...answer().items[0]!, actions: Array.from({ length: 20 }, (_, index) => `Action ${occurrence * 20 + index}`) }));
    const frame = { frameId: "frame-0", timestampSeconds: 0 };
    const create = vi.fn().mockResolvedValueOnce({ output_text: JSON.stringify(value) }).mockResolvedValueOnce({ output_text: JSON.stringify({ supportingFrames: [frame], representativeFrame: frame, resourceIntent: "none", resourceEvidence: "" }) });
    const result = await new VideoObserver(() => ({ responses: { create } }) as unknown as OpenAI, "vision").observe(media(file, 1), "");
    expect(result.items[0]?.actions).toHaveLength(200);
    expect(result.items[0]?.actions[0]).toBe("Action 0");
    expect(result.items[0]?.actions.at(-1)).toBe("Action 219");
    expect(result.limitations.join(" ")).toContain("details for Demonstrated object were omitted");
  } finally { await rm(directory, { recursive: true, force: true }); }
});

for (const repeatedMarker of [false, true]) it(`preserves same-name numbered sections with distinct verified representatives (repeat=${repeatedMarker})`, async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "video-sections-"));
  try {
    const file = path.join(directory, "frame.jpg"); await writeFile(file, "synthetic");
    const first = answer(); first.items[0]!.visibleText = ["1/3"];
    const second = answer("frame-1", 1); second.items[0]!.visibleText = [repeatedMarker ? "Section 1/3" : "2/3"];
    const batch = { ...first, items: [...first.items, ...second.items] };
    const create = vi.fn().mockResolvedValueOnce({ output_text: JSON.stringify(batch) });
    for (const item of batch.items)
      create.mockResolvedValueOnce({ output_text: JSON.stringify({ supportingFrames: item.supportingFrames, representativeFrame: item.representativeFrame, resourceIntent: "none", resourceEvidence: "" }) });
    const result = await new VideoObserver(() => ({ responses: { create } }) as unknown as OpenAI, "vision").observe(media(file, 2), "");
    expect(result.items).toHaveLength(2);
    expect(create).toHaveBeenCalledTimes(3);
    expect(result.items.map(item => item.id)).toEqual(["item-1", "item-2"]);
    if (!repeatedMarker) {
      expect(result.items.map(item => item.visibleText)).toEqual([["1/3"], ["2/3"]]);
      expect(JSON.parse(create.mock.calls[1]![0].input[0].content[0].text).item.visibleText).toEqual(["1/3"]);
      expect(JSON.parse(create.mock.calls[2]![0].input[0].content[0].text).item.visibleText).toEqual(["2/3"]);
      expect(result.items.map(item => item.representativeFrame.timestampSeconds)).toEqual([0, 1]);
    }
  } finally { await rm(directory, { recursive: true, force: true }); }
});

for (const outcome of ["same", "distinct", "no-marker-match", "invalid", "different-representatives", "no-overlap"] as const) it(`reconciles the verified cross-batch desk item only with positive visual evidence (${outcome})`, async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "video-duplicates-"));
  try {
    const file = path.join(directory, "frame.jpg"); await writeFile(file, "synthetic");
    const input = media(file, 25);
    input.frames = input.frames!.map(frame => ({ ...frame, timestampSeconds: frame.timestampSeconds / 2 }));
    const first = answer("frame-23", 11.5), second = answer("frame-24", 12);
    Object.assign(first.items[0]!, { name: "Desk-edge bag hook", function: "Clamp-on hook supports a shopping bag", visibleText: ["2/3"], actions: ["Clamps"], uncertainties: ["Material unclear"] });
    Object.assign(second.items[0]!, { name: "Desk-edge bag support", function: "Attached over desk; exact use unclear", visibleText: outcome === "no-marker-match" ? [] : ["2/3"], actions: ["Supports bag"], uncertainties: ["Exact use unclear"] });
    const representativeFrame = { frameId: "frame-23", timestampSeconds: 11.5 };
    const create = vi.fn().mockResolvedValueOnce({ output_text: JSON.stringify(first) }).mockResolvedValueOnce({ output_text: JSON.stringify(second) });
    for (const extra of [{ frameId: "frame-22", timestampSeconds: 11 }, { frameId: "frame-24", timestampSeconds: 12 }]) {
      const secondItem = extra.frameId === "frame-24";
      const different = secondItem && (outcome === "different-representatives" || outcome === "no-overlap");
      create.mockResolvedValueOnce({ output_text: JSON.stringify({ supportingFrames: secondItem && outcome === "no-overlap" ? [extra] : [representativeFrame, extra], representativeFrame: different ? extra : representativeFrame, resourceIntent: "none", resourceEvidence: "" }) });
    }
    const reconciles = outcome !== "no-marker-match" && outcome !== "no-overlap";
    const merges = outcome === "same" || outcome === "different-representatives";
    if (reconciles) create.mockResolvedValueOnce({ output_text: JSON.stringify(outcome === "invalid" ? { sameItem: "yes" } : { sameItem: merges }) });
    const progress = vi.fn();
    const result = await new VideoObserver(() => ({ responses: { create } }) as unknown as OpenAI, "vision", {
      triageMinCandidates: Number.POSITIVE_INFINITY,
    }).observe(input, "", progress);
    expect(create).toHaveBeenCalledTimes(reconciles ? 5 : 4);
    expect(result.items).toHaveLength(merges ? 1 : 2);
    expect(progress.mock.calls.at(-1)?.[0]).toEqual({ kind: "items", count: result.items.length });
    if (merges) {
      expect(result.items[0]).toMatchObject({ name: first.items[0]!.name, function: first.items[0]!.function, actions: ["Clamps", "Supports bag"], visibleText: ["2/3"], uncertainties: ["Material unclear", "Exact use unclear"], representativeFrame });
      expect(result.items[0]!.supportingFrames.map(frame => frame.frameId)).toEqual(["frame-22", "frame-23", "frame-24"]);
    }
    if (reconciles) {
      const [request, options] = create.mock.calls[4]!;
      expect(request.model).toBe("vision");
      expect(request.input[0].content.filter((part: { type: string }) => part.type === "input_image")).toHaveLength(3);
      expect(options.timeout).toBeLessThanOrEqual(60_000);
      expect(request.instructions).toContain("two distinct objects may appear in one frame");
    }
    if (outcome === "invalid") expect(result.limitations.join(" ")).toContain("could not confirm their identity");
  } finally { await rm(directory, { recursive: true, force: true }); }
});

it("caps visual reconciliation at ten calls and keeps unresolved items with a limitation", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "video-duplicate-cap-"));
  try {
    const file = path.join(directory, "frame.jpg"); await writeFile(file, "synthetic");
    const batch = answer();
    batch.items = Array.from({ length: 6 }, (_, index) => ({ ...answer().items[0]!, name: `Object ${index}`, visibleText: ["2/3"] }));
    const item = batch.items[0]!;
    const create = vi.fn().mockResolvedValueOnce({ output_text: JSON.stringify(batch) });
    for (let index = 0; index < 6; index++) create.mockResolvedValueOnce({ output_text: JSON.stringify({ supportingFrames: item.supportingFrames, representativeFrame: item.representativeFrame, resourceIntent: "none", resourceEvidence: "" }) });
    create.mockResolvedValue({ output_text: JSON.stringify({ sameItem: false }) });
    const result = await new VideoObserver(() => ({ responses: { create } }) as unknown as OpenAI, "vision").observe(media(file, 1), "");
    expect(create).toHaveBeenCalledTimes(17);
    expect(result.items).toHaveLength(6);
    expect(result.limitations.join(" ")).toContain("call or time budget");
  } finally { await rm(directory, { recursive: true, force: true }); }
});

describe("holistic Stage-2a triage", () => {
  it("scans thumbnails at low detail and runs high-detail observation only on shortlisted keyframes", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "video-triage-"));
    try {
      const fullPath = path.join(directory, "full.jpg");
      const thumbDir = path.join(directory, "thumbs");
      const { mkdir } = await import("node:fs/promises");
      await mkdir(thumbDir);
      await writeFile(fullPath, "full-resolution-bytes");
      const input = media(fullPath, 12);
      input.sampling = { framesPerSecond: 2, sampledFrameCount: 20, retainedFrameCount: 12 };
      input.frameGallery = {
        version: 1,
        framesPerSecond: 2,
        sampledFrameCount: 12,
        retainedFrameCount: 12,
        directory: thumbDir,
        frames: input.frames!.map((frame, index) => ({
          sampleId: `sample-${String(index).padStart(6, "0")}`,
          timestampSeconds: frame.timestampSeconds,
          retained: true,
          reason: index === 0 ? "anchor" : "distinct",
          relatedSampleId: null,
          thumbnailAvailable: true,
        })),
      };
      for (const sample of input.frameGallery.frames) {
        await writeFile(path.join(thumbDir, `${sample.sampleId}.jpg`), "thumb-bytes");
      }

      const create = vi.fn()
        // Stage 2a triage picks only 2 keyframes out of 12 with coverage spans
        .mockResolvedValueOnce({
          output_text: JSON.stringify({
            reelType: "visual_list",
            selectedFrames: [
              { frameId: "frame-2", timestampSeconds: 2, why: "Abrasamar restaurant overlay", coversStartSeconds: 2, coversEndSeconds: 4 },
              { frameId: "frame-7", timestampSeconds: 7, why: "Comal Oculto restaurant overlay", coversStartSeconds: 7, coversEndSeconds: 8 },
            ],
          }),
        })
        // Stage 2b high-detail observation receives ONLY the 2 shortlisted frames
        .mockResolvedValueOnce({
          output_text: JSON.stringify({
            items: [
              {
                id: "r1",
                name: "Abrasamar",
                function: "Seafood restaurant in Mexico City",
                actions: [],
                visibleText: ["Abrasamar"],
                supportingFrames: [{ frameId: "frame-2", timestampSeconds: 2 }],
                representativeFrame: { frameId: "frame-2", timestampSeconds: 2 },
                resourceIntent: "none",
                resourceEvidence: "",
                uncertainties: [],
              },
              {
                id: "r2",
                name: "Comal Oculto",
                function: "Traditional Mexican kitchen in Mexico City",
                actions: [],
                visibleText: ["Comal Oculto"],
                supportingFrames: [{ frameId: "frame-7", timestampSeconds: 7 }],
                representativeFrame: { frameId: "frame-7", timestampSeconds: 7 },
                resourceIntent: "none",
                resourceEvidence: "",
                uncertainties: [],
              },
            ],
            transcriptRelevance: { kind: "relevant", explanation: "Voiceover discusses Mexico City dining" },
            limitations: [],
          }),
        })
        // Representative verifications for r1 and r2
        .mockResolvedValueOnce({
          output_text: JSON.stringify({
            supportingFrames: [{ frameId: "frame-2", timestampSeconds: 2 }],
            representativeFrame: { frameId: "frame-2", timestampSeconds: 2 },
            resourceIntent: "none",
            resourceEvidence: "",
          }),
        })
        .mockResolvedValueOnce({
          output_text: JSON.stringify({
            supportingFrames: [{ frameId: "frame-7", timestampSeconds: 7 }],
            representativeFrame: { frameId: "frame-7", timestampSeconds: 7 },
            resourceIntent: "none",
            resourceEvidence: "",
          }),
        });

      const observer = new VideoObserver(() => ({ responses: { create } }) as unknown as OpenAI, "vision", {
        audioObserver: { observe: async () => ({ ...audio, kind: "speech" }) },
      });
      const result = await observer.observe(input, "Favorite places to eat in Mexico City");

      expect(result.coverage).toMatchObject({
        mode: "curated",
        retainedFrameCount: 12,
        scannedFrameCount: 12,
        observedFrameCount: 2,
        sampledTimestamps: [2, 7],
        warnings: [],
      });
      expect(result.frameCuration?.reelType).toBe("visual_list");
      expect(result.frameCuration?.selectedFrames.map(f => f.timestampSeconds)).toEqual([2, 7]);
      // Chained redundant pointer frame-4 -> frame-3 -> frame-2 resolves to timestamp 2.
      expect(result.frameCuration?.droppedFrames).toContainEqual({
        timestampSeconds: 4,
        stage: "triage",
        reason: "redundant",
        coveredByTimestampSeconds: 2,
      });

      // Triage call used detail: "low" on 12 thumbnails; observation call used detail: "high" on 2 full frames.
      const triageImages = create.mock.calls[0]![0].input[0].content.filter((p: { type: string }) => p.type === "input_image");
      expect(triageImages).toHaveLength(12);
      expect(triageImages.every((p: { detail: string; image_url: string }) => p.detail === "low" && p.image_url.includes(Buffer.from("thumb-bytes").toString("base64")))).toBe(true);

      const obsImages = create.mock.calls[1]![0].input[0].content.filter((p: { type: string }) => p.type === "input_image");
      expect(obsImages).toHaveLength(2);
      expect(obsImages.every((p: { detail: string; image_url: string }) => p.detail === "high" && p.image_url.includes(Buffer.from("full-resolution-bytes").toString("base64")))).toBe(true);
    } finally { await rm(directory, { recursive: true, force: true }); }
  });

  it("keeps one cover frame for a talking-head video when triage selects zero visual items even if audio is unknown", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "video-triage-speech-"));
    try {
      const file = path.join(directory, "frame.jpg");
      await writeFile(file, "talking-head-bytes");
      const create = vi.fn()
        .mockResolvedValueOnce({
          output_text: JSON.stringify({
            reelType: "talking_head",
            selectedFrames: [],
          }),
        })
        .mockResolvedValueOnce({
          output_text: JSON.stringify({
            items: [],
            transcriptRelevance: { kind: "relevant", explanation: "Speaker shares three closing questions" },
            limitations: [],
          }),
        });
      const observer = new VideoObserver(() => ({ responses: { create } }) as unknown as OpenAI, "vision", {
        audioObserver: { observe: async () => ({ kind: "unknown", description: "Audio unavailable", basis: "unavailable", sampledRanges: [] }) },
      });
      const result = await observer.observe(media(file, 10), "Here are three closing questions to ask in an interview.");
      expect(result.items).toEqual([]);
      expect(result.coverage.observedFrameCount).toBe(1);
      expect(result.coverage.sampledTimestamps).toEqual([1]);
      expect(result.frameCuration?.reelType).toBe("talking_head");
      expect(result.frameCuration?.droppedFrames).toHaveLength(9);
    } finally { await rm(directory, { recursive: true, force: true }); }
  });

  it("falls back safely to direct observation if triage returns forged references or fails", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "video-triage-fallback-"));
    try {
      const file = path.join(directory, "frame.jpg");
      await writeFile(file, "frame-bytes");
      const create = vi.fn()
        // Forged triage frame reference triggers clean fallback
        .mockResolvedValueOnce({
          output_text: JSON.stringify({
            reelType: "visual_list",
            selectedFrames: [{ frameId: "frame-999", timestampSeconds: 999, why: "Forged", coversStartSeconds: null, coversEndSeconds: null }],
          }),
        })
        // Direct Pass 2 observes all 10 candidate frames
        .mockResolvedValueOnce({ output_text: JSON.stringify(answer("frame-0", 0)) })
        .mockResolvedValueOnce({
          output_text: JSON.stringify({
            supportingFrames: [{ frameId: "frame-0", timestampSeconds: 0 }],
            representativeFrame: { frameId: "frame-0", timestampSeconds: 0 },
            resourceIntent: "none",
            resourceEvidence: "",
          }),
        });
      const observer = new VideoObserver(() => ({ responses: { create } }) as unknown as OpenAI, "vision", {
        audioObserver: { observe: async () => audio },
      });
      const result = await observer.observe(media(file, 10), "Song lyrics");
      expect(result.coverage.mode).toBe("complete_retained");
      expect(result.coverage.observedFrameCount).toBe(10);
      expect(result.frameCuration).toBeUndefined();
      expect(result.limitations.join(" ")).toContain("fell back to direct observation");
    } finally { await rm(directory, { recursive: true, force: true }); }
  });

  it("canonicalizes minor <=0.5s timestamp drift on a valid triage frameId without falling back", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "video-triage-drift-"));
    try {
      const file = path.join(directory, "frame.jpg");
      await writeFile(file, "frame-bytes");
      const create = vi.fn()
        .mockResolvedValueOnce({
          output_text: JSON.stringify({
            reelType: "visual_list",
            selectedFrames: [
              // frame-2 has canonical timestamp 2, model echoes 2.5 (adjacent 0.5s drift)
              { frameId: "frame-2", timestampSeconds: 2.5, why: "Font sample", coversStartSeconds: 1, coversEndSeconds: 4 },
            ],
          }),
        })
        .mockResolvedValueOnce({ output_text: JSON.stringify(answer("frame-2", 2)) })
        .mockResolvedValueOnce({
          output_text: JSON.stringify({
            supportingFrames: [{ frameId: "frame-2", timestampSeconds: 2 }],
            representativeFrame: { frameId: "frame-2", timestampSeconds: 2 },
            resourceIntent: "none",
            resourceEvidence: "",
          }),
        });
      const observer = new VideoObserver(() => ({ responses: { create } }) as unknown as OpenAI, "vision", {
        audioObserver: { observe: async () => audio },
      });
      const result = await observer.observe(media(file, 10), "Song lyrics");
      expect(result.coverage.mode).toBe("curated");
      expect(result.coverage.observedFrameCount).toBe(1);
      expect(result.coverage.sampledTimestamps).toEqual([2]);
      expect(result.frameCuration?.selectedFrames).toEqual([{ timestampSeconds: 2, supports: "Demonstrated object" }]);
      expect(result.frameCuration?.droppedFrames.find(d => d.timestampSeconds === 3)?.coveredByTimestampSeconds).toBe(2);
    } finally { await rm(directory, { recursive: true, force: true }); }
  });

  it("caps more than 40 observed items across batches cleanly with a coverage warning instead of failing", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "video-item-cap-"));
    try {
      const file = path.join(directory, "frame.jpg");
      await writeFile(file, "frame-bytes");
      let batchCalls = 0;
      const create = vi.fn().mockImplementation(async (request: {
        text?: { format?: { name?: string } };
        input?: Array<{ content?: Array<{ type?: string; text?: string }> }>;
      }) => {
        const schemaName = request.text?.format?.name;
        if (schemaName === "video_triage") {
          return {
            output_text: JSON.stringify({
              reelType: "visual_list",
              selectedFrames: Array.from({ length: 30 }, (_, idx) => ({
                frameId: `frame-${idx}`,
                timestampSeconds: idx,
                why: `Bottle ${idx}`,
                coversStartSeconds: idx,
                coversEndSeconds: idx,
              })),
            }),
          };
        }
        if (schemaName === "video_observation") {
          batchCalls += 1;
          const start = batchCalls === 1 ? 0 : 24;
          const count = batchCalls === 1 ? 24 : 20;
          return {
            output_text: JSON.stringify({
              items: Array.from({ length: count }, (_, idx) => {
                const frameIdx = start + (idx % (batchCalls === 1 ? 24 : 6));
                return {
                  id: `b${batchCalls}-${idx}`,
                  name: `Bottle ${batchCalls}-${idx + 1}`,
                  function: `Distinct perfume ${batchCalls}-${idx + 1}`,
                  actions: [],
                  visibleText: [],
                  supportingFrames: [{ frameId: `frame-${frameIdx}`, timestampSeconds: frameIdx }],
                  representativeFrame: { frameId: `frame-${frameIdx}`, timestampSeconds: frameIdx },
                  uncertainties: [],
                  resourceIntent: "none",
                  resourceEvidence: "",
                };
              }),
              transcriptRelevance: { kind: "unrelated", explanation: "Music only" },
              limitations: [],
            }),
          };
        }
        const textParts = (request.input?.[0]?.content ?? [])
          .filter((p: { type?: string }) => p.type === "input_text")
          .map((p: { text?: string }) => p.text ?? "");
        const match = /FRAME_ID=(\S+) TIMESTAMP_SECONDS=([0-9.]+)/.exec(textParts.join("\n"));
        const frameId = match?.[1] ?? "frame-0";
        const timestampSeconds = Number(match?.[2] ?? 0);
        return {
          output_text: JSON.stringify({
            supportingFrames: [{ frameId, timestampSeconds }],
            representativeFrame: { frameId, timestampSeconds },
            resourceIntent: "none",
            resourceEvidence: "",
          }),
        };
      });
      const observer = new VideoObserver(() => ({ responses: { create } }) as unknown as OpenAI, "vision", {
        audioObserver: { observe: async () => audio },
      });
      const result = await observer.observe(media(file, 30), "Song lyrics");
      expect(result.items).toHaveLength(40);
      expect(result.limitations.join(" ")).toContain("4 additional observed visual items were omitted");
    } finally { await rm(directory, { recursive: true, force: true }); }
  });
});
