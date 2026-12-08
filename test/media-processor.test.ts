import {
  mkdtemp,
  readFile,
  readdir,
  rm,
  truncate,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  inspectStreamTopology,
  MediaProcessor,
  selectThumbnailPath,
} from "../src/media-processor.js";
import type { DownloadResult } from "../src/types.js";
const roots: string[] = [];
afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
  );
});
async function fixture(): Promise<DownloadResult> {
  const workDir = await mkdtemp(path.join(os.tmpdir(), "media-processor-"));
  roots.push(workDir);
  return {
    workDir,
    videoPath: path.join(workDir, "source.mp4"),
    thumbnailPath: null,
    metadata: {
      id: "video",
      platform: "facebook",
      title: null,
      description: null,
      uploader: null,
      uploaderUrl: null,
      webpageUrl: "https://www.facebook.com/reel/video",
      uploadDate: null,
      durationSeconds: 15,
      comments: [],
    },
  };
}
function runner(
  options: {
    duration?: unknown;
    audio?: boolean;
    empty?: boolean;
    malformed?: boolean;
    missing?: boolean;
    values?: number[];
    oversized?: boolean;
    partial?: boolean;
    thumbnailBytes?: number;
  } = {},
) {
  return vi.fn(async (command: string, args: string[]) => {
    if (command === "ffprobe")
      return {
        stdout: JSON.stringify({
          streams: [
            { codec_type: "video", width: 32, height: 32 },
            ...(options.audio ? [{ codec_type: "audio" }] : []),
          ],
          format: {
            duration: options.missing ? undefined : (options.duration ?? 3),
          },
        }),
      };
    const ppm = args.at(-1)!;
    if (ppm.endsWith(".ppm") && !options.empty) {
      const count = Number(args.at(-2));
      const start = Number(args[args.indexOf("-ss") + 1]);
      const fps = Number(
        args[args.indexOf("-filter_complex") + 1]!.match(/fps=(\d+)/)![1],
      );
      const jpg = args.find((arg) => arg.endsWith(".jpg"))!;
      for (let i = 1; i <= (options.partial ? count - 1 : count); i++) {
        const name = String(i).padStart(6, "0");
        const value = options.values?.[start * fps + i - 1] ?? 100;
        await writeFile(
          ppm.replace("%06d", name),
          options.malformed
            ? Buffer.from("bad")
            : Buffer.concat([
                Buffer.from("P6\n32 32\n255\n"),
                Buffer.alloc(32 * 32 * 3, value),
              ]),
        );
        await writeFile(jpg.replace("%06d", name), "jpeg");
        const thumbnail = args.find((arg) =>
          arg.endsWith("thumbnail-%06d.jpg"),
        );
        if (thumbnail && options.thumbnailBytes !== undefined) {
          const target = thumbnail.replace("%06d", name);
          await writeFile(target, "jpeg");
          await truncate(target, options.thumbnailBytes);
        }
        if (options.oversized)
          await truncate(jpg.replace("%06d", name), 5 * 1024 * 1024 + 1);
      }
    }
    return { stdout: "" };
  });
}
describe("media processor", () => {
  it("chooses a sharper near-duplicate within a run without moving its first anchor", async () => {
    const base = runner({
      duration: 4,
      values: [100, 150, 150, 150, 150, 150, 150, 150],
    });
    const run = async (command: string, args: string[]) => {
      const result = await base(command, args);
      const output = args.at(-1)!;
      if (output.endsWith(".ppm")) {
        const target = output.replace("%06d", "000003");
        const data = await readFile(target);
        data[data.length - 1] = 151;
        await writeFile(target, data);
      }
      return result;
    };
    const result = await new MediaProcessor(run).process(await fixture());
    expect(result.frames?.map((frame) => frame.timestampSeconds)).toEqual([
      0, 1, 3.5,
    ]);
    const samples = result.frameGallery!.frames;
    expect(samples.map((sample) => sample.reason)).toEqual([
      "anchor",
      "replaced_by_sharper",
      "sharper",
      "similar",
      "similar",
      "similar",
      "similar",
      "anchor",
    ]);
    expect(samples[1]?.relatedSampleId).toBe("sample-000002");
    expect(samples[2]?.relatedSampleId).toBe("sample-000001");
    expect(
      samples
        .filter((sample) => sample.retained)
        .map((sample) => sample.timestampSeconds),
    ).toEqual(result.frames!.map((frame) => frame.timestampSeconds));
  });

  it("retains a tiny high-contrast change at a fractional timestamp", async () => {
    const base = runner({ duration: 3 });
    const run = async (command: string, args: string[]) => {
      const result = await base(command, args);
      const output = args.at(-1)!;
      if (output.endsWith(".ppm")) {
        const target = output.replace("%06d", "000003");
        const data = await readFile(target);
        // Flip a 4-pixel high-contrast patch inside the final tile (still <0.4% of 32x32).
        for (let p = 0; p < 4; p++) data[data.length - 1 - p * 3] = 160;
        await writeFile(target, data);
      }
      return result;
    };
    const result = await new MediaProcessor(run).process(await fixture());
    expect(result.frames!.map((frame) => frame.timestampSeconds)).toEqual([
      0, 1, 1.5, 2.5,
    ]);
  });

  it("preserves downloaded thumbnail and falls back to first sample", () => {
    expect(selectThumbnailPath("source.webp", ["frame.jpg"])).toBe(
      "source.webp",
    );
    expect(selectThumbnailPath(null, ["frame.jpg"])).toBe("frame.jpg");
    expect(selectThumbnailPath(null, [])).toBeNull();
  });
  it("requires an unambiguous video topology", () => {
    expect(
      inspectStreamTopology('{"streams":[{"codec_type":"video"}]}'),
    ).toEqual({ hasAudio: false });
    for (const streams of [
      [],
      [{ codec_type: "audio" }],
      [{ codec_type: "video" }, {}],
      [{ codec_type: "video" }, { codec_type: "unknown" }],
    ])
      expect(() =>
        inspectStreamTopology(JSON.stringify({ streams })),
      ).toThrow();
  });
  it("populates both frame contracts, retaining first and final sample without audio", async () => {
    const download = await fixture(),
      run = runner();
    const result = await new MediaProcessor(run).process(download);
    expect(result.audioPath).toBeNull();
    expect(result.videoShortEdgePixels).toBe(32);
    expect(result.sampling).toEqual({
      framesPerSecond: 2,
      sampledFrameCount: 6,
      retainedFrameCount: 2,
    });
    expect(result.frames?.map((frame) => frame.timestampSeconds)).toEqual([
      0, 2.5,
    ]);
    expect(result.framePaths).toEqual(
      result.frames?.map((frame) => frame.path),
    );
    expect(result.frameGallery!.frames).toHaveLength(6);
    expect(
      result.frameGallery!.frames.every((sample) => !sample.thumbnailAvailable),
    ).toBe(true);
    expect(run.mock.calls.map(([command]) => command)).toEqual([
      "ffprobe",
      "ffmpeg",
    ]);
  });
  it.each([
    [0.2, 2, 1, 0],
    [0.5, 2, 1, 0],
    [0.51, 2, 2, 0.5],
    [10.3, 2, 21, 10],
    [10.6, 2, 22, 10.5],
    [119.9, 2, 240, 119.5],
    [120, 2, 240, 119.5],
    [120.01, 1, 121, 120],
  ])(
    "uses the bounded sampling grid for %s seconds",
    async (duration, fps, count, final) => {
      const run = runner({ duration });
      const result = await new MediaProcessor(run).process(await fixture());
      const times = result.frames!.map((frame) => frame.timestampSeconds);
      expect(result.sampling).toEqual({
        framesPerSecond: fps,
        sampledFrameCount: count,
        retainedFrameCount: times.length,
      });
      expect(times).toEqual([
        ...new Set([
          ...Array.from({ length: Math.ceil(duration / 10) }, (_, i) => i * 10),
          final,
        ]),
      ]);
      expect(new Set(result.framePaths).size).toBe(result.framePaths.length);
      expect(result.framePaths.at(-1)).toContain(
        String(count - 1).padStart(6, "0") + ".jpg",
      );
      const batches = run.mock.calls.filter(
        ([command]) => command === "ffmpeg",
      );
      expect(batches).toHaveLength(Math.ceil(duration / 10));
      for (const [index, [, args]] of batches.entries()) {
        expect(args[args.indexOf("-ss") + 1]).toBe(String(index * 10));
        expect(Number(args[args.indexOf("-t") + 1])).toBeLessThanOrEqual(10);
        expect(Number(args.at(-2))).toBe(
          Math.min(10 * fps, count - index * 10 * fps),
        );
        expect(args[args.indexOf("-filter_complex") + 1]).toContain(
          `fps=${fps}:`,
        );
      }
    },
  );

  it("preserves fractional changes and recurrence across a ten-second anchor", async () => {
    const values = Array<number>(24).fill(100);
    values[19] = 150;
    values[20] = 150;
    const result = await new MediaProcessor(
      runner({ duration: 12, values }),
    ).process(await fixture());
    expect(result.frames!.map((frame) => frame.timestampSeconds)).toEqual([
      0, 9.5, 10, 10.5, 11.5,
    ]);
  });

  it("extracts confirmed audio", async () => {
    const download = await fixture(),
      run = runner({ audio: true });
    const result = await new MediaProcessor(run).process(download);
    expect(result.audioPath).toBe(path.join(download.workDir, "audio.mp3"));
    expect(run.mock.calls[1]?.[1]).toContain("-vn");
  });
  it("covers the late tail and compares across batches while preserving changes and recurrence", async () => {
    const values = Array<number>(172).fill(100);
    values[9] = 150;
    values[10] = 150;
    values[169] = 200;
    values[170] = 100;
    const result = await new MediaProcessor(
      runner({ duration: 171.2, values }),
    ).process(await fixture());
    const times = result.frames!.map((frame) => frame.timestampSeconds);
    expect(times).toEqual([
      0, 9, 10, 11, 20, 30, 40, 50, 60, 70, 80, 90, 100, 110, 120, 130, 140,
      150, 160, 169, 170, 171,
    ]);
  });
  it.each([
    { duration: 1801 },
    { missing: true },
    { duration: "N/A" },
    { duration: 0 },
  ])(
    "rejects unknown/oversized actual duration %j before extraction",
    async (options) => {
      const run = runner(options);
      await expect(
        new MediaProcessor(run).process(await fixture()),
      ).rejects.toThrow(/duration/);
      expect(run).toHaveBeenCalledTimes(1);
    },
  );
  it("enforces configured duration and validates constructor limits", async () => {
    await expect(
      new MediaProcessor(runner({ duration: 4 }), {
        maxDurationSeconds: 3,
      }).process(await fixture()),
    ).rejects.toThrow(/duration/);
    expect(
      () => new MediaProcessor(undefined, { maxDurationSeconds: 1801 }),
    ).toThrow();
  });
  it.each([
    { empty: true },
    { malformed: true },
    { oversized: true },
    { partial: true },
  ])("cleans scratch and rejects invalid extraction %j", async (options) => {
    const download = await fixture();
    await expect(
      new MediaProcessor(runner(options)).process(download),
    ).rejects.toThrow();
    expect(
      (await readdir(download.workDir)).filter((file) =>
        file.startsWith(".frame-scratch"),
      ),
    ).toEqual([]);
    expect(await readdir(path.join(download.workDir, "frames"))).toEqual([]);
    expect(
      (await readdir(download.workDir)).filter((file) =>
        file.startsWith("frame-gallery-"),
      ),
    ).toEqual([]);
  });
  it("covers numeric timestamps beyond 999 and the entire maximum-duration grid", async () => {
    const result = await new MediaProcessor(
      runner({ duration: 1800, thumbnailBytes: 64 * 1024 }),
    ).process(await fixture());
    expect(result.frames?.at(-1)?.timestampSeconds).toBe(1799);
    expect(
      result.frames?.some((frame) => frame.timestampSeconds === 1000),
    ).toBe(true);
    expect(result.frames!.map((frame) => frame.timestampSeconds)).toEqual([
      ...Array.from({ length: 180 }, (_, i) => i * 10),
      1799,
    ]);
    expect(result.frameGallery!.frames).toHaveLength(1800);
    expect(
      result.frameGallery!.frames.filter((sample) => sample.thumbnailAvailable),
    ).toHaveLength(512);
    expect(await readdir(result.frameGallery!.directory)).toHaveLength(512);
  }, 30_000);
  it("keeps complete metadata when optional thumbnails exceed the file limit", async () => {
    const result = await new MediaProcessor(
      runner({ thumbnailBytes: 64 * 1024 + 1 }),
    ).process(await fixture());
    expect(result.frameGallery!.frames).toHaveLength(6);
    expect(
      result.frameGallery!.frames.every((sample) => !sample.thumbnailAvailable),
    ).toBe(true);
    expect(await readdir(result.frameGallery!.directory)).toEqual([]);
  });
  it("cleans already selected frames and gallery images after a later batch fails", async () => {
    const download = await fixture();
    const base = runner({ duration: 12, thumbnailBytes: 1024 });
    const run = async (command: string, args: string[]) => {
      if (command === "ffmpeg" && args[args.indexOf("-ss") + 1] === "10")
        throw new Error("synthetic extraction failure");
      return base(command, args);
    };
    await expect(new MediaProcessor(run).process(download)).rejects.toThrow(
      "synthetic extraction failure",
    );
    expect(await readdir(path.join(download.workDir, "frames"))).toEqual([]);
    expect(
      (await readdir(download.workDir)).filter((file) =>
        /^(frame-gallery-|\.frame-scratch-)/.test(file),
      ),
    ).toEqual([]);
  });
  it("enforces a total timeout even for a hanging injected runner", async () => {
    const download = await fixture();
    vi.useFakeTimers();
    const pending = new MediaProcessor(() => new Promise(() => {})).process(
      download,
    );
    const rejection = expect(pending).rejects.toThrow("total timeout");
    await vi.advanceTimersByTimeAsync(600_001);
    await rejection;
  });
});
