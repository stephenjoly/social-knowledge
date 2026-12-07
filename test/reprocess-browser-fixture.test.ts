import { it, expect, vi, afterEach } from "vitest";
import { readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { buildReprocessReview } from "../scripts/reprocess-review.js";
import { videoReviewAccount } from "../scripts/video-review-fixture.js";
import { ReprocessStore } from "../src/reprocess-store.js";

afterEach(() => vi.unstubAllGlobals());

it("reprocesses one saved synthetic video through HTTP, worker, real FFmpeg and durable publication", async () => {
  vi.stubGlobal("fetch", async () => {
    throw new Error("Synthetic acceptance blocks provider requests");
  });
  const review = await buildReprocessReview();
  try {
    const login = await review.app.inject({
      method: "POST",
      url: "/api/auth/login",
      payload: videoReviewAccount,
    });
    expect(login.statusCode).toBe(200);
    const cookie = login.cookies.map((c) => `${c.name}=${c.value}`).join("; ");
    const id = review.fixtures.selection.captureId;
    const before = review.store.getOwnedCapture(review.ownerId, id)!;
    const filing = review.store.ownedReanalysisState(
      review.ownerId,
      id,
    ).assignment;
    const video = before.assets.find((a) => a.kind === "video")!.path;
    const digest = async () =>
      createHash("sha256")
        .update(await readFile(video))
        .digest("hex");
    const originalHash = await digest();
    const request = () =>
      review.app.inject({
        method: "POST",
        url: `/api/v1/captures/${id}/reprocess`,
        headers: { cookie },
        payload: {},
      });
    const first = await request();
    expect(first.statusCode).toBe(202);
    const duplicate = await request();
    expect(duplicate.statusCode).toBe(200);
    expect(duplicate.json().run.id).toBe(first.json().run.id);
    review.worker.start();
    const runs = new ReprocessStore(review.store);
    await expect
      .poll(() => runs.list(review.ownerId, id)[0]?.status, { timeout: 30000 })
      .toBe("complete");
    const after = review.store.getOwnedCapture(review.ownerId, id)!;
    expect(after.id).toBe(before.id);
    expect(after.title).toBe("Reprocessed saved video — synthetic demo");
    expect(after.transcript).toBe(before.transcript);
    expect(after.assets).toEqual(before.assets);
    expect(await digest()).toBe(originalHash);
    expect(
      review.store.ownedReanalysisState(review.ownerId, id).assignment,
    ).toEqual(filing);
    expect(review.store.getOwned(review.ownerId, before.jobId)?.status).toBe(
      "complete",
    );
    expect(after.analysis.frameGalleryId).not.toBe(
      before.analysis.frameGalleryId,
    );
    const gallery = await review.app.inject({
      method: "GET",
      url: `/api/v1/captures/${id}/frames?view=all`,
      headers: { cookie },
    });
    expect(gallery.statusCode).toBe(200);
    expect(gallery.json().gallery.sampledFrameCount).toBe(12);
    expect(after.analysis.videoUnderstanding?.coverage.observedFrameCount).toBe(
      4,
    );
    const missing = await review.app.inject({
      method: "POST",
      url: `/api/v1/captures/${review.missingMediaId}/reprocess`,
      headers: { cookie },
      payload: {},
    });
    expect(missing.statusCode).toBe(409);
    expect(missing.json().error).toBe("saved_video_missing");
  } finally {
    await review.close();
  }
}, 45000);
