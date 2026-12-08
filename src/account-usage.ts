import path from "node:path";
import type { AiProviderId } from "./db.js";
import { usageTasks, type UsageTask } from "./types.js";

export type RecordedUsageModel = { provider: AiProviderId; model: string };

export type UsageGroup = {
  task: UsageTask;
  provider: AiProviderId | null;
  model: string | null;
  quantity: number | null;
  costNanoUsd: number | null;
  unpricedCount: number;
  callCount: number;
};

function estimate(groups: UsageGroup[]) {
  let knownNanoUsd: number | null = null;
  let unpricedCount = 0;
  for (const group of groups) {
    if (group.costNanoUsd !== null)
      knownNanoUsd = (knownNanoUsd ?? 0) + group.costNanoUsd;
    unpricedCount += group.unpricedCount;
  }
  const knownEstimatedUsd = knownNanoUsd === null ? null : knownNanoUsd / 1_000_000_000;
  return {
    estimatedUsd: unpricedCount ? null : knownEstimatedUsd,
    knownEstimatedUsd,
    unpricedCount,
  };
}

export function summarizeAiUsage(groups: UsageGroup[]) {
  const byModel = new Map<string, UsageGroup[]>();
  for (const group of groups) {
    if (!group.callCount) continue;
    const key = JSON.stringify([group.provider, group.model]);
    const current = byModel.get(key);
    if (current) current.push(group);
    else byModel.set(key, [group]);
  }
  const models = Array.from(byModel.values(), rows => ({
    provider: rows[0]!.provider,
    model: rows[0]!.model,
    tasks: usageTasks.filter(task => rows.some(row => row.task === task)),
    ...estimate(rows),
  })).sort((a, b) =>
    (b.knownEstimatedUsd ?? -1) - (a.knownEstimatedUsd ?? -1)
    || (a.model ?? "").localeCompare(b.model ?? "")
    || (a.provider ?? "").localeCompare(b.provider ?? ""),
  );

  return {
    hasActivity: groups.length > 0,
    ...estimate(groups),
    models,
    tasks: usageTasks.map(task => {
      const rows = groups.filter(group => group.task === task);
      return {
        task,
        quantity: rows.some(row => row.quantity === null)
          ? null
          : rows.reduce((total, row) => total + (row.quantity ?? 0), 0),
        ...estimate(rows),
      };
    }),
  };
}

type VideoFile = { sizeBytes: number; savedAt: string | null; shortEdgePixels: unknown };
export type StoredVideoFile = VideoFile & (
  { path: string; jobId: null; fileName: null } |
  { path: null; jobId: string; fileName: string }
);
export type StorageWeek = { start: string; end: string };

function resolutionBand(shortEdgePixels: unknown) {
  if (typeof shortEdgePixels !== "number" || !Number.isInteger(shortEdgePixels)
      || shortEdgePixels <= 0 || shortEdgePixels > 16384) return "unknown";
  if (shortEdgePixels >= 1080) return "1080-and-up";
  if (shortEdgePixels >= 720) return "720-to-1079";
  return "below-720";
}

function savedTime(value: string | null) {
  if (!value) return null;
  const time = Date.parse(value);
  return Number.isFinite(time) ? time : null;
}

export function summarizeVideoStorage(files: StoredVideoFile[], weeks: StorageWeek[], asOf: string) {
  const retained = new Map<string, VideoFile>();
  const published = new Map<string, VideoFile>();
  for (const file of files) {
    if (file.path === null) {
      retained.set(path.join(file.jobId, file.fileName), file);
      continue;
    }
    // A file can be published through several capture records. For a legacy
    // original the earliest recorded capture date is the best save evidence.
    const previous = published.get(file.path);
    const savedAt = savedTime(file.savedAt);
    const previousTime = savedTime(previous?.savedAt ?? null);
    published.set(file.path, {
      sizeBytes: Math.max(previous?.sizeBytes ?? 0, file.sizeBytes),
      savedAt: previousTime !== null && (savedAt === null || previousTime <= savedAt)
        ? previous!.savedAt : file.savedAt,
      shortEdgePixels: null,
    });
  }
  const publishedSources = new Set<string>();
  for (const [filePath, file] of published) {
    // Some captures reference the retained original of another job.
    const { dir, base } = path.parse(filePath);
    const key = path.join(path.basename(dir), base);
    publishedSources.add(key);
    const original = retained.get(key);
    if (!original) continue;
    file.savedAt = savedTime(original.savedAt) !== null ? original.savedAt : file.savedAt;
    file.shortEdgePixels = original.shortEdgePixels;
  }

  const originals = [...published.values(),
    ...Array.from(retained).filter(([key]) => !publishedSources.has(key)).map(([, file]) => file)];
  const history = weeks.map(week => ({ ...week, sizeBytes: 0 }));
  const starts = weeks.map(week => Date.parse(week.start));
  const cutoff = Date.parse(asOf);
  const bins = {
    "1080-and-up": { videoCount: 0, sizeBytes: 0 },
    "720-to-1079": { videoCount: 0, sizeBytes: 0 },
    "below-720": { videoCount: 0, sizeBytes: 0 },
    unknown: { videoCount: 0, sizeBytes: 0 },
  };
  const undated = { videoCount: 0, sizeBytes: 0 };
  let sizeBytes = 0;
  for (const file of originals) {
    const bytes = file.sizeBytes;
    sizeBytes += bytes;
    const bin = bins[resolutionBand(file.shortEdgePixels)];
    bin.videoCount++;
    bin.sizeBytes += bytes;
    const timestamp = savedTime(file.savedAt);
    if (timestamp === null) {
      undated.videoCount++;
      undated.sizeBytes += bytes;
    } else if (timestamp <= cutoff) {
      const index = starts.findLastIndex(start => timestamp >= start);
      if (index !== -1) history[index]!.sizeBytes += bytes;
    }
  }
  return { videoCount: originals.length, sizeBytes, weeks: history, resolutions: bins, undated };
}
