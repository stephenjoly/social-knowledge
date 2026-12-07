import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type OpenAI from "openai";
import { describe, expect, it, vi } from "vitest";
import { Analyzer } from "../src/analyzer.js";
import { buildCuratedUnderstanding, VideoFrameCurator } from "../src/frame-curator.js";
import type { AnalysisResult, ProcessedMedia } from "../src/types.js";
import type { VideoUnderstanding } from "../src/video-observer.js";
import { VIDEO_PLAYBOOK_VERSION } from "../src/video-playbook.js";
import { testConfig } from "./helpers.js";

function sampleAnalysis(title = "Mexico City Restaurant Roundup"): Omit<AnalysisResult, "videoUnderstanding" | "frameGalleryId"> {
  return {
    title,
    synopsis: "Highlights standout restaurants in Mexico City.",
    whyUseful: "Quick shortlist of named restaurants.",
    takeaways: ["Abrasamar: Seafood spot.", "Comal Oculto: Traditional kitchen."],
    topics: ["restaurants", "Mexico City"],
    entities: [
      { name: "Abrasamar", type: "restaurant", location: "Mexico City", description: "Seafood", confidence: 0.95 },
      { name: "Comal Oculto", type: "restaurant", location: "Mexico City", description: "Mexican", confidence: 0.95 },
    ],
    recommendations: [],
    claimsNeedingVerification: [],
    evidence: [
      { claim: "Abrasamar: Seafood spot.", source: "frame", timestampSeconds: 2.5, quote: null },
      { claim: "Comal Oculto: Traditional kitchen.", source: "frame", timestampSeconds: 6.5, quote: null },
    ],
    classification: {
      primaryDomain: "Travel",
      country: "Mexico",
      city: "Mexico City",
      subcategory: "Restaurants",
      secondaryTopics: ["restaurants"],
      confidence: 0.92,
    },
  };
}

function sampleUnderstanding(): VideoUnderstanding {
  return {
    version: 1,
    playbookVersion: VIDEO_PLAYBOOK_VERSION,
    sampling: { framesPerSecond: 2, sampledFrameCount: 16, retainedFrameCount: 10 },
    coverage: {
      mode: "curated",
      retainedFrameCount: 10,
      scannedFrameCount: 10,
      observedFrameCount: 5,
      sampledTimestamps: [0.5, 2, 2.5, 6.5, 7.5],
      durationSeconds: 8,
      warnings: [],
    },
    items: [
      {
        id: "item-1",
        name: "Abrasamar",
        function: "Seafood restaurant in Mexico City",
        actions: [],
        visibleText: ["Abrasamar"],
        supportingFrames: [
          { frameId: "frame-2", timestampSeconds: 2 },
          { frameId: "frame-3", timestampSeconds: 2.5 },
        ],
        representativeFrame: { frameId: "frame-3", timestampSeconds: 2.5 },
        resourceIntent: "none",
        resourceEvidence: "",
        uncertainties: [],
      },
      {
        id: "item-2",
        name: "Comal Oculto",
        function: "Traditional Mexican kitchen",
        actions: [],
        visibleText: ["Comal Oculto"],
        supportingFrames: [{ frameId: "frame-7", timestampSeconds: 6.5 }],
        representativeFrame: { frameId: "frame-7", timestampSeconds: 6.5 },
        resourceIntent: "none",
        resourceEvidence: "",
        uncertainties: [],
      },
    ],
    transcriptRelevance: {
      kind: "relevant",
      explanation: "Narration introduces Mexico City restaurants.",
      basis: "cross_modal_inference",
    },
    audio: {
      kind: "speech",
      description: "Voiceover narration",
      basis: "audio_model",
      sampledRanges: [{ startSeconds: 0, durationSeconds: 8 }],
    },
    representativeTimestampSeconds: 2.5,
    limitations: [],
    frameCuration: {
      reelType: "visual_list",
      selectedFrames: [
        { timestampSeconds: 0.5, supports: "Intro shot" },
        { timestampSeconds: 2, supports: "Abrasamar angle 1" },
        { timestampSeconds: 2.5, supports: "Abrasamar" },
        { timestampSeconds: 6.5, supports: "Comal Oculto" },
        { timestampSeconds: 7.5, supports: "Outro wave" },
      ],
      droppedFrames: [
        // Stage-2a triage dropped 1.5 pointing at 2 (which Stage 3 will later prune in favor of 2.5!)
        { timestampSeconds: 1.5, stage: "triage", reason: "redundant", coveredByTimestampSeconds: 2 },
        // Stage-2a triage dropped 7 pointing at 7.5 (which Stage 3 will later mark unneeded!)
        { timestampSeconds: 7, stage: "triage", reason: "redundant", coveredByTimestampSeconds: 7.5 },
      ],
    },
  };
}

describe("Stage-3 post-synthesis frame curation", () => {
  it("prunes observed frames to 1 per distinct insight and remaps earlier triage pointers", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "frame-curator-"));
    try {
      const file = path.join(dir, "frame.jpg");
      await writeFile(file, "synthetic-jpeg");
      const media: ProcessedMedia = {
        workDir: dir,
        videoPath: path.join(dir, "video.mp4"),
        audioPath: null,
        thumbnailPath: null,
        framePaths: [file, file, file, file, file],
        frames: [0.5, 2, 2.5, 6.5, 7.5].map((timestampSeconds) => ({ path: file, timestampSeconds })),
        metadata: {
          id: "cdmx",
          platform: "instagram",
          title: null,
          description: null,
          uploader: null,
          uploaderUrl: null,
          webpageUrl: "https://instagram.com/reel/cdmx",
          uploadDate: null,
          durationSeconds: 8,
          comments: [],
        },
      };

      const create = vi.fn().mockResolvedValueOnce({
        output_text: JSON.stringify({
          reelType: "visual_list",
          selectedFrames: [
            { timestampSeconds: 2.5, supports: "Abrasamar restaurant overlay", coveredItemIds: ["item-1"] },
            { timestampSeconds: 6.5, supports: "Comal Oculto restaurant overlay", coveredItemIds: ["item-2"] },
          ],
          droppedFrames: [
            { timestampSeconds: 0.5, reason: "unneeded", coveredByTimestampSeconds: null },
            { timestampSeconds: 2, reason: "redundant", coveredByTimestampSeconds: 2.5 },
            { timestampSeconds: 7.5, reason: "unneeded", coveredByTimestampSeconds: null },
          ],
        }),
      });

      const curator = new VideoFrameCurator(() => ({ responses: { create } }) as unknown as OpenAI, "vision");
      const curated = await curator.curate({
        media,
        analysis: sampleAnalysis(),
        understanding: sampleUnderstanding(),
      });

      expect(curated.frameCuration?.selectedFrames).toEqual([
        { timestampSeconds: 2.5, supports: "Abrasamar restaurant overlay" },
        { timestampSeconds: 6.5, supports: "Comal Oculto restaurant overlay" },
      ]);
      // Stage-2a drop 1.5 (which pointed to 2) must now point directly to final kept frame 2.5.
      expect(curated.frameCuration?.droppedFrames).toContainEqual({
        timestampSeconds: 1.5,
        stage: "triage",
        reason: "redundant",
        coveredByTimestampSeconds: 2.5,
      });
      // Stage-2a drop 7 (which pointed to 7.5, pruned as unneeded) cleanly downgrades to unneeded.
      expect(curated.frameCuration?.droppedFrames).toContainEqual({
        timestampSeconds: 7,
        stage: "triage",
        reason: "unneeded",
        coveredByTimestampSeconds: null,
      });
      expect(curated.frameCuration?.droppedFrames).toContainEqual({
        timestampSeconds: 2,
        stage: "curation",
        reason: "redundant",
        coveredByTimestampSeconds: 2.5,
      });
      expect(curated.frameCuration?.droppedFrames).toContainEqual({
        timestampSeconds: 0.5,
        stage: "curation",
        reason: "unneeded",
        coveredByTimestampSeconds: null,
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("protects unmerged grounded items and distinct numbered sections from accidental omission", () => {
    const understanding = sampleUnderstanding();
    understanding.items[0]!.visibleText = ["1/2"];
    understanding.items[1]!.visibleText = ["2/2"];

    // Proposal mistakenly omits item-2 (section 2/2) without covering its itemId.
    const curated = buildCuratedUnderstanding(understanding, sampleAnalysis(), {
      reelType: "physical_demo",
      selectedFrames: [
        { timestampSeconds: 2.5, supports: "Section 1/2 — Abrasamar", coveredItemIds: ["item-1"] },
      ],
      droppedFrames: [
        { timestampSeconds: 6.5, reason: "unneeded", coveredByTimestampSeconds: null },
      ],
    });

    expect(curated.frameCuration?.selectedFrames.map((f) => f.timestampSeconds)).toEqual([2.5, 6.5]);
  });

  it("falls back deterministically to 1 cover frame for talking-head videos on curator failure", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "frame-curator-fallback-"));
    try {
      const file = path.join(dir, "frame.jpg");
      await writeFile(file, "synthetic-jpeg");
      const understanding: VideoUnderstanding = {
        ...sampleUnderstanding(),
        sampling: { framesPerSecond: 2, sampledFrameCount: 6, retainedFrameCount: 3 },
        coverage: {
          mode: "complete_retained",
          retainedFrameCount: 3,
          observedFrameCount: 3,
          sampledTimestamps: [0, 1, 2],
          durationSeconds: 3,
          warnings: [],
        },
        items: [],
        representativeTimestampSeconds: 1,
        frameCuration: undefined,
      };
      const media: ProcessedMedia = {
        workDir: dir,
        videoPath: path.join(dir, "video.mp4"),
        audioPath: null,
        thumbnailPath: null,
        framePaths: [file, file, file],
        frames: [0, 1, 2].map((timestampSeconds) => ({ path: file, timestampSeconds })),
        metadata: {
          id: "talk",
          platform: "instagram",
          title: null,
          description: null,
          uploader: null,
          uploaderUrl: null,
          webpageUrl: "https://instagram.com/reel/talk",
          uploadDate: null,
          durationSeconds: 3,
          comments: [],
        },
      };

      const create = vi.fn().mockRejectedValueOnce(new Error("transient timeout"));
      const curator = new VideoFrameCurator(() => ({ responses: { create } }) as unknown as OpenAI, "vision");
      const curated = await curator.curate({
        media,
        analysis: sampleAnalysis("Three interview closing questions"),
        understanding,
      });

      expect(curated.coverage.mode).toBe("curated");
      expect(curated.frameCuration?.selectedFrames).toEqual([
        { timestampSeconds: 1, supports: "Three interview closing questions" },
      ]);
      expect(curated.frameCuration?.droppedFrames).toHaveLength(2);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("routes Stage-3 curation through the injected vision curator without sending images to the text analysis client", async () => {
    const summaryCreate = vi.fn().mockResolvedValue({
      output_text: JSON.stringify({
        ...sampleAnalysis(),
        evidence: [],
      }),
    });
    const curate = vi.fn(async ({ understanding, analysis }) =>
      buildCuratedUnderstanding(understanding, analysis, {
        reelType: "visual_list",
        selectedFrames: [
          { timestampSeconds: 2.5, supports: "Abrasamar", coveredItemIds: ["item-1"] },
          { timestampSeconds: 6.5, supports: "Comal Oculto", coveredItemIds: ["item-2"] },
        ],
        droppedFrames: [
          { timestampSeconds: 0.5, reason: "unneeded", coveredByTimestampSeconds: null },
          { timestampSeconds: 2, reason: "redundant", coveredByTimestampSeconds: 2.5 },
          { timestampSeconds: 7.5, reason: "unneeded", coveredByTimestampSeconds: null },
        ],
      }),
    );

    const media = {
      framePaths: ["private-frame"],
      frames: [0.5, 2, 2.5, 6.5, 7.5].map((timestampSeconds) => ({ path: "private-frame", timestampSeconds })),
      metadata: {
        comments: [],
        webpageUrl: "https://instagram.com/reel/cdmx",
        uploader: null,
        description: null,
      },
    } as unknown as ProcessedMedia;

    const analyzer = new Analyzer(
      { responses: { create: summaryCreate } } as unknown as OpenAI,
      testConfig("/tmp/analyzer-curation"),
      {
        observer: { observe: async () => sampleUnderstanding() },
        frameCurator: { curate },
      },
    );

    const result = await analyzer.analyze(media, "Mexico City food tour", null);
    expect(summaryCreate).toHaveBeenCalledTimes(1);
    expect(
      summaryCreate.mock.calls[0]![0].input[0].content.every(
        (part: { type: string }) => part.type === "input_text",
      ),
    ).toBe(true);
    // Triage drop bloat must not pollute the text summary prompt.
    expect(JSON.stringify(summaryCreate.mock.calls[0]![0])).not.toContain("frameCuration");
    expect(curate).toHaveBeenCalledTimes(1);
    expect(result.videoUnderstanding?.frameCuration?.selectedFrames).toHaveLength(2);
  });
});
