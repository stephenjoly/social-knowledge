import { mkdir } from "node:fs/promises";
import path from "node:path";
import { hash } from "@node-rs/argon2";
import type { JobStore } from "../src/db.js";
import type { AppConfig } from "../src/config.js";
import type { AnalysisResult, ProcessedMedia } from "../src/types.js";
import { normalizeSubmissionUrl } from "../src/url.js";
import { VaultWriter } from "../src/vault-writer.js";

export const videoReviewAccount = { username: "video-review-pr86", password: "SyntheticVideoReview123!" };

/** Hand-authored synthetic presentation fixture; never evidence of model accuracy. */
export async function seedVideoReviewFixture(store: JobStore, config: AppConfig) {
  const user = store.createUser(videoReviewAccount.username, await hash(videoReviewAccount.password));
  const sourceUrl = "https://www.facebook.com/reel/synthetic-video-review";
  const { job } = store.createOrGet({ ownerUserId: user.id, sourceUrl, normalizedUrl: sourceUrl,
    sourceHash: normalizeSubmissionUrl(sourceUrl).hash, userNote: "Synthetic review fixture" });
  const analysis: AnalysisResult = {
    title: "Three useful bag accessories — synthetic demo",
    synopsis: "A synthetic demonstration note covering a bottle clip, desk bag hook, and shopping-bag carrier. The soundtrack is background music; its lyrics do not explain the objects.",
    whyUseful: "Compare three ways to carry or hang bags and a bottle. Resource links are similar designs, not verified originals from a video.",
    takeaways: ["A quick-release bottle clip attaches a bottle to a backpack.", "A screw clamp holds a bag hook against the edge of a desk.", "A carrying handle gathers several shopping-bag handles into one grip."],
    topics: ["3D printing", "bags", "useful accessories"], entities: [],
    recommendations: ["Similar design for a desk hook: https://www.printables.com/model/851441-desk-or-table-basket-with-optional-hook — inspect dimensions and assembly before printing; the original design is unconfirmed.",
      "Similar design for carrying bags: https://www.printables.com/model/976856-grocery-bag-carrier-handle-doubled — compare the model with your requirements; this is not an exact-match claim."],
    claimsNeedingVerification: [],
    evidence: [
      { claim: "Bottle clip attached to backpack (synthetic example).", source: "frame", timestampSeconds: 4, quote: null },
      { claim: "Desk clamp used to hang a bag (synthetic example).", source: "frame", timestampSeconds: 10, quote: null },
      { claim: "Several bags lifted with a carrying handle (synthetic example).", source: "frame", timestampSeconds: 16, quote: null },
    ],
    classification: { primaryDomain: "Home & Design", subcategory: "Home & Design", country: null, city: null, secondaryTopics: ["3D printing"], confidence: 0.9 },
  };
  const media: ProcessedMedia = { workDir: config.workDir, videoPath: "", audioPath: null, framePaths: [], thumbnailPath: null,
    metadata: { id: "synthetic-video-review", platform: "facebook", title: analysis.title, description: "Synthetic review fixture; no real user media.", uploader: "Demo creator", uploaderUrl: null,
      webpageUrl: sourceUrl, uploadDate: null, durationSeconds: 17, comments: [] } };
  await mkdir(config.vaultDir, { recursive: true });
  const notePath = await new VaultWriter(config.vaultDir).write({ job, media, analysis, transcript: "Synthetic background song words, unrelated to the demonstration.",
    sourceLanguage: "en", translatedTranscript: null, translationLanguage: null, archivedVideoPath: "", archivedAudioPath: null, archivedThumbnailPath: null });
  const capture = store.createCapture({ job, sourceType: "video", sourceId: media.metadata.id, platform: "facebook", title: analysis.title, creator: "Demo creator", creatorUrl: null,
    description: media.metadata.description, transcript: "Synthetic background song words, unrelated to the demonstration.", sourceLanguage: "en", translatedTranscript: null, translationLanguage: null,
    comments: [], analysis, publishedAt: null, durationSeconds: 17, notePath, assets: [] });
  store.complete(job.id, notePath);
  if (capture) store.assignClassification(capture.id, analysis.classification);
  return { user, capture };
}
