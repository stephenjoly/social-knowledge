import { createHash, randomUUID } from "node:crypto";
import {
  createReadStream,
  closeSync,
  fsyncSync,
  lstatSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { parse, stringify } from "yaml";
import { JobStore, type ReanalysisState } from "./db.js";
import { libraryDomains, librarySubcategories } from "./library.js";
import type {
  AnalysisResult,
  DownloadResult,
  ProcessedMedia,
  VideoProgressCallback,
} from "./types.js";
import { FrameGalleryStore } from "./frame-gallery-store.js";
import { VaultWriter } from "./vault-writer.js";
import { videoUnderstandingSchema } from "./video-observer.js";

// Keep optional analysis metadata intact. In particular, never strip visual
// observations or retrieved resources while round-tripping a repair manifest.
const analysisSchema = z
  .object({
    title: z.string().min(1),
    synopsis: z.string().min(1),
    whyUseful: z.string().nullable(),
    takeaways: z.array(z.string()),
    topics: z.array(z.string()),
    entities: z.array(
      z
        .object({
          name: z.string(),
          type: z.enum([
            "place",
            "restaurant",
            "product",
            "person",
            "organization",
            "other",
          ]),
          location: z.string().nullable(),
          description: z.string().nullable(),
          confidence: z.number().min(0).max(1),
        })
        .passthrough(),
    ),
    recommendations: z.array(z.string()),
    claimsNeedingVerification: z.array(z.string()),
    evidence: z.array(
      z
        .object({
          claim: z.string(),
          source: z.enum(["transcript", "description", "frame", "comment"]),
          timestampSeconds: z.number().nonnegative().nullable(),
          quote: z.string().nullable(),
        })
        .passthrough(),
    ),
    classification: z
      .object({
        primaryDomain: z.enum(libraryDomains),
        country: z.string().nullable(),
        city: z.string().nullable(),
        subcategory: z.enum(librarySubcategories),
        secondaryTopics: z.array(z.string()),
        confidence: z.number().min(0).max(1),
      })
      .passthrough(),
    videoUnderstanding: videoUnderstandingSchema.optional(),
    frameGalleryId: z.string().uuid().optional(),
  })
  .passthrough();

const scopeId = z
  .string()
  .min(1)
  .max(200)
  .regex(/^[a-zA-Z0-9_-]+$/);
const digestSchema = z.string().regex(/^[a-f0-9]{64}$/);
const assignmentSchema = z
  .object({
    nodeId: z.string(),
    confidence: z.number(),
    assignedBy: z.string(),
    updatedAt: z.string(),
  })
  .strict();
// Capture and job are additionally checked against live owner-scoped state
// before any data can be restored. This schema validates every restored field.
const stateSchema = z
  .object({
    capture: z
      .object({
        id: scopeId,
        ownerUserId: scopeId,
        jobId: scopeId,
        notePath: z.string(),
        title: z.string(),
        synopsis: z.string(),
        whyUseful: z.string().nullable(),
        analysis: analysisSchema,
        topics: z.array(z.string()),
        entities: analysisSchema.shape.entities,
      })
      .passthrough(),
    job: z
      .object({
        id: scopeId,
        ownerUserId: scopeId,
        displayTitle: z.string().nullable(),
        updatedAt: z.string(),
      })
      .passthrough(),
    assignment: assignmentSchema.nullable(),
    facets: z.array(z.string()),
  })
  .strict();
const planSchema = z
  .object({
    version: z.literal(1),
    ownerUserId: scopeId,
    captureId: scopeId,
    createdAt: z.string(),
    before: stateSchema,
    sourceFiles: z
      .array(z.object({ path: z.string(), sha256: digestSchema }).strict())
      .min(1),
    beforeNote: z.string(),
    afterNote: z.string(),
    analysis: analysisSchema,
    frameGallery: z
      .object({ id: z.string().uuid(), manifestHash: digestSchema })
      .strict()
      .optional(),
  })
  .strict();
const journalSchema = z
  .object({
    plan: planSchema,
    planHash: digestSchema,
    journalHash: digestSchema,
    phase: z.enum([
      "planned",
      "applying",
      "applied",
      "rolling-back",
      "rolled-back",
    ]),
    after: stateSchema.nullable(),
  })
  .strict();

export type ReanalysisPlan = Omit<
  z.infer<typeof planSchema>,
  "before" | "analysis"
> & { before: ReanalysisState; analysis: AnalysisResult };
type Journal = {
  plan: ReanalysisPlan;
  planHash: string;
  phase: z.infer<typeof journalSchema>["phase"];
  after: ReanalysisState | null;
  journalHash?: string;
};
export type ReanalysisScope = {
  ownerUserId: string;
  captureId: string;
  manifestPath: string;
};
export interface ReanalysisDependencies {
  store: JobStore;
  mediaDir: string;
  vaultDir: string;
  workDir: string;
  processor?: { process(download: DownloadResult): Promise<ProcessedMedia> };
  analyzer?: {
    analyze(
      media: ProcessedMedia,
      transcript: string,
      userNote: string | null,
      onProgress?: VideoProgressCallback,
    ): Promise<AnalysisResult>;
  };
  /** Fault injection at durable boundaries, for deterministic recovery tests. */
  onVideoProgress?: VideoProgressCallback;
  onSampling?: (sampled: number, retained: number) => void;
  onProgress?: (phase: "selecting_frames" | "reviewing_video") => void;
  checkpoint?: (point: "journaled" | "note-written" | "committed") => void;
}

function hash(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}
function equal(left: unknown, right: unknown): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}
function inside(root: string, candidate: string): boolean {
  return candidate.startsWith(root + path.sep);
}
function durableWrite(
  filename: string,
  content: string | Buffer,
  exclusive = false,
): void {
  const temporary = `${filename}.${randomUUID()}.tmp`;
  let descriptor: number | undefined;
  try {
    descriptor = openSync(temporary, "wx", 0o600);
    writeFileSync(descriptor, content);
    fsyncSync(descriptor);
    closeSync(descriptor);
    descriptor = undefined;
    if (exclusive) {
      // The manifest lock serializes cooperating writers. Do not reserve an
      // empty file: interruption there would leave an unrecoverable backup.
      try {
        lstatSync(filename);
        throw new Error("Repair destination already exists");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }
    renameSync(temporary, filename);
    const directory = openSync(path.dirname(filename), "r");
    try {
      fsyncSync(directory);
    } finally {
      closeSync(directory);
    }
  } finally {
    if (descriptor !== undefined) closeSync(descriptor);
    try {
      unlinkSync(temporary);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
}

/** One explicitly scoped repair. Manifests contain private archive data and must
 * stay outside source control. Original media and unrelated notes are never written.
 */
export class Reanalysis {
  constructor(private readonly deps: ReanalysisDependencies) {}

  dryRun(
    scope: ReanalysisScope,
    expectedNoteDigest?: string,
  ): Promise<{ status: "planned"; planHash: string }> {
    return this.withLock(scope, false, () => this.plan(scope, expectedNoteDigest));
  }

  apply(scope: ReanalysisScope): Promise<{ status: "applied" }> {
    return this.withLock(scope, true, () => this.applyPlan(scope));
  }

  publicationStarted(scope: ReanalysisScope): boolean {
    const filename = this.manifestPath(scope.manifestPath, true);
    const raw: unknown = JSON.parse(readFileSync(filename, "utf8"));
    journalSchema.parse(raw);
    const journal = raw as Journal;
    if (
      hash(JSON.stringify(journal.plan)) !== journal.planHash ||
      journal.journalHash !== this.journalDigest(journal) ||
      journal.plan.ownerUserId !== scope.ownerUserId ||
      journal.plan.captureId !== scope.captureId
    )
      throw new Error("Invalid repair journal");
    return (
      journal.phase === "applied" ||
      (journal.phase === "applying" && journal.after !== null)
    );
  }

  rollback(scope: ReanalysisScope): Promise<{ status: "rolled-back" }> {
    return this.withLock(scope, true, () => this.restore(scope));
  }

  private async plan(
    scope: ReanalysisScope,
    expectedNoteDigest?: string,
  ): Promise<{ status: "planned"; planHash: string }> {
    this.validateScope(scope);
    const manifest = this.manifestPath(scope.manifestPath, false);
    const before = this.deps.store.ownedReanalysisState(
      scope.ownerUserId,
      scope.captureId,
    );
    this.assertStateScope(scope, before);
    const note = this.notePath(before);
    const sourceFiles = await this.sourceFiles(before);
    const noteBytes = readFileSync(note);
    // Bind the queued snapshot to these exact journal bytes, after asynchronous
    // source hashing and before processing or paid analysis can begin.
    if (expectedNoteDigest !== undefined && hash(noteBytes) !== expectedNoteDigest)
      throw new Error("stale_capture");
    const beforeNote = noteBytes.toString("base64");
    if (!this.deps.processor || !this.deps.analyzer)
      throw new Error(
        "Reanalysis analyzer and processor are required for dry-run",
      );
    await mkdir(this.deps.workDir, { recursive: true });
    const workRoot = realpathSync(this.deps.workDir);
    if (
      [realpathSync(this.deps.vaultDir), realpathSync(this.deps.mediaDir)].some(
        (root) => workRoot === root || inside(root, workRoot),
      )
    )
      throw new Error("Repair scratch directory must be outside the archive");
    const scratch = await mkdtemp(path.join(workRoot, "reanalysis-"));
    let preparedGallery = false;
    let journalWritten = false;
    try {
      const capture = before.capture;
      const video = capture.assets.filter((asset) => asset.kind === "video");
      if (video.length !== 1)
        throw new Error("Reanalysis requires exactly one archived video");
      const metadata = {
        id: capture.sourceId,
        platform: capture.platform,
        title: capture.title,
        description: capture.description,
        uploader: capture.creator,
        uploaderUrl: capture.creatorUrl,
        webpageUrl: capture.sourceUrl,
        uploadDate: capture.publishedAt?.replaceAll("-", "") ?? null,
        durationSeconds: capture.durationSeconds,
        comments: capture.comments,
      };
      // Processing writes only to a private scratch directory, and regenerates
      // real frames from the archived original rather than reusing thumbnails.
      this.deps.onProgress?.("selecting_frames");
      const media = await this.deps.processor.process({
        workDir: scratch,
        videoPath: video[0]!.path,
        thumbnailPath: null,
        metadata,
      });
      if (media.sampling)
        this.deps.onSampling?.(
          media.sampling.sampledFrameCount,
          media.sampling.retainedFrameCount,
        );
      if (!media.framePaths.length)
        throw new Error("Reanalysis requires regenerated video frames");
      this.deps.onProgress?.("reviewing_video");
      const result = await this.deps.analyzer.analyze(
        media,
        capture.translatedTranscript || capture.transcript,
        before.job.userNote,
        ...(this.deps.onVideoProgress
          ? ([this.deps.onVideoProgress] as const)
          : []),
      );
      const analysis = analysisSchema.parse(result) as AnalysisResult;
      delete analysis.frameGalleryId;
      let frameGallery: ReanalysisPlan["frameGallery"];
      if (media.frameGallery) {
        frameGallery = await new FrameGalleryStore(this.deps.mediaDir).stage(
          { ownerUserId: scope.ownerUserId, jobId: before.job.id },
          media.frameGallery,
          analysis.videoUnderstanding,
          `${manifest}.frames`,
        );
        preparedGallery = true;
        analysis.frameGalleryId = frameGallery.id;
      }
      const relative = await new VaultWriter(scratch).write({
        job: before.job,
        media,
        transcript: capture.transcript,
        sourceLanguage: capture.sourceLanguage,
        translatedTranscript: capture.translatedTranscript,
        translationLanguage: capture.translationLanguage,
        analysis,
        archivedVideoPath: video[0]!.path,
        archivedAudioPath:
          capture.assets.find((asset) => asset.kind === "audio")?.path ?? null,
        archivedThumbnailPath:
          capture.assets.find((asset) => asset.kind === "thumbnail")?.path ??
          null,
      });
      let afterNote = await readFile(path.join(scratch, relative), "utf8");
      // Preserve manual library placement in the proposed portable note too.
      const frontmatter = /^---\n([\s\S]*?)\n---\n/.exec(afterNote);
      if (!frontmatter)
        throw new Error("Generated repair note has no frontmatter");
      const properties = parse(frontmatter[1]!) as Record<string, unknown>;
      const manual = before.assignment?.assignedBy === "manual";
      const classification = analysis.classification;
      const classified =
        classification.confidence >= 0.65 &&
        classification.primaryDomain !== "Other";
      const breadcrumb = manual
        ? this.deps.store.libraryBreadcrumb(
            before.assignment!.nodeId,
            scope.ownerUserId,
          )
        : [];
      properties.classification_source = manual
        ? "manual"
        : classified
          ? "automatic"
          : "unclassified";
      properties.primary_breadcrumb = manual
        ? breadcrumb.map((node) => node.label)
        : classified
          ? [
              classification.primaryDomain,
              ...(classification.primaryDomain === "Travel"
                ? [classification.country, classification.city].filter(Boolean)
                : []),
              classification.subcategory,
            ]
          : [];
      if (manual) {
        properties.library_node_id = before.assignment!.nodeId;
        properties.library_node_ids = breadcrumb.map((node) => node.id);
      }
      afterNote = `---\n${stringify(properties, { lineWidth: 0 }).trimEnd()}\n---\n${afterNote.slice(frontmatter[0].length)}`;
      // Reject changes made while slow processing/model work ran.
      if (
        !equal(
          before,
          this.deps.store.ownedReanalysisState(
            scope.ownerUserId,
            scope.captureId,
          ),
        ) ||
        beforeNote !== readFileSync(this.notePath(before)).toString("base64") ||
        !equal(sourceFiles, await this.sourceFiles(before))
      )
        throw new Error("Source changed during dry-run");
      const plan: ReanalysisPlan = {
        version: 1,
        ownerUserId: scope.ownerUserId,
        captureId: scope.captureId,
        createdAt: new Date().toISOString(),
        before,
        sourceFiles,
        beforeNote,
        afterNote: Buffer.from(afterNote).toString("base64"),
        analysis,
        ...(frameGallery ? { frameGallery } : {}),
      };
      const planHash = hash(JSON.stringify(plan));
      this.writeJournal(
        manifest,
        { plan, planHash, phase: "planned", after: null },
        true,
      );
      journalWritten = true;
      return { status: "planned", planHash };
    } finally {
      if (preparedGallery && !journalWritten)
        await rm(`${manifest}.frames`, { recursive: true, force: true });
      await rm(scratch, { recursive: true, force: true });
    }
  }

  private async applyPlan(
    scope: ReanalysisScope,
  ): Promise<{ status: "applied" }> {
    const { filename, journal, current, note } = await this.load(scope);
    if (journal.phase === "rolled-back" || journal.phase === "rolling-back")
      throw new Error("Plan has entered rollback; create a new dry-run");
    const before = equal(current, journal.plan.before);
    const after = journal.after !== null && equal(current, journal.after);
    const noteBody = readFileSync(note).toString("base64");
    if (!before && !after) throw new Error("Stale reanalysis state");
    if (
      journal.phase === "planned" &&
      (!before || noteBody !== journal.plan.beforeNote)
    )
      throw new Error("Stale reanalysis note");
    if (
      noteBody !== journal.plan.beforeNote &&
      noteBody !== journal.plan.afterNote
    )
      throw new Error("Note changed outside reanalysis");
    // A separately durable, immutable copy precedes every possible archive write.
    if (journal.plan.analysis.frameGalleryId !== journal.plan.frameGallery?.id)
      throw new Error("Repair gallery reference mismatch");
    this.ensureBackup(filename, journal);
    if (journal.plan.frameGallery) {
      await new FrameGalleryStore(this.deps.mediaDir).publish(
        { ownerUserId: scope.ownerUserId, jobId: current.job.id },
        `${filename}.frames`,
        journal.plan.frameGallery,
      );
    }
    journal.phase = "applying";
    this.writeJournal(filename, journal);
    if (after) {
      durableWrite(note, Buffer.from(journal.plan.afterNote, "base64"));
    } else {
      this.deps.store.commitOwnedReanalysis(
        scope.ownerUserId,
        scope.captureId,
        current,
        { analysis: journal.plan.analysis },
        (state) => {
          journal.after = state;
          this.writeJournal(filename, journal);
          this.deps.checkpoint?.("journaled");
          // Recheck the destination inside the DB lock, before replacing the note.
          if (
            this.notePath(current) !== note ||
            ![journal.plan.beforeNote, journal.plan.afterNote].includes(
              readFileSync(note).toString("base64"),
            )
          )
            throw new Error("Note changed during apply");
          durableWrite(note, Buffer.from(journal.plan.afterNote, "base64"));
          this.deps.checkpoint?.("note-written");
        },
      );
    }
    this.deps.checkpoint?.("committed");
    journal.phase = "applied";
    this.writeJournal(filename, journal);
    return { status: "applied" };
  }

  private async restore(
    scope: ReanalysisScope,
  ): Promise<{ status: "rolled-back" }> {
    const { filename, journal, current, note } = await this.load(scope);
    const before = equal(current, journal.plan.before);
    const after = journal.after !== null && equal(current, journal.after);
    if (!before && !after)
      throw new Error(
        "Stale reanalysis state; refusing to overwrite later edits",
      );
    const noteBody = readFileSync(note).toString("base64");
    if (
      noteBody !== journal.plan.beforeNote &&
      noteBody !== journal.plan.afterNote
    )
      throw new Error("Note changed outside reanalysis");
    this.ensureBackup(filename, journal);
    journal.phase = "rolling-back";
    this.writeJournal(filename, journal);
    this.deps.store.commitOwnedReanalysis(
      scope.ownerUserId,
      scope.captureId,
      current,
      { restore: journal.plan.before },
      () => {
        this.deps.checkpoint?.("journaled");
        if (
          this.notePath(current) !== note ||
          ![journal.plan.beforeNote, journal.plan.afterNote].includes(
            readFileSync(note).toString("base64"),
          )
        )
          throw new Error("Note changed during rollback");
        durableWrite(note, Buffer.from(journal.plan.beforeNote, "base64"));
        this.deps.checkpoint?.("note-written");
      },
    );
    this.deps.checkpoint?.("committed");
    journal.phase = "rolled-back";
    this.writeJournal(filename, journal);
    return { status: "rolled-back" };
  }

  private validateScope(scope: ReanalysisScope): void {
    scopeId.parse(scope.ownerUserId);
    scopeId.parse(scope.captureId);
  }

  private async withLock<T>(
    scope: ReanalysisScope,
    existing: boolean,
    action: () => Promise<T>,
  ): Promise<T> {
    this.validateScope(scope);
    const filename = this.manifestPath(scope.manifestPath, existing);
    const lock = `${filename}.lock`;
    const token = `${process.pid}:${randomUUID()}`;
    try {
      const stat = lstatSync(lock);
      if (!stat.isFile() || stat.nlink !== 1 || realpathSync(lock) !== lock)
        throw new Error("Unsafe reanalysis lock");
      const previous = readFileSync(lock, "utf8");
      const pidText = /^(\d+):[a-f0-9-]+$/.exec(previous)?.[1];
      const pid = pidText ? Number(pidText) : 0;
      if (!Number.isSafeInteger(pid) || pid <= 0)
        throw new Error("Invalid reanalysis lock; inspect before removing");
      let active = true;
      try {
        process.kill(pid, 0);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ESRCH") active = false;
      }
      if (active) throw new Error("Reanalysis manifest is already in use");
      // A dead process cannot update its token. Recover only this exact lock.
      if (readFileSync(lock, "utf8") !== previous)
        throw new Error("Reanalysis lock changed");
      unlinkSync(lock);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    const descriptor = openSync(lock, "wx", 0o600);
    try {
      writeFileSync(descriptor, token);
      fsyncSync(descriptor);
    } finally {
      closeSync(descriptor);
    }
    try {
      return await action();
    } finally {
      if (readFileSync(lock, "utf8") === token) unlinkSync(lock);
    }
  }

  private assertStateScope(
    scope: ReanalysisScope,
    state: ReanalysisState,
  ): void {
    if (
      state.capture.id !== scope.captureId ||
      state.capture.ownerUserId !== scope.ownerUserId ||
      state.job.ownerUserId !== scope.ownerUserId ||
      state.capture.jobId !== state.job.id
    )
      throw new Error("Manifest ownership mismatch");
    if (
      state.capture.sourceHash !== state.job.sourceHash ||
      state.capture.sourceUrl !== state.job.sourceUrl
    )
      throw new Error("Capture source fingerprint mismatch");
  }

  private notePath(state: ReanalysisState): string {
    const root = realpathSync(this.deps.vaultDir);
    const ownerRoot = path.join(
      root,
      "Social Knowledge",
      "Users",
      scopeId.parse(state.capture.ownerUserId),
      "Captures",
    );
    if (path.isAbsolute(state.capture.notePath))
      throw new Error("Unsafe note path");
    const filename = path.resolve(root, state.capture.notePath);
    if (
      !inside(ownerRoot, filename) ||
      !lstatSync(filename).isFile() ||
      realpathSync(filename) !== filename ||
      lstatSync(filename).nlink !== 1
    )
      throw new Error("Unsafe note path");
    return filename;
  }

  private async sourceFiles(
    state: ReanalysisState,
  ): Promise<Array<{ path: string; sha256: string }>> {
    const root = realpathSync(this.deps.mediaDir);
    const files: Array<{ path: string; sha256: string }> = [];
    for (const asset of state.capture.assets) {
      const filename = path.resolve(asset.path);
      if (
        asset.captureId !== state.capture.id ||
        !inside(root, filename) ||
        path.basename(path.dirname(filename)) !== state.job.id ||
        !lstatSync(filename).isFile() ||
        realpathSync(filename) !== filename ||
        lstatSync(filename).nlink !== 1
      )
        throw new Error("Unsafe archived asset path");
      const digest = createHash("sha256");
      for await (const chunk of createReadStream(filename))
        digest.update(chunk as Buffer);
      files.push({ path: filename, sha256: digest.digest("hex") });
    }
    if (!files.length) throw new Error("Archived source missing");
    return files;
  }

  private manifestPath(value: string, existing: boolean): string {
    const filename = path.resolve(value);
    if (realpathSync(path.dirname(filename)) !== path.dirname(filename))
      throw new Error("Unsafe manifest directory");
    for (const root of [
      realpathSync(this.deps.mediaDir),
      realpathSync(this.deps.vaultDir),
    ])
      if (filename === root || inside(root, filename))
        throw new Error("Manifest must be outside the archive");
    try {
      const stat = lstatSync(filename);
      if (
        !existing ||
        !stat.isFile() ||
        stat.nlink !== 1 ||
        realpathSync(filename) !== filename
      )
        throw new Error("Unsafe or existing manifest path");
    } catch (error) {
      if (existing || (error as NodeJS.ErrnoException).code !== "ENOENT")
        throw error;
    }
    return filename;
  }

  private async load(scope: ReanalysisScope) {
    this.validateScope(scope);
    const filename = this.manifestPath(scope.manifestPath, true);
    // Parse without normalizing field order: hashes cover the original JSON plan.
    const raw: unknown = JSON.parse(readFileSync(filename, "utf8"));
    journalSchema.parse(raw);
    const journal = raw as Journal;
    if (hash(JSON.stringify(journal.plan)) !== journal.planHash)
      throw new Error("Manifest checksum mismatch");
    if (journal.journalHash !== this.journalDigest(journal))
      throw new Error("Manifest journal checksum mismatch");
    if (
      journal.plan.ownerUserId !== scope.ownerUserId ||
      journal.plan.captureId !== scope.captureId
    )
      throw new Error("Manifest ownership mismatch");
    this.assertStateScope(scope, journal.plan.before);
    const current = this.deps.store.ownedReanalysisState(
      scope.ownerUserId,
      scope.captureId,
    );
    this.assertStateScope(scope, current);
    const note = this.notePath(current);
    if (this.notePath(journal.plan.before) !== note)
      throw new Error("Manifest note path mismatch");
    if (journal.after) {
      this.assertStateScope(scope, journal.after);
      if (this.notePath(journal.after) !== note)
        throw new Error("Manifest note path mismatch");
    }
    if (!equal(journal.plan.sourceFiles, await this.sourceFiles(current)))
      throw new Error("Archived source changed since dry-run");
    return { filename, journal, current, note };
  }

  private writeJournal(
    filename: string,
    journal: Journal,
    exclusive = false,
  ): void {
    durableWrite(
      filename,
      JSON.stringify(
        { ...journal, journalHash: this.journalDigest(journal) },
        null,
        2,
      ) + "\n",
      exclusive,
    );
  }

  private journalDigest(journal: Journal): string {
    return hash(
      JSON.stringify({
        planHash: journal.planHash,
        phase: journal.phase,
        after: journal.after,
      }),
    );
  }

  private ensureBackup(filename: string, journal: Journal): void {
    const backup = `${filename}.backup.json`;
    const content = JSON.stringify({
      plan: journal.plan,
      planHash: journal.planHash,
    });
    try {
      const stat = lstatSync(backup);
      if (
        !stat.isFile() ||
        stat.nlink !== 1 ||
        realpathSync(backup) !== backup ||
        readFileSync(backup, "utf8") !== content
      )
        throw new Error("Invalid reanalysis backup");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      durableWrite(backup, content, true);
    }
  }
}
