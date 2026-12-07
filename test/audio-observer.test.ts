import { describe, expect, it, vi } from "vitest";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type OpenAI from "openai";
import { AudioObserver, audioSampleRanges } from "../src/audio-observer.js";
import type { ProcessedMedia } from "../src/types.js";

describe("audio observation", () => {
  it("bounds listening while covering beginning, middle and end", () => {
    expect(audioSampleRanges(17)).toEqual([{ startSeconds: 0, durationSeconds: 17 }]);
    expect(audioSampleRanges(1800)).toEqual([0, 895, 1790].map(startSeconds => ({ startSeconds, durationSeconds: 10 })));
    expect(audioSampleRanges(null)).toEqual([{ startSeconds: 0, durationSeconds: 10 }]);
  });
  it("records heard music without turning lyrics into narration, and reports unavailable audio honestly", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "audio-observer-test-"));
    try {
      const media = { workDir: directory, audioPath: "synthetic.mp3", metadata: { durationSeconds: 17 } } as ProcessedMedia;
      const create = vi.fn().mockResolvedValue({ choices: [{ message: { content: JSON.stringify({ kind: "music_only", description: "Singing over a beat; no separate narration." }) } }] });
      const observer = new AudioObserver(() => ({ chat: { completions: { create } } }) as unknown as OpenAI, "test-audio", async args => { await writeFile(args.at(-1)!, "synthetic audio"); });
      expect(await observer.observe(media)).toMatchObject({ kind: "music_only", basis: "audio_model" });
      expect(create.mock.calls[0]![0]).toMatchObject({
        model: "test-audio",
        store: false,
        modalities: ["text"],
        max_completion_tokens: 350,
      });
      expect(create.mock.calls[0]![0].messages[0].content).toEqual(expect.arrayContaining([
        expect.objectContaining({ type: "input_audio", input_audio: expect.objectContaining({ format: "mp3" }) }),
      ]));
      create.mockRejectedValue(new Error("private provider diagnostic"));
      const failed = await observer.observe(media);
      expect(failed).toMatchObject({ kind: "unknown", basis: "unavailable" });
      expect(JSON.stringify(failed)).not.toContain("private provider");
      expect(await observer.observe({ ...media, audioPath: null })).toMatchObject({ basis: "no_audio" });
    } finally { await rm(directory, { recursive: true, force: true }); }
  });
});
