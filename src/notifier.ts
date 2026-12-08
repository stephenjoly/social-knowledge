import type { AppConfig } from "./config.js";
import type { SocialPlatform } from "./platform-connections.js";

export class Notifier {
  constructor(
    private readonly config: AppConfig,
    private readonly fetcher: typeof fetch = fetch,
  ) {}
  async send(input: {
    kind: "complete" | "failed";
    title: string;
    platform: string;
    jobId: string;
  }) {
    const headers: Record<string, string> = {
      Title:
        input.kind === "complete"
          ? "Social Knowledge complete"
          : "Social Knowledge needs attention",
      Tags: input.kind === "complete" ? "white_check_mark" : "warning",
      Priority: input.kind === "complete" ? "default" : "high",
      Click: `${this.config.appUrl}/app?tab=activity&job=${input.jobId}`,
    };
    const safeTitle = input.title
      .replace(/[\r\n]+/g, " ")
      .trim()
      .slice(0, 160);
    await this.post(headers, `${input.platform} · ${safeTitle}`);
  }

  async sendPlatformWarning(platform: SocialPlatform) {
    await this.post({
      Title: "Social Knowledge platform warning",
      Tags: "warning",
      Priority: "high",
      Click: `${this.config.appUrl}/app?tab=activity`,
    }, `${platform} · Repeated download failures — check saved cookies or yt-dlp`);
  }

  private async post(headers: Record<string, string>, body: string) {
    if (!this.config.ntfyUrl || !this.config.ntfyTopic) return;
    headers["Content-Type"] = "text/plain; charset=utf-8";
    if (this.config.ntfyToken)
      headers.Authorization = `Bearer ${this.config.ntfyToken}`;
    const response = await this.fetcher(
      `${this.config.ntfyUrl}/${encodeURIComponent(this.config.ntfyTopic)}`,
      { method: "POST", headers, body, signal: AbortSignal.timeout(10_000) },
    );
    if (!response.ok) throw new Error(`ntfy returned ${response.status}`);
  }
}
