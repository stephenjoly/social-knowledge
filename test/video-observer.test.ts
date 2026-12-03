import { mkdtemp, writeFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type OpenAI from "openai";
import { describe, it, expect, vi } from "vitest";
import type { ProcessedMedia } from "../src/types.js";
import { VideoObserver, observationFrames } from "../src/video-observer.js";
import { VIDEO_PLAYBOOK_VERSION } from "../src/video-playbook.js";

function media(framePath: string, count: number): ProcessedMedia {
  return { workDir: "/tmp", videoPath: "/tmp/video", audioPath: null, thumbnailPath: null,
    framePaths: Array(count).fill(framePath), frames: Array.from({ length: count }, (_, timestampSeconds) => ({ path: framePath, timestampSeconds })),
    metadata: { id: "test", platform: "instagram", title: null, description: null, uploader: null, uploaderUrl: null, webpageUrl: "https://instagram.com/reel/test", uploadDate: null, durationSeconds: count, comments: [] } };
}
const audio = { kind: "music_only" as const, description: "Singing over music.", basis: "audio_model" as const, sampledRanges: [{ startSeconds: 0, durationSeconds: 10 }] };
function answer(frameId = "frame-0", timestampSeconds = 0) {
  const frame = { frameId, timestampSeconds };
  return { items: [{ id: "x", name: "Demonstrated object", function: "Secures a load", actions: ["Fastens"], visibleText: [], supportingFrames: [frame], representativeFrame: frame, uncertainties: [], resourceIntent: "none", resourceEvidence: "" }], transcriptRelevance: { kind: "unrelated", explanation: "Lyrics differ from demonstration" }, limitations: [] };
}
describe("VideoObserver", () => {
  it("covers short retained timeline in high-detail timestamped batches with lazy client", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "video-observer-"));
    try {
      const file = path.join(directory, "frame.jpg"); await writeFile(file, "synthetic-image");
      const create = vi.fn().mockResolvedValueOnce({ output_text: JSON.stringify(answer()) }).mockResolvedValueOnce({ output_text: JSON.stringify(answer("frame-24", 24)) }).mockResolvedValueOnce({ output_text: JSON.stringify({ supportingFrames: [{ frameId: "frame-0", timestampSeconds: 0 }, { frameId: "frame-24", timestampSeconds: 24 }], representativeFrame: { frameId: "frame-0", timestampSeconds: 0 }, resourceIntent: "none", resourceEvidence: "" }) });
      const client = vi.fn(() => ({ responses: { create } }) as unknown as OpenAI);
      const observer = new VideoObserver(client, "vision", { audioObserver: { observe: async () => audio } });
      expect(client).not.toHaveBeenCalled();
      const result = await observer.observe(media(file, 25), "Unrelated song");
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
    await expect(new VideoObserver(() => ({ responses: { create } }) as unknown as OpenAI, "vision").observe(media(file, 1), "")).rejects.toThrow("could not be visually verified");
  } finally { await rm(directory, { recursive: true, force: true }); }
});
