import type { AppConfig } from "./config.js";
import type { AiProviderService } from "./ai-providers.js";
import { Analyzer } from "./analyzer.js";
import { AudioObserver } from "./audio-observer.js";
import { VideoObserver } from "./video-observer.js";
import { VideoResourceSearch } from "./video-resource-search.js";

/** Shared by ingestion and scoped repair; owner context is resolved at call time. */
export function createVideoAnalyzer(providers: AiProviderService, config: AppConfig) {
  const client = () => providers.videoClient();
  return new Analyzer(providers.routedClient(), config, {
    observer: new VideoObserver(client, config.videoVisionModel, {
      audioObserver: new AudioObserver(client, config.videoAudioModel),
    }),
    ...(config.videoResourceSearchEnabled ? { resourceSearch: new VideoResourceSearch(client, config.videoVisionModel) } : {}),
  });
}
