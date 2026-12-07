import type { FastifyInstance, FastifyRequest } from "fastify";
import type { JobStore } from "./db.js";
import type {
  FrameGalleryResponse,
  PublicGalleryFrame,
} from "./frame-gallery.js";
import type { FrameGalleryStore } from "./frame-gallery-store.js";

const captureParams = {
  type: "object",
  required: ["id"],
  additionalProperties: false,
  properties: {
    id: { type: "string", pattern: "^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$" },
  },
} as const;

/** Register within the existing authenticated/full-access API scope. */
export function registerFrameGalleryRoutes(
  api: FastifyInstance,
  store: JobStore,
  galleries: FrameGalleryStore,
  userId: (request: FastifyRequest) => string,
): void {
  api.get<{
    Params: { id: string };
    Querystring: { view?: "retained" | "all"; offset?: number; limit?: number };
  }>(
    "/api/v1/captures/:id/frames",
    {
      schema: {
        params: captureParams,
        querystring: {
          type: "object",
          additionalProperties: false,
          properties: {
            view: {
              type: "string",
              enum: ["retained", "all"],
              default: "retained",
            },
            offset: { type: "integer", minimum: 0, maximum: 1800, default: 0 },
            limit: { type: "integer", minimum: 1, maximum: 60, default: 60 },
          },
        },
      },
    },
    async (request, reply): Promise<FrameGalleryResponse | void> => {
      reply.header("Cache-Control", "private, no-store");
      const ownerUserId = userId(request);
      const capture = store.getOwnedCapture(ownerUserId, request.params.id);
      if (!capture) {
        reply.code(404).send({ error: "Not found" });
        return;
      }
      const id = capture.analysis.frameGalleryId;
      if (!id) return { gallery: null, reason: "not_recorded" };
      const gallery = await galleries.read(
        { ownerUserId, jobId: capture.jobId },
        id,
      );
      if (!gallery) return { gallery: null, reason: "unavailable" };
      const { view = "retained", offset = 0, limit = 60 } = request.query;
      const selected = gallery.frames.filter(
        (frame) => view === "all" || frame.retained,
      );
      const frames: PublicGalleryFrame[] = selected
        .slice(offset, offset + limit)
        .map((frame) => ({
          sampleId: frame.sampleId,
          timestampSeconds: frame.timestampSeconds,
          retained: frame.retained,
          reason: frame.reason,
          relatedSampleId: frame.relatedSampleId,
          thumbnailAvailable: frame.thumbnailAvailable,
          observed: frame.observed,
          summaryFrame: frame.summaryFrame,
          ...("supportingNote" in frame
            ? { supportingNote: frame.supportingNote }
            : {}),
          thumbnailUrl: frame.thumbnailAvailable
            ? `/api/v1/captures/${encodeURIComponent(capture.id)}/frame-galleries/${id}/frames/${frame.sampleId}`
            : null,
        }));
      return {
        gallery: {
          id,
          version: gallery.version,
          framesPerSecond: gallery.framesPerSecond,
          sampledFrameCount: gallery.sampledFrameCount,
          retainedFrameCount: gallery.retainedFrameCount,
          ...(gallery.version === 2
            ? { scannedFrameCount: gallery.scannedFrameCount }
            : {}),
          observedFrameCount: gallery.observedFrameCount,
          coverage: gallery.coverage,
          view,
          frames,
          nextOffset:
            offset + frames.length < selected.length
              ? offset + frames.length
              : null,
        },
      };
    },
  );
  api.get<{ Params: { id: string; galleryId: string; sampleId: string } }>(
    "/api/v1/captures/:id/frame-galleries/:galleryId/frames/:sampleId",
    {
      schema: {
        params: {
          type: "object",
          additionalProperties: false,
          required: ["id", "galleryId", "sampleId"],
          properties: {
            ...captureParams.properties,
            galleryId: { type: "string", format: "uuid" },
            sampleId: { type: "string", pattern: "^sample-[0-9]{6}$" },
          },
        },
      },
    },
    async (request, reply) => {
      reply.header("Cache-Control", "private, no-store");
      reply.header("X-Content-Type-Options", "nosniff");
      const ownerUserId = userId(request);
      const capture = store.getOwnedCapture(ownerUserId, request.params.id);
      if (
        !capture ||
        capture.analysis.frameGalleryId !== request.params.galleryId
      )
        return reply.code(404).send({ error: "Not found" });
      const image = await galleries.thumbnail(
        { ownerUserId, jobId: capture.jobId },
        request.params.galleryId,
        request.params.sampleId,
      );
      if (!image) return reply.code(404).send({ error: "Not found" });
      return reply.type("image/jpeg").send(image);
    },
  );
}
