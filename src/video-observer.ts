import { readFile } from "node:fs/promises";
import path from "node:path";
import type OpenAI from "openai";
import { zodTextFormat } from "openai/helpers/zod";
import { z } from "zod";
import type { ProcessedMedia, VideoProgressCallback } from "./types.js";
import { audioObservationSchema, type AudioObservation } from "./audio-observer.js";
import {
  VIDEO_DUPLICATE_PLAYBOOK,
  VIDEO_OBSERVATION_PLAYBOOK,
  VIDEO_PLAYBOOK_VERSION,
  VIDEO_REPRESENTATIVE_PLAYBOOK,
  VIDEO_RESOURCE_INTENT_PLAYBOOK,
  VIDEO_TRIAGE_PLAYBOOK,
} from "./video-playbook.js";
import { videoResourceSearchResultSchema } from "./video-resource-search.js";

export const TRIAGE_MIN_CANDIDATES = 9;
export const TRIAGE_WINDOW_SIZE = 48;
const VERIFICATION_CONCURRENCY = 4;

const frameSchema = z.object({ frameId: z.string().max(40), timestampSeconds: z.number().finite().nonnegative() }).strict();

export const reelTypeSchema = z.enum([
  "visual_list",
  "tutorial_slides",
  "physical_demo",
  "talking_head",
  "narrative_broll",
  "mixed",
]);
export type ReelType = z.infer<typeof reelTypeSchema>;

export const curatedSelectedFrameSchema = z.object({
  timestampSeconds: z.number().finite().nonnegative(),
  supports: z.string().min(1).max(180),
}).strict();

export const curatedDroppedFrameSchema = z.object({
  timestampSeconds: z.number().finite().nonnegative(),
  stage: z.enum(["triage", "curation"]),
  reason: z.enum(["redundant", "unneeded"]),
  coveredByTimestampSeconds: z.number().finite().nonnegative().nullable(),
}).strict();

export const frameCurationSchema = z.object({
  reelType: reelTypeSchema,
  selectedFrames: z.array(curatedSelectedFrameSchema).min(1).max(240),
  droppedFrames: z.array(curatedDroppedFrameSchema).max(1800),
}).strict();
export type FrameCuration = z.infer<typeof frameCurationSchema>;

export const videoItemSchema = z.object({
  id: z.string().min(1).max(80), name: z.string().min(1).max(200),
  function: z.string().max(1500), actions: z.array(z.string().max(500)).max(200),
  visibleText: z.array(z.string().max(500)).max(200),
  supportingFrames: z.array(frameSchema).min(1).max(240), representativeFrame: frameSchema,
  resourceIntent: z.enum(["printable_model", "none"]), resourceEvidence: z.string().max(1000),
  uncertainties: z.array(z.string().max(500)).max(200),
}).strict();

const representativeSchema = z.object({
  supportingFrames: z.array(frameSchema).max(9), representativeFrame: frameSchema.nullable(),
  resourceIntent: z.enum(["printable_model", "none"]), resourceEvidence: z.string().max(1000),
}).strict();

const duplicateSchema = z.object({ sameItem: z.boolean() }).strict();

const relevanceSchema = z.object({
  kind: z.enum(["relevant", "unrelated", "mixed", "uncertain"]), explanation: z.string().max(1500),
}).strict();

const triageWindowSchema = z.object({
  reelType: reelTypeSchema,
  selectedFrames: z.array(z.object({
    frameId: z.string().max(40),
    timestampSeconds: z.number().finite().nonnegative(),
    why: z.string().min(1).max(200),
    coversStartSeconds: z.number().finite().nonnegative().nullable(),
    coversEndSeconds: z.number().finite().nonnegative().nullable(),
  }).strict()).max(TRIAGE_WINDOW_SIZE),
}).strict();

// Ten observation batches may each contribute twenty distinct details. Keep the
// model-call bounds smaller than the persisted aggregation bounds, without losing
// late actions or failing on independently valid batches.
const batchItemSchema = videoItemSchema.extend({
  actions: z.array(z.string().max(500)).max(20),
  visibleText: z.array(z.string().max(500)).max(20),
  uncertainties: z.array(z.string().max(500)).max(20),
});
const batchSchema = z.object({
  items: z.array(batchItemSchema).max(40),
  transcriptRelevance: relevanceSchema,
  limitations: z.array(z.string().max(500)).max(30),
}).strict();

const samplingSchema = z.object({
  framesPerSecond: z.number().finite().positive().max(120),
  sampledFrameCount: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  retainedFrameCount: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
}).strict();

export const videoUnderstandingSchema = z.object({
  version: z.literal(1),
  playbookVersion: z.enum(["video-understanding/1", "video-understanding/2", VIDEO_PLAYBOOK_VERSION]),
  sampling: samplingSchema.optional(),
  coverage: z.object({
    mode: z.enum(["complete_retained", "sampled_overview", "curated", "curated_overview"]),
    retainedFrameCount: z.number().int().positive(),
    scannedFrameCount: z.number().int().positive().max(240).optional(),
    observedFrameCount: z.number().int().positive().max(240),
    sampledTimestamps: z.array(z.number().finite().nonnegative()).min(1).max(240),
    durationSeconds: z.number().finite().nonnegative().nullable(),
    warnings: z.array(z.string().max(1000)).max(20),
  }).strict(),
  items: z.array(videoItemSchema).max(400),
  transcriptRelevance: relevanceSchema.extend({ explanation: z.string().max(15_009), basis: z.literal("cross_modal_inference") }).strict(),
  audio: audioObservationSchema,
  representativeTimestampSeconds: z.number().finite().nonnegative(),
  limitations: z.array(z.string().max(1000)).max(440),
  resources: videoResourceSearchResultSchema.optional(),
  frameCuration: frameCurationSchema.optional(),
}).strict().superRefine((value, context) => {
  const timestamps = new Set(value.coverage.sampledTimestamps);
  const fail = (message: string) => context.addIssue({ code: z.ZodIssueCode.custom, message });
  if (value.coverage.observedFrameCount !== value.coverage.sampledTimestamps.length || value.coverage.retainedFrameCount < value.coverage.observedFrameCount) fail("Invalid coverage counts");
  if (value.coverage.scannedFrameCount !== undefined && (value.coverage.scannedFrameCount < value.coverage.observedFrameCount || value.coverage.scannedFrameCount > value.coverage.retainedFrameCount)) fail("Invalid scanned coverage counts");
  if (value.sampling && (value.sampling.retainedFrameCount !== value.coverage.retainedFrameCount || value.sampling.sampledFrameCount < value.sampling.retainedFrameCount)) fail("Invalid sampling counts");
  if ((value.coverage.mode === "sampled_overview" || value.coverage.mode === "curated_overview") && !value.coverage.warnings.length) fail("Sampled overview requires coverage warning");
  if (!timestamps.has(value.representativeTimestampSeconds)) fail("Overall representative must reference observed timestamp");
  const ids = new Set<string>();
  for (const item of value.items) {
    if (ids.has(item.id)) fail("Duplicate observed item ID"); ids.add(item.id);
    if (item.supportingFrames.some(frame => !timestamps.has(frame.timestampSeconds))) fail("Item must reference observed timestamps");
    if (!item.supportingFrames.some(frame => frame.frameId === item.representativeFrame.frameId && frame.timestampSeconds === item.representativeFrame.timestampSeconds)) fail("Representative must support its item");
    if (item.resourceIntent === "printable_model" && !item.resourceEvidence.trim()) fail("Printable intent requires explicit evidence");
  }
  if (value.resources?.resources.some(resource => !ids.has(resource.itemId))) fail("Resource must reference observed item");
  if (value.frameCuration) {
    const selectedSet = new Set<number>();
    let previous = -1;
    for (const selected of value.frameCuration.selectedFrames) {
      if (!timestamps.has(selected.timestampSeconds)) fail("Curated selection must reference observed timestamp");
      if (selectedSet.has(selected.timestampSeconds) || selected.timestampSeconds <= previous) fail("Curated selections must be strictly chronological and unique");
      selectedSet.add(selected.timestampSeconds);
      previous = selected.timestampSeconds;
    }
    const droppedSet = new Set<number>();
    for (const dropped of value.frameCuration.droppedFrames) {
      if (selectedSet.has(dropped.timestampSeconds) || droppedSet.has(dropped.timestampSeconds)) fail("Dropped frame timestamp must be unique and not selected");
      droppedSet.add(dropped.timestampSeconds);
      if (dropped.stage === "curation" && !timestamps.has(dropped.timestampSeconds)) fail("Curation-dropped frame must reference observed timestamp");
      if (dropped.stage === "triage" && timestamps.has(dropped.timestampSeconds)) fail("Triage-dropped frame must not be in observed timestamps");
      if (dropped.reason === "redundant") {
        if (dropped.coveredByTimestampSeconds === null || !selectedSet.has(dropped.coveredByTimestampSeconds)) fail("Redundant frame must reference a selected frame");
      } else if (dropped.coveredByTimestampSeconds !== null) {
        fail("Unneeded frame must not reference a covering frame");
      }
    }
  }
});

export type VideoUnderstanding = z.infer<typeof videoUnderstandingSchema>;
export interface VisualObserver { observe(media: ProcessedMedia, transcript: string, onProgress?: VideoProgressCallback): Promise<VideoUnderstanding> }

// Only standalone readable section markers qualify. Multiple markers on an item
// are ambiguous, so they must not establish an identity for name-based merging.
export function sectionMarkers(item: Pick<VideoUnderstanding["items"][number], "visibleText">): string[] {
  return [...new Set(item.visibleText.flatMap(text => {
    const match = /^(?:section\s+)?([1-9]\d{0,2})\s*\/\s*([1-9]\d{0,2})$/i.exec(text.trim());
    if (!match) return [];
    const ordinal = Number(match[1]), total = Number(match[2]);
    return ordinal <= total && total <= 400 ? [`${ordinal}/${total}`] : [];
  }))];
}

/** Prefer the 384px gallery thumbnail for low-detail triage/curation; fall back to full frame. */
export async function readPreviewBytes(
  media: ProcessedMedia,
  frame: { path: string; timestampSeconds: number },
): Promise<Buffer> {
  const gallery = media.frameGallery;
  if (gallery) {
    const sample = gallery.frames.find(
      candidate => candidate.timestampSeconds === frame.timestampSeconds && candidate.thumbnailAvailable,
    );
    if (sample && /^sample-\d{6}$/.test(sample.sampleId)) {
      try {
        const bytes = await readFile(path.join(gallery.directory, `${sample.sampleId}.jpg`));
        if (bytes.length > 0 && bytes.length <= 5 * 1024 * 1024) return bytes;
      } catch {
        // Fall through to full-resolution frame path.
      }
    }
  }
  return readFile(frame.path);
}

/** Chronological, evenly distributed selection; never a front-only truncation. */
export function observationFrames(media: ProcessedMedia) {
  if (!media.frames?.length) throw new Error("Video observation requires explicit sampled frame timestamps");
  const frames = media.frames
    .map((frame, index) => ({ ...frame, frameId: `frame-${index}` }));
  if (!frames.length) throw new Error("Video observation requires retained frames");
  if (frames.some((frame, index) => !Number.isFinite(frame.timestampSeconds) || frame.timestampSeconds < 0 || (index > 0 && frame.timestampSeconds <= frames[index - 1]!.timestampSeconds)))
    throw new Error("Video frame timestamps must be finite and strictly chronological");
  const selected = frames.length <= 240 ? frames : Array.from({ length: 240 }, (_, index) => frames[Math.round(index * (frames.length - 1) / 239)]!);
  return { selected, retainedCount: frames.length };
}

function dominantReelType(types: ReelType[]): ReelType {
  if (!types.length) return "mixed";
  const unique = new Set(types);
  if (unique.size === 1) return types[0]!;
  for (const priority of ["visual_list", "tutorial_slides", "physical_demo", "mixed", "narrative_broll", "talking_head"] as const) {
    if (unique.has(priority)) return priority;
  }
  return "mixed";
}

function cleanLabel(text: string | undefined, fallback: string): string {
  const trimmed = (text ?? "").replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim();
  return (trimmed || fallback).slice(0, 180);
}

interface TriageResult {
  applied: boolean;
  reelType: ReelType;
  selected: Array<{ path: string; timestampSeconds: number; frameId: string }>;
  reasonsByFrameId: Map<string, string>;
  dropped: Array<{ timestampSeconds: number; stage: "triage"; reason: "redundant" | "unneeded"; coveredByTimestampSeconds: number | null }>;
  fallbackNote: string | null;
}

export class VideoObserver implements VisualObserver {
  private readonly triageMinCandidates: number;

  constructor(
    private readonly client: () => OpenAI,
    private readonly model: string,
    private readonly options: {
      audioObserver?: { observe(media: ProcessedMedia): Promise<AudioObservation> };
      triageMinCandidates?: number;
    } = {},
  ) {
    this.triageMinCandidates = options.triageMinCandidates ?? TRIAGE_MIN_CANDIDATES;
  }

  private async runTriage(
    media: ProcessedMedia,
    candidates: Array<{ path: string; timestampSeconds: number; frameId: string }>,
    transcript: string,
    audio: AudioObservation,
  ): Promise<TriageResult> {
    if (candidates.length < this.triageMinCandidates) {
      return {
        applied: false,
        reelType: "mixed",
        selected: candidates,
        reasonsByFrameId: new Map(),
        dropped: [],
        fallbackNote: null,
      };
    }

    const totalWindows = Math.ceil(candidates.length / TRIAGE_WINDOW_SIZE);
    const deadline = Date.now() + 180_000;
    let totalBytes = 0;
    const selectedById = new Map<string, string>();
    const coverageRanges: Array<{ targetTimestamp: number; startSeconds: number; endSeconds: number }> = [];
    const reelTypes: ReelType[] = [];

    try {
      for (let offset = 0; offset < candidates.length; offset += TRIAGE_WINDOW_SIZE) {
        const windowFrames = candidates.slice(offset, offset + TRIAGE_WINDOW_SIZE);
        const supplied = new Map(windowFrames.map(frame => [frame.frameId, frame.timestampSeconds]));
        const content: OpenAI.Responses.ResponseInputContent[] = [{
          type: "input_text",
          text: JSON.stringify({
            playbookVersion: VIDEO_PLAYBOOK_VERSION,
            transcript,
            sourceDescription: media.metadata.description,
            audio,
            window: offset / TRIAGE_WINDOW_SIZE + 1,
            totalWindows,
            windowRangeSeconds: [windowFrames[0]!.timestampSeconds, windowFrames.at(-1)!.timestampSeconds],
            totalCandidates: candidates.length,
            durationSeconds: media.metadata.durationSeconds,
          }),
        }];
        for (const frame of windowFrames) {
          const bytes = await readPreviewBytes(media, frame);
          totalBytes += bytes.length;
          if (!bytes.length || bytes.length > 5 * 1024 * 1024 || totalBytes > 50 * 1024 * 1024) {
            throw new Error("Video triage image byte budget exceeded");
          }
          content.push(
            { type: "input_text", text: `FRAME_ID=${frame.frameId} TIMESTAMP_SECONDS=${frame.timestampSeconds}` },
            { type: "input_image", image_url: `data:image/jpeg;base64,${bytes.toString("base64")}`, detail: "low" },
          );
        }
        const remaining = deadline - Date.now();
        if (remaining <= 0) throw new Error("Video triage deadline exceeded");
        const response = await this.client().responses.create({
          model: this.model,
          store: false,
          instructions: VIDEO_TRIAGE_PLAYBOOK,
          input: [{ role: "user", content }],
          max_output_tokens: 4000,
          text: { format: zodTextFormat(triageWindowSchema, "video_triage") },
        }, { timeout: Math.min(60_000, remaining), maxRetries: 1 });
        if (!response.output_text || response.status === "incomplete") {
          throw new Error("Video triage returned incomplete output");
        }
        const parsed = triageWindowSchema.parse(JSON.parse(response.output_text));
        reelTypes.push(parsed.reelType);
        for (const item of parsed.selectedFrames) {
          const canonicalTimestamp = supplied.get(item.frameId);
          if (canonicalTimestamp === undefined || Math.abs(canonicalTimestamp - item.timestampSeconds) > 0.6) {
            throw new Error("Video triage returned an unsupplied frame reference");
          }
          selectedById.set(item.frameId, item.why);
          if (
            item.coversStartSeconds !== null &&
            item.coversEndSeconds !== null &&
            item.coversEndSeconds >= item.coversStartSeconds
          ) {
            coverageRanges.push({
              targetTimestamp: canonicalTimestamp,
              startSeconds: item.coversStartSeconds,
              endSeconds: item.coversEndSeconds,
            });
          }
        }
      }

      const reelType = dominantReelType(reelTypes);
      let selected = candidates.filter(frame => selectedById.has(frame.frameId));
      if (!selected.length) {
        if (
          (reelType === "talking_head" || reelType === "narrative_broll") &&
          (audio.kind === "speech" || audio.kind === "speech_with_music" || audio.kind === "unknown") &&
          transcript.trim().length > 0
        ) {
          const cover = candidates[Math.min(1, candidates.length - 1)]!;
          selectedById.set(cover.frameId, "Cover frame");
          selected = [cover];
        } else {
          throw new Error("Video triage selected zero visual candidates");
        }
      }

      const selectedIds = new Set(selected.map(frame => frame.frameId));
      const dropped: TriageResult["dropped"] = [];
      for (const candidate of candidates) {
        if (selectedIds.has(candidate.frameId)) continue;
        // Prefer the nearest selected frame whose declared coverage span contains this timestamp.
        let bestTarget: number | null = null;
        let bestDistance = Number.POSITIVE_INFINITY;
        for (const range of coverageRanges) {
          if (
            candidate.timestampSeconds >= range.startSeconds &&
            candidate.timestampSeconds <= range.endSeconds
          ) {
            const distance = Math.abs(candidate.timestampSeconds - range.targetTimestamp);
            if (distance < bestDistance) {
              bestDistance = distance;
              bestTarget = range.targetTimestamp;
            }
          }
        }
        if (bestTarget !== null) {
          dropped.push({
            timestampSeconds: candidate.timestampSeconds,
            stage: "triage",
            reason: "redundant",
            coveredByTimestampSeconds: bestTarget,
          });
        } else {
          dropped.push({
            timestampSeconds: candidate.timestampSeconds,
            stage: "triage",
            reason: "unneeded",
            coveredByTimestampSeconds: null,
          });
        }
      }

      return {
        applied: true,
        reelType,
        selected,
        reasonsByFrameId: selectedById,
        dropped,
        fallbackNote: null,
      };
    } catch {
      return {
        applied: false,
        reelType: "mixed",
        selected: candidates,
        reasonsByFrameId: new Map(),
        dropped: [],
        fallbackNote: "Holistic frame triage fell back to direct observation of candidate frames.",
      };
    }
  }

  async observe(media: ProcessedMedia, transcript: string, onProgress?: VideoProgressCallback): Promise<VideoUnderstanding> {
    const { selected: candidates, retainedCount } = observationFrames(media);
    const audio = audioObservationSchema.parse(this.options.audioObserver ? await this.options.audioObserver.observe(media) : {
      kind: "unknown", description: "Audio classification unavailable.", basis: "unavailable", sampledRanges: [],
    });
    onProgress?.({ kind: "audio", classification: audio.kind });

    const triage = await this.runTriage(media, candidates, transcript, audio);
    const selected = triage.selected;

    const batches: Array<z.infer<typeof batchSchema>> = [];
    let totalBytes = 0;
    const deadline = Date.now() + 240_000;
    for (let offset = 0; offset < selected.length; offset += 24) {
      const frames = selected.slice(offset, offset + 24);
      const content: OpenAI.Responses.ResponseInputContent[] = [{
        type: "input_text",
        text: JSON.stringify({
          playbookVersion: VIDEO_PLAYBOOK_VERSION,
          transcript,
          sourceDescription: media.metadata.description,
          audio,
          ...(triage.applied ? { reelType: triage.reelType } : {}),
          chronologicalBatch: offset / 24 + 1,
          totalBatches: Math.ceil(selected.length / 24),
          batchRangeSeconds: [frames[0]!.timestampSeconds, frames.at(-1)!.timestampSeconds],
        }),
      }];
      for (const frame of frames) {
        const bytes = await readFile(frame.path);
        totalBytes += bytes.length;
        if (!bytes.length || bytes.length > 5 * 1024 * 1024 || totalBytes > 100 * 1024 * 1024) throw new Error("Video observation image byte budget exceeded");
        content.push(
          { type: "input_text", text: `FRAME_ID=${frame.frameId} TIMESTAMP_SECONDS=${frame.timestampSeconds}. Zero-based identifier. The immediately following image belongs only to this ID.` },
          { type: "input_image", image_url: `data:image/jpeg;base64,${bytes.toString("base64")}`, detail: "high" },
          { type: "input_text", text: `End image FRAME_ID=${frame.frameId}` },
        );
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new Error("Video observation deadline exceeded");
      const response = await this.client().responses.create({
        model: this.model, store: false,
        instructions: VIDEO_OBSERVATION_PLAYBOOK + " " + VIDEO_RESOURCE_INTENT_PLAYBOOK,
        input: [{ role: "user", content }],
        max_output_tokens: 8000,
        text: { format: zodTextFormat(batchSchema, "video_observation") },
      }, { timeout: Math.min(60_000, remaining), maxRetries: 0 });
      if (!response.output_text || response.status === "incomplete") throw new Error("Video observer returned incomplete evidence");
      const batch = batchSchema.parse(JSON.parse(response.output_text));
      const supplied = new Map(frames.map(frame => [frame.frameId, frame.timestampSeconds]));
      for (const item of batch.items) {
        if (item.resourceIntent === "printable_model" && !item.resourceEvidence.trim()) throw new Error("Printable resource intent requires observed evidence");
        for (const frame of [...item.supportingFrames, item.representativeFrame])
          if (supplied.get(frame.frameId) !== frame.timestampSeconds) throw new Error("Video observer returned an unsupplied frame reference");
        if (!item.supportingFrames.some(frame => frame.frameId === item.representativeFrame.frameId)) throw new Error("Representative frame must support its item");
      }
      batches.push(batch);
      onProgress?.({ kind: "observation", completed: offset + frames.length, total: selected.length });
    }

    const items: VideoUnderstanding["items"] = [];
    for (const batch of batches) for (const item of batch.items) {
      const existing = items.find(candidate => candidate.name.toLowerCase().trim() === item.name.toLowerCase().trim() && !sectionMarkers(candidate).length && !sectionMarkers(item).length);
      if (existing) {
        existing.supportingFrames.push(...item.supportingFrames);
        existing.actions = [...new Set([...existing.actions, ...item.actions])];
        existing.visibleText = [...new Set([...existing.visibleText, ...item.visibleText])];
        existing.uncertainties = [...new Set([...existing.uncertainties, ...item.uncertainties])];
      } else items.push({ ...item, id: `item-${items.length + 1}` });
    }
    // Numbered entries need visual identity confirmation, even when names match.
    items.sort((a, b) => Math.min(...a.supportingFrames.map(frame => frame.timestampSeconds)) - Math.min(...b.supportingFrames.map(frame => frame.timestampSeconds)));
    const aggregationWarnings: string[] = [];
    if (triage.fallbackNote) aggregationWarnings.push(triage.fallbackNote);
    for (const item of items) for (const key of ["actions", "visibleText", "uncertainties"] as const) {
      if (item[key].length > 200) {
        const details = item[key];
        item[key] = Array.from({ length: 200 }, (_, index) => details[Math.round(index * (details.length - 1) / 199)]!);
        aggregationWarnings.push("Some " + key + " details for " + item.name + " were omitted to fit the observation budget.");
      }
    }
    const hasRelevantSpokenNarration =
      batches.some(batch => batch.transcriptRelevance.kind === "relevant") &&
      ((audio.kind === "speech" || audio.kind === "speech_with_music") ||
        (audio.kind === "unknown" && transcript.trim().length > 0));
    if (!items.length && !hasRelevantSpokenNarration)
      throw new Error("Video observer found neither grounded visual items nor relevant spoken narration");

    // A second, item-specific visual pass corrects ordinal/reference drift rather than
    // merely checking that invented references happen to exist in the supplied set.
    if (items.length > 40) {
      const omitted = items.length - 40;
      items.splice(40);
      aggregationWarnings.push(
        `${omitted} additional observed visual items were omitted to fit the 40-item verification budget.`,
      );
    }
    const verificationDeadline = Date.now() + 180_000;

    // Prepare candidate payloads sequentially so totalBytes enforcement stays deterministic,
    // then run verification calls with bounded concurrency to cut wall-clock latency.
    const preparedVerifications: Array<{
      item: VideoUnderstanding["items"][number];
      supplied: Map<string, number>;
      content: OpenAI.Responses.ResponseInputContent[];
    }> = [];
    for (const item of items) {
      const anchor = selected.findIndex(frame => frame.frameId === item.representativeFrame.frameId);
      const candidateIds = new Set(selected.slice(Math.max(0, anchor - 2), anchor + 3).map(frame => frame.frameId));
      const supporting = item.supportingFrames;
      for (let index = 0; index < Math.min(4, supporting.length); index++)
        candidateIds.add(supporting[Math.round(index * (supporting.length - 1) / Math.max(1, Math.min(4, supporting.length) - 1))]!.frameId);
      const verifyCandidates = selected.filter(frame => candidateIds.has(frame.frameId));
      const content: OpenAI.Responses.ResponseInputContent[] = [{
        type: "input_text",
        text: JSON.stringify({
          item: { name: item.name, function: item.function, actions: item.actions, visibleText: item.visibleText },
          sourceDescription: media.metadata.description,
        }),
      }];
      for (const frame of verifyCandidates) {
        const bytes = await readFile(frame.path);
        totalBytes += bytes.length;
        if (!bytes.length || bytes.length > 5 * 1024 * 1024 || totalBytes > 150 * 1024 * 1024) throw new Error("Video representative verification byte budget exceeded");
        content.push(
          { type: "input_text", text: `FRAME_ID=${frame.frameId} TIMESTAMP_SECONDS=${frame.timestampSeconds}. The next image belongs only to this exact zero-based ID.` },
          { type: "input_image", image_url: `data:image/jpeg;base64,${bytes.toString("base64")}`, detail: "high" },
          { type: "input_text", text: `End image FRAME_ID=${frame.frameId}` },
        );
      }
      preparedVerifications.push({
        item,
        supplied: new Map(verifyCandidates.map(frame => [frame.frameId, frame.timestampSeconds])),
        content,
      });
    }

    const verifiedResults = new Array<z.infer<typeof representativeSchema>>(preparedVerifications.length);
    let nextVerifyIndex = 0;
    const workerCount = Math.min(VERIFICATION_CONCURRENCY, preparedVerifications.length);
    await Promise.all(Array.from({ length: workerCount }, async () => {
      while (nextVerifyIndex < preparedVerifications.length) {
        const currentIndex = nextVerifyIndex++;
        const task = preparedVerifications[currentIndex]!;
        const remaining = verificationDeadline - Date.now();
        if (remaining <= 0) throw new Error("Video representative verification deadline exceeded");
        const response = await this.client().responses.create({
          model: this.model, store: false,
          instructions: VIDEO_REPRESENTATIVE_PLAYBOOK,
          input: [{ role: "user", content: task.content }],
          max_output_tokens: 2000,
          text: { format: zodTextFormat(representativeSchema, "video_representative_verification") },
        }, { timeout: Math.min(60_000, remaining), maxRetries: 1 });
        if (!response.output_text || response.status === "incomplete") throw new Error("Video representative verification incomplete");
        const verified = representativeSchema.parse(JSON.parse(response.output_text));
        if (!verified.representativeFrame || !verified.supportingFrames.length) throw new Error("Video representative could not be visually verified");
        if ([...verified.supportingFrames, verified.representativeFrame].some(frame => task.supplied.get(frame.frameId) !== frame.timestampSeconds)) throw new Error("Video verification returned unsupplied frame reference");
        if (!verified.supportingFrames.some(frame => frame.frameId === verified.representativeFrame!.frameId && frame.timestampSeconds === verified.representativeFrame!.timestampSeconds)) throw new Error("Video verified representative must support item");
        if (verified.resourceIntent === "printable_model" && !verified.resourceEvidence.trim()) throw new Error("Verified printable intent requires evidence");
        verifiedResults[currentIndex] = verified;
      }
    }));
    for (let index = 0; index < preparedVerifications.length; index++) {
      const item = preparedVerifications[index]!.item;
      const verified = verifiedResults[index]!;
      item.supportingFrames = verified.supportingFrames;
      item.representativeFrame = verified.representativeFrame!;
      item.resourceIntent = verified.resourceIntent;
      item.resourceEvidence = verified.resourceEvidence;
    }

    // Reconcile only the observed boundary failure: one explicit section marker
    // and overlapping visually verified frames. These are candidates,
    // never sufficient evidence of identity by themselves.
    let reconciliationCalls = 0;
    reconciliation: for (let first = 0; first < items.length; first++) {
      const left = items[first]!;
      const leftMarkers = sectionMarkers(left);
      if (leftMarkers.length !== 1) continue;
      for (let second = first + 1; second < items.length; second++) {
        const right = items[second]!;
        const rightMarkers = sectionMarkers(right);
        if (rightMarkers.length !== 1 || rightMarkers[0] !== leftMarkers[0] ||
          !left.supportingFrames.some(a => right.supportingFrames.some(b => a.frameId === b.frameId && a.timestampSeconds === b.timestampSeconds))) continue;
        if (reconciliationCalls >= 10 || Date.now() >= verificationDeadline) {
          aggregationWarnings.push("Some possible duplicate items were retained because visual reconciliation reached its call or time budget.");
          break reconciliation;
        }
        const unionIds = new Set([...left.supportingFrames, ...right.supportingFrames].map(frame => frame.frameId));
        const candidateIds = new Set([left.representativeFrame.frameId, right.representativeFrame.frameId]);
        const others = selected.filter(frame => unionIds.has(frame.frameId) && !candidateIds.has(frame.frameId));
        const remainingSlots = 9 - candidateIds.size;
        for (let index = 0; index < Math.min(remainingSlots, others.length); index++)
          candidateIds.add(others[Math.round(index * (others.length - 1) / Math.max(1, Math.min(remainingSlots, others.length) - 1))]!.frameId);
        const reconcileCandidates = selected.filter(frame => candidateIds.has(frame.frameId));
        const content: OpenAI.Responses.ResponseInputContent[] = [{ type: "input_text", text: JSON.stringify({ items: [left, right] }) }];
        for (const frame of reconcileCandidates) {
          const bytes = await readFile(frame.path);
          totalBytes += bytes.length;
          if (!bytes.length || bytes.length > 5 * 1024 * 1024 || totalBytes > 150 * 1024 * 1024) {
            aggregationWarnings.push("Some possible duplicate items were retained because visual reconciliation reached its image byte budget.");
            break reconciliation;
          }
          content.push(
            { type: "input_text", text: `FRAME_ID=${frame.frameId} TIMESTAMP_SECONDS=${frame.timestampSeconds}. The next image belongs only to this exact ID.` },
            { type: "input_image", image_url: `data:image/jpeg;base64,${bytes.toString("base64")}`, detail: "high" },
          );
        }
        const remaining = verificationDeadline - Date.now();
        if (remaining <= 0) {
          aggregationWarnings.push("Some possible duplicate items were retained because visual reconciliation reached its time budget.");
          break reconciliation;
        }
        reconciliationCalls++;
        let sameItem = false;
        try {
          const response = await this.client().responses.create({
            model: this.model, store: false,
            instructions: VIDEO_DUPLICATE_PLAYBOOK,
            input: [{ role: "user", content }],
            max_output_tokens: 200,
            text: { format: zodTextFormat(duplicateSchema, "video_duplicate_reconciliation") },
          }, { timeout: Math.min(60_000, remaining), maxRetries: 0 });
          if (!response.output_text || response.status === "incomplete") throw new Error("Incomplete reconciliation");
          sameItem = duplicateSchema.parse(JSON.parse(response.output_text)).sameItem;
        } catch {
          aggregationWarnings.push("Possible duplicate items were retained because visual reconciliation could not confirm their identity.");
          continue;
        }
        if (!sameItem) continue;
        const details = {
          actions: [...new Set([...left.actions, ...right.actions])],
          visibleText: [...new Set([...left.visibleText, ...right.visibleText])],
          uncertainties: [...new Set([...left.uncertainties, ...right.uncertainties])],
        };
        if (Object.values(details).some(values => values.length > 200)) {
          aggregationWarnings.push("Confirmed duplicate items were retained separately to preserve details exceeding the merged item budget.");
          continue;
        }
        Object.assign(left, details);
        left.supportingFrames = selected.filter(frame => unionIds.has(frame.frameId)).map(({ frameId, timestampSeconds }) => ({ frameId, timestampSeconds }));
        items.splice(second, 1);
        second--;
      }
    }

    onProgress?.({ kind: "items", count: items.length });
    const kinds = new Set(batches.map(batch => batch.transcriptRelevance.kind));
    const relevance = kinds.size === 1 ? batches[0]!.transcriptRelevance.kind : "mixed";
    const overview = retainedCount > candidates.length;
    const mode = triage.applied
      ? (overview ? "curated_overview" : "curated")
      : (overview ? "sampled_overview" : "complete_retained");
    const warnings = overview
      ? ["Sampled overview: some retained frames were not observed; additional items or actions may be missed."]
      : [];

    const itemByTimestamp = new Map<number, string>();
    for (const item of items) {
      if (!itemByTimestamp.has(item.representativeFrame.timestampSeconds)) {
        itemByTimestamp.set(item.representativeFrame.timestampSeconds, item.name);
      }
    }

    const frameCuration: FrameCuration | undefined = triage.applied
      ? {
          reelType: triage.reelType,
          selectedFrames: selected.map(frame => ({
            timestampSeconds: frame.timestampSeconds,
            supports: cleanLabel(
              itemByTimestamp.get(frame.timestampSeconds) ?? triage.reasonsByFrameId.get(frame.frameId),
              "Key visual frame",
            ),
          })),
          droppedFrames: triage.dropped,
        }
      : undefined;

    return videoUnderstandingSchema.parse({
      version: 1,
      playbookVersion: VIDEO_PLAYBOOK_VERSION,
      ...(media.sampling ? { sampling: media.sampling } : {}),
      coverage: {
        mode,
        retainedFrameCount: retainedCount,
        ...(triage.applied ? { scannedFrameCount: candidates.length } : {}),
        observedFrameCount: selected.length,
        sampledTimestamps: selected.map(frame => frame.timestampSeconds),
        durationSeconds: media.metadata.durationSeconds,
        warnings,
      },
      items,
      transcriptRelevance: {
        kind: relevance,
        explanation: batches.map(batch => batch.transcriptRelevance.explanation).join("\n"),
        basis: "cross_modal_inference",
      },
      audio,
      representativeTimestampSeconds: items[0]?.representativeFrame.timestampSeconds ?? selected[0]!.timestampSeconds,
      limitations: [
        ...warnings,
        ...aggregationWarnings,
        ...batches.flatMap((batch, index) => batch.limitations.map(text => `Batch ${index + 1} (${selected[index * 24]!.timestampSeconds}–${selected[Math.min(selected.length - 1, index * 24 + 23)]!.timestampSeconds}s): ${text}`)),
      ],
      ...(frameCuration ? { frameCuration } : {}),
    });
  }
}
