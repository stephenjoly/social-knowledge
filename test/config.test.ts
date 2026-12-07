import { describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";

const required = { API_TOKEN: "test-token-that-is-at-least-24-characters" };

describe("loadConfig observation models", () => {
  it("defaults VIDEO_AUDIO_MODEL to gpt-audio-1.5", () => {
    expect(loadConfig(required).videoAudioModel).toBe("gpt-audio-1.5");
    expect(loadConfig(required).videoVisionModel).toBe("gpt-6-luna");
  });

  it("honors VIDEO_AUDIO_MODEL overrides", () => {
    expect(loadConfig({ ...required, VIDEO_AUDIO_MODEL: "custom-audio" }).videoAudioModel).toBe("custom-audio");
  });
});
