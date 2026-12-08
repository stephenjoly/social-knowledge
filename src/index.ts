import { mkdir } from "node:fs/promises";
import path from "node:path";
import { createVideoAnalyzer } from "./video-analyzer-factory.js";
import { buildApp } from "./app.js";
import { FrameGalleryStore } from "./frame-gallery-store.js";
import { MediaArchive } from "./archive.js";
import { loadConfig } from "./config.js";
import { DownloadNetworkService } from "./download-network.js";
import { JobStore } from "./db.js";
import { MediaDownloader } from "./downloader.js";
import { MediaProcessor } from "./media-processor.js";
import { Transcriber } from "./transcriber.js";
import { VaultWriter } from "./vault-writer.js";
import { JobWorker } from "./worker.js";
import { WorkerLock } from "./worker-lock.js";
import { EventHub } from "./events.js";
import { Notifier } from "./notifier.js";
import { migrateLegacyCaptures } from "./legacy.js";
import { Translator } from "./translator.js";
import { LibraryPublisher } from "./library-publisher.js";
import { PlatformConnectionService } from "./platform-connections.js";
import { AiProviderService } from "./ai-providers.js";
import { ensureDemoAccounts } from "./demo-accounts.js";
import { prepareAskReviewPreview, restoreAskReviewSpinner } from "./ask-review-fixture.js";

const config = loadConfig();
await Promise.all([
  mkdir(config.dataDir, { recursive: true }),
  mkdir(config.workDir, { recursive: true }),
  mkdir(config.vaultDir, { recursive: true }),
  mkdir(config.mediaDir, { recursive: true }),
  mkdir(config.exportDir, { recursive: true }),
]);

const store = new JobStore(config.databasePath);
await migrateLegacyCaptures(store, config);
if (store.userCount() === 0 && config.bootstrapAdminPasswordHash)
  store.createUser(
    config.bootstrapAdminUsername,
    config.bootstrapAdminPasswordHash,
  );
await ensureDemoAccounts(store, config);
const events = new EventHub();
const platformConnections = new PlatformConnectionService(store, config);
const aiProviders = new AiProviderService(store, config);
const downloadNetwork = new DownloadNetworkService(config, store);
await downloadNetwork.initialize();
const review = await prepareAskReviewPreview(store, config, aiProviders);
const app = buildApp(
  config, store, events, platformConnections, aiProviders, review?.service,
  review ? () => restoreAskReviewSpinner(store, review.userId) : undefined,
  downloadNetwork,
);
const generationClient = aiProviders.routedClient();
const worker = new JobWorker(
  config,
  {
    store,
    downloader: new MediaDownloader(config, platformConnections, downloadNetwork),
    processor: new MediaProcessor(undefined, { maxDurationSeconds: config.maxDurationSeconds }),
    transcriber: new Transcriber(
      (userId) => aiProviders.client(userId, "openai").client,
      (userId, model, usage, audioSeconds) => aiProviders.recordTranscription(userId, model, usage, audioSeconds),
    ),
    translator: new Translator(generationClient, config),
    analyzer: createVideoAnalyzer(aiProviders, config),
    archive: new MediaArchive(config),
    frameGalleries: new FrameGalleryStore(config.mediaDir),
    vaultWriter: new VaultWriter(config.vaultDir),
    events,
    notifier: new Notifier(config),
    libraryPublisher: new LibraryPublisher(store, config.vaultDir),
    aiProviders,
    downloadNetwork,
  },
  app.log,
  new WorkerLock(path.join(config.dataDir, "worker.lock.sqlite")),
);

let shuttingDown = false;
const shutdown = async (signal: string) => {
  if (shuttingDown) return;
  shuttingDown = true;
  app.log.info({ signal }, "shutting down");
  // Stop accepting HTTP work while the active worker tick drains.
  const httpClosed = app.close().catch(() => {
    app.log.warn("HTTP shutdown failed");
    process.exitCode = 1;
  });
  const deadline = setTimeout(() => app.server.closeAllConnections(), 8_000);
  deadline.unref();
  let httpTimeout: NodeJS.Timeout | undefined;
  let drained: boolean;
  let closed: boolean;
  try {
    drained = await worker.stop(8_000);
    if (!drained) app.log.warn("Worker drain timed out; interrupted work will recover on restart");
    closed = await Promise.race([
      httpClosed.then(() => true),
      new Promise<false>(resolve => { httpTimeout = setTimeout(() => resolve(false), 1_000); }),
    ]);
    if (!closed) app.log.warn("HTTP shutdown timed out");
    store.close();
  } finally {
    clearTimeout(deadline);
    clearTimeout(httpTimeout);
  }
  if (!drained || !closed) process.exit(process.exitCode ?? 0);
};

await app.ready();
await app.listen({ host: config.host, port: config.port });
process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));
worker.start();
