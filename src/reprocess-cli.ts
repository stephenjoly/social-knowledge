import { mkdir } from "node:fs/promises";
import path from "node:path";
import { loadConfig } from "./config.js";
import { JobStore } from "./db.js";
import { AiProviderService } from "./ai-providers.js";
import { MediaProcessor } from "./media-processor.js";
import { createVideoAnalyzer } from "./video-analyzer-factory.js";
import { Reanalysis } from "./reanalysis.js";
import { runReprocessCli } from "./reprocess.js";
import { LibraryPublisher } from "./library-publisher.js";

try {
  const result = await runReprocessCli(process.argv.slice(2), async command => {
    const config = loadConfig();
    const workDir = path.join(config.dataDir, "reprocess-cli-work");
    await mkdir(workDir, { recursive: true });
    const store = new JobStore(config.databasePath);
    try {
      // Resolve scope before credentials or model calls.
      store.ownedReanalysisState(command.ownerUserId, command.captureId);
      const providers = command.mode === "dry-run" ? new AiProviderService(store, config) : undefined;
      const analyzer = providers ? createVideoAnalyzer(providers, config) : undefined;
      const repair = new Reanalysis({
        store, mediaDir: config.mediaDir, vaultDir: config.vaultDir, workDir,
        ...(providers && analyzer ? {
          processor: new MediaProcessor(undefined, { maxDurationSeconds: config.maxDurationSeconds }),
          analyzer: { analyze: (...args: Parameters<typeof analyzer.analyze>) => providers.runForUser(command.ownerUserId, () => analyzer.analyze(...args)) },
        } : {}),
      });
      const publisher = new LibraryPublisher(store, config.vaultDir);
      // Re-running apply/rollback also retries derived-map publication after interruption.
      const reanalysis = Object.create(repair) as Reanalysis;
      reanalysis.apply = async scope => {
        const response = await repair.apply(scope);
        await publisher.regenerateAll();
        return response;
      };
      reanalysis.rollback = async scope => {
        const response = await repair.rollback(scope);
        await publisher.regenerateAll();
        return response;
      };
      return { reanalysis, close: () => store.close() };
    } catch (error) { store.close(); throw error; }
  });
  console.log(JSON.stringify(result));
} catch {
  // Never echo archive paths, raw provider diagnostics or private note text.
  console.error("Reanalysis failed. Check the explicit owner/capture, manifest state, provider configuration and file permissions. Use the saved manifest to retry or roll back; original media is preserved.");
  process.exitCode = 1;
}
