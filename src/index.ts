import { mkdir } from "node:fs/promises";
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
);

const shutdown = async (signal: string) => {
  app.log.info({ signal }, "shutting down");
  await worker.stop();
  await app.close();
  store.close();
};

process.once("SIGINT", () => void shutdown("SIGINT"));
process.once("SIGTERM", () => void shutdown("SIGTERM"));

await app.ready();
await app.listen({ host: config.host, port: config.port });
worker.start();
