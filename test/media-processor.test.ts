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
      const jpg = args.find((arg) => arg.endsWith(".jpg"))!;
      for (let i = 1; i <= (options.partial ? count - 1 : count); i++) {
        const name = String(i).padStart(6, "0");
        const value = options.values?.[start + i - 1] ?? 100;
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
        if (options.oversized)
          await truncate(jpg.replace("%06d", name), 5 * 1024 * 1024 + 1);
      }
    }
    return { stdout: "" };
  });
}
describe("media processor", () => {
  it("chooses a sharper near-duplicate within a run without moving its first anchor", async () => {
    const base = runner({ duration: 4, values: [100, 150, 150, 150] });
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
      0, 2, 3,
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
    expect(result.frames?.map((frame) => frame.timestampSeconds)).toEqual([
      0, 2,
    ]);
    expect(result.framePaths).toEqual(
      result.frames?.map((frame) => frame.path),
    );
    expect(run.mock.calls.map(([command]) => command)).toEqual([
      "ffprobe",
      "ffmpeg",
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
  });
  it("covers numeric timestamps beyond 999 and the entire maximum-duration grid", async () => {
    const result = await new MediaProcessor(runner({ duration: 1800 })).process(
      await fixture(),
    );
    expect(result.frames?.at(-1)?.timestampSeconds).toBe(1799);
    expect(
      result.frames?.some((frame) => frame.timestampSeconds === 1000),
    ).toBe(true);
    expect(result.frames!.map((frame) => frame.timestampSeconds)).toEqual([
      ...Array.from({ length: 180 }, (_, i) => i * 10),
      1799,
    ]);
  }, 30_000);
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
