import { mkdir, mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createCipheriv, createHash, randomBytes } from "node:crypto";
import OpenAI from "openai";
import { buildApp } from "../src/app.js";
import { JobStore } from "../src/db.js";
import { EventHub } from "../src/events.js";
import { AiProviderService } from "../src/ai-providers.js";
import { Analyzer } from "../src/analyzer.js";
import { MediaProcessor } from "../src/media-processor.js";
import { MediaDownloader } from "../src/downloader.js";
import { MediaArchive } from "../src/archive.js";
import { FrameGalleryStore } from "../src/frame-gallery-store.js";
import { VaultWriter } from "../src/vault-writer.js";
import { Transcriber } from "../src/transcriber.js";
import { Translator } from "../src/translator.js";
import { LibraryPublisher } from "../src/library-publisher.js";
import { Notifier } from "../src/notifier.js";
import { JobWorker } from "../src/worker.js";
import { videoUnderstandingSchema } from "../src/video-observer.js";
import type {
  AnalysisResult,
  ProcessedMedia,
  VideoProgressCallback,
} from "../src/types.js";
import { testConfig } from "../test/helpers.js";
import { seedVideoReviewFixture } from "./video-review-fixture.js";
import { seedFrameGalleryFixture } from "./frame-gallery-fixture.js";

/** Disposable local acceptance: real saved media/worker/storage, authored AI. */
export async function buildReprocessReview() {
  const root = await mkdtemp(path.join(os.tmpdir(), "reprocess-review-"));
  const config = testConfig(root);
  config.appUrl = "http://127.0.0.1:4187";
  for (const dir of [
    config.dataDir,
    config.mediaDir,
    config.vaultDir,
    config.workDir,
  ])
    await mkdir(dir, { recursive: true });
  const store = new JobStore(config.databasePath);
  try {
    const { user, capture: missingMedia } = await seedVideoReviewFixture(
      store,
      config,
    );
    const fixtures = await seedFrameGalleryFixture(store, config);
    const original = store.getOwnedCapture(
      user.id,
      fixtures.selection.captureId,
    )!;
    store.assignClassification(
      original.id,
      original.analysis.classification,
      "manual",
    );
    // A readable encrypted synthetic value exercises the real offline provider
    // prerequisite checks. It is never sent to a provider; transports below
    // reject model requests and the observer is authored for this fixture.
    const reviewKey = createHash("sha256")
      .update("social-knowledge-ai-provider-credentials\0")
      .update(config.aiCredentialsKey)
      .digest();
    const keyId = createHash("sha256")
      .update(reviewKey)
      .digest("hex")
      .slice(0, 12);
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", reviewKey, iv);
    const encrypted = Buffer.concat([
      cipher.update("synthetic-no-credentials", "utf8"),
      cipher.final(),
    ]);
    const payload = Buffer.concat([
      iv,
      cipher.getAuthTag(),
      encrypted,
    ]).toString("base64url");
    store.saveAiProviderConnection(
      user.id,
      "openai",
      `v1.${keyId}.${payload}`,
      "synthetic",
    );
    store.saveAiTaskSelections(user.id, {
      transcriptionProvider: "openai",
      transcriptionModel: config.transcriptionModel,
      analysisProvider: "openai",
      analysisModel: config.analysisModel,
      analysisThinkingLevel: "low",
    });
    const providers = new AiProviderService(store, config);
    const client = new OpenAI({
      apiKey: "synthetic-unused",
      fetch: async () => {
        throw new Error("Review blocks all provider requests");
      },
    });
    const attempts = new Map<string, number>();
    class SyntheticAnalyzer extends Analyzer {
      override async analyze(
        media: ProcessedMedia,
        _transcript: string,
        _note: string | null,
        progress?: VideoProgressCallback,
      ): Promise<AnalysisResult> {
        const count = (attempts.get(media.metadata.id) ?? 0) + 1;
        attempts.set(media.metadata.id, count);
        await new Promise((resolve) => setTimeout(resolve, 3000));
        if (media.metadata.id.includes("pagination") && count === 1)
          throw new Error("Synthetic analysis failure");
        const frames = media.frames!;
        const references = frames.map((frame, index) => ({
          frameId: `frame-${index}`,
          timestampSeconds: frame.timestampSeconds,
        }));
        progress?.({ kind: "observation", completed: 1, total: 1 });
        const understanding = videoUnderstandingSchema.parse({
          version: 1,
          playbookVersion: "video-understanding/2",
          sampling: media.sampling,
          coverage: {
            mode: "complete_retained",
            retainedFrameCount: frames.length,
            observedFrameCount: frames.length,
            sampledTimestamps: frames.map((f) => f.timestampSeconds),
            durationSeconds: media.metadata.durationSeconds,
            warnings: [],
          },
          items: [
            {
              id: "synthetic-colors",
              name: "Three colored scenes",
              function:
                "Exercise real frame extraction with an authored observation",
              actions: [],
              visibleText: [],
              supportingFrames: references,
              representativeFrame: references[0],
              resourceIntent: "none",
              resourceEvidence: "",
              uncertainties: [],
            },
          ],
          transcriptRelevance: {
            kind: "unrelated",
            explanation:
              "Authored synthetic transcript is not the silent color video.",
            basis: "cross_modal_inference",
          },
          audio: {
            kind: "silence",
            description: "Generated silent fixture",
            basis: "no_audio",
            sampledRanges: [],
          },
          representativeTimestampSeconds: frames[0]!.timestampSeconds,
          limitations: [
            "Synthetic authored AI output; no model accuracy claim.",
          ],
        });
        const base = structuredClone(original.analysis);
        delete base.frameGalleryId;
        return {
          ...base,
          videoUnderstanding: understanding,
          title: media.metadata.id.includes("pagination")
            ? "Reprocessed long fixture"
            : "Reprocessed saved video — synthetic demo",
          synopsis:
            "Updated using the real saved video and frame sampler, with deterministic authored analysis.",
          takeaways: [
            "Red, blue and yellow scenes provide distinct retained frames.",
          ],
          evidence: [
            {
              claim: "Synthetic colored scene",
              source: "frame",
              timestampSeconds: 0,
              quote: null,
            },
          ],
        };
      }
    }
    const events = new EventHub();
    const app = buildApp(config, store, events, undefined, providers);
    const worker = new JobWorker(
      config,
      {
        store,
        aiProviders: providers,
        events,
        processor: new MediaProcessor(),
        analyzer: new SyntheticAnalyzer(client, config),
        downloader: new MediaDownloader(config),
        transcriber: new Transcriber(() => client),
        translator: new Translator(client, config),
        archive: new MediaArchive(config),
        frameGalleries: new FrameGalleryStore(config.mediaDir),
        vaultWriter: new VaultWriter(config.vaultDir),
        notifier: new Notifier(config),
        libraryPublisher: new LibraryPublisher(store, config.vaultDir),
      },
      app.log,
    );
    let closed = false;
    return {
      app,
      worker,
      store,
      config,
      fixtures,
      ownerId: user.id,
      missingMediaId: missingMedia!.id,
      async close() {
        if (closed) return;
        closed = true;
        await worker.stop();
        await app.close();
        store.close();
        await rm(root, { recursive: true, force: true });
      },
    };
  } catch (error) {
    store.close();
    await rm(root, { recursive: true, force: true });
    throw error;
  }
}
