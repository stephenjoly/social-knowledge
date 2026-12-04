import { describe, expect, it, vi } from "vitest";
import type OpenAI from "openai";
import { Analyzer } from "../src/analyzer.js";
import type { ProcessedMedia } from "../src/types.js";
import { testConfig } from "./helpers.js";

describe("Analyzer", () => {
  it("returns concrete takeaways using the strict structured schema", async () => {
    const create = vi.fn(async (_request: Record<string, unknown>) => ({
      output_text: JSON.stringify({
        title: "Three home-decor sellers",
        synopsis: "The clip identifies sellers and the products they carry.",
        whyUseful: "Use the seller-to-product mappings as a sourcing shortlist.",
        takeaways: [
          "Seller A sells lamps.",
          "Seller B sells miniature furniture.",
        ],
        topics: ["shopping", "home decor"],
        entities: [],
        recommendations: [],
        claimsNeedingVerification: [],
        evidence: [],
        classification: { primaryDomain: "Home & Design", country: null, city: null, subcategory: "Home & Design", secondaryTopics: ["shopping"], confidence: 0.92 },
      }),
    }));
    const client = { responses: { create } } as unknown as OpenAI;
    const media: ProcessedMedia = {
      workDir: "/tmp/analyzer",
      videoPath: "/tmp/analyzer/video.mp4",
      audioPath: "/tmp/analyzer/audio.mp3",
      thumbnailPath: null,
      framePaths: [],
      metadata: {
        id: "example",
        platform: "instagram",
        title: "Sellers",
        description: "Seller A: lamps. Seller B: miniature furniture.",
        uploader: "creator",
        uploaderUrl: null,
        webpageUrl: "https://www.instagram.com/reel/example",
        uploadDate: null,
        durationSeconds: 30,
        comments: [],
      },
    };

    const result = await new Analyzer(
      client,
      testConfig("/tmp/analyzer-test"),
    ).analyze(media, "Seller A sells lamps.", null);

    expect(result.takeaways).toEqual([
      "Seller A sells lamps.",
      "Seller B sells miniature furniture.",
    ]);
    const request = create.mock.calls[0]?.[0] as {
      instructions?: string;
      text?: { format?: unknown };
    };
    expect(request.instructions).toContain("Seller X sells Y");
    expect(request.text?.format).toMatchObject({
      type: "json_schema",
      strict: true,
    });
  });
});

it("fails closed when frames have no observer", async () => {
  const create = vi.fn();
  const media = { framePaths: ["private-frame"] } as unknown as ProcessedMedia;
  await expect(new Analyzer({ responses: { create } } as unknown as OpenAI, testConfig("/tmp/analyzer")).analyze(media, "lyrics", null)).rejects.toThrow("visual observer");
  expect(create).not.toHaveBeenCalled();
});

it("routes observations as text and preserves items without external discovery", async () => {
  const { VIDEO_PLAYBOOK_VERSION } = await import("../src/video-playbook.js");
  const frame = { frameId: "frame-0", timestampSeconds: 4 };
  const observation: import("../src/video-observer.js").VideoUnderstanding = {
    version: 1, playbookVersion: VIDEO_PLAYBOOK_VERSION,
    coverage: { mode: "complete_retained", retainedFrameCount: 1, observedFrameCount: 1, sampledTimestamps: [4], durationSeconds: 5, warnings: [] },
    items: [{ id: "item-1", name: "Useful holder", function: "Holds a load", actions: ["Grips"], visibleText: [], supportingFrames: [frame], representativeFrame: frame, uncertainties: [], resourceIntent: "none", resourceEvidence: "" }],
    transcriptRelevance: { kind: "unrelated", explanation: "Singing differs from objects", basis: "cross_modal_inference" },
    audio: { kind: "music_only", description: "Singing", basis: "audio_model", sampledRanges: [] }, representativeTimestampSeconds: 4, limitations: [],
  };
  const create = vi.fn().mockResolvedValue({ output_text: JSON.stringify({ title: "Useful demonstration", synopsis: "A demonstration of a holder.", whyUseful: null, takeaways: ["Useful holder is not shown."], topics: [], entities: [], recommendations: [], claimsNeedingVerification: [], evidence: [], classification: { primaryDomain: "Other", country: null, city: null, subcategory: "Other", secondaryTopics: [], confidence: 0.5 } }) });
  const media = { framePaths: ["private-path"], frames: [{ path: "private-path", timestampSeconds: 4 }], metadata: { comments: [], webpageUrl: "https://instagram.com/reel/test", uploader: null, description: null } } as unknown as ProcessedMedia;
  const result = await new Analyzer({ responses: { create } } as unknown as OpenAI, testConfig("/tmp/analyzer"), { observer: { observe: async () => observation } }).analyze(media, "Unrelated lyrics", null);
  expect(result.videoUnderstanding?.resources).toBeUndefined();
  expect(create).toHaveBeenCalledTimes(1);
  expect(create.mock.calls[0]?.[0]).not.toHaveProperty("tools");
  expect(result.takeaways).toContain("Useful holder: Holds a load");
  expect(result.takeaways).not.toContain("Useful holder is not shown.");
  expect(result.evidence).toContainEqual({ claim: "Useful holder: Holds a load", source: "frame", timestampSeconds: 4, quote: null });
  const request = create.mock.calls[0]?.[0];
  expect(request.input[0].content.every((part: { type: string }) => part.type === "input_text")).toBe(true);
  expect(JSON.stringify(request)).toContain("Useful holder");
  expect(JSON.stringify(request)).not.toContain("private-path");
  expect(JSON.stringify(request)).not.toContain("Unrelated lyrics");
  expect(JSON.stringify(request)).toContain("Omitted from summary context");
});

it.each([
  ["same names", ["Desk hook", "Desk hook"]],
  ["overlapping names", ["Phone stand", "Stand"]],
  ["more than eight items", Array.from({ length: 10 }, (_, index) => `Holder ${index}`)],
])("preserves all grounded functions with %s", async (_label, names) => {
  const { VIDEO_PLAYBOOK_VERSION } = await import("../src/video-playbook.js");
  const items = names.map((name, index) => {
    const frame = { frameId: `frame-${index}`, timestampSeconds: index };
    return { id: `item-${index}`, name, function: `Distinct function ${index}.`, actions: [], visibleText: [`${index + 1}/${names.length}`], supportingFrames: [frame], representativeFrame: frame, uncertainties: [], resourceIntent: "none" as const, resourceEvidence: "" };
  });
  const observation: import("../src/video-observer.js").VideoUnderstanding = {
    version: 1, playbookVersion: VIDEO_PLAYBOOK_VERSION,
    coverage: { mode: "complete_retained", retainedFrameCount: names.length, observedFrameCount: names.length, sampledTimestamps: names.map((_, i) => i), durationSeconds: names.length, warnings: [] },
    items, transcriptRelevance: { kind: "unrelated", explanation: "Music", basis: "cross_modal_inference" },
    audio: { kind: "music_only", description: "Music", basis: "audio_model", sampledRanges: [] }, representativeTimestampSeconds: 0, limitations: [],
  };
  const create = vi.fn().mockResolvedValue({ output_text: JSON.stringify({ title: "Inventory", synopsis: "Several items.", whyUseful: null, takeaways: ["Synthetic overview", `${names[0]} is not supplied.`], topics: [], entities: [], recommendations: [], claimsNeedingVerification: [], evidence: [], classification: { primaryDomain: "Other", country: null, city: null, subcategory: "Other", secondaryTopics: [], confidence: 0.5 } }) });
  const media = { framePaths: ["private-path"], frames: [{ path: "private-path", timestampSeconds: 0 }], metadata: { comments: [], webpageUrl: "https://instagram.com/reel/test", uploader: null, description: null } } as unknown as ProcessedMedia;
  const result = await new Analyzer({ responses: { create } } as unknown as OpenAI, testConfig("/tmp/analyzer"), { observer: { observe: async () => observation } }).analyze(media, "", null);
  for (const item of items) expect(result.takeaways.join("\n")).toContain(`${item.name}: ${item.function}`);
  expect(result.takeaways).toHaveLength(Math.min(names.length + 1, 8));
  expect(result.takeaways.join("\n")).not.toContain("not supplied");
});

it("groups distinct physical components under their observed numbered demonstration", async () => {
  const { VIDEO_PLAYBOOK_VERSION } = await import("../src/video-playbook.js");
  const items = ["Zipper connector", "Bottle ring"].map((name, index) => {
    const frame = { frameId: `frame-${index}`, timestampSeconds: index };
    return { id: `item-${index}`, name, function: `Component function ${index}.`, actions: [], visibleText: ["1/3"], supportingFrames: [frame], representativeFrame: frame, uncertainties: [], resourceIntent: "none" as const, resourceEvidence: "" };
  });
  const observation: import("../src/video-observer.js").VideoUnderstanding = {
    version: 1, playbookVersion: VIDEO_PLAYBOOK_VERSION,
    coverage: { mode: "complete_retained", retainedFrameCount: 2, observedFrameCount: 2, sampledTimestamps: [0, 1], durationSeconds: 2, warnings: [] },
    items, transcriptRelevance: { kind: "unrelated", explanation: "Music", basis: "cross_modal_inference" },
    audio: { kind: "music_only", description: "Music", basis: "audio_model", sampledRanges: [] }, representativeTimestampSeconds: 0, limitations: [],
  };
  const create = vi.fn().mockResolvedValue({ output_text: JSON.stringify({ title: "Bottle attachment", synopsis: "Parts assemble together.", whyUseful: null, takeaways: ["Zipper connector: incomplete model description"], topics: [], entities: [], recommendations: [], claimsNeedingVerification: [], evidence: [], classification: { primaryDomain: "Other", country: null, city: null, subcategory: "Other", secondaryTopics: [], confidence: 0.5 } }) });
  const media = { framePaths: ["private-path"], frames: [{ path: "private-path", timestampSeconds: 0 }], metadata: { comments: [], webpageUrl: "https://instagram.com/reel/test", uploader: null, description: null } } as unknown as ProcessedMedia;
  const result = await new Analyzer({ responses: { create } } as unknown as OpenAI, testConfig("/tmp/analyzer"), { observer: { observe: async () => observation } }).analyze(media, "", null);
  expect(result.takeaways).toEqual(["1/3 — Zipper connector: Component function 0. Bottle ring: Component function 1."]);
  expect(result.videoUnderstanding?.items).toHaveLength(2);
  expect(result.evidence).toHaveLength(2);
});
