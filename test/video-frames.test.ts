import { describe, expect, it } from "vitest";
import {
  areNearDuplicate,
  frameQuality,
  parsePpm,
  type RgbRaster,
} from "../src/video-frames.js";
function raster(value = 100): RgbRaster {
  return {
    width: 32,
    height: 32,
    pixels: new Uint8Array(32 * 32 * 3).fill(value),
  };
}
describe("bounded P6 parser", () => {
  it("supports comments and preserves a whitespace-valued first pixel", () => {
    const pixels = Buffer.from([10, 32, 13]);
    expect(
      parsePpm(Buffer.concat([Buffer.from("P6\n# RGB\n1 1\n255\n"), pixels]))
        .pixels,
    ).toEqual(pixels);
  });
  it.each([
    "P5\n1 1\n255\nabc",
    "P6\n0 1\n255\n",
    "P6\n1281 1\n255\n",
    "P6\n1 1\n256\nabc",
    "P6\n1 1\n255\nab",
    "P6\n1 1\n255\nabcd",
  ])("rejects malformed raster %j", (data) => {
    expect(() => parsePpm(Buffer.from(data))).toThrow();
  });
});
describe("conservative tiled RGB comparison", () => {
  it("suppresses exact duplicates and very small sparse codec noise", () => {
    const a = raster(),
      b = raster();
    expect(areNearDuplicate(a, b)).toBe(true);
    b.pixels[0] = 103;
    expect(areNearDuplicate(a, b)).toBe(true);
  });
  it("preserves one high-contrast text pixel and color-only change", () => {
    const a = raster(),
      b = raster();
    b.pixels[100] = 120;
    expect(areNearDuplicate(a, b)).toBe(false);
    b.pixels[100] = 100;
    b.pixels[0] = 130;
    b.pixels[1] = 85;
    expect(areNearDuplicate(a, b)).toBe(false);
  });
  it("vetoes local changes even when global mean is tiny", () => {
    const a = raster(),
      b = raster();
    for (let y = 0; y < 16; y++)
      for (let x = 0; x < 16; x++) b.pixels[(y * 32 + x) * 3] = 104;
    expect(areNearDuplicate(a, b)).toBe(false);
  });
  it("detects accumulated drift against a retained reference and A/B/A recurrence", () => {
    const a = raster(100),
      b = raster(101);
    expect(areNearDuplicate(a, b)).toBe(false);
    expect(areNearDuplicate(b, a)).toBe(false);
    expect(areNearDuplicate(a, raster(102))).toBe(false);
  });
  it("does not equate darkness with duplication and scores edges only for tie breaking", () => {
    const a = raster(0),
      b = raster(0);
    b.pixels[99] = 255;
    expect(areNearDuplicate(a, b)).toBe(false);
    expect(frameQuality(b)).toBeGreaterThan(frameQuality(a));
  });
});
