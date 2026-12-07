import { FRAME_GALLERY_MAX_EDGE } from "./frame-gallery.js";

export const VIDEO_FRAME_FILTER =
  "select='eq(n,0)+gte(t-prev_selected_t,15)',scale='min(1280,iw)':-2";

export function videoFrameArgs(
  videoPath: string,
  outputPath: string,
  maxFrames: number,
) {
  return [
    "-hide_banner",
    "-loglevel",
    "error",
    "-n",
    "-i",
    videoPath,
    "-vf",
    VIDEO_FRAME_FILTER,
    "-fps_mode",
    "vfr",
    "-frames:v",
    String(maxFrames),
    outputPath,
  ];
}

/** Comparison uses the same 1280-long-edge RGB image sent to vision, not a hash. */
export const MAX_FRAME_EDGE = 1280;
export const MAX_RASTER_BYTES = MAX_FRAME_EDGE * MAX_FRAME_EDGE * 3 + 1024;
export const FRAME_BATCH_SECONDS = 10;
export interface VideoFrame {
  path: string;
  timestampSeconds: number;
}
export interface RgbRaster {
  width: number;
  height: number;
  pixels: Uint8Array;
}

/** Strict bounded P6 parser. Consume exactly one delimiter: pixel 0 can be whitespace. */
export function parsePpm(data: Uint8Array): RgbRaster {
  if (data.length > MAX_RASTER_BYTES)
    throw new Error("Video raster exceeds byte limit");
  let offset = 0;
  const whitespace = (value: number) => [9, 10, 11, 12, 13, 32].includes(value);
  const token = () => {
    while (offset < data.length) {
      if (whitespace(data[offset]!)) {
        offset++;
        continue;
      }
      if (data[offset] === 35) {
        while (offset < data.length && data[offset] !== 10) offset++;
        continue;
      }
      break;
    }
    const start = offset;
    while (
      offset < data.length &&
      !whitespace(data[offset]!) &&
      data[offset] !== 35
    )
      offset++;
    if (offset === start || offset > 1024)
      throw new Error("Invalid video raster header");
    return Buffer.from(data.subarray(start, offset)).toString("ascii");
  };
  if (token() !== "P6") throw new Error("Expected RGB P6 video raster");
  const widthText = token();
  const heightText = token();
  const max = token();
  if (!/^\d+$/.test(widthText) || !/^\d+$/.test(heightText) || max !== "255")
    throw new Error("Invalid video raster dimensions or depth");
  const width = Number(widthText),
    height = Number(heightText);
  if (
    width < 1 ||
    height < 1 ||
    width > MAX_FRAME_EDGE ||
    height > MAX_FRAME_EDGE
  )
    throw new Error("Video raster dimensions exceed limit");
  if (!whitespace(data[offset]!))
    throw new Error("Missing video raster delimiter");
  // CRLF is one line delimiter; all following bytes belong to the raster.
  if (data[offset] === 13 && data[offset + 1] === 10) offset++;
  offset++;
  if (data.length - offset !== width * height * 3)
    throw new Error("Invalid video raster payload length");
  return { width, height, pixels: data.subarray(offset) };
}

/**
 * Conservative noise-tolerant local near-duplicate check, not semantic equality.
 * Tolerates H.264 quantization/ringing on static frames (global mean <=1.5/channel,
 * every 16x16 tile mean <=3/channel, and isolated sub-cluster edge noise), while
 * vetoing any localized high-contrast text, icon, or color-only change in a tile.
 * Changes below these limits or absent on the sampling grid cannot be guaranteed visible.
 */
export function areNearDuplicate(a: RgbRaster, b: RgbRaster): boolean {
  if (a.width !== b.width || a.height !== b.height) return false;
  let total = 0;
  for (let ty = 0; ty < a.height; ty += 16) {
    const yEnd = Math.min(ty + 16, a.height);
    for (let tx = 0; tx < a.width; tx += 16) {
      const xEnd = Math.min(tx + 16, a.width);
      let tile = 0;
      let pixels = 0;
      let highContrastPixels = 0;
      for (let y = ty; y < yEnd; y++) {
        for (let x = tx; x < xEnd; x++) {
          const i = (y * a.width + x) * 3;
          const d0 = Math.abs(a.pixels[i]! - b.pixels[i]!);
          const d1 = Math.abs(a.pixels[i + 1]! - b.pixels[i + 1]!);
          const d2 = Math.abs(a.pixels[i + 2]! - b.pixels[i + 2]!);
          tile += d0 + d1 + d2;
          pixels++;
          if (Math.max(d0, d1, d2) >= 24) highContrastPixels++;
        }
      }
      if (tile > pixels * 9) return false;
      const highContrastLimit = Math.max(4, Math.ceil(pixels * 0.015));
      if (highContrastPixels >= highContrastLimit) return false;
      total += tile;
    }
  }
  return total <= a.pixels.length * 1.5;
}

/** Edge energy only breaks ties inside an already-proven duplicate run. */
export function frameQuality(frame: RgbRaster): number {
  let energy = 0;
  for (let y = 1; y < frame.height; y++) {
    for (let x = 1; x < frame.width; x++) {
      const i = (y * frame.width + x) * 3;
      for (let c = 0; c < 3; c++) {
        energy += Math.abs(frame.pixels[i + c]! - frame.pixels[i - 3 + c]!);
        energy += Math.abs(
          frame.pixels[i + c]! - frame.pixels[i - frame.width * 3 + c]!,
        );
      }
    }
  }
  return energy;
}

export function sampleBatchArgs(input: {
  videoPath: string;
  outputDir: string;
  startSeconds: number;
  durationSeconds: number;
  sampleCount: number;
  framesPerSecond: number;
}): string[] {
  // ffmpeg normalizes native start_time and -ss already; resetting STARTPTS here
  // would shift sparse VFR frames after a seek and silently mislabel their times.
  const filter = `fps=${input.framesPerSecond}:start_time=0:round=up:eof_action=pass,scale=w='min(${MAX_FRAME_EDGE},iw)':h='min(${MAX_FRAME_EDGE},ih)':force_original_aspect_ratio=decrease,split=3[jpeg][rgb][gallery];[gallery]scale=w='min(${FRAME_GALLERY_MAX_EDGE},iw)':h='min(${FRAME_GALLERY_MAX_EDGE},ih)':force_original_aspect_ratio=decrease[thumbnail]`;
  return [
    "-hide_banner",
    "-loglevel",
    "error",
    "-n",
    "-threads",
    "1",
    "-ss",
    String(input.startSeconds),
    "-t",
    String(input.durationSeconds),
    "-i",
    input.videoPath,
    "-filter_complex_threads",
    "1",
    "-filter_complex",
    `[0:v:0]${filter}`,
    "-map",
    "[jpeg]",
    "-threads",
    "1",
    "-q:v",
    "2",
    "-frames:v",
    String(input.sampleCount),
    `${input.outputDir}/%06d.jpg`,
    "-map",
    "[thumbnail]",
    "-threads",
    "1",
    "-q:v",
    "6",
    "-frames:v",
    String(input.sampleCount),
    `${input.outputDir}/thumbnail-%06d.jpg`,
    "-map",
    "[rgb]",
    "-threads",
    "1",
    "-c:v",
    "ppm",
    "-pix_fmt",
    "rgb24",
    "-frames:v",
    String(input.sampleCount),
    `${input.outputDir}/%06d.ppm`,
  ];
}
