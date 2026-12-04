import { describe, expect, it } from "vitest";
import { safeVideoProgressMessage } from "../src/activity.js";

describe("safe video progress messages", () => {
  it.each([
    ["video_frames:70:52:4", "Video frames: sampled 70, retained 52 at 4 fps"],
    ["video_frames:7200:0:0.25", "Video frames: sampled 7200, retained 0 at 0.25 fps"],
    ["video_observation:0:52", "Video observation: 0 of 52 frames observed"],
    ["video_observation:52:52", "Video observation: 52 of 52 frames observed"],
    ["video_audio:music_only", "Video audio: music only"],
    ["video_audio:speech", "Video audio: speech"],
    ["video_audio:speech_with_music", "Video audio: speech with music"],
    ["video_audio:silence", "Video audio: silence"],
    ["video_audio:unknown", "Video audio: unknown"],
    ["video_items:3", "Video knowledge: 3 grounded items"],
    ["video_items:0", "Video knowledge: 0 grounded items"],
    ["video_summary:ready", "Video summary ready"],
  ])("projects and revalidates %s", (token, copy) => {
    expect(safeVideoProgressMessage(token)).toBe(copy);
    expect(safeVideoProgressMessage(copy, "display")).toBe(copy);
    expect(safeVideoProgressMessage(token, "display")).toBeNull();
  });

  it.each([
    "video_frames:7201:1:1", "video_frames:1:2:1", "video_frames:1:1:4.1",
    "video_frames:1:1:0", "video_frames:1:1:-1", "video_frames:1:1:NaN",
    "video_frames:1:1:Infinity", "video_frames:1:1:1e0", "video_frames:01:1:1",
    "video_frames:1.5:1:1", "video_frames:1:1:1\n", "video_observation:2:1",
    "video_observation:-1:1", "video_observation:0:7201", "video_items:7201",
    "video_items:1.5", "video_items:3:/private/file", "video_audio:__proto__",
    "video_audio:music_only /private/file", "video_summary:ready raw model output",
    "Video knowledge: 7201 grounded items", "Video summary ready\nsecret=value",
    "Video frames: sampled 1, retained 2 at 1 fps",
  ])("redacts malformed or uncontrolled copy: %s", (value) => {
    expect(safeVideoProgressMessage(value)).toBeNull();
    expect(safeVideoProgressMessage(value, "display")).toBeNull();
  });
});
