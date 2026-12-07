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

function paintPatch(
  target: RgbRaster,
  x0: number,
  y0: number,
  w: number,
  h: number,
  rgb: [number, number, number],
) {
  for (let y = y0; y < y0 + h; y++) {
    for (let x = x0; x < x0 + w; x++) {
      const i = (y * target.width + x) * 3;
      target.pixels[i] = rgb[0];
      target.pixels[i + 1] = rgb[1];
      target.pixels[i + 2] = rgb[2];
    }
  }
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

describe("noise-tolerant tiled RGB comparison", () => {
  it("suppresses exact duplicates and realistic H.264 quantization/ringing noise", () => {
    const a = raster(),
      b = raster();
    expect(areNearDuplicate(a, b)).toBe(true);
    // Mild global codec grain (+1) plus two isolated edge-ringing pixels (+28).
    b.pixels.fill(101);
    b.pixels[0] = 128;
    b.pixels[3] = 128;
    expect(areNearDuplicate(a, b)).toBe(true);
  });

  it("preserves small localized text glyphs and color-only badge changes", () => {
    const a = raster(),
      b = raster();
    // 2x2 high-contrast glyph stroke inside a single 16x16 tile.
    paintPatch(b, 4, 4, 2, 2, [140, 100, 100]);
    expect(areNearDuplicate(a, b)).toBe(false);

    // 2x2 color-only change (approx equal luminance, shifted R/G channels).
    const c = raster();
    paintPatch(c, 4, 4, 2, 2, [130, 85, 100]);
    expect(areNearDuplicate(a, c)).toBe(false);
  });

  it("vetoes local block changes even when global mean is tiny", () => {
    const a = raster(),
      b = raster();
    for (let y = 0; y < 16; y++)
      for (let x = 0; x < 16; x++) b.pixels[(y * 32 + x) * 3] = 110;
    expect(areNearDuplicate(a, b)).toBe(false);
  });

  it("detects accumulated drift against a retained reference and A/B/A recurrence", () => {
    const a = raster(100),
      minorNoise = raster(101),
      drifted = raster(102);
    expect(areNearDuplicate(a, minorNoise)).toBe(true);
    expect(areNearDuplicate(a, drifted)).toBe(false);
    expect(areNearDuplicate(drifted, a)).toBe(false);
  });

  it("does not equate darkness with duplication and scores edges only for tie breaking", () => {
    const a = raster(0),
      b = raster(0);
    paintPatch(b, 2, 2, 2, 2, [255, 255, 255]);
    expect(areNearDuplicate(a, b)).toBe(false);
    expect(frameQuality(b)).toBeGreaterThan(frameQuality(a));
  });
});
