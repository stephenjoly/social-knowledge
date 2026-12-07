import type OpenAI from "openai";
import { zodTextFormat } from "openai/helpers/zod";
import { z } from "zod";
import type { AnalysisResult, ProcessedMedia } from "./types.js";
import {
  readPreviewBytes,
  reelTypeSchema,
  sectionMarkers,
  videoUnderstandingSchema,
  type FrameCuration,
  type ReelType,
  type VideoUnderstanding,
} from "./video-observer.js";
import { VIDEO_FRAME_CURATION_PLAYBOOK } from "./video-playbook.js";

const CURATION_MAX_OBSERVED_IMAGES = 60;
const CURATION_TIMEOUT_MS = 60_000;
const CURATION_BYTE_BUDGET = 40 * 1024 * 1024;

export interface CurateFramesInput {
  media: ProcessedMedia;
  analysis: Omit<AnalysisResult, "videoUnderstanding" | "frameGalleryId">;
  understanding: VideoUnderstanding;
}

export interface FrameCurator {
  curate(input: CurateFramesInput): Promise<VideoUnderstanding>;
}

const curationResponseSchema = z.object({
  reelType: reelTypeSchema,
  selectedFrames: z.array(z.object({
    timestampSeconds: z.number().finite().nonnegative(),
    supports: z.string().min(1).max(180),
    coveredItemIds: z.array(z.string().max(80)).max(20),
  }).strict()).min(1).max(CURATION_MAX_OBSERVED_IMAGES),
  droppedFrames: z.array(z.object({
    timestampSeconds: z.number().finite().nonnegative(),
    reason: z.enum(["redundant", "unneeded"]),
    coveredByTimestampSeconds: z.number().finite().nonnegative().nullable(),
  }).strict()).max(CURATION_MAX_OBSERVED_IMAGES),
}).strict();

function cleanLabel(text: string | undefined, fallback: string): string {
  const cleaned = (text ?? "").replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim();
  return (cleaned || fallback).slice(0, 180);
}

/**
 * Reconciles Stage-3 curation choices with Stage-2a triage drops and deterministic
 * item/section coverage guards so distinct grounded insights are never silently lost.
 */
export function buildCuratedUnderstanding(
  understanding: VideoUnderstanding,
  analysis: Omit<AnalysisResult, "videoUnderstanding" | "frameGalleryId">,
  proposal: {
    reelType: ReelType;
    selectedFrames: Array<{ timestampSeconds: number; supports: string; coveredItemIds: string[] }>;
    droppedFrames: Array<{ timestampSeconds: number; reason: "redundant" | "unneeded"; coveredByTimestampSeconds: number | null }>;
  },
): VideoUnderstanding {
  const observedTimestamps = understanding.coverage.sampledTimestamps;
  const observedSet = new Set(observedTimestamps);
  const selectedByTimestamp = new Map<number, { supports: string; coveredItemIds: Set<string> }>();

  for (const frame of proposal.selectedFrames) {
    if (!observedSet.has(frame.timestampSeconds)) continue;
    const existing = selectedByTimestamp.get(frame.timestampSeconds);
    if (existing) {
      for (const id of frame.coveredItemIds) existing.coveredItemIds.add(id);
      if (frame.supports.trim().length > existing.supports.length) {
        existing.supports = cleanLabel(frame.supports, existing.supports);
      }
    } else {
      selectedByTimestamp.set(frame.timestampSeconds, {
        supports: cleanLabel(frame.supports, "Key visual frame"),
        coveredItemIds: new Set(frame.coveredItemIds),
      });
    }
  }

  // Deterministic safeguard 1: every distinct numbered section (1/3, 2/3, ...) keeps its own frame.
  const sectionToItems = new Map<string, VideoUnderstanding["items"]>();
  for (const item of understanding.items) {
    const markers = sectionMarkers(item);
    if (markers.length === 1) {
      const list = sectionToItems.get(markers[0]!) ?? [];
      list.push(item);
      sectionToItems.set(markers[0]!, list);
    }
  }
  for (const [marker, sectionItems] of sectionToItems) {
    const hasSectionFrame = sectionItems.some(item =>
      selectedByTimestamp.has(item.representativeFrame.timestampSeconds),
    );
    if (!hasSectionFrame) {
      const primary = sectionItems[0]!;
      const ts = primary.representativeFrame.timestampSeconds;
      if (observedSet.has(ts)) {
        selectedByTimestamp.set(ts, {
          supports: cleanLabel(`${marker} — ${primary.name}`, primary.name),
          coveredItemIds: new Set(sectionItems.map(item => item.id)),
        });
      }
    }
  }

  // Deterministic safeguard 2: never silently drop a grounded item unless another selected frame
  // explicitly claims its itemId (duplicate-insight consolidation) or already holds its representative.
  const allCoveredIds = new Set<string>();
  for (const entry of selectedByTimestamp.values()) {
    for (const id of entry.coveredItemIds) allCoveredIds.add(id);
  }
  for (const item of understanding.items) {
    const ts = item.representativeFrame.timestampSeconds;
    if (selectedByTimestamp.has(ts) || allCoveredIds.has(item.id)) continue;
    if (observedSet.has(ts)) {
      selectedByTimestamp.set(ts, {
        supports: cleanLabel(item.name, "Key visual frame"),
        coveredItemIds: new Set([item.id]),
      });
      allCoveredIds.add(item.id);
    }
  }

  // Deterministic safeguard 3: never return an empty curated set.
  if (selectedByTimestamp.size === 0) {
    const fallbackTs = observedSet.has(understanding.representativeTimestampSeconds)
      ? understanding.representativeTimestampSeconds
      : observedTimestamps[0]!;
    selectedByTimestamp.set(fallbackTs, {
      supports: cleanLabel(understanding.items[0]?.name ?? analysis.title, "Cover frame"),
      coveredItemIds: new Set(understanding.items[0] ? [understanding.items[0].id] : []),
    });
  }

  const selectedFrames = [...selectedByTimestamp.entries()]
    .sort(([a], [b]) => a - b)
    .map(([timestampSeconds, entry]) => ({
      timestampSeconds,
      supports: entry.supports,
    }));
  const selectedSet = new Set(selectedFrames.map(frame => frame.timestampSeconds));

  // Build map of raw Stage-3 curation drop pointers to resolve chains cleanly.
  const rawCurationDrops = new Map<number, { reason: "redundant" | "unneeded"; coveredByTimestampSeconds: number | null }>();
  for (const drop of proposal.droppedFrames) {
    if (!observedSet.has(drop.timestampSeconds) || selectedSet.has(drop.timestampSeconds)) continue;
    rawCurationDrops.set(drop.timestampSeconds, {
      reason: drop.reason,
      coveredByTimestampSeconds: drop.coveredByTimestampSeconds,
    });
  }

  const resolveSelectedCover = (start: number | null): number | null => {
    let current = start;
    const visited = new Set<number>();
    while (current !== null && !visited.has(current)) {
      visited.add(current);
      if (selectedSet.has(current)) return current;
      const next = rawCurationDrops.get(current);
      if (!next || next.reason !== "redundant") return null;
      current = next.coveredByTimestampSeconds;
    }
    return null;
  };

  // Reconcile Stage-3 curation drops (observed timestamps not selected).
  const curationDrops: FrameCuration["droppedFrames"] = [];
  const curationDropTarget = new Map<number, number | null>();
  for (const timestampSeconds of observedTimestamps) {
    if (selectedSet.has(timestampSeconds)) continue;
    const raw = rawCurationDrops.get(timestampSeconds);
    if (raw?.reason === "redundant") {
      const target = resolveSelectedCover(raw.coveredByTimestampSeconds);
      if (target !== null) {
        curationDrops.push({
          timestampSeconds,
          stage: "curation",
          reason: "redundant",
          coveredByTimestampSeconds: target,
        });
        curationDropTarget.set(timestampSeconds, target);
        continue;
      }
    }
    curationDrops.push({
      timestampSeconds,
      stage: "curation",
      reason: "unneeded",
      coveredByTimestampSeconds: null,
    });
    curationDropTarget.set(timestampSeconds, null);
  }

  // Reconcile earlier Stage-2a triage drops so every redundant pointer targets a final selected frame.
  const priorTriageDrops = (understanding.frameCuration?.droppedFrames ?? []).filter(
    drop => drop.stage === "triage" && !observedSet.has(drop.timestampSeconds),
  );
  const triageDrops: FrameCuration["droppedFrames"] = [];
  for (const drop of priorTriageDrops) {
    if (drop.reason === "redundant" && drop.coveredByTimestampSeconds !== null) {
      const direct = selectedSet.has(drop.coveredByTimestampSeconds)
        ? drop.coveredByTimestampSeconds
        : (curationDropTarget.get(drop.coveredByTimestampSeconds) ?? null);
      if (direct !== null && selectedSet.has(direct)) {
        triageDrops.push({
          timestampSeconds: drop.timestampSeconds,
          stage: "triage",
          reason: "redundant",
          coveredByTimestampSeconds: direct,
        });
        continue;
      }
    }
    triageDrops.push({
      timestampSeconds: drop.timestampSeconds,
      stage: "triage",
      reason: "unneeded",
      coveredByTimestampSeconds: null,
    });
  }

  const droppedFrames = [...triageDrops, ...curationDrops].sort(
    (a, b) => a.timestampSeconds - b.timestampSeconds,
  );

  const isOverview =
    understanding.coverage.mode === "sampled_overview" ||
    understanding.coverage.mode === "curated_overview";
  const scannedFrameCount =
    understanding.coverage.scannedFrameCount ?? understanding.coverage.observedFrameCount;
  const representativeTimestampSeconds = selectedSet.has(understanding.representativeTimestampSeconds)
    ? understanding.representativeTimestampSeconds
    : selectedFrames[0]!.timestampSeconds;

  return videoUnderstandingSchema.parse({
    ...understanding,
    coverage: {
      ...understanding.coverage,
      mode: isOverview ? "curated_overview" : "curated",
      scannedFrameCount,
    },
    representativeTimestampSeconds,
    frameCuration: {
      reelType: proposal.reelType,
      selectedFrames,
      droppedFrames,
    },
  });
}

function deterministicFallbackProposal(
  understanding: VideoUnderstanding,
  analysis: Omit<AnalysisResult, "videoUnderstanding" | "frameGalleryId">,
): Parameters<typeof buildCuratedUnderstanding>[2] {
  const observedTimestamps = understanding.coverage.sampledTimestamps;
  const reelType: ReelType =
    understanding.frameCuration?.reelType ??
    (understanding.items.length === 0 ? "talking_head" : "mixed");

  if (understanding.items.length > 0) {
    const selectedByTs = new Map<number, { supports: string; coveredItemIds: string[] }>();
    const supportingToRep = new Map<number, number>();
    for (const item of understanding.items) {
      const repTs = item.representativeFrame.timestampSeconds;
      const markers = sectionMarkers(item);
      const label = markers.length === 1 ? `${markers[0]} — ${item.name}` : item.name;
      const existing = selectedByTs.get(repTs);
      if (existing) existing.coveredItemIds.push(item.id);
      else selectedByTs.set(repTs, { supports: cleanLabel(label, "Key visual frame"), coveredItemIds: [item.id] });
      for (const frame of item.supportingFrames) {
        if (!supportingToRep.has(frame.timestampSeconds)) {
          supportingToRep.set(frame.timestampSeconds, repTs);
        }
      }
    }
    const selectedFrames = [...selectedByTs.entries()]
      .sort(([a], [b]) => a - b)
      .map(([timestampSeconds, entry]) => ({ timestampSeconds, ...entry }));
    const selectedSet = new Set(selectedFrames.map(frame => frame.timestampSeconds));
    const droppedFrames = observedTimestamps
      .filter(ts => !selectedSet.has(ts))
      .map(timestampSeconds => {
        const cover = supportingToRep.get(timestampSeconds);
        return cover !== undefined && selectedSet.has(cover)
          ? { timestampSeconds, reason: "redundant" as const, coveredByTimestampSeconds: cover }
          : { timestampSeconds, reason: "unneeded" as const, coveredByTimestampSeconds: null };
      });
    return { reelType, selectedFrames, droppedFrames };
  }

  const coverTs = observedTimestamps.includes(understanding.representativeTimestampSeconds)
    ? understanding.representativeTimestampSeconds
    : observedTimestamps[0]!;
  return {
    reelType,
    selectedFrames: [{
      timestampSeconds: coverTs,
      supports: cleanLabel(analysis.title, "Cover frame"),
      coveredItemIds: [],
    }],
    droppedFrames: observedTimestamps
      .filter(ts => ts !== coverTs)
      .map(timestampSeconds => ({
        timestampSeconds,
        reason: reelType === "talking_head" ? ("redundant" as const) : ("unneeded" as const),
        coveredByTimestampSeconds: reelType === "talking_head" ? coverTs : null,
      })),
  };
}

export class VideoFrameCurator implements FrameCurator {
  constructor(
    private readonly client: () => OpenAI,
    private readonly model: string,
  ) {}

  async curate(input: CurateFramesInput): Promise<VideoUnderstanding> {
    const { media, analysis, understanding } = input;
    const observedTimestamps = understanding.coverage.sampledTimestamps;

    if (observedTimestamps.length <= 1 || observedTimestamps.length > CURATION_MAX_OBSERVED_IMAGES) {
      return buildCuratedUnderstanding(
        understanding,
        analysis,
        deterministicFallbackProposal(understanding, analysis),
      );
    }

    const frameByTimestamp = new Map((media.frames ?? []).map(frame => [frame.timestampSeconds, frame]));
    const observedFrames = observedTimestamps
      .map(timestampSeconds => frameByTimestamp.get(timestampSeconds))
      .filter((frame): frame is NonNullable<typeof frame> => Boolean(frame));

    if (observedFrames.length !== observedTimestamps.length) {
      return buildCuratedUnderstanding(
        understanding,
        analysis,
        deterministicFallbackProposal(understanding, analysis),
      );
    }

    try {
      const content: OpenAI.Responses.ResponseInputContent[] = [{
        type: "input_text",
        text: JSON.stringify({
          brief: {
            title: analysis.title,
            synopsis: analysis.synopsis,
            whyUseful: analysis.whyUseful,
            takeaways: analysis.takeaways,
            entities: analysis.entities.slice(0, 50).map(entity => ({
              name: entity.name,
              type: entity.type,
              description: entity.description,
            })),
            frameEvidence: analysis.evidence
              .filter(item => item.source === "frame")
              .slice(0, 60)
              .map(item => ({ claim: item.claim, timestampSeconds: item.timestampSeconds })),
          },
          audioKind: understanding.audio.kind,
          transcriptRelevance: understanding.transcriptRelevance.kind,
          initialReelType: understanding.frameCuration?.reelType ?? null,
          groundedItems: understanding.items.map(item => ({
            id: item.id,
            name: item.name,
            function: item.function,
            visibleText: item.visibleText.slice(0, 8),
            representativeTimestampSeconds: item.representativeFrame.timestampSeconds,
          })),
        }),
      }];

      let totalBytes = 0;
      for (const frame of observedFrames) {
        const bytes = await readPreviewBytes(media, frame);
        totalBytes += bytes.length;
        if (!bytes.length || bytes.length > 5 * 1024 * 1024 || totalBytes > CURATION_BYTE_BUDGET) {
          throw new Error("Frame curation image byte budget exceeded");
        }
        content.push(
          { type: "input_text", text: `TIMESTAMP_SECONDS=${frame.timestampSeconds}` },
          { type: "input_image", image_url: `data:image/jpeg;base64,${bytes.toString("base64")}`, detail: "low" },
        );
      }

      const response = await this.client().responses.create({
        model: this.model,
        store: false,
        instructions: VIDEO_FRAME_CURATION_PLAYBOOK,
        input: [{ role: "user", content }],
        max_output_tokens: 3000,
        text: { format: zodTextFormat(curationResponseSchema, "video_frame_curation") },
      }, { timeout: CURATION_TIMEOUT_MS, maxRetries: 1 });

      if (!response.output_text || response.status === "incomplete") {
        throw new Error("Frame curation returned incomplete output");
      }
      const parsed = curationResponseSchema.parse(JSON.parse(response.output_text));
      const observedSet = new Set(observedTimestamps);
      if (
        parsed.selectedFrames.some(frame => !observedSet.has(frame.timestampSeconds)) ||
        parsed.droppedFrames.some(frame => !observedSet.has(frame.timestampSeconds))
      ) {
        throw new Error("Frame curation returned an unsupplied timestamp");
      }

      return buildCuratedUnderstanding(understanding, analysis, parsed);
    } catch {
      return buildCuratedUnderstanding(
        understanding,
        analysis,
        deterministicFallbackProposal(understanding, analysis),
      );
    }
  }
}
