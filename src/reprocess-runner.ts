import { createHash } from "node:crypto";
import { lstat, realpath, mkdir, readFile } from "node:fs/promises";
import path from "node:path";
import type { AppConfig } from "./config.js";
import type { JobStore, AskSelection } from "./db.js";
import type { AiProviderService } from "./ai-providers.js";
import type { ReprocessRun } from "./reprocess-types.js";
import { ReprocessStore } from "./reprocess-store.js";
import { Reanalysis, type ReanalysisDependencies } from "./reanalysis.js";
import type { LibraryPublisher } from "./library-publisher.js";

export async function savedNoteDigest(
  store: JobStore,
  config: AppConfig,
  owner: string,
  id: string,
) {
  const capture = store.getOwnedCapture(owner, id);
  if (!capture) throw new Error("not_found");
  const root = await realpath(config.vaultDir);
  const filename = path.resolve(root, capture.notePath);
  const ownerRoot = path.join(
    root,
    "Social Knowledge",
    "Users",
    owner,
    "Captures",
  );
  if (
    !filename.startsWith(ownerRoot + path.sep) ||
    (await realpath(filename)) !== filename
  )
    throw new Error("not_reprocessable");
  return createHash("sha256")
    .update(await readFile(filename))
    .digest("hex");
}
export async function checkSavedVideo(
  store: JobStore,
  config: AppConfig,
  owner: string,
  id: string,
) {
  const capture = store.getOwnedCapture(owner, id);
  if (!capture) throw new Error("not_found");
  if (capture.sourceType !== "video") throw new Error("not_reprocessable");
  if (store.getOwned(owner, capture.jobId)?.status !== "complete")
    throw new Error("not_reprocessable");
  const videos = capture.assets.filter((a) => a.kind === "video");
  if (videos.length === 0) throw new Error("saved_video_missing");
  if (videos.length !== 1) throw new Error("not_reprocessable");
  try {
    const file = videos[0]!.path;
    const root = await realpath(config.mediaDir);
    const resolved = path.resolve(file);
    const stat = await lstat(resolved);
    if (
      !resolved.startsWith(root + path.sep) ||
      path.basename(path.dirname(resolved)) !== capture.jobId ||
      (await realpath(resolved)) !== resolved ||
      !stat.isFile() ||
      stat.nlink !== 1
    )
      throw new Error();
  } catch {
    throw new Error("saved_video_missing");
  }
}
export async function executeReprocess(
  store: JobStore,
  config: AppConfig,
  providers: AiProviderService,
  deps: Pick<ReanalysisDependencies, "processor" | "analyzer">,
  publisher: LibraryPublisher,
) {
  const queue = new ReprocessStore(store);
  const row = queue.next();
  if (!row) return false;
  const run = JSON.parse(row.payload_json) as ReprocessRun;
  const selection = JSON.parse(row.selection_json) as AskSelection & {
    baseline: ReturnType<JobStore["ownedReanalysisState"]>;
    noteDigest?: string;
  };
  const directory = path.join(config.dataDir, "reprocess");
  const scope = {
    ownerUserId: row.owner_user_id,
    captureId: run.captureId,
    manifestPath: path.join(directory, run.id + ".json"),
  };
  const counts = (...values: number[]) =>
    values.every((n) => Number.isSafeInteger(n) && n >= 0 && n <= 100000);
  const repair = new Reanalysis({
    store,
    mediaDir: config.mediaDir,
    vaultDir: config.vaultDir,
    workDir: config.workDir,
    ...deps,
    onSampling: (sampled, retained) => {
      if (counts(sampled, retained))
        queue.update(
          run,
          "selecting_frames",
          `Selected ${retained} frames from ${sampled} samples.`,
        );
    },
    onVideoProgress: (progress) => {
      if (
        progress.kind === "observation" &&
        counts(progress.completed, progress.total)
      )
        queue.update(
          run,
          "reviewing_video",
          `Reviewed ${progress.completed} of ${progress.total} frames.`,
        );
      if (progress.kind === "items" && counts(progress.count))
        queue.update(
          run,
          "reviewing_video",
          `Identified ${progress.count} visible items.`,
        );
      if (progress.kind === "summary")
        queue.update(run, "reviewing_video", "Preparing updated analysis.");
      if (
        progress.kind === "audio" &&
        [
          "music_only",
          "speech",
          "speech_with_music",
          "silence",
          "unknown",
        ].includes(progress.classification)
      )
        queue.update(
          run,
          "reviewing_video",
          `Audio reviewed: ${progress.classification.replaceAll("_", " ")}.`,
        );
    },
    onProgress: (phase) =>
      queue.update(
        run,
        phase,
        phase === "selecting_frames"
          ? "Selecting frames from saved video."
          : "Reviewing saved video.",
      ),
  });
  try {
    await mkdir(directory, { recursive: true, mode: 0o700 });
    if (run.phase !== "updating_note") {
      await checkSavedVideo(store, config, row.owner_user_id, run.captureId);
      if (
        selection.noteDigest &&
        selection.noteDigest !==
          (await savedNoteDigest(
            store,
            config,
            row.owner_user_id,
            run.captureId,
          ))
      )
        throw new Error("stale_capture");
      if (
        JSON.stringify(selection.baseline) !==
        JSON.stringify(
          store.ownedReanalysisState(row.owner_user_id, run.captureId),
        )
      )
        throw new Error("stale_capture");
      providers.assertVideoAnalysisReady(row.owner_user_id, selection);
      queue.update(
        run,
        "selecting_frames",
        "Selecting frames from saved video.",
      );
      await providers.runForUser(
        row.owner_user_id,
        () => repair.dryRun(scope, selection.noteDigest),
        selection.provider,
        selection.model,
        selection.thinkingLevel,
      );
      queue.update(run, "updating_note", "Updating saved note and frames.");
    }
    await repair.apply(scope);
    // Do not refreshCapture here: modifying the journal-bound note breaks replay.
    await publisher.regenerateAll();
    queue.update(run, "complete", "Video reprocessed.");
  } catch (error) {
    const stale =
      error instanceof Error &&
      [
        "stale_capture",
        "Stale reanalysis state",
        "Stale reanalysis note",
        "Source changed during dry-run",
        "Note changed outside reanalysis",
        "Note changed during apply",
        "Archived source changed since dry-run",
        "Reanalysis state changed",
      ].includes(error.message);
    run.errorCode = "reprocess_failed";
    run.errorMessage = "Video could not be reprocessed. Try again.";
    if (stale) {
      run.errorCode = "stale_capture";
      run.errorMessage =
        "Capture changed during processing. Later edits were preserved. Try again.";
    } else if (
      error instanceof Error &&
      ["analysis_provider_required", "visual_provider_required"].includes(
        error.message,
      )
    ) {
      run.errorCode = error.message;
      run.errorMessage =
        error.message === "visual_provider_required"
          ? "Connect OpenAI in Settings to review video frames."
          : "Configure an analysis provider in Settings.";
    } else if (run.phase === "selecting_frames")
      run.errorMessage = "Saved video frames could not be prepared. Try again.";
    else if (run.phase === "reviewing_video")
      run.errorMessage = "Video analysis could not be completed. Try again.";
    let recoverable = false;
    if (!stale && run.phase === "updating_note") {
      try {
        recoverable = repair.publicationStarted(scope);
      } catch {
        /* Invalid journals require explicit operator inspection. */
      }
    }
    const lockCode = error instanceof Error ? error.message : "";
    if (
      recoverable ||
      ["reanalysis_lock_busy", "reanalysis_lock_blocked"].includes(lockCode)
    ) {
      run.errorCode = "publication_pending";
      run.errorMessage =
        "Publication is incomplete. Recovery will resume from the saved update.";
      if (lockCode === "reanalysis_lock_blocked") {
        run.errorCode = "recovery_blocked";
        run.errorMessage =
          "Recovery requires operator attention. The saved update is preserved.";
      }
      queue.update(run, "updating_note", run.errorMessage, true);
    } else queue.update(run, "failed", run.errorMessage);
  }
  return true;
}
