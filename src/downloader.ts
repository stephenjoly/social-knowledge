import {
  chmod,
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { execa } from "execa";
import type { AppConfig } from "./config.js";
import type {
  DownloadMetadata,
  DownloadResult,
  SocialComment,
} from "./types.js";
import { CaptureFailure, classifyPlatformFailure } from "./failures.js";
import { DownloadNetworkPaused, type DownloadNetworkService } from "./download-network.js";
import type {
  PlatformConnectionService,
  SocialPlatform,
} from "./platform-connections.js";

interface YtDlpInfo {
  id?: unknown;
  extractor_key?: unknown;
  title?: unknown;
  description?: unknown;
  uploader?: unknown;
  uploader_url?: unknown;
  webpage_url?: unknown;
  original_url?: unknown;
  upload_date?: unknown;
  duration?: unknown;
  comments?: unknown;
}

export const durationMatchFilter = (maxDurationSeconds: number) =>
  `duration <=? ${maxDurationSeconds}`;

// Prefer a separately available audio stream, then fall back to muxed or
// video-only media. The final fallback preserves valid, explicitly silent posts.
export const audioPreservingFormatSelector =
  "bestvideo*+bestaudio/best/bestvideo";

export function selectComments(value: unknown, limit = 10): SocialComment[] {
  if (!Array.isArray(value)) return [];
  return value
    .flatMap((comment): SocialComment[] => {
      if (!comment || typeof comment !== "object") return [];
      const row = comment as Record<string, unknown>;
      const text =
        typeof row.text === "string" && row.text.trim()
          ? row.text.trim()
          : null;
      if (!text) return [];
      return [
        {
          author:
            typeof row.author === "string" && row.author.trim()
              ? row.author.trim()
              : null,
          text,
          likeCount: typeof row.like_count === "number" ? row.like_count : null,
          isPinned: row.is_pinned === true,
        },
      ];
    })
    .sort(
      (a, b) =>
        Number(b.isPinned) - Number(a.isPinned) ||
        (b.likeCount ?? 0) - (a.likeCount ?? 0),
    )
    .slice(0, limit);
}

export class MediaDownloader {
  constructor(
    private readonly config: AppConfig,
    private readonly connections?: PlatformConnectionService,
    private readonly network?: DownloadNetworkService,
  ) {}

  async download(
    jobId: string,
    sourceUrl: string,
    ownerUserId?: string,
  ): Promise<DownloadResult> {
    const workDir = path.join(this.config.workDir, jobId);
    await rm(workDir, { recursive: true, force: true });
    await mkdir(workDir, { recursive: true });

    const args = [
      "--ignore-config",
      "--no-playlist",
      "--no-progress",
      "--newline",
      "--restrict-filenames",
      "--format",
      audioPreservingFormatSelector,
      "--merge-output-format",
      "mp4",
      "--write-info-json",
      "--write-description",
      "--write-thumbnail",
      "--match-filter",
      durationMatchFilter(this.config.maxDurationSeconds),
      "--max-filesize",
      String(this.config.maxDownloadBytes),
      "--output",
      path.join(workDir, "source.%(ext)s"),
    ];

    if (this.isFacebookUrl(sourceUrl) && this.config.facebookImpersonate) {
      args.push("--impersonate", this.config.facebookImpersonate);
    }
    if (this.config.fetchComments) args.push("--write-comments");

    let temporaryCookiesDir: string | undefined;
    const platform = this.platformFor(sourceUrl);
    const uploadedCookies =
      ownerUserId && platform
        ? this.connections?.cookiesFor(ownerUserId, platform)
        : null;
    try {
      const cookieArgs: string[] = [];
      const configuredCookiesFile = this.cookiesFileFor(sourceUrl);
      if (uploadedCookies || configuredCookiesFile) {
        temporaryCookiesDir = await mkdtemp(
          path.join(tmpdir(), "social-knowledge-cookies-"),
        );
        const writableCookiesFile = path.join(
          temporaryCookiesDir,
          "cookies.txt",
        );
        if (uploadedCookies)
          await writeFile(writableCookiesFile, uploadedCookies, {
            encoding: "utf8",
            mode: 0o600,
          });
        else await copyFile(configuredCookiesFile!, writableCookiesFile);
        await chmod(writableCookiesFile, 0o600);
        cookieArgs.push("--cookies", writableCookiesFile);
      }

      try {
        await this.runDownload([...args, ...cookieArgs, "--", sourceUrl]);
        if (uploadedCookies && ownerUserId && platform)
          this.connections?.markSuccess(ownerUserId, platform);
      } catch (error) {
        if (error instanceof DownloadNetworkPaused) throw error;
        const failure = this.classifyDownloadError(error);
        const usingInstagramCookies =
          platform === "instagram" && cookieArgs.length > 0;
        const instagramSessionRejected =
          usingInstagramCookies &&
          error !== null &&
          typeof error === "object" &&
          "stderr" in error &&
          typeof error.stderr === "string" &&
          /^ERROR: \[Instagram\][^\r\n]*\bHTTP Error 401: Unauthorized\b/im.test(
            error.stderr,
          );
        const instagramJsonFailure =
          failure.code === "platform_temporary" &&
          /failed to parse json\b/i.test(failure.diagnostic);
        const retryAnonymously =
          usingInstagramCookies && (instagramSessionRejected || instagramJsonFailure);

        if (
          uploadedCookies &&
          ownerUserId &&
          platform &&
          (instagramSessionRejected || failure.code === "authentication_required")
        )
          this.connections?.markAuthenticationRequired(ownerUserId, platform);

        if (!retryAnonymously) throw failure;

        // A public post can still be reachable after a saved-session error.
        // Start clean and prevent yt-dlp configuration from reusing cookies.
        await rm(workDir, { recursive: true, force: true });
        await mkdir(workDir, { recursive: true });
        try {
          await this.runDownload(
            [
              ...args,
              "--no-cookies",
              "--no-cookies-from-browser",
              "--",
              sourceUrl,
            ],
          );
        } catch (anonymousError) {
          if (anonymousError instanceof DownloadNetworkPaused) throw anonymousError;
          throw this.classifyDownloadError(anonymousError);
        }
      }
    } finally {
      if (temporaryCookiesDir)
        await rm(temporaryCookiesDir, { recursive: true, force: true });
    }

    const files = await readdir(workDir);
    const infoFile = files.find((file) => file.endsWith(".info.json"));
    if (!infoFile)
      throw new CaptureFailure(
        "unsupported_format",
        "yt-dlp completed without an info JSON file or matching downloadable media.",
      );

    const info = JSON.parse(
      await readFile(path.join(workDir, infoFile), "utf8"),
    ) as YtDlpInfo;
    const videoFile = files.find((file) =>
      /^source\.(mp4|mkv|webm|mov)$/i.test(file),
    );
    if (!videoFile)
      throw new CaptureFailure(
        "unsupported_format",
        "No video file was present after download; photo and carousel ingestion is not enabled.",
      );

    const thumbnailFile = files.find((file) =>
      /^source\.(jpg|jpeg|png|webp)$/i.test(file),
    );
    const metadata = this.parseMetadata(info, sourceUrl);

    if (metadata.durationSeconds === null)
      metadata.durationSeconds = await this.probeDuration(
        path.join(workDir, videoFile),
      );
    if (
      metadata.durationSeconds !== null &&
      metadata.durationSeconds > this.config.maxDurationSeconds
    ) {
      throw new CaptureFailure(
        "archive_limit",
        `Video duration exceeds ${this.config.maxDurationSeconds} seconds.`,
      );
    }

    return {
      workDir,
      videoPath: path.join(workDir, videoFile),
      thumbnailPath: thumbnailFile ? path.join(workDir, thumbnailFile) : null,
      metadata,
    };
  }

  private cookiesFileFor(sourceUrl: string): string | undefined {
    const hostname = new URL(sourceUrl).hostname.toLowerCase();
    if (hostname === "instagram.com" || hostname.endsWith(".instagram.com"))
      return this.config.instagramCookiesFile;
    return this.isFacebookUrl(sourceUrl)
      ? this.config.facebookCookiesFile
      : undefined;
  }

  private async runDownload(args: string[]) {
    if (this.network) return this.network.run(args);
    await execa("yt-dlp", args, { timeout: 15 * 60_000, reject: true });
  }

  private platformFor(sourceUrl: string): SocialPlatform | null {
    const hostname = new URL(sourceUrl).hostname.toLowerCase();
    if (hostname === "instagram.com" || hostname.endsWith(".instagram.com"))
      return "instagram";
    return this.isFacebookUrl(sourceUrl) ? "facebook" : null;
  }

  private async probeDuration(videoPath: string): Promise<number | null> {
    const result = await execa("ffprobe", [
      "-v",
      "error",
      "-show_entries",
      "format=duration",
      "-of",
      "default=noprint_wrappers=1:nokey=1",
      videoPath,
    ]);
    const duration = Number(result.stdout.trim());
    return Number.isFinite(duration) ? duration : null;
  }

  private classifyDownloadError(error: unknown): CaptureFailure {
    const detail =
      error && typeof error === "object"
        ? `${"stderr" in error ? String(error.stderr) : ""}\n${"stdout" in error ? String(error.stdout) : ""}`.toLowerCase()
        : String(error).toLowerCase();
    return classifyPlatformFailure(detail.trim().slice(0, 4000));
  }

  private isFacebookUrl(sourceUrl: string): boolean {
    const hostname = new URL(sourceUrl).hostname.toLowerCase();
    return (
      hostname === "facebook.com" ||
      hostname.endsWith(".facebook.com") ||
      hostname === "fb.watch"
    );
  }

  private parseMetadata(
    info: YtDlpInfo,
    fallbackUrl: string,
  ): DownloadMetadata {
    const extractor =
      this.string(info.extractor_key)?.toLowerCase() ?? "unknown";
    const platform = extractor.includes("instagram")
      ? "instagram"
      : extractor.includes("facebook")
        ? "facebook"
        : extractor;
    return {
      id: this.string(info.id) ?? "unknown",
      platform,
      title: this.string(info.title),
      description: this.string(info.description),
      uploader: this.string(info.uploader),
      uploaderUrl: this.string(info.uploader_url),
      webpageUrl:
        this.string(info.webpage_url) ??
        this.string(info.original_url) ??
        fallbackUrl,
      uploadDate: this.string(info.upload_date),
      durationSeconds:
        typeof info.duration === "number" && Number.isFinite(info.duration)
          ? info.duration
          : null,
      comments: selectComments(info.comments),
    };
  }

  private string(value: unknown): string | null {
    return typeof value === "string" && value.trim() ? value.trim() : null;
  }
}
