import { randomUUID } from "node:crypto";
import { copyFile, lstat, mkdir, mkdtemp, realpath, rename, rm } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import type { AppConfig } from "./config.js";
import type { JobRecord, ProcessedMedia } from "./types.js";

type VideoJob = Pick<JobRecord, "id" | "createdAt">;

const videoTypes: Readonly<Record<string, string>> = {
  ".mp4": "video/mp4",
  ".mkv": "video/x-matroska",
  ".webm": "video/webm",
  ".mov": "video/quicktime",
};

export function videoMimeType(videoPath: string) {
  const extension = path.extname(videoPath).toLowerCase();
  return Object.hasOwn(videoTypes, extension)
    ? videoTypes[extension]!
    : "application/octet-stream";
}

export const savedVideoSchema = z.object({
  fileName: z.string().regex(/^source-[0-9a-f-]{36}\.(mp4|mkv|webm|mov)$/),
  sizeBytes: z.number().int().positive(),
  metadata: z.object({
    id: z.string(),
    platform: z.string(),
    title: z.string().nullable(),
    description: z.string().nullable(),
    uploader: z.string().nullable(),
    uploaderUrl: z.string().nullable(),
    webpageUrl: z.string(),
    uploadDate: z.string().nullable(),
    durationSeconds: z.number().finite().nullable(),
    shortEdgePixels: z.number().int().positive().max(16384).optional(),
    comments: z.array(z.object({
      author: z.string().nullable(),
      text: z.string(),
      likeCount: z.number().finite().nullable(),
      isPinned: z.boolean(),
    })),
  }),
});

export type SavedVideo = z.infer<typeof savedVideoSchema>;

function archiveDirectory(root: string, jobId: string, date: Date) {
  return path.join(
    root,
    String(date.getUTCFullYear()),
    String(date.getUTCMonth() + 1).padStart(2, "0"),
    jobId,
  );
}

function savedVideoDirectory(root: string, job: VideoJob) {
  const date = new Date(job.createdAt);
  if (!z.string().uuid().safeParse(job.id).success || !Number.isFinite(date.getTime()))
    throw new Error("Invalid saved video identity");
  return archiveDirectory(root, job.id, date);
}

export async function resolveSavedVideo(
  mediaDir: string,
  job: VideoJob,
  saved: Pick<SavedVideo, "fileName" | "sizeBytes">,
) {
  try {
    if (!savedVideoSchema.shape.fileName.safeParse(saved.fileName).success) return null;
    const directory = savedVideoDirectory(await realpath(mediaDir), job);
    const file = path.join(directory, saved.fileName);
    const stat = await lstat(file);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size !== saved.sizeBytes ||
        (await realpath(file)) !== file) return null;
    return file;
  } catch {
    return null;
  }
}

export interface ArchiveResult {
  videoPath: string;
  audioPath: string | null;
  thumbnailPath: string | null;
}

export class MediaArchive {
  constructor(private readonly config: AppConfig) {}

  async saveVideo(job: VideoJob, media: ProcessedMedia) {
    let scratch: string | undefined;
    try {
      const extension = path.extname(media.videoPath).toLowerCase();
      if (!Object.hasOwn(videoTypes, extension)) throw new Error();
      await mkdir(this.config.mediaDir, { recursive: true });
      const destination = savedVideoDirectory(await realpath(this.config.mediaDir), job);
      await mkdir(destination, { recursive: true });
      if ((await realpath(destination)) !== destination) throw new Error();
      scratch = await mkdtemp(path.join(destination, ".save-video-"));
      const temp = path.join(scratch, "video");
      await copyFile(media.videoPath, temp);
      const fileName = `source-${randomUUID()}${extension}`;
      const saved = savedVideoSchema.parse({
        fileName,
        sizeBytes: (await lstat(temp)).size,
        metadata: {
          ...media.metadata,
          ...(media.videoShortEdgePixels === undefined ? {} : { shortEdgePixels: media.videoShortEdgePixels }),
        },
      });
      const videoPath = path.join(destination, fileName);
      await rename(temp, videoPath);
      return { saved, videoPath };
    } catch (error) {
      throw new Error("Could not save validated video", { cause: error });
    } finally {
      if (scratch) await rm(scratch, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  async store(jobId: string, media: ProcessedMedia, savedVideoPath?: string): Promise<ArchiveResult> {
    const destination = savedVideoPath
      ? path.dirname(savedVideoPath)
      : archiveDirectory(this.config.mediaDir, jobId, new Date());
    await mkdir(destination, { recursive: true });

    const videoPath = savedVideoPath ?? path.join(destination, `video${path.extname(media.videoPath).toLowerCase()}`);
    const audioPath = media.audioPath
      ? path.join(destination, "audio.mp3")
      : null;
    if (!savedVideoPath) await copyFile(media.videoPath, videoPath);
    if (audioPath && media.audioPath) await copyFile(media.audioPath, audioPath);

    let thumbnailPath: string | null = null;
    if (media.thumbnailPath) {
      thumbnailPath = path.join(destination, `thumbnail${path.extname(media.thumbnailPath).toLowerCase()}`);
      await copyFile(media.thumbnailPath, thumbnailPath);
    }

    return { videoPath, audioPath, thumbnailPath };
  }
}
