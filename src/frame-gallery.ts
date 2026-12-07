/** Private processing paths never appear in gallery HTTP projections. */
export type FrameSelectionReason =
  | "distinct"
  | "anchor"
  | "sharper"
  | "similar"
  | "replaced_by_sharper"
  | "redundant"
  | "unneeded";

export type FrameGalleryCoverage =
  | "complete_retained"
  | "sampled_overview"
  | "curated"
  | "curated_overview"
  | "unknown";

export interface FrameSample {
  sampleId: string;
  timestampSeconds: number;
  retained: boolean;
  reason: FrameSelectionReason;
  relatedSampleId: string | null;
  thumbnailAvailable: boolean;
}
export interface ProcessedFrameGallery {
  version: 1;
  framesPerSecond: number;
  sampledFrameCount: number;
  retainedFrameCount: number;
  directory: string;
  frames: FrameSample[];
}
export const FRAME_GALLERY_MAX_SAMPLES = 1800;
export const FRAME_GALLERY_MAX_EDGE = 384;
export const FRAME_GALLERY_MAX_IMAGE_BYTES = 64 * 1024;
export const FRAME_GALLERY_MAX_TOTAL_BYTES = 32 * 1024 * 1024;

export interface PublicGalleryFrame extends FrameSample {
  observed: boolean | null;
  summaryFrame: boolean;
  supportingNote?: string | null;
  thumbnailUrl: string | null;
}
export type FrameGalleryResponse =
  | { gallery: null; reason: "not_recorded" | "unavailable" }
  | {
      gallery: {
        id: string;
        version: 1 | 2;
        framesPerSecond: number;
        sampledFrameCount: number;
        retainedFrameCount: number;
        scannedFrameCount?: number | null;
        observedFrameCount: number | null;
        coverage: FrameGalleryCoverage;
        view: "retained" | "all";
        frames: PublicGalleryFrame[];
        nextOffset: number | null;
      };
    };
