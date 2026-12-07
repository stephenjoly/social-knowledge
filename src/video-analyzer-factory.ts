import type { AppConfig } from "./config.js";
import type { AiProviderService } from "./ai-providers.js";
import { Analyzer } from "./analyzer.js";
import { AudioObserver } from "./audio-observer.js";
import { VideoFrameCurator } from "./frame-curator.js";
import { VideoObserver } from "./video-observer.js";

/** Shared by ingestion and scoped repair; owner context is resolved at call time. */
export function createVideoAnalyzer(providers: AiProviderService, config: AppConfig) {
  const client = () => providers.videoClient();
  return new Analyzer(providers.routedClient(), config, {
    observer: new VideoObserver(client, config.videoVisionModel, {
      audioObserver: new AudioObserver(client, config.videoAudioModel),
    }),
    frameCurator: new VideoFrameCurator(client, config.videoVisionModel),
  });
}
