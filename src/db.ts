import Database from "better-sqlite3";
import { ASK_STALE_ATTEMPT_MS } from "./ask-limits.js";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { savedVideoSchema, type SavedVideo } from "./archive.js";
import type { UsageTask } from "./types.js";
import {
  summarizeAiUsage, summarizeVideoStorage, type RecordedUsageModel, type StorageWeek,
  type StoredVideoFile, type UsageGroup,
} from "./account-usage.js";
import type {
  AnalysisResult,
  AssetKind,
  AssetRecord,
  CaptureRecord,
  JobRecord,
  JobStatus,
  SocialComment,
  SourceType,
} from "./types.js";
import type { JobEventRecord } from "./activity.js";
import { failureCodes, type FailureCode } from "./failures.js";
import {
  libraryDomains,
  slugifyLibraryLabel,
  unclassified,
  type LibraryClassification,
  type LibraryContentNode,
  type LibraryNode,
} from "./library.js";

type Row = Record<string, unknown>;

// Both initial backfill and single-capture updates use the original owner-scoped
// job. A note is searchable independently of the creator's post or comments.
const insertCaptureSearch = `
  INSERT INTO captures_fts_v3(capture_id,title,takeaways,creator,synopsis,description,topics,entities,transcript,user_note)
  SELECT c.id,c.title,
    (SELECT group_concat(value,' ') FROM json_each(c.analysis_json,'$.takeaways')),
    c.creator,c.synopsis,c.description,c.topics_text,c.entities_text,
    coalesce(c.transcript,'') || char(10) || coalesce(c.translated_transcript,''),
    j.user_note
  FROM captures c
  LEFT JOIN jobs j ON j.id=c.job_id AND j.owner_user_id=c.owner_user_id`;

export type ReanalysisState = {
  capture: CaptureRecord;
  job: JobRecord;
  assignment: {
    nodeId: string;
    confidence: number;
    assignedBy: string;
    updatedAt: string;
  } | null;
  facets: string[];
};

function persistedFailureCode(code: string): FailureCode {
  return (failureCodes as readonly string[]).includes(code)
    ? (code as FailureCode)
    : "unknown";
}

export const captureSortKeys = [
  "title",
  "savedAt",
  "source",
  "category",
  "topic",
] as const;

export type CaptureSortKey = (typeof captureSortKeys)[number];
export type CaptureSortDirection = "asc" | "desc";
export type CaptureSort = {
  key: CaptureSortKey;
  direction: CaptureSortDirection;
};

export const defaultCaptureSort: CaptureSort = {
  key: "savedAt",
  direction: "desc",
};

/**
 * The createdAt cursor is retained for the longstanding newest-first listing.
 * Every other sort stores its normalized sort value and always breaks ties by
 * capture id, so pages neither repeat nor skip equal values.
 */
export type CaptureCursor =
  { createdAt: string; id: string } | { value: string | null; id: string };

export type ThumbnailBackfillCandidate = {
  captureId: string;
  video: AssetRecord;
};

export type ThumbnailBackfillIssue = {
  captureId: string;
  reason: "missing_video" | "multiple_videos";
  videoCount: number;
};

export type InboxAnalyticsCounts = {
  totalCaptures: number;
  capturesLast24Hours: number;
  capturesLast7Days: number;
  failedImports: number;
};

export type ActivityFilter = "active" | "all" | "archived";
export type ActivityCursor = { createdAt: string; id: string };
export type FailedActivityCursor = {
  priority: number;
  updatedAt: string;
  id: string;
};
export type ActivityCounts = {
  active: number;
  queued: number;
  failed: number;
  savedToday: number;
  recentEvents: number;
};

const failedJobPrioritySql = `CASE COALESCE(error_code, 'unknown')
  WHEN 'authentication_required' THEN 0
  WHEN 'private_post' THEN 1
  WHEN 'ai_failed' THEN 2
  WHEN 'processing_failed' THEN 3
  WHEN 'platform_temporary' THEN 4
  WHEN 'unavailable' THEN 5
  WHEN 'unsupported_format' THEN 6
  WHEN 'archive_limit' THEN 7
  ELSE 8
END`;

export type ConversationCompaction = {
  id: string;
  conversationId: string;
  throughMessageId: string;
  summary: string;
  sourceIds: string[];
  provider: string | null;
  model: string | null;
  estimatedTokens: number | null;
  createdAt: string;
};

export type InvitationRole = "member" | "admin";

export type InvitationRecord = {
  id: string;
  role: InvitationRole;
  createdByUserId: string;
  createdAt: string;
  expiresAt: string;
  consumedAt: string | null;
  revokedAt: string | null;
};

export type AccountRecord = {
  id: string;
  username: string;
  displayName: string | null;
  avatarColor: string | null;
  role: string;
  suspendedAt: string | null;
  createdAt: string;
};

export type AiProviderId = "openai" | "cerebras";

export type AskSelection = {
  provider: AiProviderId;
  model: string;
  thinkingLevel: "minimal" | "low" | "medium" | "high" | null;
};

export type AiTaskSelections = {
  askProvider: AiProviderId | null;
  askModel: string | null;
  askThinkingLevel: AskSelection["thinkingLevel"];
  transcriptionProvider: AiProviderId | null;
  transcriptionModel: string | null;
  analysisProvider: AiProviderId | null;
  analysisModel: string | null;
  analysisThinkingLevel: "minimal" | "low" | "medium" | "high" | null;
  updatedAt: string | null;
};

export type AiTaskSelectionInput = Omit<
  AiTaskSelections,
  | "updatedAt"
  | "analysisThinkingLevel"
  | "askProvider"
  | "askModel"
  | "askThinkingLevel"
> & {
  askProvider?: AiProviderId | null;
  askModel?: string | null;
  askThinkingLevel?: AskSelection["thinkingLevel"];
  analysisThinkingLevel?: "minimal" | "low" | "medium" | "high" | null;
};

export type AiProviderConfiguration = {
  transcriptionModel: string | null;
  analysisModel: string | null;
  thinkingLevel: "minimal" | "low" | "medium" | "high" | null;
};

export class JobStore {
  readonly database: Database.Database;
  constructor(filename: string) {
    this.database = new Database(filename);
    this.database.pragma("busy_timeout = 5000");
    this.database.pragma("journal_mode = WAL");
    this.database.pragma("foreign_keys = ON");
    this.migrate();
    this.database.exec(`
      CREATE TABLE IF NOT EXISTS download_network_settings (
        id INTEGER PRIMARY KEY CHECK(id=1),
        enabled INTEGER NOT NULL DEFAULT 0 CHECK(enabled IN (0,1)),
        encrypted_profile TEXT,
        updated_at TEXT,
        updated_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
        last_test_at TEXT,
        last_test_ip TEXT
      );
      CREATE TABLE IF NOT EXISTS reprocess_runs (
        id TEXT PRIMARY KEY,
        owner_user_id TEXT NOT NULL REFERENCES users(id),
        capture_id TEXT NOT NULL REFERENCES captures(id) ON DELETE CASCADE,
        selection_json TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        status TEXT NOT NULL,
        phase TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE UNIQUE INDEX IF NOT EXISTS reprocess_active_capture
        ON reprocess_runs(capture_id) WHERE status IN ('queued','running');
      CREATE TABLE IF NOT EXISTS reprocess_events (
        id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL REFERENCES reprocess_runs(id) ON DELETE CASCADE,
        payload_json TEXT NOT NULL
      );
    `);
    const reprocessColumns = this.database.pragma("table_info(reprocess_runs)") as { name: string }[];
    if (!reprocessColumns.some(column => column.name === "next_retry_at"))
      this.database.exec("ALTER TABLE reprocess_runs ADD COLUMN next_retry_at TEXT");
  }
  close() {
    try {
      // Another replica may still be serving requests. Don't wait for it
      // during shutdown; SQLite can recover or checkpoint the WAL later.
      this.database.pragma("busy_timeout = 0");
      this.database.pragma("wal_checkpoint(TRUNCATE)");
    } catch {
      // A checkpoint is best effort; closing still releases this connection.
    }
    this.database.close();
  }

  ping(): boolean {
    try {
      return this.database.prepare("SELECT 1").pluck().get() === 1;
    } catch {
      return false;
    }
  }

  pruneExpiredAuth(nowIso = new Date().toISOString()) {
    const cutoff24h = new Date(Date.parse(nowIso) - 86_400_000).toISOString();
    return this.database.transaction(() => ({
      sessions: this.database.prepare("DELETE FROM sessions WHERE expires_at<=?").run(nowIso).changes,
      oauthCodes: this.database.prepare("DELETE FROM oauth_authorization_codes WHERE expires_at<=?").run(nowIso).changes,
      oauthAccessTokens: this.database.prepare("DELETE FROM oauth_access_tokens WHERE expires_at<=?").run(nowIso).changes,
      oauthRefreshTokens: this.database.prepare("DELETE FROM oauth_refresh_tokens WHERE expires_at<=?").run(nowIso).changes,
      invitations: this.database.prepare(
        "DELETE FROM invitations WHERE consumed_at IS NULL AND expires_at<=?",
      ).run(cutoff24h).changes,
    }))();
  }
  recoverInterruptedConversationAttempts() {
    return this.database
      .prepare(
        "UPDATE conversation_messages SET status='failed',error_code='provider_error' WHERE role='assistant' AND status='pending' AND created_at <= ?",
      )
      .run(new Date(Date.now() - ASK_STALE_ATTEMPT_MS).toISOString()).changes;
  }

  recoverInterruptedJobs() {
    const now = new Date().toISOString();
    this.database
      .prepare(
        `UPDATE jobs SET status='queued',updated_at=?,next_attempt_at=?,error=COALESCE(error,'Recovered after service restart') WHERE status IN ('downloading','processing','transcribing','translating','analyzing','writing')`,
      )
      .run(now, now);
  }

  createOrGet(input: {
    ownerUserId: string;
    sourceUrl: string;
    normalizedUrl: string;
    sourceHash: string;
    aiProvider?: "openai" | "cerebras" | null;
    transcriptionProvider?: AiProviderId | null;
    transcriptionModel?: string | null;
    analysisProvider?: AiProviderId | null;
    analysisModel?: string | null;
    analysisThinkingLevel?: "minimal" | "low" | "medium" | "high" | null;
    userNote?: string | undefined;
    initialFailure?: FailureCode;
  }) {
    const existing = this.getByHash(input.ownerUserId, input.sourceHash);
    if (existing) return { job: existing, created: false };
    const now = new Date().toISOString();
    const id = randomUUID();
    this.database
      .prepare(
        `INSERT INTO jobs(id,owner_user_id,source_url,normalized_url,source_hash,user_note,status,attempts,error,result_note_path,created_at,updated_at,next_attempt_at,ai_provider,transcription_provider,transcription_model,analysis_provider,analysis_model,analysis_thinking_level,error_code) VALUES(?,?,?,?,?,?,?,0,NULL,NULL,?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(
        id,
        input.ownerUserId,
        input.sourceUrl,
        input.normalizedUrl,
        input.sourceHash,
        input.userNote?.trim() || null,
        input.initialFailure ? "failed" : "queued",
        now,
        now,
        now,
        input.analysisProvider ?? input.aiProvider ?? null,
        input.transcriptionProvider ?? null,
        input.transcriptionModel ?? null,
        input.analysisProvider ?? input.aiProvider ?? null,
        input.analysisModel ?? null,
        input.analysisThinkingLevel ?? null,
        input.initialFailure ?? null,
      );
    this.addEvent(
      id,
      input.initialFailure ? "failed" : "queued",
      input.initialFailure ? null : "Capture accepted",
      input.initialFailure ?? null,
    );
    return { job: this.get(id) as JobRecord, created: true };
  }

  get(id: string) {
    return this.mapJob(
      this.database.prepare("SELECT * FROM jobs WHERE id=?").get(id) as
        Row | undefined,
    );
  }
  getByHash(ownerUserId: string, hash: string) {
    return this.mapJob(
      this.database
        .prepare("SELECT * FROM jobs WHERE owner_user_id=? AND source_hash=?")
        .get(ownerUserId, hash) as Row | undefined,
    );
  }
  getOwned(userId: string, id: string) {
    return this.mapJob(this.database.prepare(
      "SELECT * FROM jobs WHERE owner_user_id=? AND id=?",
    ).get(userId, id) as Row | undefined);
  }
  hasSavedVideo(ownerUserId: string, jobId: string) {
    return Boolean(this.database.prepare(
      `SELECT 1 FROM saved_job_videos v JOIN jobs j ON j.id=v.job_id
       WHERE j.owner_user_id=? AND v.job_id=?`,
    ).get(ownerUserId, jobId));
  }
  savedVideo(ownerUserId: string, jobId: string): SavedVideo | null {
    const row = this.database.prepare(
      `SELECT v.file_name AS fileName, v.size_bytes AS sizeBytes, v.metadata_json AS metadataJson
       FROM saved_job_videos v JOIN jobs j ON j.id=v.job_id
       WHERE j.owner_user_id=? AND v.job_id=?`,
    ).get(ownerUserId, jobId) as { fileName: string; sizeBytes: number; metadataJson: string } | undefined;
    if (!row) return null;
    try {
      const saved = savedVideoSchema.safeParse({
        fileName: row.fileName,
        sizeBytes: row.sizeBytes,
        metadata: JSON.parse(row.metadataJson),
      });
      return saved.success ? saved.data : null;
    } catch {
      return null;
    }
  }
  saveJobVideo(ownerUserId: string, jobId: string, video: SavedVideo) {
    return this.database.transaction(() => {
      const { fileName, sizeBytes, metadata } = savedVideoSchema.parse(video);
      const result = this.database.prepare(
        `INSERT INTO saved_job_videos(job_id,file_name,size_bytes,metadata_json)
         SELECT id,?,?,? FROM jobs WHERE owner_user_id=? AND id=? AND status='processing'
         ON CONFLICT(job_id) DO NOTHING`,
      ).run(fileName, sizeBytes, JSON.stringify(metadata), ownerUserId, jobId);
      if (result.changes !== 1) throw new Error("Cannot save video for this capture");
      this.addEvent(jobId, "processing", "Video saved");
    })();
  }
  clearSavedVideo(ownerUserId: string, jobId: string, fileName: string | undefined, failedBefore?: string) {
    return this.database.prepare(
      `DELETE FROM saved_job_videos WHERE job_id=? AND (? IS NULL OR file_name=?)
       AND EXISTS (SELECT 1 FROM jobs WHERE id=saved_job_videos.job_id AND owner_user_id=?
         AND (? IS NULL OR (status='failed' AND updated_at<=?)))`,
    ).run(jobId, fileName ?? null, fileName ?? null, ownerUserId, failedBefore ?? null, failedBefore ?? null).changes === 1;
  }

  /** Internal maintenance inventory. Subsequent reads and deletes are owner-scoped. */
  listExpiredSavedJobVideos(cutoffIso: string) {
    return this.database.prepare(
      `SELECT j.id AS jobId, j.owner_user_id AS ownerUserId, v.file_name AS fileName
       FROM saved_job_videos v JOIN jobs j ON j.id=v.job_id
       WHERE j.status='failed' AND j.updated_at<=?`,
    ).all(cutoffIso) as { jobId: string; ownerUserId: string; fileName: string }[];
  }

  pruneSavedJobVideo(
    candidate: { jobId: string; ownerUserId: string; fileName: string },
    cutoffIso: string,
    videoPath: string,
    remove: () => void,
  ) {
    // Serialize the short check-and-delete with HTTP retries and asset writers,
    // including other processes. If unlink fails, retain the saved-video row.
    this.database.transaction(() => {
      if (this.assetPathReferenceCount(videoPath) !== 0) return;
      if (this.clearSavedVideo(candidate.ownerUserId, candidate.jobId, candidate.fileName, cutoffIso))
        remove();
    }).immediate();
  }
  setJobArchived(ownerUserId: string, id: string, archived: boolean) {
    return this.database.transaction(() => {
      const job = this.getOwned(ownerUserId, id);
      if (!job) return { outcome: "not_found" as const };
      if (job.status !== "failed" || job.errorCode !== "unsupported_platform")
        return { outcome: "invalid_target" as const };
      // Visibility only: preserve the terminal time, attempts and event history.
      if (archived) {
        this.database.prepare(
          "UPDATE jobs SET archived_at=COALESCE(archived_at,?) WHERE id=? AND owner_user_id=? AND status='failed' AND error_code='unsupported_platform'",
        ).run(new Date().toISOString(), id, ownerUserId);
      } else {
        this.database.prepare(
          "UPDATE jobs SET archived_at=NULL WHERE id=? AND owner_user_id=? AND status='failed' AND error_code='unsupported_platform'",
        ).run(id, ownerUserId);
      }
      return { outcome: "ok" as const, job: this.getOwned(ownerUserId, id)! };
    })();
  }
  list(userId: string, limit = 50) {
    return (
      this.database
        .prepare(
          "SELECT * FROM jobs WHERE owner_user_id=? AND archived_at IS NULL ORDER BY created_at DESC LIMIT ?",
        )
        .all(userId, limit) as Row[]
    ).map((row) => this.mapJob(row) as JobRecord);
  }
  listActivityJobs(input: {
    userId: string;
    filter: ActivityFilter;
    limit: number;
    cursor?: ActivityCursor;
  }) {
    const where = [
      "owner_user_id=?",
      input.filter === "archived" ? "archived_at IS NOT NULL" : "archived_at IS NULL",
    ];
    const params: unknown[] = [input.userId];
    if (input.filter === "active")
      where.push(
        "status IN ('queued','downloading','processing','transcribing','translating','analyzing','writing')",
      );
    if (input.cursor) {
      where.push("(created_at < ? OR (created_at = ? AND id < ?))");
      params.push(
        input.cursor.createdAt,
        input.cursor.createdAt,
        input.cursor.id,
      );
    }
    params.push(input.limit + 1);
    const rows = this.database
      .prepare(
        `SELECT * FROM jobs WHERE ${where.join(" AND ")}
         ORDER BY created_at DESC,id DESC LIMIT ?`,
      )
      .all(...params) as Row[];
    const hasMore = rows.length > input.limit;
    const page = rows.slice(0, input.limit);
    const last = page.at(-1);
    return {
      jobs: page.map((row) => this.mapJob(row) as JobRecord),
      nextCursor:
        hasMore && last
          ? { createdAt: String(last.created_at), id: String(last.id) }
          : null,
    };
  }
  listFailedActivityJobs(input: {
    userId: string;
    limit: number;
    cursor?: FailedActivityCursor;
  }) {
    const where = ["owner_user_id=?", "status='failed'", "archived_at IS NULL"];
    const params: unknown[] = [input.userId];
    if (input.cursor) {
      where.push(
        `(${failedJobPrioritySql} > ? OR
          (${failedJobPrioritySql} = ? AND (updated_at < ? OR (updated_at = ? AND id < ?))))`,
      );
      params.push(
        input.cursor.priority,
        input.cursor.priority,
        input.cursor.updatedAt,
        input.cursor.updatedAt,
        input.cursor.id,
      );
    }
    params.push(input.limit + 1);
    const rows = this.database
      .prepare(
        `SELECT *,${failedJobPrioritySql} AS activity_failure_priority
         FROM jobs WHERE ${where.join(" AND ")}
         ORDER BY activity_failure_priority ASC,updated_at DESC,id DESC LIMIT ?`,
      )
      .all(...params) as Row[];
    const hasMore = rows.length > input.limit;
    const page = rows.slice(0, input.limit);
    const last = page.at(-1);
    return {
      jobs: page.map((row) => this.mapJob(row) as JobRecord),
      nextCursor:
        hasMore && last
          ? {
              priority: Number(last.activity_failure_priority),
              updatedAt: String(last.updated_at),
              id: String(last.id),
            }
          : null,
    };
  }
  countFailedActivityJobs(userId: string) {
    const row = this.database
      .prepare(
        "SELECT COUNT(*) AS total FROM jobs WHERE owner_user_id=? AND archived_at IS NULL AND status='failed'",
      )
      .get(userId) as Row;
    return Number(row.total ?? 0);
  }
  activityCounts(input: {
    userId: string;
    savedTodayStart: string;
    savedTodayEnd: string;
    recentEventsStart: string;
    recentEventsEnd: string;
  }): ActivityCounts {
    const row = this.database
      .prepare(
        `SELECT
           (SELECT COUNT(*) FROM jobs WHERE owner_user_id=? AND archived_at IS NULL AND status IN ('downloading','processing','transcribing','translating','analyzing','writing')) AS active,
           (SELECT COUNT(*) FROM jobs WHERE owner_user_id=? AND archived_at IS NULL AND status='queued') AS queued,
           (SELECT COUNT(*) FROM jobs WHERE owner_user_id=? AND archived_at IS NULL AND status='failed') AS failed,
           (SELECT COUNT(*) FROM captures WHERE owner_user_id=? AND created_at>=? AND created_at<?) AS savedToday,
           (SELECT COUNT(*) FROM job_events e JOIN jobs j ON j.id=e.job_id WHERE j.owner_user_id=? AND j.archived_at IS NULL AND e.created_at>=? AND e.created_at<=?) AS recentEvents`,
      )
      .get(
        input.userId,
        input.userId,
        input.userId,
        input.userId,
        input.savedTodayStart,
        input.savedTodayEnd,
        input.userId,
        input.recentEventsStart,
        input.recentEventsEnd,
      ) as Row;
    return {
      active: Number(row.active ?? 0),
      queued: Number(row.queued ?? 0),
      failed: Number(row.failed ?? 0),
      savedToday: Number(row.savedToday ?? 0),
      recentEvents: Number(row.recentEvents ?? 0),
    };
  }
  listFailed(userId: string) {
    return (
      this.database
        .prepare(
          "SELECT * FROM jobs WHERE owner_user_id=? AND archived_at IS NULL AND status='failed' ORDER BY created_at DESC",
        )
        .all(userId) as Row[]
    ).map((row) => this.mapJob(row) as JobRecord);
  }
  inboxAnalytics(
    ownerUserId: string,
    last24HoursCutoffIso: string,
    last7DaysCutoffIso: string,
  ): InboxAnalyticsCounts {
    const row = this.database
      .prepare(
        `SELECT
           (SELECT COUNT(*) FROM captures WHERE owner_user_id=?) AS totalCaptures,
           (SELECT COUNT(*) FROM captures WHERE owner_user_id=? AND created_at>=?) AS capturesLast24Hours,
           (SELECT COUNT(*) FROM captures WHERE owner_user_id=? AND created_at>=?) AS capturesLast7Days,
           (SELECT COUNT(*) FROM jobs WHERE owner_user_id=? AND archived_at IS NULL AND status='failed') AS failedImports`,
      )
      .get(
        ownerUserId,
        ownerUserId,
        last24HoursCutoffIso,
        ownerUserId,
        last7DaysCutoffIso,
        ownerUserId,
      ) as Row;
    return {
      totalCaptures: Number(row.totalCaptures ?? 0),
      capturesLast24Hours: Number(row.capturesLast24Hours ?? 0),
      capturesLast7Days: Number(row.capturesLast7Days ?? 0),
      failedImports: Number(row.failedImports ?? 0),
    };
  }
  claimNext(downloadsAllowed = true) {
    return this.database.transaction(() => {
      const now = new Date().toISOString();
      const row = this.database
        .prepare(
          `SELECT j.id, EXISTS(SELECT 1 FROM saved_job_videos v WHERE v.job_id=j.id) AS videoSaved
           FROM jobs j WHERE j.status='queued' AND j.next_attempt_at<=?
           AND (? OR EXISTS(SELECT 1 FROM saved_job_videos v WHERE v.job_id=j.id))
           ORDER BY j.created_at LIMIT 1`,
        )
        .get(now, Number(downloadsAllowed)) as { id: string; videoSaved: number } | undefined;
      if (!row) return null;
      const status = row.videoSaved ? "processing" : "downloading";
      this.database
        .prepare(
          "UPDATE jobs SET status=?,attempts=attempts+1,updated_at=? WHERE id=?",
        )
        .run(status, now, row.id);
      this.addEvent(row.id, status, row.videoSaved ? "Using saved video" : "Download started");
      return this.get(row.id);
    })();
  }
  setStatus(id: string, status: JobStatus) {
    this.database
      .prepare(
        "UPDATE jobs SET status=?,updated_at=?,error=NULL,error_code=NULL,error_detail=NULL WHERE id=?",
      )
      .run(status, new Date().toISOString(), id);
    this.addEvent(id, status, null);
  }
  setDisplayTitle(id: string, title: string | null, eventMessage?: string) {
    const cleaned = title?.trim();
    if (!cleaned) return;
    this.database
      .prepare("UPDATE jobs SET display_title=?,updated_at=? WHERE id=?")
      .run(cleaned.slice(0, 240), new Date().toISOString(), id);
    if (eventMessage) {
      const status = this.get(id)?.status;
      if (status) this.addEvent(id, status, eventMessage);
    }
  }
  complete(id: string, notePath: string) {
    this.database
      .prepare(
        "UPDATE jobs SET status='complete',result_note_path=?,error=NULL,error_code=NULL,error_detail=NULL,updated_at=? WHERE id=?",
      )
      .run(notePath, new Date().toISOString(), id);
    this.addEvent(id, "complete", "Capture archived");
  }
  fail(
    id: string,
    failure: {
      code: string;
      title: string;
      message: string;
      diagnostic: string;
    },
    maxAttempts: number,
  ) {
    const job = this.get(id);
    if (!job) return;
    const failureCode = persistedFailureCode(failure.code);
    const retry = job.attempts < maxAttempts;
    const now = new Date().toISOString();
    const next = new Date(
      Date.now() +
        Math.min(300, 15 * 2 ** Math.max(0, job.attempts - 1)) * 1000,
    ).toISOString();
    const status = retry ? "queued" : "failed";
    this.database.transaction(() => {
      this.database
        .prepare(
          "UPDATE jobs SET status=?,error=?,error_code=?,error_detail=?,updated_at=?,next_attempt_at=? WHERE id=?",
        )
        .run(
          status,
          failure.message.slice(0, 500),
          failureCode,
          failure.diagnostic.slice(0, 4000),
          now,
          next,
          id,
        );
      // A retryable failure still ends this attempt. Persist the terminal
      // boundary before queuing the next one so Activity never turns it into
      // a successful event or charges it the retry wait.
      this.addEvent(id, "failed", null, failureCode);
      if (retry) this.addEvent(id, "queued", "Retry scheduled");
    })();
  }
  retry(id: string, selections?: AiTaskSelectionInput | AiProviderId | null) {
    const job = this.get(id);
    if (!job || job.archivedAt || job.status !== "failed" || job.errorCode === "unsupported_platform") return false;
    const now = new Date().toISOString();
    const snapshot =
      typeof selections === "string"
        ? { analysisProvider: selections }
        : selections;
    this.database
      .prepare(
        `UPDATE jobs SET status='queued',attempts=0,error=NULL,error_code=NULL,error_detail=NULL,next_attempt_at=?,updated_at=?,
         ai_provider=COALESCE(?,ai_provider),transcription_provider=COALESCE(?,transcription_provider),transcription_model=COALESCE(?,transcription_model),analysis_provider=COALESCE(?,analysis_provider),analysis_model=COALESCE(?,analysis_model),analysis_thinking_level=CASE WHEN ? THEN ? ELSE analysis_thinking_level END WHERE id=?`,
      )
      .run(
        now,
        now,
        snapshot?.analysisProvider ?? null,
        snapshot && "transcriptionProvider" in snapshot
          ? snapshot.transcriptionProvider
          : null,
        snapshot && "transcriptionModel" in snapshot
          ? snapshot.transcriptionModel
          : null,
        snapshot?.analysisProvider ?? null,
        snapshot && "analysisModel" in snapshot ? snapshot.analysisModel : null,
        Number(Boolean(snapshot && "analysisThinkingLevel" in snapshot)),
        snapshot && "analysisThinkingLevel" in snapshot
          ? snapshot.analysisThinkingLevel
          : null,
        id,
      );
    this.addEvent(id, "queued", "Manual retry requested");
    return true;
  }
  retryAllFailed(
    ownerUserId: string,
    selections?: AiTaskSelectionInput | AiProviderId | null,
  ) {
    return this.database.transaction(() => {
      const rows = this.database
        .prepare(
          "SELECT id FROM jobs WHERE owner_user_id=? AND archived_at IS NULL AND status='failed' AND (error_code IS NULL OR error_code <> 'unsupported_platform')",
        )
        .all(ownerUserId) as Array<{ id: string }>;
      const now = new Date().toISOString();
      const snapshot =
        typeof selections === "string"
          ? { analysisProvider: selections }
          : selections;
      const retry = this.database.prepare(
        `UPDATE jobs SET status='queued',attempts=0,error=NULL,error_code=NULL,error_detail=NULL,next_attempt_at=?,updated_at=?,
         ai_provider=COALESCE(?,ai_provider),transcription_provider=COALESCE(?,transcription_provider),transcription_model=COALESCE(?,transcription_model),analysis_provider=COALESCE(?,analysis_provider),analysis_model=COALESCE(?,analysis_model),analysis_thinking_level=CASE WHEN ? THEN ? ELSE analysis_thinking_level END WHERE id=? AND owner_user_id=? AND archived_at IS NULL AND status='failed'`,
      );
      const retriedIds: string[] = [];
      for (const row of rows) {
        const result = retry.run(
          now,
          now,
          snapshot?.analysisProvider ?? null,
          snapshot && "transcriptionProvider" in snapshot
            ? snapshot.transcriptionProvider
            : null,
          snapshot && "transcriptionModel" in snapshot
            ? snapshot.transcriptionModel
            : null,
          snapshot?.analysisProvider ?? null,
          snapshot && "analysisModel" in snapshot
            ? snapshot.analysisModel
            : null,
          Number(Boolean(snapshot && "analysisThinkingLevel" in snapshot)),
          snapshot && "analysisThinkingLevel" in snapshot
            ? snapshot.analysisThinkingLevel
            : null,
          row.id,
          ownerUserId,
        );
        if (result.changes === 1) {
          this.addEvent(row.id, "queued", "Manual retry requested");
          retriedIds.push(row.id);
        }
      }
      return { requested: rows.length, retriedIds };
    })();
  }
  addEvent(
    jobId: string,
    status: string,
    message: string | null,
    failureCode: FailureCode | null = null,
  ) {
    this.database
      .prepare(
        "INSERT INTO job_events(id,job_id,status,message,failure_code,created_at) VALUES(?,?,?,?,?,?)",
      )
      .run(
        randomUUID(),
        jobId,
        status,
        message,
        failureCode,
        new Date().toISOString(),
      );
  }
  events(jobId: string) {
    return this.database
      .prepare(
        "SELECT id,status,message,failure_code AS failureCode,created_at AS createdAt FROM job_events WHERE job_id=? ORDER BY created_at,rowid",
      )
      .all(jobId) as JobEventRecord[];
  }

  createCapture(input: {
    job: JobRecord;
    sourceType: SourceType;
    sourceId: string;
    platform: string;
    title: string;
    creator: string | null;
    creatorUrl: string | null;
    description: string | null;
    transcript: string;
    sourceLanguage: string | null;
    translatedTranscript: string | null;
    translationLanguage: string | null;
    comments: SocialComment[];
    analysis: AnalysisResult;
    publishedAt: string | null;
    durationSeconds: number | null;
    notePath: string;
    assets: Array<{
      kind: AssetKind;
      path: string;
      mimeType: string;
      sizeBytes: number;
      position: number;
    }>;
  }) {
    const id = randomUUID();
    const now = new Date().toISOString();
    this.database.transaction(() => {
      this.database
        .prepare(
          `INSERT INTO captures(id,owner_user_id,job_id,source_hash,source_url,platform,source_type,source_id,title,creator,creator_url,description,transcript,source_language,translated_transcript,translation_language,comments_json,synopsis,why_useful,analysis_json,topics_text,entities_text,published_at,duration_seconds,note_path,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        )
        .run(
          id,
          input.job.ownerUserId,
          input.job.id,
          input.job.sourceHash,
          input.job.sourceUrl,
          input.platform,
          input.sourceType,
          input.sourceId,
          input.title,
          input.creator,
          input.creatorUrl,
          input.description,
          input.transcript,
          input.sourceLanguage,
          input.translatedTranscript,
          input.translationLanguage,
          JSON.stringify(input.comments),
          input.analysis.synopsis,
          input.analysis.whyUseful,
          JSON.stringify(input.analysis),
          input.analysis.topics.join(" "),
          input.analysis.entities.map((e) => e.name).join(" "),
          input.publishedAt,
          input.durationSeconds,
          input.notePath,
          now,
        );
      for (const asset of input.assets)
        this.database
          .prepare(
            "INSERT INTO assets(id,capture_id,kind,path,mime_type,size_bytes,position) VALUES(?,?,?,?,?,?,?)",
          )
          .run(
            randomUUID(),
            id,
            asset.kind,
            asset.path,
            asset.mimeType,
            asset.sizeBytes,
            asset.position,
          );
      this.indexCapture(id);
    })();
    return this.getCapture(id);
  }
  listCaptures(query: {
    userId?: string;
    limit: number;
    cursor?: CaptureCursor;
    sort?: CaptureSort;
    search?: string;
    platform?: string;
    sourceType?: string;
    nodeId?: string;
    topic?: string;
  }) {
    const sort = query.sort ?? defaultCaptureSort;
    const isDefaultSort =
      sort.key === defaultCaptureSort.key &&
      sort.direction === defaultCaptureSort.direction;
    const sortValue = captureSortExpression(sort.key);
    const where: string[] = [];
    const params: unknown[] = [];
    if (query.userId) {
      where.push("c.owner_user_id = ?");
      params.push(query.userId);
    }
    if (query.cursor) {
      if ("createdAt" in query.cursor) {
        if (!isDefaultSort) throw new Error("invalid_capture_cursor");
        where.push("(c.created_at < ? OR (c.created_at = ? AND c.id < ?))");
        params.push(
          query.cursor.createdAt,
          query.cursor.createdAt,
          query.cursor.id,
        );
      } else if (sort.key === "savedAt") {
        const comparison = sort.direction === "asc" ? ">" : "<";
        where.push(
          `(c.created_at ${comparison} ? OR (c.created_at = ? AND c.id < ?))`,
        );
        params.push(query.cursor.value, query.cursor.value, query.cursor.id);
      } else if (query.cursor.value === null) {
        where.push(`(${sortValue} IS NULL AND c.id < ?)`);
        params.push(query.cursor.id);
      } else {
        const comparison = sort.direction === "asc" ? ">" : "<";
        where.push(
          `(${sortValue} IS NULL OR ${sortValue} ${comparison} ? OR (${sortValue} = ? AND c.id < ?))`,
        );
        params.push(query.cursor.value, query.cursor.value, query.cursor.id);
      }
    }
    if (query.platform) {
      where.push("c.platform = ?");
      params.push(query.platform);
    }
    if (query.sourceType) {
      where.push("c.source_type = ?");
      params.push(query.sourceType);
    }
    if (query.nodeId) {
      where.push(`c.id IN (
        WITH RECURSIVE descendants(id) AS (
          SELECT ?
          UNION ALL
          SELECT n.id FROM library_nodes n JOIN descendants d ON n.parent_id=d.id
        )
        SELECT cl.capture_id FROM capture_library cl JOIN descendants d ON d.id=cl.node_id
      )`);
      params.push(query.nodeId);
    }
    if (query.topic) {
      where.push(
        "c.id IN (SELECT capture_id FROM captures_fts_v3 WHERE lower(topics) LIKE ?)",
      );
      params.push(`%${query.topic.toLowerCase()}%`);
    }
    if (query.search) {
      const tokens = query.search
        .replace(/[^\p{L}\p{N}\s]+/gu, " ")
        .trim()
        .split(/\s+/)
        .filter(Boolean)
        .slice(0, 12);
      if (tokens.length) {
        where.push(
          "c.id IN (SELECT capture_id FROM captures_fts_v3 WHERE captures_fts_v3 MATCH ?)",
        );
        params.push(tokens.map((token) => `"${token}"*`).join(" AND "));
      } else {
        where.push("1 = 0");
      }
    }
    params.push(query.limit + 1);
    const orderBy =
      sort.key === "savedAt"
        ? `c.created_at ${sort.direction.toUpperCase()},c.id DESC`
        : `(${sortValue} IS NULL) ASC,${sortValue} ${sort.direction.toUpperCase()},c.id DESC`;
    const rows = this.database
      .prepare(
        `WITH RECURSIVE category_roots(node_id,parent_id,label) AS (
           SELECT id,parent_id,label FROM library_nodes
           UNION ALL
           SELECT category_roots.node_id,parent.parent_id,parent.label
           FROM category_roots
           JOIN library_nodes parent ON parent.id=category_roots.parent_id
         )
         SELECT c.*,category.label AS inbox_category_label,
           ${sortValue} AS inbox_sort_value
         FROM captures c
         LEFT JOIN capture_library cl ON cl.capture_id=c.id
         LEFT JOIN (
           SELECT node_id,label FROM category_roots WHERE parent_id IS NULL
         ) category ON category.node_id=cl.node_id
         ${where.length ? "WHERE " + where.join(" AND ") : ""}
         ORDER BY ${orderBy} LIMIT ?`,
      )
      .all(...params) as Row[];
    const hasMore = rows.length > query.limit;
    const slicedRows = rows.slice(0, query.limit);
    const sliced = slicedRows.map((r) => this.mapCapture(r, false));
    const categoryLabels = new Map(
      slicedRows.map((row) => [
        String(row.id),
        row.inbox_category_label == null
          ? null
          : String(row.inbox_category_label),
      ]),
    );
    return {
      captures: sliced,
      categoryLabels,
      nextCursor: hasMore
        ? isDefaultSort
          ? {
              createdAt: String(rows[query.limit - 1]?.created_at),
              id: String(rows[query.limit - 1]?.id),
            }
          : {
              value:
                rows[query.limit - 1]?.inbox_sort_value === null
                  ? null
                  : String(rows[query.limit - 1]?.inbox_sort_value),
              id: String(rows[query.limit - 1]?.id),
            }
        : null,
    };
  }
  captureFilterFacets(userId: string) {
    const categories = this.libraryTree(userId)
      .filter(
        (node) =>
          node.captureCount > 0 &&
          (node.kind === "domain" || node.kind === "subcategory"),
      )
      .sort((a, b) => {
        if (a.kind !== b.kind) return a.kind === "domain" ? -1 : 1;
        return (
          b.captureCount - a.captureCount || a.label.localeCompare(b.label)
        );
      })
      .filter(
        (node, index, all) =>
          all.findIndex(
            (candidate) =>
              candidate.label.toLowerCase() === node.label.toLowerCase(),
          ) === index,
      )
      .slice(0, 12)
      .map(({ id, label, kind, captureCount }) => ({
        id,
        label,
        kind,
        count: captureCount,
      }));
    const topicCounts = this.database
      .prepare(
        `SELECT MIN(trim(CAST(topic.value AS TEXT))) AS label,
          COUNT(DISTINCT c.id) AS count
         FROM captures c
         JOIN json_each(
           CASE
             WHEN json_valid(c.analysis_json) THEN c.analysis_json
             ELSE '{"topics":[]}'
           END,
           '$.topics'
         ) AS topic ON topic.type='text'
         WHERE c.owner_user_id=?
           AND json_type(
             CASE
               WHEN json_valid(c.analysis_json) THEN c.analysis_json
               ELSE '{"topics":[]}'
             END,
             '$.topics'
           )='array'
           AND trim(CAST(topic.value AS TEXT))<>''
         GROUP BY lower(trim(CAST(topic.value AS TEXT)))`,
      )
      .all(userId) as Array<{ label: string; count: number }>;
    const categoryLabels = new Set(
      categories.map((category) => category.label.toLowerCase()),
    );
    const topics = topicCounts
      .filter((topic) => !categoryLabels.has(topic.label.toLowerCase()))
      .sort((a, b) => b.count - a.count || a.label.localeCompare(b.label))
      .slice(0, 12);
    return { categories, topics };
  }
  getCapture(id: string) {
    const row = this.database
      .prepare("SELECT * FROM captures WHERE id=?")
      .get(id) as Row | undefined;
    return row ? this.mapCapture(row, true) : null;
  }
  getOwnedCapture(userId: string, id: string) {
    const capture = this.getCapture(id);
    return capture?.ownerUserId === userId ? capture : null;
  }
  getOwnedCaptureDetail(userId: string, id: string) {
    const row = this.database.prepare(
      `SELECT c.*,j.user_note FROM captures c
       JOIN jobs j ON j.id=c.job_id AND j.owner_user_id=c.owner_user_id
       WHERE c.id=? AND c.owner_user_id=?`,
    ).get(id, userId) as Row | undefined;
    return row
      ? { ...this.mapCapture(row, true), userNote: row.user_note as string | null }
      : null;
  }
  updateCaptureUserNote(userId: string, id: string, note: string | null) {
    const userNote = note?.trim() || null;
    return this.database.transaction(() => {
      const result = this.database.prepare(
        `UPDATE jobs SET user_note=?
         WHERE owner_user_id=? AND id=(
           SELECT job_id FROM captures WHERE id=? AND owner_user_id=?
         )`,
      ).run(userNote, userId, id, userId);
      if (!result.changes) return null;
      this.indexCapture(id);
      return { userNote };
    })();
  }
  getCaptureByJobId(jobId: string) {
    const row = this.database
      .prepare("SELECT * FROM captures WHERE job_id=?")
      .get(jobId) as Row | undefined;
    return row ? this.mapCapture(row, true) : null;
  }
  getCaptureBySource(ownerUserId: string, platform: string, sourceId: string) {
    const row = this.database
      .prepare(
        "SELECT * FROM captures WHERE owner_user_id=? AND platform=? AND source_id=? ORDER BY created_at LIMIT 1",
      )
      .get(ownerUserId, platform, sourceId) as Row | undefined;
    return row ? this.mapCapture(row, true) : null;
  }
  listAllCaptures() {
    return (
      this.database
        .prepare("SELECT * FROM captures ORDER BY created_at")
        .all() as Row[]
    ).map((row) => this.mapCapture(row, true));
  }

  assignClassification(
    captureId: string,
    classification: LibraryClassification,
    assignedBy: "automatic" | "manual" = "automatic",
    force = false,
  ) {
    const existing = this.libraryAssignment(captureId);
    if (
      existing?.assignedBy === "manual" &&
      assignedBy === "automatic" &&
      !force
    )
      return existing;
    if (
      classification.confidence < 0.65 ||
      classification.primaryDomain === "Other"
    ) {
      this.database
        .prepare("DELETE FROM capture_library WHERE capture_id=?")
        .run(captureId);
      return null;
    }
    let parentId = this.ensureLibraryNode(
      null,
      classification.primaryDomain,
      "domain",
    );
    if (classification.primaryDomain === "Travel" && classification.country) {
      parentId = this.ensureLibraryNode(
        parentId,
        normalizePlace(classification.country),
        "country",
      );
      if (classification.city)
        parentId = this.ensureLibraryNode(
          parentId,
          normalizePlace(classification.city),
          "city",
        );
    }
    parentId = this.ensureLibraryNode(
      parentId,
      classification.subcategory,
      "subcategory",
    );
    this.database
      .prepare(
        `INSERT INTO capture_library(capture_id,node_id,confidence,assigned_by,updated_at) VALUES(?,?,?,?,?)
      ON CONFLICT(capture_id) DO UPDATE SET node_id=excluded.node_id,confidence=excluded.confidence,assigned_by=excluded.assigned_by,updated_at=excluded.updated_at`,
      )
      .run(
        captureId,
        parentId,
        classification.confidence,
        assignedBy,
        new Date().toISOString(),
      );
    this.database
      .prepare("DELETE FROM capture_library_facets WHERE capture_id=?")
      .run(captureId);
    const insertFacet = this.database.prepare(
      "INSERT INTO capture_library_facets(capture_id,label) VALUES(?,?)",
    );
    for (const topic of [
      ...new Set(
        classification.secondaryTopics
          .map((value) => value.trim())
          .filter(Boolean),
      ),
    ])
      insertFacet.run(captureId, topic);
    return this.libraryAssignment(captureId);
  }
  moveCapture(captureId: string, nodeId: string) {
    if (!this.getCapture(captureId) || !this.libraryNodeRecord(nodeId))
      throw new Error("Capture or library node not found");
    this.database
      .prepare(
        `INSERT INTO capture_library(capture_id,node_id,confidence,assigned_by,updated_at) VALUES(?,?,1,'manual',?)
      ON CONFLICT(capture_id) DO UPDATE SET node_id=excluded.node_id,confidence=1,assigned_by='manual',updated_at=excluded.updated_at`,
      )
      .run(captureId, nodeId, new Date().toISOString());
  }
  libraryAssignment(captureId: string) {
    return this.database
      .prepare(
        "SELECT node_id AS nodeId,confidence,assigned_by AS assignedBy,updated_at AS updatedAt FROM capture_library WHERE capture_id=?",
      )
      .get(captureId) as
      | {
          nodeId: string;
          confidence: number;
          assignedBy: string;
          updatedAt: string;
        }
      | undefined;
  }
  libraryBreadcrumb(nodeId: string, userId?: string) {
    const result: LibraryNode[] = [];
    let current = this.libraryNodeRecord(nodeId, userId);
    const seen = new Set<string>();
    while (current) {
      if (seen.has(current.id))
        throw new Error("Library taxonomy contains a cycle");
      seen.add(current.id);
      result.unshift(current);
      current = current.parentId
        ? this.libraryNodeRecord(current.parentId, userId)
        : null;
    }
    return result;
  }
  libraryTree(userId?: string) {
    const rows = this.database
      .prepare(
        `WITH RECURSIVE ancestry(descendant_id,ancestor_id) AS (
           SELECT id,id FROM library_nodes
           UNION ALL
           SELECT ancestry.descendant_id,parent.id
           FROM ancestry
           JOIN library_nodes current ON current.id=ancestry.ancestor_id
           JOIN library_nodes parent ON parent.id=current.parent_id
         ),
         capture_counts AS (
           SELECT ancestry.ancestor_id AS node_id,COUNT(*) AS capture_count
           FROM ancestry
           JOIN capture_library cl ON cl.node_id=ancestry.descendant_id
           JOIN captures c ON c.id=cl.capture_id
           ${userId ? "WHERE c.owner_user_id=?" : ""}
           GROUP BY ancestry.ancestor_id
         )
         SELECT n.id,n.parent_id AS parentId,n.label,n.slug,n.kind,
           COALESCE(capture_counts.capture_count,0) AS captureCount
         FROM library_nodes n
         LEFT JOIN capture_counts ON capture_counts.node_id=n.id
         ORDER BY n.label COLLATE NOCASE`,
      )
      .all(...(userId ? [userId] : [])) as Row[];
    const visibleRows = userId
      ? rows.filter((row) => Number(row.captureCount) > 0)
      : rows;
    const visibleChildCounts = new Map<string, number>();
    for (const row of visibleRows) {
      const parentId = row.parentId as string | null;
      if (parentId)
        visibleChildCounts.set(
          parentId,
          (visibleChildCounts.get(parentId) ?? 0) + 1,
        );
    }
    const nodes = visibleRows.map((row) => ({
      ...row,
      childCount: visibleChildCounts.get(String(row.id)) ?? 0,
      captureCount: Number(row.captureCount),
    })) as unknown as LibraryNode[];
    return nodes;
  }
  libraryNode(id: string, userId?: string) {
    const node = userId
      ? (this.libraryTree(userId).find((candidate) => candidate.id === id) ??
        null)
      : this.libraryNodeRecord(id);
    if (!node) return null;
    const children = this.libraryTree(userId).filter(
      (candidate) => candidate.parentId === id,
    );
    const captures = (
      this.database
        .prepare(
          `SELECT c.* FROM captures c JOIN capture_library cl ON cl.capture_id=c.id WHERE cl.node_id=?${userId ? " AND c.owner_user_id=?" : ""} ORDER BY c.created_at DESC`,
        )
        .all(...(userId ? [id, userId] : [id])) as Row[]
    ).map((row) => this.mapCapture(row, false));
    return {
      ...node,
      breadcrumb: this.libraryBreadcrumb(id, userId),
      children,
      captures,
    };
  }
  libraryContentNode(id: string, userId: string): LibraryContentNode | null {
    const tree = this.libraryTree(userId);
    const node = tree.find((candidate) => candidate.id === id);
    if (!node) return null;
    const nodesById = new Map(
      tree.map((candidate) => [candidate.id, candidate]),
    );
    const breadcrumb = (nodeId: string) => {
      const result: Array<{ id: string; label: string }> = [];
      let current = nodesById.get(nodeId);
      const seen = new Set<string>();
      while (current) {
        if (seen.has(current.id))
          throw new Error("Library taxonomy contains a cycle");
        seen.add(current.id);
        result.unshift({ id: current.id, label: current.label });
        current = current.parentId
          ? nodesById.get(current.parentId)
          : undefined;
      }
      return result;
    };
    const nodeBreadcrumb = breadcrumb(id).map(({ id: breadcrumbId }) => {
      const breadcrumbNode = nodesById.get(breadcrumbId);
      if (!breadcrumbNode) throw new Error("Library taxonomy is incomplete");
      return breadcrumbNode;
    });
    const captures = (
      this.database
        .prepare(
          `WITH RECURSIVE descendants(id) AS (
             SELECT ?
             UNION ALL
             SELECT child.id FROM library_nodes child
             JOIN descendants parent ON child.parent_id=parent.id
           )
           SELECT c.id,c.title,c.platform,c.creator,c.creator_url AS creatorUrl,
             c.source_url AS sourceUrl,c.synopsis,c.analysis_json AS analysisJson,
             c.created_at AS createdAt,cl.node_id AS nodeId
           FROM captures c
           JOIN capture_library cl ON cl.capture_id=c.id
           JOIN descendants d ON d.id=cl.node_id
           WHERE c.owner_user_id=?
           ORDER BY c.created_at DESC,c.id DESC`,
        )
        .all(id, userId) as Row[]
    ).map((row) => {
      let takeaways: string[] = [];
      try {
        const analysis = JSON.parse(String(row.analysisJson)) as {
          takeaways?: unknown;
        };
        takeaways = Array.isArray(analysis.takeaways)
          ? analysis.takeaways
              .filter((item): item is string => typeof item === "string")
              .slice(0, 8)
              .map((item) => item.slice(0, 1_000))
          : [];
      } catch {
        // A legacy malformed analysis must not make the library unreadable.
      }
      const assignedNode = nodesById.get(String(row.nodeId));
      if (!assignedNode) throw new Error("Library taxonomy is incomplete");
      return {
        id: String(row.id),
        title: String(row.title).slice(0, 500),
        platform: String(row.platform).slice(0, 80),
        creator:
          row.creator === null ? null : String(row.creator).slice(0, 300),
        creatorUrl:
          row.creatorUrl === null
            ? null
            : String(row.creatorUrl).slice(0, 4_096),
        sourceUrl: String(row.sourceUrl).slice(0, 4_096),
        synopsis: String(row.synopsis).slice(0, 2_000),
        takeaways,
        createdAt: String(row.createdAt),
        assignedNode: {
          id: String(row.nodeId),
          label: assignedNode.label,
        },
        breadcrumb: breadcrumb(String(row.nodeId)),
      };
    });
    return {
      ...node,
      breadcrumb: nodeBreadcrumb,
      children: tree.filter((candidate) => candidate.parentId === id),
      captures,
    };
  }
  unclassifiedCaptures(userId?: string) {
    return (
      this.database
        .prepare(
          `SELECT c.* FROM captures c LEFT JOIN capture_library cl ON cl.capture_id=c.id WHERE cl.capture_id IS NULL${userId ? " AND c.owner_user_id=?" : ""} ORDER BY c.created_at DESC`,
        )
        .all(...(userId ? [userId] : [])) as Row[]
    ).map((row) => this.mapCapture(row, false));
  }
  unclassifiedCaptureCount(userId?: string) {
    const row = this.database
      .prepare(
        `SELECT COUNT(*) AS count
         FROM captures c
         WHERE ${userId ? "c.owner_user_id=? AND " : ""}
           NOT EXISTS(
             SELECT 1 FROM capture_library cl WHERE cl.capture_id=c.id
           )`,
      )
      .get(...(userId ? [userId] : [])) as { count: number };
    return Number(row.count);
  }
  renameLibraryNode(id: string, label: string) {
    const node = this.libraryNodeRecord(id);
    if (!node) throw new Error("Library node not found");
    const cleaned = label.trim();
    if (!cleaned) throw new Error("Node label cannot be empty");
    const slug = slugifyLibraryLabel(cleaned);
    if (
      this.database
        .prepare(
          "SELECT id FROM library_nodes WHERE parent_id IS ? AND slug=? AND id<>?",
        )
        .get(node.parentId, slug, id)
    )
      throw new Error("A sibling with that name already exists");
    this.database
      .prepare(
        "UPDATE library_nodes SET label=?,slug=?,updated_at=? WHERE id=?",
      )
      .run(cleaned, slug, new Date().toISOString(), id);
    return this.libraryNodeRecord(id);
  }
  mergeLibraryNode(sourceId: string, targetId: string) {
    if (sourceId === targetId)
      throw new Error("Cannot merge a node into itself");
    const source = this.libraryNodeRecord(sourceId),
      target = this.libraryNodeRecord(targetId);
    if (!source || !target) throw new Error("Library node not found");
    if (source.kind !== target.kind)
      throw new Error("Only compatible node types can be merged");
    if (this.libraryBreadcrumb(targetId).some((node) => node.id === sourceId))
      throw new Error("Merge would create a cycle");
    this.database.transaction(() => {
      const children = this.database
        .prepare("SELECT label,slug FROM library_nodes WHERE parent_id=?")
        .all(sourceId) as Array<{ label: string; slug: string }>;
      for (const child of children)
        if (
          this.database
            .prepare(
              "SELECT id FROM library_nodes WHERE parent_id=? AND slug=?",
            )
            .get(targetId, child.slug)
        )
          throw new Error(`Merge would create duplicate child ${child.label}`);
      this.database
        .prepare(
          "UPDATE library_nodes SET parent_id=?,updated_at=? WHERE parent_id=?",
        )
        .run(targetId, new Date().toISOString(), sourceId);
      this.database
        .prepare(
          "UPDATE capture_library SET node_id=?,updated_at=? WHERE node_id=?",
        )
        .run(targetId, new Date().toISOString(), sourceId);
      this.database
        .prepare(
          "INSERT OR REPLACE INTO library_aliases(alias,node_id) VALUES(?,?)",
        )
        .run(source.slug, targetId);
      this.database
        .prepare("DELETE FROM library_nodes WHERE id=?")
        .run(sourceId);
    })();
    return this.libraryNodeRecord(targetId);
  }
  private ensureLibraryNode(
    parentId: string | null,
    label: string,
    kind: string,
  ) {
    const slug = slugifyLibraryLabel(label);
    const existing = this.database
      .prepare("SELECT id FROM library_nodes WHERE parent_id IS ? AND slug=?")
      .get(parentId, slug) as { id: string } | undefined;
    if (existing) return existing.id;
    const id = randomUUID(),
      now = new Date().toISOString();
    this.database
      .prepare(
        "INSERT INTO library_nodes(id,parent_id,label,slug,kind,created_at,updated_at) VALUES(?,?,?,?,?,?,?)",
      )
      .run(id, parentId, label, slug, kind, now, now);
    return id;
  }
  private libraryNodeRecord(id: string, userId?: string): LibraryNode | null {
    const row = this.database
      .prepare(
        `SELECT id,parent_id AS parentId,label,slug,kind,
      (SELECT COUNT(*) FROM library_nodes x WHERE x.parent_id=library_nodes.id) childCount,
      (SELECT COUNT(*) FROM capture_library cl JOIN captures c ON c.id=cl.capture_id WHERE cl.node_id=library_nodes.id${userId ? " AND c.owner_user_id=?" : ""}) captureCount FROM library_nodes WHERE id=?`,
      )
      .get(...(userId ? [userId, id] : [id])) as Row | undefined;
    return row
      ? ({
          ...row,
          childCount: Number(row.childCount),
          captureCount: Number(row.captureCount),
        } as unknown as LibraryNode)
      : null;
  }
  /** Complete owner-scoped compare-and-swap state for reversible maintenance. */
  ownedReanalysisState(
    ownerUserId: string,
    captureId: string,
  ): ReanalysisState {
    const capture = this.getOwnedCapture(ownerUserId, captureId);
    const job = capture && this.getOwned(ownerUserId, capture.jobId);
    if (!capture || !job) throw new Error("Owned capture not found");
    const facets = this.database
      .prepare(
        "SELECT label FROM capture_library_facets WHERE capture_id=? ORDER BY label",
      )
      .all(captureId) as Array<{ label: string }>;
    return {
      capture,
      job,
      assignment: this.libraryAssignment(captureId) ?? null,
      facets: facets.map((row) => row.label),
    };
  }

  /** The synchronous callback journals the new state and publishes its note before commit.
   * A crash can leave either note version; the caller's durable journal repairs it.
   * Never pass an async callback: SQLite must remain in this transaction throughout.
   */
  commitOwnedReanalysis(
    ownerUserId: string,
    captureId: string,
    expected: ReanalysisState,
    change: { analysis: AnalysisResult } | { restore: ReanalysisState },
    beforeCommit: (state: ReanalysisState) => void,
  ): ReanalysisState {
    return this.database
      .transaction(() => {
        const current = this.ownedReanalysisState(ownerUserId, captureId);
        if (JSON.stringify(current) !== JSON.stringify(expected))
          throw new Error("Stale reanalysis state");
        if ("analysis" in change) {
          this.replaceCaptureAnalysis(
            captureId,
            change.analysis,
            current.capture.notePath,
          );
          if (current.assignment?.assignedBy !== "manual") {
            this.database
              .prepare("DELETE FROM capture_library_facets WHERE capture_id=?")
              .run(captureId);
            this.assignClassification(
              captureId,
              change.analysis.classification,
            );
          }
        } else {
          const previous = change.restore;
          if (
            previous.capture.id !== captureId ||
            previous.capture.ownerUserId !== ownerUserId ||
            previous.job.id !== current.job.id ||
            previous.job.ownerUserId !== ownerUserId
          )
            throw new Error("Invalid owned restore state");
          const capture = previous.capture;
          this.database
            .prepare(
              "UPDATE captures SET title=?,synopsis=?,why_useful=?,analysis_json=?,topics_text=?,entities_text=?,note_path=? WHERE id=? AND owner_user_id=?",
            )
            .run(
              capture.title,
              capture.synopsis,
              capture.whyUseful,
              JSON.stringify(capture.analysis),
              capture.topics.join(" "),
              capture.entities.map((entity) => entity.name).join(" "),
              capture.notePath,
              captureId,
              ownerUserId,
            );
          this.database
            .prepare(
              "UPDATE jobs SET display_title=?,updated_at=? WHERE id=? AND owner_user_id=?",
            )
            .run(
              previous.job.displayTitle,
              previous.job.updatedAt,
              current.job.id,
              ownerUserId,
            );
          this.database
            .prepare("DELETE FROM capture_library WHERE capture_id=?")
            .run(captureId);
          if (previous.assignment) {
            const assignment = previous.assignment;
            this.database
              .prepare(
                "INSERT INTO capture_library(capture_id,node_id,confidence,assigned_by,updated_at) VALUES(?,?,?,?,?)",
              )
              .run(
                captureId,
                assignment.nodeId,
                assignment.confidence,
                assignment.assignedBy,
                assignment.updatedAt,
              );
          }
          this.database
            .prepare("DELETE FROM capture_library_facets WHERE capture_id=?")
            .run(captureId);
          for (const label of previous.facets)
            this.database
              .prepare(
                "INSERT INTO capture_library_facets(capture_id,label) VALUES(?,?)",
              )
              .run(captureId, label);
          this.indexCapture(captureId);
        }
        const next = this.ownedReanalysisState(ownerUserId, captureId);
        const result: unknown = beforeCommit(next);
        if (result && typeof (result as { then?: unknown }).then === "function")
          throw new Error("Reanalysis commit callback must be synchronous");
        return next;
      })
      .immediate();
  }

  replaceCaptureAnalysis(
    captureId: string,
    analysis: AnalysisResult,
    notePath: string,
  ) {
    this.database.transaction(() => {
      const capture = this.database
        .prepare("SELECT job_id FROM captures WHERE id=?")
        .get(captureId) as { job_id: string } | undefined;
      if (!capture) throw new Error("Capture not found");
      this.database
        .prepare(
          "UPDATE captures SET title=?,synopsis=?,why_useful=?,analysis_json=?,topics_text=?,entities_text=?,note_path=? WHERE id=?",
        )
        .run(
          analysis.title,
          analysis.synopsis,
          analysis.whyUseful,
          JSON.stringify(analysis),
          analysis.topics.join(" "),
          analysis.entities.map((entity) => entity.name).join(" "),
          notePath,
          captureId,
        );
      this.database
        .prepare("UPDATE jobs SET display_title=?,updated_at=? WHERE id=?")
        .run(analysis.title, new Date().toISOString(), capture.job_id);
      this.indexCapture(captureId);
    })();
  }
  getAsset(captureId: string, assetId: string) {
    const row = this.database
      .prepare("SELECT * FROM assets WHERE id=? AND capture_id=?")
      .get(assetId, captureId) as Row | undefined;
    return row ? this.mapAsset(row) : null;
  }
  getOwnedAsset(userId: string, captureId: string, assetId: string) {
    return this.getOwnedCapture(userId, captureId)
      ? this.getAsset(captureId, assetId)
      : null;
  }
  thumbnailBackfillAudit(): {
    candidates: ThumbnailBackfillCandidate[];
    issues: ThumbnailBackfillIssue[];
  } {
    const rows = this.database
      .prepare(
        `SELECT c.id AS capture_id,a.id AS asset_id,a.capture_id AS asset_capture_id,
                a.kind,a.path,a.mime_type,a.size_bytes,a.position
         FROM captures c
         LEFT JOIN assets a ON a.capture_id=c.id AND a.kind='video'
         WHERE NOT EXISTS (
           SELECT 1 FROM assets thumbnail
           WHERE thumbnail.capture_id=c.id AND thumbnail.kind='thumbnail'
         )
         ORDER BY c.created_at,c.id,a.position,a.id`,
      )
      .all() as Row[];
    const videosByCapture = new Map<string, AssetRecord[]>();
    for (const row of rows) {
      const captureId = String(row.capture_id);
      const videos = videosByCapture.get(captureId) ?? [];
      if (row.asset_id)
        videos.push(
          this.mapAsset({
            id: row.asset_id,
            capture_id: row.asset_capture_id,
            kind: row.kind,
            path: row.path,
            mime_type: row.mime_type,
            size_bytes: row.size_bytes,
            position: row.position,
          }),
        );
      videosByCapture.set(captureId, videos);
    }
    const candidates: ThumbnailBackfillCandidate[] = [];
    const issues: ThumbnailBackfillIssue[] = [];
    for (const [captureId, videos] of videosByCapture) {
      if (videos.length === 1)
        candidates.push({ captureId, video: videos[0]! });
      else
        issues.push({
          captureId,
          reason: videos.length === 0 ? "missing_video" : "multiple_videos",
          videoCount: videos.length,
        });
    }
    return { candidates, issues };
  }
  assetPathReferenceCount(assetPath: string) {
    return Number(
      (
        this.database
          .prepare("SELECT COUNT(*) AS count FROM assets WHERE path=?")
          .get(assetPath) as { count: number }
      ).count,
    );
  }
  videoStorage(ownerUserId: string, weeks: StorageWeek[], asOf: string) {
    // A retained source can be visible through both its job and its published
    // asset. Older captures may only have the asset, and unfinished jobs may
    // only have the retained source.
    const files = this.database.prepare(
      `SELECT a.path, a.size_bytes AS sizeBytes, NULL AS jobId, NULL AS fileName,
              c.created_at AS savedAt, NULL AS shortEdgePixels
         FROM captures c JOIN assets a ON a.capture_id=c.id
         WHERE c.owner_user_id=@ownerUserId AND a.kind='video'
       UNION ALL
       SELECT NULL AS path, v.size_bytes AS sizeBytes, v.job_id AS jobId, v.file_name AS fileName,
              (SELECT MAX(e.created_at) FROM job_events e
               WHERE e.job_id=v.job_id AND e.status='processing' AND e.message='Video saved'),
              CASE WHEN json_valid(v.metadata_json) THEN json_extract(v.metadata_json, '$.shortEdgePixels') END
         FROM saved_job_videos v JOIN jobs j ON j.id=v.job_id
         WHERE j.owner_user_id=@ownerUserId`,
    ).all({ ownerUserId }) as StoredVideoFile[];
    return summarizeVideoStorage(files, weeks, asOf);
  }

  recordAiUsage(input: {
    ownerUserId: string;
    task: UsageTask;
    quantity: number | null;
    costNanoUsd: number | null;
    recordedAt?: string;
    model?: RecordedUsageModel;
  }) {
    this.database.prepare(
      `INSERT INTO account_ai_usage(owner_user_id,task,quantity,cost_nano_usd,recorded_at,provider,model)
       VALUES(?,?,?,?,?,?,?)`,
    ).run(input.ownerUserId, input.task, input.quantity, input.costNanoUsd,
      input.recordedAt ?? new Date().toISOString(),
      input.model?.provider ?? null, input.model?.model ?? null);
  }

  aiUsage(ownerUserId: string, start: string, asOf: string) {
    const groups = this.database.prepare(
      `WITH entries AS (
         SELECT task,provider,model,quantity,cost_nano_usd,
                task='ask' AND model IS NULL AND quantity IS 1 AND cost_nano_usd IS 0 AS reply_only
         FROM account_ai_usage
         WHERE owner_user_id=? AND recorded_at>=? AND recorded_at<=?
       )
       SELECT task,provider,model,
         CASE WHEN COUNT(quantity)=COUNT(*) THEN SUM(quantity) END AS quantity,
         SUM(CASE WHEN NOT reply_only THEN cost_nano_usd END) AS costNanoUsd,
         SUM(cost_nano_usd IS NULL) AS unpricedCount,
         SUM(1 - reply_only) AS callCount
       FROM entries
       GROUP BY task,provider,model`,
    ).all(ownerUserId, start, asOf) as UsageGroup[];
    return summarizeAiUsage(groups);
  }
  addBackfilledThumbnail(input: {
    captureId: string;
    videoAssetId: string;
    assetId: string;
    path: string;
    mimeType: "image/jpeg";
    sizeBytes: number;
  }): "added" | "already_present" {
    return this.database.transaction(() => {
      const capture = this.database
        .prepare("SELECT id FROM captures WHERE id=?")
        .get(input.captureId) as { id: string } | undefined;
      if (!capture) throw new Error("thumbnail_backfill_capture_missing");

      const videos = this.database
        .prepare(
          "SELECT * FROM assets WHERE capture_id=? AND kind='video' ORDER BY position,id",
        )
        .all(input.captureId) as Row[];
      if (videos.length !== 1 || String(videos[0]?.id) !== input.videoAssetId)
        throw new Error("thumbnail_backfill_video_mismatch");

      const existing = this.database
        .prepare(
          "SELECT id FROM assets WHERE capture_id=? AND kind='thumbnail' LIMIT 1",
        )
        .get(input.captureId);
      if (existing) return "already_present";
      if (!Number.isSafeInteger(input.sizeBytes) || input.sizeBytes <= 0)
        throw new Error("thumbnail_backfill_invalid_size");

      const position = Number(
        (
          this.database
            .prepare(
              "SELECT COALESCE(MAX(position),-1)+1 AS position FROM assets WHERE capture_id=?",
            )
            .get(input.captureId) as { position: number }
        ).position,
      );
      this.database
        .prepare(
          "INSERT INTO assets(id,capture_id,kind,path,mime_type,size_bytes,position) VALUES(?,?,'thumbnail',?,?,?,?)",
        )
        .run(
          input.assetId,
          input.captureId,
          input.path,
          input.mimeType,
          input.sizeBytes,
          position,
        );
      return "added";
    })();
  }
  removeBackfilledThumbnail(input: {
    captureId: string;
    assetId: string;
    path: string;
    sizeBytes: number;
  }): "removed" | "missing" {
    return this.database.transaction(() => {
      const asset = this.database
        .prepare(
          "SELECT * FROM assets WHERE id=? AND capture_id=? AND kind='thumbnail'",
        )
        .get(input.assetId, input.captureId) as Row | undefined;
      if (!asset) return "missing";
      if (
        String(asset.path) !== input.path ||
        Number(asset.size_bytes) !== input.sizeBytes
      )
        throw new Error("thumbnail_backfill_asset_mismatch");
      this.database.prepare("DELETE FROM assets WHERE id=?").run(input.assetId);
      return "removed";
    })();
  }
  private assets(captureId: string) {
    return (
      this.database
        .prepare("SELECT * FROM assets WHERE capture_id=? ORDER BY position")
        .all(captureId) as Row[]
    ).map((r) => this.mapAsset(r));
  }
  private indexCapture(id: string) {
    this.database.prepare("DELETE FROM captures_fts_v3 WHERE capture_id=?").run(id);
    this.database.prepare(insertCaptureSearch + " WHERE c.id=?").run(id);
  }

  userCount() {
    return Number(
      (
        this.database.prepare("SELECT COUNT(*) count FROM users").get() as {
          count: number;
        }
      ).count,
    );
  }
  defaultUserId() {
    const user = this.database.prepare(
      "SELECT id,suspended_at AS suspendedAt FROM users ORDER BY CASE WHEN username='demo' THEN 0 ELSE 1 END,created_at LIMIT 1",
    ).get() as { id: string; suspendedAt: string | null } | undefined;
    return user && !user.suspendedAt ? user.id : null;
  }
  createUser(username: string, passwordHash: string, role = "admin") {
    const id = randomUUID();
    this.database
      .prepare(
        "INSERT INTO users(id,username,password_hash,role,created_at) VALUES(?,?,?,?,?)",
      )
      .run(
        id,
        username.toLowerCase(),
        passwordHash,
        role,
        new Date().toISOString(),
      );
    return { id, username: username.toLowerCase(), role };
  }
  upsertDemoUser(
    username: string,
    passwordHash: string,
    role: "member" | "admin",
  ) {
    const normalizedUsername = username.toLowerCase();
    const existing = this.getUserByUsername(normalizedUsername);
    if (existing) {
      this.database
        .prepare("UPDATE users SET password_hash=?,role=? WHERE id=?")
        .run(passwordHash, role, existing.id);
      return { id: existing.id, username: normalizedUsername, role };
    }
    return this.createUser(normalizedUsername, passwordHash, role);
  }
  createInitialUser(username: string, passwordHash: string) {
    const normalizedUsername = username.toLowerCase();
    const create = this.database.transaction(() => {
      if (this.userCount() !== 0) return null;
      const id = randomUUID();
      this.database
        .prepare(
          "INSERT INTO users(id,username,password_hash,role,created_at) VALUES(?,?,?,?,?)",
        )
        .run(
          id,
          normalizedUsername,
          passwordHash,
          "admin",
          new Date().toISOString(),
        );
      return { id, username: normalizedUsername, role: "admin" };
    });
    return create();
  }
  listUsers(): AccountRecord[] {
    return this.database
      .prepare(
        "SELECT id,username,display_name AS displayName,avatar_color AS avatarColor,role,suspended_at AS suspendedAt,created_at AS createdAt FROM users ORDER BY created_at,id",
      )
      .all() as AccountRecord[];
  }
  getUserById(id: string) {
    return this.database
      .prepare(
        "SELECT id,username,password_hash AS passwordHash,display_name AS displayName,avatar_color AS avatarColor,role,suspended_at AS suspendedAt,created_at AS createdAt FROM users WHERE id=?",
      )
      .get(id) as (AccountRecord & { passwordHash: string }) | undefined;
  }
  updateProfile(
    userId: string,
    input: {
      displayName?: string | null | undefined;
      username?: string | undefined;
      avatarColor?: string | null | undefined;
    },
  ) {
    const current = this.getUserById(userId);
    if (!current) return null;
    this.database
      .prepare(
        "UPDATE users SET display_name=?,username=?,avatar_color=? WHERE id=?",
      )
      .run(
        input.displayName === undefined
          ? current.displayName
          : input.displayName,
        input.username ?? current.username,
        input.avatarColor === undefined
          ? current.avatarColor
          : input.avatarColor,
        userId,
      );
    return this.getUserById(userId)!;
  }
  updatePassword(
    userId: string,
    passwordHash: string,
    expectedPasswordHash: string,
  ) {
    return this.database.transaction(() => {
      const changed = this.database
        .prepare(
          "UPDATE users SET password_hash=? WHERE id=? AND password_hash=? AND suspended_at IS NULL",
        )
        .run(passwordHash, userId, expectedPasswordHash).changes;
      if (changed)
        this.database
          .prepare("DELETE FROM sessions WHERE user_id=?")
          .run(userId);
      return changed > 0;
    })();
  }
  updateUserAdministration(
    actorUserId: string,
    targetUserId: string,
    input: {
      role?: InvitationRole | undefined;
      suspended?: boolean | undefined;
    },
  ): { ok: true; user: AccountRecord } | { ok: false; reason: string } {
    return this.database.transaction(() => {
      const actor = this.getUserById(actorUserId), target = this.getUserById(targetUserId);
      if (!actor || actor.role !== "admin" || actor.suspendedAt) return { ok: false as const, reason: "forbidden" };
      if (!target) return { ok: false as const, reason: "user_not_found" };
      const nextRole = input.role ?? target.role;
      const nextSuspendedAt =
        input.suspended === undefined
          ? target.suspendedAt
          : input.suspended
            ? new Date().toISOString()
            : null;
      if (
        actorUserId === targetUserId &&
        (nextRole !== "admin" || nextSuspendedAt)
      )
        return { ok: false as const, reason: "cannot_modify_self" };
      if (
        target.role === "admin" &&
        target.suspendedAt === null &&
        (nextRole !== "admin" || nextSuspendedAt)
      ) {
        const activeAdmins = this.database
          .prepare(
            "SELECT COUNT(*) AS count FROM users WHERE role='admin' AND suspended_at IS NULL",
          )
          .get() as { count: number };
        if (activeAdmins.count <= 1)
          return { ok: false as const, reason: "last_admin" };
      }
      this.database.prepare("UPDATE users SET role=?,suspended_at=? WHERE id=?").run(nextRole, nextSuspendedAt, targetUserId);
      return { ok: true as const, user: this.getUserById(targetUserId)! };
    })();
  }
  createInvitation(input: {
    createdByUserId: string;
    role: InvitationRole;
    tokenHash: string;
    expiresAt: string;
  }): InvitationRecord {
    const id = randomUUID(),
      now = new Date().toISOString();
    this.database
      .prepare(
        "INSERT INTO invitations(id,token_hash,role,created_by_user_id,created_at,expires_at,consumed_at,consumed_by_user_id,revoked_at) VALUES(?,?,?,?,?,?,NULL,NULL,NULL)",
      )
      .run(
        id,
        input.tokenHash,
        input.role,
        input.createdByUserId,
        now,
        input.expiresAt,
      );
    return {
      id,
      role: input.role,
      createdByUserId: input.createdByUserId,
      createdAt: now,
      expiresAt: input.expiresAt,
      consumedAt: null,
      revokedAt: null,
    };
  }
  listInvitations(): InvitationRecord[] {
    return (
      this.database
        .prepare(
          "SELECT id,role,created_by_user_id AS createdByUserId,created_at AS createdAt,expires_at AS expiresAt,consumed_at AS consumedAt,revoked_at AS revokedAt FROM invitations ORDER BY created_at DESC,id DESC",
        )
        .all() as Array<Record<string, unknown>>
    ).map((row) => this.mapInvitation(row));
  }
  inspectInvitation(tokenHash: string): InvitationRecord | null {
    const row = this.database
      .prepare(
        "SELECT id,role,created_by_user_id AS createdByUserId,created_at AS createdAt,expires_at AS expiresAt,consumed_at AS consumedAt,revoked_at AS revokedAt FROM invitations WHERE token_hash=? AND consumed_at IS NULL AND revoked_at IS NULL AND expires_at>?",
      )
      .get(tokenHash, new Date().toISOString()) as
      Record<string, unknown> | undefined;
    return row ? this.mapInvitation(row) : null;
  }
  redeemInvitation(input: {
    tokenHash: string;
    username: string;
    passwordHash: string;
  }):
    | { ok: true; user: { id: string; username: string; role: InvitationRole } }
    | { ok: false; reason: "invalid_invitation" | "username_taken" } {
    const redeem = this.database.transaction(() => {
      const now = new Date().toISOString();
      const invitation = this.database
        .prepare(
          "SELECT id,role FROM invitations WHERE token_hash=? AND consumed_at IS NULL AND revoked_at IS NULL AND expires_at>?",
        )
        .get(input.tokenHash, now) as
        { id: string; role: InvitationRole } | undefined;
      if (!invitation)
        return { ok: false as const, reason: "invalid_invitation" as const };
      const username = input.username.toLowerCase();
      const exists = this.database
        .prepare("SELECT 1 FROM users WHERE username=?")
        .get(username);
      if (exists)
        return { ok: false as const, reason: "username_taken" as const };
      const user = { id: randomUUID(), username, role: invitation.role };
      this.database
        .prepare(
          "INSERT INTO users(id,username,password_hash,role,created_at) VALUES(?,?,?,?,?)",
        )
        .run(user.id, user.username, input.passwordHash, user.role, now);
      const consumed = this.database
        .prepare(
          "UPDATE invitations SET consumed_at=?,consumed_by_user_id=? WHERE id=? AND consumed_at IS NULL AND revoked_at IS NULL AND expires_at>?",
        )
        .run(now, user.id, invitation.id, now);
      if (consumed.changes !== 1) throw new Error("invitation_redeem_race");
      return { ok: true as const, user };
    });
    try {
      return redeem();
    } catch (error) {
      if (error instanceof Error && error.message === "invitation_redeem_race")
        return { ok: false, reason: "invalid_invitation" };
      if (
        error instanceof Error &&
        error.message.includes("UNIQUE constraint failed: users.username")
      )
        return { ok: false, reason: "username_taken" };
      throw error;
    }
  }
  revokeInvitation(id: string) {
    return (
      this.database
        .prepare(
          "UPDATE invitations SET revoked_at=? WHERE id=? AND consumed_at IS NULL AND revoked_at IS NULL",
        )
        .run(new Date().toISOString(), id).changes > 0
    );
  }
  regenerateInvitation(input: {
    id: string;
    createdByUserId: string;
    tokenHash: string;
    expiresAt: string;
  }): InvitationRecord | null {
    const regenerate = this.database.transaction(() => {
      const existing = this.database
        .prepare(
          "SELECT role,consumed_at AS consumedAt FROM invitations WHERE id=?",
        )
        .get(input.id) as
        { role: InvitationRole; consumedAt: string | null } | undefined;
      if (!existing || existing.consumedAt) return null;
      const now = new Date().toISOString();
      this.database
        .prepare(
          "UPDATE invitations SET revoked_at=COALESCE(revoked_at,?) WHERE id=?",
        )
        .run(now, input.id);
      const id = randomUUID();
      this.database
        .prepare(
          "INSERT INTO invitations(id,token_hash,role,created_by_user_id,created_at,expires_at,consumed_at,consumed_by_user_id,revoked_at) VALUES(?,?,?,?,?,?,NULL,NULL,NULL)",
        )
        .run(
          id,
          input.tokenHash,
          existing.role,
          input.createdByUserId,
          now,
          input.expiresAt,
        );
      return {
        id,
        role: existing.role,
        createdByUserId: input.createdByUserId,
        createdAt: now,
        expiresAt: input.expiresAt,
        consumedAt: null,
        revokedAt: null,
      };
    });
    return regenerate();
  }
  private mapInvitation(row: Record<string, unknown>): InvitationRecord {
    return {
      id: String(row.id),
      role: row.role as InvitationRole,
      createdByUserId: String(row.createdByUserId),
      createdAt: String(row.createdAt),
      expiresAt: String(row.expiresAt),
      consumedAt: (row.consumedAt as string | null) ?? null,
      revokedAt: (row.revokedAt as string | null) ?? null,
    };
  }
  deleteUser(username: string) {
    const user = this.getUserByUsername(username);
    if (!user) return false;
    this.database.transaction(() => {
      this.database.prepare(
        "DELETE FROM captures_fts_v3 WHERE capture_id IN (SELECT id FROM captures WHERE owner_user_id=?)",
      ).run(user.id);
      this.database
        .prepare("DELETE FROM captures WHERE owner_user_id=?")
        .run(user.id);
      this.database
        .prepare("DELETE FROM jobs WHERE owner_user_id=?")
        .run(user.id);
      this.database.prepare("DELETE FROM users WHERE id=?").run(user.id);
      this.database
        .prepare(
          "DELETE FROM oauth_clients WHERE client_id NOT IN (SELECT client_id FROM oauth_grants) AND client_id NOT IN (SELECT client_id FROM oauth_access_tokens) AND client_id NOT IN (SELECT client_id FROM oauth_refresh_tokens) AND client_id NOT IN (SELECT client_id FROM oauth_authorization_codes)",
        )
        .run();
    })();
    return true;
  }
  seedSmokeArchive(userId: string) {
    const sourceOwnerUserId = this.defaultUserId();
    if (!sourceOwnerUserId || sourceOwnerUserId === userId)
      throw new Error("smoke_fixture_owner_missing");
    const restaurantNode = this.database
      .prepare(
        `SELECT leaf.id
         FROM library_nodes leaf
         JOIN library_nodes city ON city.id=leaf.parent_id
         JOIN library_nodes country ON country.id=city.parent_id
         JOIN library_nodes domain ON domain.id=country.parent_id
         WHERE lower(leaf.label)='restaurants' AND lower(city.label)='lisbon'
           AND lower(country.label)='portugal' AND lower(domain.label)='travel'
         LIMIT 1`,
      )
      .get() as { id: string } | undefined;
    const preferred = restaurantNode
      ? (this.database
          .prepare(
            `SELECT c.* FROM captures c
             JOIN capture_library cl ON cl.capture_id=c.id
             WHERE c.owner_user_id=? AND cl.node_id=? AND EXISTS(
               SELECT 1 FROM assets a WHERE a.capture_id=c.id AND a.kind='video'
             ) ORDER BY c.created_at DESC LIMIT 2`,
          )
          .all(sourceOwnerUserId, restaurantNode.id) as Array<
          Record<string, unknown>
        >)
      : [];
    const sources =
      preferred.length >= 2
        ? preferred
        : (this.database
            .prepare(
              `SELECT c.* FROM captures c WHERE c.owner_user_id=? AND EXISTS(
                 SELECT 1 FROM assets a WHERE a.capture_id=c.id AND a.kind='video'
               ) ORDER BY c.created_at DESC LIMIT 2`,
            )
            .all(sourceOwnerUserId) as Array<Record<string, unknown>>);
    if (sources.length < 1) throw new Error("smoke_fixture_source_missing");

    const insert = (table: string, row: Record<string, unknown>) => {
      const columns = Object.keys(row);
      this.database
        .prepare(
          `INSERT INTO ${table}(${columns.join(",")}) VALUES(${columns.map(() => "?").join(",")})`,
        )
        .run(...columns.map((column) => row[column]));
    };
    this.database.transaction(() => {
      for (const source of sources) {
        const sourceCaptureId = String(source.id);
        const sourceJob = this.database
          .prepare("SELECT * FROM jobs WHERE id=?")
          .get(source.job_id) as Record<string, unknown>;
        const jobId = randomUUID();
        const captureId = randomUUID();
        insert("jobs", { ...sourceJob, id: jobId, owner_user_id: userId });
        insert("captures", {
          ...source,
          id: captureId,
          owner_user_id: userId,
          job_id: jobId,
        });
        const assets = this.database
          .prepare("SELECT * FROM assets WHERE capture_id=?")
          .all(sourceCaptureId) as Array<Record<string, unknown>>;
        for (const asset of assets)
          insert("assets", {
            ...asset,
            id: randomUUID(),
            capture_id: captureId,
          });
        const events = this.database
          .prepare("SELECT * FROM job_events WHERE job_id=?")
          .all(source.job_id) as Array<Record<string, unknown>>;
        for (const event of events)
          insert("job_events", { ...event, id: randomUUID(), job_id: jobId });
        if (restaurantNode)
          this.database
            .prepare(
              "INSERT INTO capture_library(capture_id,node_id,confidence,assigned_by,updated_at) VALUES(?,?,?,?,?)",
            )
            .run(
              captureId,
              restaurantNode.id,
              1,
              "automatic",
              new Date().toISOString(),
            );
        this.indexCapture(captureId);
      }
    })();
    return sources.length;
  }
  preferences(userId: string) {
    const row = this.database
      .prepare(
        "SELECT default_language,translate_foreign,ask_sources_panel,send_with FROM users WHERE id=?",
      )
      .get(userId) as
      | {
          default_language: string;
          translate_foreign: number;
          ask_sources_panel: number | null;
          send_with: "enter" | "mod-enter" | null;
        }
      | undefined;
    return {
      askSourcesPanel: row?.ask_sources_panel !== 0,
      sendWith: row?.send_with ?? "enter",
      defaultLanguage: row?.default_language ?? "English",
      translateForeign: row?.translate_foreign !== 0,
    };
  }
  defaultPreferences() {
    const row = this.database
      .prepare(
        "SELECT default_language,translate_foreign FROM users ORDER BY created_at LIMIT 1",
      )
      .get() as
      { default_language: string; translate_foreign: number } | undefined;
    return {
      defaultLanguage: row?.default_language ?? "English",
      translateForeign: row?.translate_foreign !== 0,
    };
  }
  updatePreferences(
    userId: string,
    input: {
      defaultLanguage?: string | undefined;
      translateForeign?: boolean | undefined;
      askSourcesPanel?: boolean | undefined;
      sendWith?: "enter" | "mod-enter" | undefined;
    },
  ) {
    const next = { ...this.preferences(userId), ...input };
    this.database
      .prepare(
        "UPDATE users SET default_language=?,translate_foreign=?,ask_sources_panel=?,send_with=? WHERE id=?",
      )
      .run(
        next.defaultLanguage,
        next.translateForeign ? 1 : 0,
        next.askSourcesPanel ? 1 : 0,
        next.sendWith,
        userId,
      );
    return this.preferences(userId);
  }
  getUserByUsername(username: string) {
    return this.database
      .prepare(
        "SELECT id,username,password_hash AS passwordHash,display_name AS displayName,avatar_color AS avatarColor,role,suspended_at AS suspendedAt,created_at AS createdAt FROM users WHERE username=?",
      )
      .get(username.toLowerCase()) as
      | (AccountRecord & { passwordHash: string })
      | undefined;
  }
  createSession(userId: string, tokenHash: string, expiresAt: string) {
    return this.database
      .prepare(
        "INSERT INTO sessions(id,user_id,token_hash,expires_at,created_at) SELECT ?,id,?,?,? FROM users WHERE id=? AND suspended_at IS NULL",
      )
      .run(
        randomUUID(),
        tokenHash,
        expiresAt,
        new Date().toISOString(),
        userId,
      ).changes > 0;
  }
  getSession(tokenHash: string) {
    return this.database
      .prepare(
        "SELECT u.id,u.username,u.display_name AS displayName,u.avatar_color AS avatarColor,u.role,u.suspended_at AS suspendedAt,u.created_at AS createdAt,s.expires_at AS expiresAt FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.token_hash=? AND s.expires_at>? AND u.suspended_at IS NULL",
      )
      .get(tokenHash, new Date().toISOString()) as
      | (AccountRecord & { expiresAt: string })
      | undefined;
  }
  deleteSession(tokenHash: string) {
    this.database
      .prepare("DELETE FROM sessions WHERE token_hash=?")
      .run(tokenHash);
  }
  createApiKey(
    userId: string,
    name: string,
    tokenHash: string,
    prefix: string,
    scope: "full" | "capture" = "full",
  ) {
    const id = randomUUID();
    this.database
      .prepare(
        "INSERT INTO api_keys(id,user_id,name,token_hash,prefix,created_at,last_used_at,scope) VALUES(?,?,?,?,?,?,NULL,?)",
      )
      .run(id, userId, name, tokenHash, prefix, new Date().toISOString(), scope);
    return {
      id,
      name,
      prefix,
      scope,
      createdAt: new Date().toISOString(),
      lastUsedAt: null,
    };
  }
  listApiKeys(userId: string) {
    return this.database
      .prepare(
        "SELECT id,name,prefix,scope,created_at AS createdAt,last_used_at AS lastUsedAt FROM api_keys WHERE user_id=? ORDER BY created_at DESC",
      )
      .all(userId);
  }
  deleteApiKey(userId: string, id: string) {
    return (
      this.database
        .prepare("DELETE FROM api_keys WHERE id=? AND user_id=?")
        .run(id, userId).changes > 0
    );
  }
  useApiKey(tokenHash: string) {
    const row = this.database
      .prepare(
        "SELECT k.id,k.user_id AS userId,k.scope,k.last_used_at AS lastUsedAt FROM api_keys k JOIN users u ON u.id=k.user_id WHERE k.token_hash=? AND u.suspended_at IS NULL",
      )
      .get(tokenHash) as
      | {
          id: string;
          userId: string;
          scope: "full" | "capture";
          lastUsedAt: string | null;
        }
      | undefined;
    if (!row) return null;
    const now = new Date(),
      cutoff = new Date(now.getTime() - 300000).toISOString();
    if (!row.lastUsedAt || row.lastUsedAt < cutoff)
      this.database
        .prepare("UPDATE api_keys SET last_used_at=? WHERE id=?")
        .run(now.toISOString(), row.id);
    return { keyId: row.id, userId: row.userId, scope: row.scope };
  }

  registerOAuthClient(input: {
    clientId: string;
    name: string;
    redirectUris: string[];
  }) {
    const now = new Date().toISOString();
    this.database
      .prepare(
        "INSERT INTO oauth_clients(client_id,name,redirect_uris_json,created_at) VALUES(?,?,?,?)",
      )
      .run(input.clientId, input.name, JSON.stringify(input.redirectUris), now);
    return { ...input, createdAt: now };
  }
  oauthClient(clientId: string) {
    const row = this.database
      .prepare(
        "SELECT client_id AS clientId,name,redirect_uris_json AS redirectUrisJson,created_at AS createdAt FROM oauth_clients WHERE client_id=?",
      )
      .get(clientId) as
      | {
          clientId: string;
          name: string;
          redirectUrisJson: string;
          createdAt: string;
        }
      | undefined;
    return row
      ? { ...row, redirectUris: JSON.parse(row.redirectUrisJson) as string[] }
      : null;
  }
  createOAuthGrant(input: { userId: string; clientId: string; scope: string }) {
    this.database
      .prepare(
        `INSERT INTO oauth_grants(user_id,client_id,scope,authorized_at,last_used_at)
       VALUES(?,?,?,?,NULL) ON CONFLICT(user_id,client_id) DO UPDATE SET scope=excluded.scope,authorized_at=excluded.authorized_at`,
      )
      .run(input.userId, input.clientId, input.scope, new Date().toISOString());
  }
  createOAuthCode(input: {
    codeHash: string;
    userId: string;
    clientId: string;
    redirectUri: string;
    codeChallenge: string;
    resource: string;
    expiresAt: string;
  }) {
    this.database
      .prepare(
        "INSERT INTO oauth_authorization_codes(code_hash,user_id,client_id,redirect_uri,code_challenge,resource,expires_at,created_at) VALUES(?,?,?,?,?,?,?,?)",
      )
      .run(
        input.codeHash,
        input.userId,
        input.clientId,
        input.redirectUri,
        input.codeChallenge,
        input.resource,
        input.expiresAt,
        new Date().toISOString(),
      );
  }
  consumeOAuthCode(codeHash: string) {
    return this.database.transaction(() => {
      const row = this.database
        .prepare(
          `SELECT c.code_hash AS codeHash,c.user_id AS userId,c.client_id AS clientId,c.redirect_uri AS redirectUri,
         c.code_challenge AS codeChallenge,c.resource,c.expires_at AS expiresAt FROM oauth_authorization_codes c
         JOIN users u ON u.id=c.user_id
         WHERE c.code_hash=? AND c.consumed_at IS NULL AND c.expires_at>? AND u.suspended_at IS NULL`,
        )
        .get(codeHash, new Date().toISOString()) as any;
      if (!row) return null;
      this.database
        .prepare(
          "UPDATE oauth_authorization_codes SET consumed_at=? WHERE code_hash=?",
        )
        .run(new Date().toISOString(), codeHash);
      return row;
    })();
  }
  createOAuthTokens(input: {
    userId: string;
    clientId: string;
    accessHash: string;
    refreshHash: string;
    scope: string;
    resource: string;
    accessExpiresAt: string;
    refreshExpiresAt: string;
  }) {
    const familyId = randomUUID(),
      now = new Date().toISOString();
    this.database
      .prepare(
        "INSERT INTO oauth_access_tokens(token_hash,user_id,client_id,scope,resource,expires_at,created_at) VALUES(?,?,?,?,?,?,?)",
      )
      .run(
        input.accessHash,
        input.userId,
        input.clientId,
        input.scope,
        input.resource,
        input.accessExpiresAt,
        now,
      );
    this.database
      .prepare(
        "INSERT INTO oauth_refresh_tokens(token_hash,family_id,user_id,client_id,scope,resource,expires_at,created_at) VALUES(?,?,?,?,?,?,?,?)",
      )
      .run(
        input.refreshHash,
        familyId,
        input.userId,
        input.clientId,
        input.scope,
        input.resource,
        input.refreshExpiresAt,
        now,
      );
  }
  useOAuthAccessToken(tokenHash: string) {
    const row = this.database
      .prepare(
        "SELECT t.token_hash AS tokenHash,t.user_id AS userId,t.client_id AS clientId,t.scope,t.resource,t.last_used_at AS lastUsedAt FROM oauth_access_tokens t JOIN users u ON u.id=t.user_id WHERE t.token_hash=? AND t.revoked_at IS NULL AND t.expires_at>? AND u.suspended_at IS NULL",
      )
      .get(tokenHash, new Date().toISOString()) as any;
    if (!row) return null;
    this.database
      .prepare(
        "UPDATE oauth_access_tokens SET last_used_at=? WHERE token_hash=?",
      )
      .run(new Date().toISOString(), tokenHash);
    this.database
      .prepare(
        "UPDATE oauth_grants SET last_used_at=? WHERE user_id=? AND client_id=?",
      )
      .run(new Date().toISOString(), row.userId, row.clientId);
    return row;
  }
  rotateOAuthRefreshToken(
    tokenHash: string,
    accessHash: string,
    refreshHash: string,
    accessExpiresAt: string,
    refreshExpiresAt: string,
  ) {
    return this.database.transaction(() => {
      const row = this.database
        .prepare(
          "SELECT t.* FROM oauth_refresh_tokens t JOIN users u ON u.id=t.user_id WHERE t.token_hash=? AND t.revoked_at IS NULL AND t.expires_at>? AND u.suspended_at IS NULL",
        )
        .get(tokenHash, new Date().toISOString()) as any;
      if (!row) return null;
      const now = new Date().toISOString();
      this.database
        .prepare(
          "UPDATE oauth_refresh_tokens SET revoked_at=?,replaced_by=? WHERE token_hash=?",
        )
        .run(now, refreshHash, tokenHash);
      this.database
        .prepare(
          "INSERT INTO oauth_access_tokens(token_hash,user_id,client_id,scope,resource,expires_at,created_at) VALUES(?,?,?,?,?,?,?)",
        )
        .run(
          accessHash,
          row.user_id,
          row.client_id,
          row.scope,
          row.resource,
          accessExpiresAt,
          now,
        );
      this.database
        .prepare(
          "INSERT INTO oauth_refresh_tokens(token_hash,family_id,user_id,client_id,scope,resource,expires_at,created_at) VALUES(?,?,?,?,?,?,?,?)",
        )
        .run(
          refreshHash,
          row.family_id,
          row.user_id,
          row.client_id,
          row.scope,
          row.resource,
          refreshExpiresAt,
          now,
        );
      return {
        userId: row.user_id,
        clientId: row.client_id,
        scope: row.scope,
        resource: row.resource,
      };
    })();
  }
  revokeOAuthToken(tokenHash: string) {
    this.database
      .prepare("UPDATE oauth_access_tokens SET revoked_at=? WHERE token_hash=?")
      .run(new Date().toISOString(), tokenHash);
    this.database
      .prepare(
        "UPDATE oauth_refresh_tokens SET revoked_at=? WHERE token_hash=?",
      )
      .run(new Date().toISOString(), tokenHash);
  }
  listOAuthConnections(userId: string) {
    return this.database
      .prepare(
        `SELECT g.client_id AS clientId,c.name,g.scope,g.authorized_at AS authorizedAt,g.last_used_at AS lastUsedAt
       FROM oauth_grants g JOIN oauth_clients c ON c.client_id=g.client_id WHERE g.user_id=? ORDER BY g.authorized_at DESC`,
      )
      .all(userId);
  }
  revokeOAuthConnection(userId: string, clientId: string) {
    return this.database.transaction(() => {
      this.database
        .prepare(
          "UPDATE oauth_access_tokens SET revoked_at=? WHERE user_id=? AND client_id=?",
        )
        .run(new Date().toISOString(), userId, clientId);
      this.database
        .prepare(
          "UPDATE oauth_refresh_tokens SET revoked_at=? WHERE user_id=? AND client_id=?",
        )
        .run(new Date().toISOString(), userId, clientId);
      return (
        this.database
          .prepare("DELETE FROM oauth_grants WHERE user_id=? AND client_id=?")
          .run(userId, clientId).changes > 0
      );
    })();
  }

  createConversation(
    userId: string,
    title = "New conversation",
    selection: AskSelection | null = null,
  ) {
    const id = randomUUID(),
      now = new Date().toISOString();
    this.database
      .prepare(
        "INSERT INTO conversations(id,user_id,title,created_at,updated_at) VALUES(?,?,?,?,?)",
      )
      .run(id, userId, title, now, now);
    if (selection) this.updateConversation(userId, id, { selection });
    return this.getConversation(userId, id);
  }
  private conversationSelection(row: Row): AskSelection | null {
    return row.ask_provider && row.ask_model
      ? {
          provider: row.ask_provider as AiProviderId,
          model: String(row.ask_model),
          thinkingLevel:
            row.ask_thinking_level as AskSelection["thinkingLevel"],
        }
      : null;
  }
  updateConversation(
    userId: string,
    id: string,
    input: {
      title?: string | undefined;
      pinned?: boolean | undefined;
      selection?: AskSelection | null | undefined;
    },
  ) {
    if (!this.getConversation(userId, id)) return null;
    this.database.transaction(() => {
      if (input.title !== undefined)
        this.database
          .prepare(
            "UPDATE conversations SET title=? WHERE id=? AND user_id=?",
          )
          .run(input.title, id, userId);
      if (input.pinned !== undefined)
        this.database
          .prepare(
            "UPDATE conversations SET pinned_at=? WHERE id=? AND user_id=?",
          )
          .run(input.pinned ? new Date().toISOString() : null, id, userId);
      if (input.selection !== undefined)
        this.database
          .prepare(
            "UPDATE conversations SET ask_provider=?,ask_model=?,ask_thinking_level=? WHERE id=? AND user_id=?",
          )
          .run(
            input.selection?.provider ?? null,
            input.selection?.model ?? null,
            input.selection?.thinkingLevel ?? null,
            id,
            userId,
          );
    })();
    return this.getConversation(userId, id);
  }
  setConversationAttemptSelection(
    userId: string,
    conversationId: string,
    assistantId: string,
    selection: AskSelection,
  ) {
    this.database
      .prepare(
        "UPDATE conversation_messages SET provider=?,model=?,thinking_level=? WHERE id=? AND conversation_id=? AND role='assistant' AND status='pending' AND EXISTS(SELECT 1 FROM conversations WHERE id=? AND user_id=?)",
      )
      .run(
        selection.provider,
        selection.model,
        selection.thinkingLevel,
        assistantId,
        conversationId,
        conversationId,
        userId,
      );
  }
  listConversations(userId: string) {
    const rows = this.database
      .prepare(
        `SELECT c.id,c.title,c.created_at AS createdAt,c.updated_at AS updatedAt,c.pinned_at AS pinnedAt,c.ask_provider,c.ask_model,c.ask_thinking_level,
      (SELECT COUNT(*) FROM conversation_messages m WHERE m.conversation_id=c.id) messageCount,
      (SELECT status FROM conversation_messages m WHERE m.conversation_id=c.id AND m.role='assistant' ORDER BY m.created_at DESC,m.rowid DESC LIMIT 1) lastStatus
      FROM conversations c WHERE c.user_id=? ORDER BY c.pinned_at IS NOT NULL DESC,c.pinned_at DESC,c.updated_at DESC`,
      )
      .all(userId) as Array<Row & {
        id: string; title: string; createdAt: string; updatedAt: string;
        pinnedAt: string | null; messageCount: number;
        lastStatus: "pending" | "complete" | "failed" | "cancelled" | null;
      }>;
    return rows.map(
      ({ ask_provider, ask_model, ask_thinking_level, ...row }) => ({
        ...row,
        selection: this.conversationSelection({
          ask_provider,
          ask_model,
          ask_thinking_level,
        }),
      }),
    );
  }
  getConversation(userId: string, id: string) {
    const conversation = this.database
      .prepare(
        "SELECT id,title,created_at AS createdAt,updated_at AS updatedAt,pinned_at AS pinnedAt,ask_provider,ask_model,ask_thinking_level FROM conversations WHERE id=? AND user_id=?",
      )
      .get(id, userId) as Row | undefined;
    if (!conversation) return null;
    const messages = this.database
      .prepare(
        "SELECT id,role,content,sources_json AS sourcesJson,sufficient,status,request_id AS requestId,error_code AS errorCode,retry_of AS retryOf,user_message_id AS userMessageId,provider,model,thinking_level AS thinkingLevel,created_at AS createdAt FROM conversation_messages WHERE conversation_id=? ORDER BY created_at,rowid",
      )
      .all(id) as Row[];
    return {
      pinnedAt: conversation.pinnedAt as string | null,
      selection: this.conversationSelection(conversation),
      id: String(conversation.id),
      title: String(conversation.title),
      createdAt: String(conversation.createdAt),
      updatedAt: String(conversation.updatedAt),
      messages: messages.map((message) => ({
        provider: message.provider as AiProviderId | null,
        model: message.model as string | null,
        thinkingLevel: message.thinkingLevel as AskSelection["thinkingLevel"],
        id: String(message.id),
        role: String(message.role) as "user" | "assistant",
        content: String(message.content),
        createdAt: String(message.createdAt),
        sources: JSON.parse(String(message.sourcesJson ?? "[]")) as unknown[],
        sufficient:
          message.sufficient === null ? null : Boolean(message.sufficient),
        status: String(message.status ?? "complete"),
        requestId: message.requestId as string | null,
        errorCode: message.errorCode as string | null,
        retryOf: message.retryOf as string | null,
        userMessageId: message.userMessageId as string | null,
      })),
    };
  }
  latestConversationCompaction(userId: string, conversationId: string) {
    const row = this.database
      .prepare(
        `SELECT cc.id,cc.conversation_id AS conversationId,
                cc.through_message_id AS throughMessageId,
                cc.summary,cc.source_ids_json AS sourceIdsJson,
                cc.provider,cc.model,cc.estimated_tokens AS estimatedTokens,
                cc.created_at AS createdAt
           FROM conversation_compactions cc
           JOIN conversations c ON c.id=cc.conversation_id
          WHERE cc.conversation_id=? AND c.user_id=?
          ORDER BY cc.created_at DESC,cc.rowid DESC LIMIT 1`,
      )
      .get(conversationId, userId) as Row | undefined;
    if (!row) return null;
    let sourceIds: string[] = [];
    try {
      const parsed = JSON.parse(String(row.sourceIdsJson ?? "[]"));
      if (Array.isArray(parsed))
        sourceIds = parsed.filter(
          (value): value is string => typeof value === "string",
        );
    } catch {
      // Treat a malformed optional checkpoint field as empty memory. The
      // original transcript remains authoritative and is still queryable.
    }
    return {
      id: String(row.id),
      conversationId: String(row.conversationId),
      throughMessageId: String(row.throughMessageId),
      summary: String(row.summary),
      sourceIds,
      provider: row.provider as string | null,
      model: row.model as string | null,
      estimatedTokens:
        row.estimatedTokens === null || row.estimatedTokens === undefined
          ? null
          : Number(row.estimatedTokens),
      createdAt: String(row.createdAt),
    } satisfies ConversationCompaction;
  }
  saveConversationCompaction(input: {
    userId: string;
    conversationId: string;
    throughMessageId: string;
    summary: string;
    sourceIds: string[];
    provider?: string | null;
    model?: string | null;
    estimatedTokens?: number | null;
  }) {
    const owns = this.database
      .prepare("SELECT 1 FROM conversations WHERE id=? AND user_id=?")
      .get(input.conversationId, input.userId);
    if (!owns) throw new Error("conversation_not_found");
    const target = this.database
      .prepare(
        "SELECT 1 FROM conversation_messages WHERE id=? AND conversation_id=?",
      )
      .get(input.throughMessageId, input.conversationId);
    if (!target) throw new Error("compaction_target_not_found");
    const id = randomUUID();
    this.database
      .prepare(
        `INSERT INTO conversation_compactions(
           id,conversation_id,through_message_id,summary,source_ids_json,
           provider,model,estimated_tokens,created_at
         ) VALUES(?,?,?,?,?,?,?,?,?)`,
      )
      .run(
        id,
        input.conversationId,
        input.throughMessageId,
        input.summary,
        JSON.stringify(input.sourceIds),
        input.provider ?? null,
        input.model ?? null,
        input.estimatedTokens ?? null,
        new Date().toISOString(),
      );
    return this.latestConversationCompaction(
      input.userId,
      input.conversationId,
    );
  }
  addConversationMessage(
    userId: string,
    conversationId: string,
    role: "user" | "assistant",
    content: string,
    sources: unknown[] = [],
    sufficient: boolean | null = null,
  ) {
    const conversation = this.database
      .prepare("SELECT id,title FROM conversations WHERE id=? AND user_id=?")
      .get(conversationId, userId) as { id: string; title: string } | undefined;
    if (!conversation) throw new Error("Conversation not found");
    const id = randomUUID(),
      now = new Date().toISOString();
    this.database.transaction(() => {
      this.database
        .prepare(
          "INSERT INTO conversation_messages(id,conversation_id,role,content,sources_json,sufficient,created_at) VALUES(?,?,?,?,?,?,?)",
        )
        .run(
          id,
          conversationId,
          role,
          content,
          JSON.stringify(sources),
          sufficient === null ? null : sufficient ? 1 : 0,
          now,
        );
      const title =
        role === "user" && conversation.title === "New conversation"
          ? content.trim().slice(0, 72)
          : conversation.title;
      this.database
        .prepare("UPDATE conversations SET title=?,updated_at=? WHERE id=?")
        .run(title, now, conversationId);
    })();
    return id;
  }
  beginConversationTurn(
    userId: string,
    conversationId: string,
    question: string,
    requestId: string,
  ) {
    return this.database.transaction(() => {
      const conversation = this.database
        .prepare("SELECT id,title FROM conversations WHERE id=? AND user_id=?")
        .get(conversationId, userId) as
        { id: string; title: string } | undefined;
      if (!conversation) throw new Error("conversation_not_found");
      const existing = this.database
        .prepare(
          "SELECT id,status,user_message_id AS userMessageId FROM conversation_messages WHERE conversation_id=? AND request_id=?",
        )
        .get(conversationId, requestId) as
        { id: string; status: string; userMessageId: string } | undefined;
      if (existing)
        return {
          assistantId: existing.id,
          userMessageId: existing.userMessageId,
          status: existing.status,
          existing: true,
        };
      if (
        this.database
          .prepare(
            "SELECT id FROM conversation_messages WHERE conversation_id=? AND role='assistant' AND status='pending'",
          )
          .get(conversationId)
      )
        throw new Error("conversation_busy");
      const now = new Date().toISOString(),
        userMessageId = randomUUID(),
        assistantId = randomUUID();
      this.database
        .prepare(
          "INSERT INTO conversation_messages(id,conversation_id,role,content,sources_json,sufficient,status,created_at) VALUES(?,?, 'user',?,'[]',NULL,'complete',?)",
        )
        .run(userMessageId, conversationId, question, now);
      this.database
        .prepare(
          "INSERT INTO conversation_messages(id,conversation_id,role,content,sources_json,sufficient,status,request_id,user_message_id,created_at) VALUES(?,?,'assistant','','[]',NULL,'pending',?,?,?)",
        )
        .run(assistantId, conversationId, requestId, userMessageId, now);
      this.database
        .prepare("UPDATE conversations SET title=?,updated_at=? WHERE id=?")
        .run(
          conversation.title === "New conversation"
            ? question.trim().slice(0, 72)
            : conversation.title,
          now,
          conversationId,
        );
      return { assistantId, userMessageId, status: "pending", existing: false };
    })();
  }
  beginConversationRetry(
    userId: string,
    conversationId: string,
    failedId: string,
    requestId: string,
  ) {
    return this.database.transaction(() => {
      const failed = this.database
        .prepare(
          `SELECT a.id,a.status,a.user_message_id AS userMessageId,u.content question FROM conversation_messages a
        JOIN conversations c ON c.id=a.conversation_id JOIN conversation_messages u ON u.id=a.user_message_id WHERE a.id=? AND a.conversation_id=? AND c.user_id=? AND a.role='assistant'`,
        )
        .get(failedId, conversationId, userId) as
        | {
            id: string;
            status: string;
            userMessageId: string;
            question: string;
          }
        | undefined;
      if (
        !failed ||
        !["failed", "cancelled", "complete"].includes(failed.status)
      )
        throw new Error("not_retryable");
      const existing = this.database
        .prepare(
          "SELECT id,status FROM conversation_messages WHERE conversation_id=? AND request_id=?",
        )
        .get(conversationId, requestId) as
        { id: string; status: string } | undefined;
      if (existing)
        return {
          assistantId: existing.id,
          userMessageId: failed.userMessageId,
          question: failed.question,
          status: existing.status,
          existing: true,
        };
      if (failed.status === "complete") {
        const latest = this.database.prepare(
          "SELECT id FROM conversation_messages WHERE conversation_id=? AND role='assistant' ORDER BY created_at DESC,rowid DESC LIMIT 1",
        ).get(conversationId) as { id: string } | undefined;
        if (latest?.id !== failed.id) throw new Error("not_retryable");
      }
      if (
        this.database
          .prepare(
            "SELECT id FROM conversation_messages WHERE conversation_id=? AND role='assistant' AND status='pending'",
          )
          .get(conversationId)
      )
        throw new Error("conversation_busy");
      const assistantId = randomUUID(),
        now = new Date().toISOString();
      this.database
        .prepare(
          "INSERT INTO conversation_messages(id,conversation_id,role,content,sources_json,sufficient,status,request_id,retry_of,user_message_id,created_at) VALUES(?,?,'assistant','','[]',NULL,'pending',?,?,?,?)",
        )
        .run(
          assistantId,
          conversationId,
          requestId,
          failedId,
          failed.userMessageId,
          now,
        );
      return {
        assistantId,
        userMessageId: failed.userMessageId,
        question: failed.question,
        status: "pending",
        existing: false,
      };
    })();
  }
  completeConversationAttempt(
    userId: string,
    conversationId: string,
    assistantId: string,
    content: string,
    sources: unknown[],
    sufficient: boolean | null,
  ) {
    const result = this.database
      .prepare(
        `UPDATE conversation_messages SET content=?,sources_json=?,sufficient=?,status='complete',error_code=NULL WHERE id=? AND conversation_id=? AND role='assistant' AND EXISTS(SELECT 1 FROM conversations c WHERE c.id=? AND c.user_id=?)`,
      )
      .run(
        content,
        JSON.stringify(sources),
        sufficient === null ? null : sufficient ? 1 : 0,
        assistantId,
        conversationId,
        conversationId,
        userId,
      );
    if (!result.changes) throw new Error("attempt_not_found");
    this.database
      .prepare("UPDATE conversations SET updated_at=? WHERE id=?")
      .run(new Date().toISOString(), conversationId);
  }
  failConversationAttempt(
    userId: string,
    conversationId: string,
    assistantId: string,
    status: "failed" | "cancelled",
    errorCode: string,
  ) {
    this.database
      .prepare(
        `UPDATE conversation_messages SET status=?,error_code=? WHERE id=? AND conversation_id=? AND role='assistant' AND EXISTS(SELECT 1 FROM conversations c WHERE c.id=? AND c.user_id=?)`,
      )
      .run(
        status,
        errorCode,
        assistantId,
        conversationId,
        conversationId,
        userId,
      );
  }
  deleteConversation(userId: string, id: string) {
    return (
      this.database
        .prepare("DELETE FROM conversations WHERE id=? AND user_id=?")
        .run(id, userId).changes > 0
    );
  }
  searchKnowledge(
    userId: string,
    query: string,
    limit?: number,
    scope: "all" | "notes" = "all",
  ) {
    const stop = new Set([
      "a",
      "an",
      "i",
      "my",
      "our",
      "ours",
      "its",
      "their",
      "theirs",
      "one",
      "ones",
      "another",
      "more",
      "some",
      "any",
      "all",
      "be",
      "brief",
      "bulleted",
      "can",
      "do",
      "does",
      "for",
      "give",
      "just",
      "list",
      "me",
      "please",
      "really",
      "return",
      "only",
      "short",
      "make",
      "put",
      "format",
      "into",
      "it",
      "in",
      "to",
      "of",
      "as",
      "at",
      "on",
      "or",
      "but",
      "not",
      "what",
      "which",
      "where",
      "when",
      "who",
      "why",
      "how",
      "have",
      "has",
      "had",
      "saved",
      "save",
      "show",
      "tell",
      "about",
      "from",
      "that",
      "this",
      "these",
      "those",
      "with",
      "would",
      "could",
      "should",
      "are",
      "was",
      "were",
      "the",
      "and",
      "you",
      "your",
      "mine",
    ]);
    const tokens = [
      ...new Set(
        query
          .toLowerCase()
          .replace(/[^\p{L}\p{N}\s]/gu, " ")
          .split(/\s+/)
          .filter((token) => token.length > 1 && !stop.has(token)),
      ),
    ].slice(0, 12);
    if (!tokens.length) return [];
    const match = tokens
      .map((token) => `"${token.replaceAll('"', "")}"*`)
      .join(" OR ");
    const noteMatch = `user_note : (${match})`;
    const ftsRows = this.database
      .prepare(
        `SELECT c.*,bm25(captures_fts_v3,0,10,9,4,3,2,7,8,1,9) rank,
           CASE WHEN captures_fts_v3.rowid IN (
             SELECT rowid FROM captures_fts_v3 WHERE captures_fts_v3 MATCH ?
           ) THEN captures_fts_v3.user_note END AS matched_user_note
         FROM captures_fts_v3 JOIN captures c ON c.id=captures_fts_v3.capture_id
         WHERE captures_fts_v3 MATCH ? AND c.owner_user_id=? ORDER BY rank`,
      )
      .all(noteMatch, scope === "notes" ? noteMatch : match, userId) as Row[];
    const candidates = new Map<
      string,
      Row & { score?: number; reason?: string }
    >();
    for (const row of ftsRows)
      candidates.set(String(row.id), {
        ...row,
        score: -Number(row.rank),
        reason: scope === "notes" ? "user_note" : "fts",
      });
    // A category match alone says nothing about the owner's personal intent.
    const extra = scope === "notes" ? [] : (
      this.database
        .prepare(
          "SELECT c.*,cl.node_id AS nodeId,0 rank FROM captures c JOIN capture_library cl ON cl.capture_id=c.id WHERE c.owner_user_id=? ORDER BY c.created_at DESC",
        )
        .all(userId) as Row[]
    ).filter((row) => {
      const labels = this.libraryBreadcrumb(String(row.nodeId))
        .map((node) => node.label.toLowerCase())
        .join(" ");
      const labelTerms = labels
        .split(/[^\p{L}\p{N}]+/u)
        .filter((term) => term.length > 1);
      return tokens.some((token) => labelTerms.includes(token));
    });
    for (const row of extra) {
      const id = String(row.id),
        existing = candidates.get(id);
      candidates.set(id, {
        ...(existing ?? row),
        score: (existing?.score ?? 0) + 12,
        reason: existing ? "fts+taxonomy" : "taxonomy",
      });
    }
    const sorted = [...candidates.values()].sort(
      (a, b) =>
        Number(b.score) - Number(a.score) ||
        String(b.created_at).localeCompare(String(a.created_at)) ||
        String(b.id).localeCompare(String(a.id)),
    );
    const rows = limit === undefined ? sorted : sorted.slice(0, limit);
    return rows.map((row) => {
      const capture = this.mapCapture(row, true);
      const assignment = this.libraryAssignment(capture.id);
      return {
        capture,
        ...(row.matched_user_note
          ? { matchedUserNote: String(row.matched_user_note) }
          : {}),
        breadcrumb: assignment
          ? this.libraryBreadcrumb(assignment.nodeId).map((node) => node.label)
          : [],
        score: Number(row.score ?? 0),
        reason: String(row.reason ?? "fts"),
      };
    });
  }
  ownedCapturesByIds(userId: string, ids: string[]) {
    const unique = [...new Set(ids)].filter(Boolean);
    if (!unique.length) return [];
    const placeholders = unique.map(() => "?").join(",");
    const rows = this.database
      .prepare(
        `SELECT * FROM captures WHERE owner_user_id=? AND id IN (${placeholders})`,
      )
      .all(userId, ...unique) as Row[];
    const byId = new Map(
      rows.map((row) => [String(row.id), this.mapCapture(row, true)]),
    );
    return unique
      .map((id) => byId.get(id))
      .filter((capture): capture is CaptureRecord => Boolean(capture));
  }
  ownedCaptures(userId: string) {
    return (
      this.database
        .prepare(
          "SELECT * FROM captures WHERE owner_user_id=? ORDER BY created_at DESC,id DESC",
        )
        .all(userId) as Row[]
    ).map((row) => this.mapCapture(row, true));
  }
  *iterateOwnedCaptures(userId: string) {
    const rows = this.database
      .prepare(
        "SELECT * FROM captures WHERE owner_user_id=? ORDER BY created_at DESC,id DESC",
      )
      .iterate(userId) as IterableIterator<Row>;
    for (const row of rows) yield this.mapCapture(row, true);
  }
  libraryFacets(captureId: string) {
    return (
      this.database
        .prepare(
          "SELECT label FROM capture_library_facets WHERE capture_id=? ORDER BY label",
        )
        .all(captureId) as Array<{ label: string }>
    ).map((row) => row.label);
  }
  createKnowledgeExport(
    userId: string,
    includeTranscript: boolean,
    includeComments: boolean,
    kind = "metadata",
  ) {
    const id = randomUUID(),
      createdAt = new Date().toISOString(),
      expiresAt = new Date(Date.now() + 86400000).toISOString();
    this.database
      .prepare(
        "INSERT INTO knowledge_exports(id,user_id,status,include_transcript,include_comments,path,error_code,record_count,created_at,expires_at,kind) VALUES(?,?,'pending',?,?,NULL,NULL,NULL,?,?,?)",
      )
      .run(
        id,
        userId,
        includeTranscript ? 1 : 0,
        includeComments ? 1 : 0,
        createdAt,
        expiresAt,
        kind,
      );
    return { id, status: "pending", kind, createdAt, expiresAt };
  }
  getKnowledgeExport(userId: string, id: string) {
    return this.database
      .prepare(
        "SELECT id,status,kind,include_transcript AS includeTranscript,include_comments AS includeComments,path,error_code AS errorCode,record_count AS recordCount,created_at AS createdAt,expires_at AS expiresAt FROM knowledge_exports WHERE id=? AND user_id=?",
      )
      .get(id, userId) as
      | {
          id: string;
          status: string;
          kind: string;
          includeTranscript: number;
          includeComments: number;
          path: string | null;
          errorCode: string | null;
          recordCount: number | null;
          createdAt: string;
          expiresAt: string;
        }
      | undefined;
  }
  listKnowledgeExports(userId: string, kind?: string) {
    return this.database
      .prepare(
        `SELECT id,status,kind,error_code AS errorCode,record_count AS recordCount,created_at AS createdAt,expires_at AS expiresAt
       FROM knowledge_exports WHERE user_id=?${kind ? " AND kind=?" : ""} ORDER BY created_at DESC LIMIT 10`,
      )
      .all(...(kind ? [userId, kind] : [userId]));
  }
  completeKnowledgeExport(
    userId: string,
    id: string,
    path: string,
    count: number,
  ) {
    this.database
      .prepare(
        "UPDATE knowledge_exports SET status='complete',path=?,record_count=?,error_code=NULL WHERE id=? AND user_id=?",
      )
      .run(path, count, id, userId);
  }
  failKnowledgeExport(userId: string, id: string, code: string) {
    this.database
      .prepare(
        "UPDATE knowledge_exports SET status='failed',error_code=? WHERE id=? AND user_id=?",
      )
      .run(code, id, userId);
  }
  expiredKnowledgeExports() {
    return this.database
      .prepare("SELECT id,path FROM knowledge_exports WHERE expires_at<=?")
      .all(new Date().toISOString()) as Array<{
      id: string;
      path: string | null;
    }>;
  }
  pendingKnowledgeExports() {
    return this.database
      .prepare(
        "SELECT id,user_id AS userId FROM knowledge_exports WHERE status='pending'",
      )
      .all() as Array<{ id: string; userId: string }>;
  }
  deleteKnowledgeExport(id: string) {
    this.database.prepare("DELETE FROM knowledge_exports WHERE id=?").run(id);
  }

  platformConnection(userId: string, platform: string) {
    return this.database
      .prepare(
        `SELECT platform,status,cookie_count AS cookieCount,last_validated_at AS lastValidatedAt,last_used_at AS lastUsedAt,updated_at AS updatedAt
         FROM platform_connections WHERE user_id=? AND platform=?`,
      )
      .get(userId, platform) as
      | {
          platform: string;
          status: string;
          cookieCount: number;
          lastValidatedAt: string | null;
          lastUsedAt: string | null;
          updatedAt: string;
        }
      | undefined;
  }
  platformConnectionSecret(userId: string, platform: string) {
    return this.database
      .prepare(
        "SELECT encrypted_payload AS encryptedPayload FROM platform_connections WHERE user_id=? AND platform=?",
      )
      .get(userId, platform) as { encryptedPayload: string } | undefined;
  }
  savePlatformConnection(
    userId: string,
    platform: string,
    encryptedPayload: string,
    cookieCount: number,
  ) {
    const now = new Date().toISOString();
    this.database
      .prepare(
        `INSERT INTO platform_connections(user_id,platform,encrypted_payload,status,cookie_count,last_validated_at,last_used_at,last_error_code,created_at,updated_at)
         VALUES(?,?,?,'connected',?,?,NULL,NULL,?,?)
         ON CONFLICT(user_id,platform) DO UPDATE SET encrypted_payload=excluded.encrypted_payload,status='connected',cookie_count=excluded.cookie_count,last_validated_at=excluded.last_validated_at,last_error_code=NULL,updated_at=excluded.updated_at`,
      )
      .run(userId, platform, encryptedPayload, cookieCount, now, now, now);
  }
  deletePlatformConnection(userId: string, platform: string) {
    return (
      this.database
        .prepare(
          "DELETE FROM platform_connections WHERE user_id=? AND platform=?",
        )
        .run(userId, platform).changes > 0
    );
  }
  markPlatformConnectionSuccess(userId: string, platform: string) {
    const now = new Date().toISOString();
    this.database
      .prepare(
        "UPDATE platform_connections SET status='connected',last_used_at=?,last_error_code=NULL,updated_at=? WHERE user_id=? AND platform=?",
      )
      .run(now, now, userId, platform);
  }
  markPlatformConnectionAttention(
    userId: string,
    platform: string,
    errorCode: string,
  ) {
    this.database
      .prepare(
        "UPDATE platform_connections SET status='needs_attention',last_error_code=?,updated_at=? WHERE user_id=? AND platform=?",
      )
      .run(errorCode, new Date().toISOString(), userId, platform);
  }

  aiProviderConnections(userId: string) {
    return this.database
      .prepare(
        "SELECT provider,status,key_hint AS keyHint,verified_at AS verifiedAt,updated_at AS updatedAt FROM ai_provider_connections WHERE user_id=? ORDER BY provider",
      )
      .all(userId) as Array<{
      provider: AiProviderId;
      status: string;
      keyHint: string;
      verifiedAt: string;
      updatedAt: string;
    }>;
  }
  aiProviderConnection(userId: string, provider?: AiProviderId) {
    return this.database
      .prepare(
        `SELECT provider,status,key_hint AS keyHint,verified_at AS verifiedAt,updated_at AS updatedAt
         FROM ai_provider_connections WHERE user_id=? ${provider ? "AND provider=?" : ""}
         ORDER BY updated_at DESC LIMIT 1`,
      )
      .get(...(provider ? [userId, provider] : [userId])) as
      | {
          provider: AiProviderId;
          status: string;
          keyHint: string;
          verifiedAt: string;
          updatedAt: string;
        }
      | undefined;
  }
  aiProviderConnectionSecret(userId: string, provider?: AiProviderId) {
    return this.database
      .prepare(
        `SELECT provider,status,encrypted_payload AS encryptedPayload FROM ai_provider_connections
         WHERE user_id=? ${provider ? "AND provider=?" : ""} ORDER BY updated_at DESC LIMIT 1`,
      )
      .get(...(provider ? [userId, provider] : [userId])) as
      | { provider: AiProviderId; status: string; encryptedPayload: string }
      | undefined;
  }
  saveAiProviderConnection(
    userId: string,
    provider: string,
    encryptedPayload: string,
    keyHint: string,
  ) {
    const now = new Date().toISOString();
    this.database
      .prepare(
        `INSERT INTO ai_provider_connections(user_id,provider,encrypted_payload,status,key_hint,verified_at,created_at,updated_at)
       VALUES(?,?,?,'verified',?,?,?,?)
       ON CONFLICT(user_id,provider) DO UPDATE SET encrypted_payload=excluded.encrypted_payload,status='verified',key_hint=excluded.key_hint,verified_at=excluded.verified_at,updated_at=excluded.updated_at`,
      )
      .run(userId, provider, encryptedPayload, keyHint, now, now, now);
  }
  deleteAiProviderConnection(userId: string, provider?: AiProviderId) {
    return this.database.transaction(() => {
      const result = this.database
        .prepare(
          `DELETE FROM ai_provider_connections WHERE user_id=? ${provider ? "AND provider=?" : ""}`,
        )
        .run(...(provider ? [userId, provider] : [userId]));
      this.database
        .prepare(
          `DELETE FROM ai_provider_configurations WHERE user_id=? ${provider ? "AND provider=?" : ""}`,
        )
        .run(...(provider ? [userId, provider] : [userId]));
      const current = this.aiTaskSelections(userId);
      const next: AiTaskSelectionInput = {
        askProvider: current.askProvider,
        askModel: current.askModel,
        askThinkingLevel: current.askThinkingLevel,
        transcriptionProvider: current.transcriptionProvider,
        transcriptionModel: current.transcriptionModel,
        analysisProvider: current.analysisProvider,
        analysisModel: current.analysisModel,
        analysisThinkingLevel: current.analysisThinkingLevel,
      };
      if (!provider || current.transcriptionProvider === provider) {
        next.transcriptionProvider = null;
        next.transcriptionModel = null;
      }
      if (!provider || current.analysisProvider === provider) {
        next.analysisProvider = null;
        next.analysisModel = null;
        next.analysisThinkingLevel = null;
      }
      if (!provider || current.askProvider === provider) {
        next.askProvider = null;
        next.askModel = null;
        next.askThinkingLevel = null;
      }
      this.saveAiTaskSelections(userId, next);
      return result.changes > 0;
    })();
  }
  markAiProviderAttention(userId: string, provider: string) {
    this.database
      .prepare(
        "UPDATE ai_provider_connections SET status='needs_attention',updated_at=? WHERE user_id=? AND provider=?",
      )
      .run(new Date().toISOString(), userId, provider);
  }

  /** Migrate current choices only; answer provenance and job snapshots are immutable. */
  retireGpt5Selections(userId: string): number {
    return this.database.transaction(() => {
      let changes = 0;
      for (const [table, owner, provider, model, effort] of [
        ["ai_task_selections", "user_id", "analysis_provider", "analysis_model", "analysis_thinking_level"],
        ["ai_task_selections", "user_id", "ask_provider", "ask_model", "ask_thinking_level"],
        ["ai_provider_configurations", "user_id", "provider", "analysis_model", "thinking_level"],
        ["conversations", "user_id", "ask_provider", "ask_model", "ask_thinking_level"],
      ] as const) {
        // Identifiers are fixed internal constants, never external input.
        changes += this.database.prepare(`UPDATE ${table}
          SET ${model}='gpt-6-luna', ${effort}=CASE WHEN ${effort}='minimal' THEN 'low' ELSE ${effort} END
          WHERE ${owner}=? AND ${provider}='openai'
            AND (${model}='gpt-5' OR substr(${model},1,6) IN ('gpt-5-', 'gpt-5.'))`).run(userId).changes;
      }
      return changes;
    })();
  }

  aiTaskSelections(userId: string): AiTaskSelections {
    const row = this.database
      .prepare(
        `SELECT transcription_provider AS transcriptionProvider,transcription_model AS transcriptionModel,
                analysis_provider AS analysisProvider,analysis_model AS analysisModel,
                analysis_thinking_level AS analysisThinkingLevel,ask_provider AS askProvider,ask_model AS askModel,ask_thinking_level AS askThinkingLevel,updated_at AS updatedAt
         FROM ai_task_selections WHERE user_id=?`,
      )
      .get(userId) as AiTaskSelections | undefined;
    return (
      row ?? {
        askProvider: null,
        askModel: null,
        askThinkingLevel: null,
        transcriptionProvider: null,
        transcriptionModel: null,
        analysisProvider: null,
        analysisModel: null,
        analysisThinkingLevel: null,
        updatedAt: null,
      }
    );
  }

  saveAiTaskSelections(userId: string, input: AiTaskSelectionInput) {
    const now = new Date().toISOString();
    this.database
      .prepare(
        `INSERT INTO ai_task_selections(user_id,transcription_provider,transcription_model,analysis_provider,analysis_model,analysis_thinking_level,ask_provider,ask_model,ask_thinking_level,updated_at)
         VALUES(?,?,?,?,?,?,?,?,?,?)
         ON CONFLICT(user_id) DO UPDATE SET transcription_provider=excluded.transcription_provider,transcription_model=excluded.transcription_model,
           analysis_provider=excluded.analysis_provider,analysis_model=excluded.analysis_model,analysis_thinking_level=excluded.analysis_thinking_level,ask_provider=excluded.ask_provider,ask_model=excluded.ask_model,ask_thinking_level=excluded.ask_thinking_level,updated_at=excluded.updated_at`,
      )
      .run(
        userId,
        input.transcriptionProvider,
        input.transcriptionModel,
        input.analysisProvider,
        input.analysisModel,
        input.analysisThinkingLevel ?? null,
        input.askProvider === undefined
          ? this.aiTaskSelections(userId).askProvider
          : input.askProvider,
        input.askModel === undefined
          ? this.aiTaskSelections(userId).askModel
          : input.askModel,
        input.askThinkingLevel === undefined
          ? this.aiTaskSelections(userId).askThinkingLevel
          : input.askThinkingLevel,
        now,
      );
    return this.aiTaskSelections(userId);
  }

  aiProviderConfiguration(userId: string, provider: AiProviderId) {
    return this.database
      .prepare(
        `SELECT transcription_model AS transcriptionModel,analysis_model AS analysisModel,
                thinking_level AS thinkingLevel
         FROM ai_provider_configurations WHERE user_id=? AND provider=?`,
      )
      .get(userId, provider) as AiProviderConfiguration | undefined;
  }

  saveAiProviderConfiguration(
    userId: string,
    provider: AiProviderId,
    input: AiProviderConfiguration,
  ) {
    const now = new Date().toISOString();
    this.database
      .prepare(
        `INSERT INTO ai_provider_configurations(user_id,provider,transcription_model,analysis_model,thinking_level,updated_at)
         VALUES(?,?,?,?,?,?)
         ON CONFLICT(user_id,provider) DO UPDATE SET transcription_model=excluded.transcription_model,
           analysis_model=excluded.analysis_model,thinking_level=excluded.thinking_level,updated_at=excluded.updated_at`,
      )
      .run(
        userId,
        provider,
        input.transcriptionModel,
        input.analysisModel,
        input.thinkingLevel,
        now,
      );
    return this.aiProviderConfiguration(userId, provider)!;
  }

  private migrate() {
    const hadTaskSelections = Boolean(
      this.database
        .prepare(
          "SELECT 1 FROM sqlite_master WHERE type='table' AND name='ai_task_selections'",
        )
        .get(),
    );
    this.database.exec(`
    CREATE TABLE IF NOT EXISTS jobs(id TEXT PRIMARY KEY,owner_user_id TEXT NOT NULL REFERENCES users(id),source_url TEXT NOT NULL,normalized_url TEXT NOT NULL,source_hash TEXT NOT NULL,user_note TEXT,status TEXT NOT NULL,attempts INTEGER NOT NULL DEFAULT 0,error TEXT,result_note_path TEXT,created_at TEXT NOT NULL,updated_at TEXT NOT NULL,next_attempt_at TEXT NOT NULL,UNIQUE(owner_user_id,source_hash));
    CREATE INDEX IF NOT EXISTS idx_jobs_queue ON jobs(status,next_attempt_at,created_at);
    CREATE TABLE IF NOT EXISTS saved_job_videos(
      job_id TEXT PRIMARY KEY REFERENCES jobs(id) ON DELETE CASCADE,
      file_name TEXT NOT NULL,
      size_bytes INTEGER NOT NULL CHECK(size_bytes>0),
      metadata_json TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS captures(id TEXT PRIMARY KEY,owner_user_id TEXT NOT NULL REFERENCES users(id),job_id TEXT NOT NULL UNIQUE REFERENCES jobs(id),source_hash TEXT NOT NULL,source_url TEXT NOT NULL,platform TEXT NOT NULL,source_type TEXT NOT NULL,source_id TEXT NOT NULL,title TEXT NOT NULL,creator TEXT,creator_url TEXT,description TEXT,transcript TEXT NOT NULL,synopsis TEXT NOT NULL,why_useful TEXT,analysis_json TEXT NOT NULL,topics_text TEXT NOT NULL,entities_text TEXT NOT NULL,published_at TEXT,duration_seconds REAL,note_path TEXT NOT NULL,created_at TEXT NOT NULL,UNIQUE(owner_user_id,source_hash));
    CREATE UNIQUE INDEX IF NOT EXISTS idx_captures_platform_source ON captures(owner_user_id,platform,source_id);
    CREATE INDEX IF NOT EXISTS idx_captures_owner_created ON captures(owner_user_id,created_at DESC,id DESC);
    CREATE TABLE IF NOT EXISTS assets(id TEXT PRIMARY KEY,capture_id TEXT NOT NULL REFERENCES captures(id) ON DELETE CASCADE,kind TEXT NOT NULL,path TEXT NOT NULL,mime_type TEXT NOT NULL,size_bytes INTEGER NOT NULL,position INTEGER NOT NULL);
    CREATE INDEX IF NOT EXISTS idx_assets_capture_kind ON assets(capture_id,kind);
    CREATE TABLE IF NOT EXISTS job_events(id TEXT PRIMARY KEY,job_id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,status TEXT NOT NULL,message TEXT,failure_code TEXT,created_at TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS idx_job_events_video_saved ON job_events(job_id,created_at)
      WHERE status='processing' AND message='Video saved';
    CREATE TABLE IF NOT EXISTS users(id TEXT PRIMARY KEY,username TEXT NOT NULL UNIQUE,password_hash TEXT NOT NULL,role TEXT NOT NULL,created_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS account_ai_usage(
      id INTEGER PRIMARY KEY,
      owner_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      task TEXT NOT NULL CHECK(task IN ('transcription','analysis','ask')),
      quantity REAL CHECK(quantity>=0),
      cost_nano_usd INTEGER CHECK(cost_nano_usd>=0),
      recorded_at TEXT NOT NULL,
      provider TEXT CHECK(provider IN ('openai','cerebras')),
      model TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_account_ai_usage_month ON account_ai_usage(owner_user_id,recorded_at);
    CREATE TABLE IF NOT EXISTS sessions(id TEXT PRIMARY KEY,user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,token_hash TEXT NOT NULL UNIQUE,expires_at TEXT NOT NULL,created_at TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS idx_sessions_hash ON sessions(token_hash);
    CREATE TABLE IF NOT EXISTS invitations(id TEXT PRIMARY KEY,token_hash TEXT NOT NULL UNIQUE,role TEXT NOT NULL CHECK(role IN ('member','admin')),created_by_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,created_at TEXT NOT NULL,expires_at TEXT NOT NULL,consumed_at TEXT,consumed_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,revoked_at TEXT);
    CREATE INDEX IF NOT EXISTS idx_invitations_token_hash ON invitations(token_hash);
    CREATE INDEX IF NOT EXISTS idx_invitations_created_at ON invitations(created_at DESC);
    CREATE TABLE IF NOT EXISTS api_keys(id TEXT PRIMARY KEY,user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,name TEXT NOT NULL,token_hash TEXT NOT NULL UNIQUE,prefix TEXT NOT NULL,created_at TEXT NOT NULL,last_used_at TEXT);
    CREATE INDEX IF NOT EXISTS idx_api_keys_hash ON api_keys(token_hash);
    CREATE TABLE IF NOT EXISTS oauth_clients(client_id TEXT PRIMARY KEY,name TEXT NOT NULL,redirect_uris_json TEXT NOT NULL,created_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS oauth_grants(user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,client_id TEXT NOT NULL REFERENCES oauth_clients(client_id) ON DELETE CASCADE,scope TEXT NOT NULL,authorized_at TEXT NOT NULL,last_used_at TEXT,PRIMARY KEY(user_id,client_id));
    CREATE TABLE IF NOT EXISTS oauth_authorization_codes(code_hash TEXT PRIMARY KEY,user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,client_id TEXT NOT NULL REFERENCES oauth_clients(client_id) ON DELETE CASCADE,redirect_uri TEXT NOT NULL,code_challenge TEXT NOT NULL,resource TEXT NOT NULL,expires_at TEXT NOT NULL,created_at TEXT NOT NULL,consumed_at TEXT);
    CREATE TABLE IF NOT EXISTS oauth_access_tokens(token_hash TEXT PRIMARY KEY,user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,client_id TEXT NOT NULL REFERENCES oauth_clients(client_id) ON DELETE CASCADE,scope TEXT NOT NULL,resource TEXT NOT NULL,expires_at TEXT NOT NULL,created_at TEXT NOT NULL,last_used_at TEXT,revoked_at TEXT);
    CREATE TABLE IF NOT EXISTS oauth_refresh_tokens(token_hash TEXT PRIMARY KEY,family_id TEXT NOT NULL,user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,client_id TEXT NOT NULL REFERENCES oauth_clients(client_id) ON DELETE CASCADE,scope TEXT NOT NULL,resource TEXT NOT NULL,expires_at TEXT NOT NULL,created_at TEXT NOT NULL,revoked_at TEXT,replaced_by TEXT);
    CREATE TABLE IF NOT EXISTS library_nodes(id TEXT PRIMARY KEY,parent_id TEXT REFERENCES library_nodes(id) ON DELETE RESTRICT,label TEXT NOT NULL,slug TEXT NOT NULL,kind TEXT NOT NULL,created_at TEXT NOT NULL,updated_at TEXT NOT NULL);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_library_siblings ON library_nodes(COALESCE(parent_id,''),slug);
    CREATE TABLE IF NOT EXISTS library_aliases(alias TEXT PRIMARY KEY,node_id TEXT NOT NULL REFERENCES library_nodes(id) ON DELETE CASCADE);
    CREATE TABLE IF NOT EXISTS capture_library(capture_id TEXT PRIMARY KEY REFERENCES captures(id) ON DELETE CASCADE,node_id TEXT NOT NULL REFERENCES library_nodes(id) ON DELETE RESTRICT,confidence REAL NOT NULL,assigned_by TEXT NOT NULL,updated_at TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS idx_capture_library_node ON capture_library(node_id);
    CREATE TABLE IF NOT EXISTS capture_library_facets(capture_id TEXT NOT NULL REFERENCES captures(id) ON DELETE CASCADE,label TEXT NOT NULL,PRIMARY KEY(capture_id,label));
    CREATE TABLE IF NOT EXISTS conversations(id TEXT PRIMARY KEY,user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,title TEXT NOT NULL,created_at TEXT NOT NULL,updated_at TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS idx_conversations_user_updated ON conversations(user_id,updated_at DESC);
    CREATE TABLE IF NOT EXISTS conversation_messages(id TEXT PRIMARY KEY,conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,role TEXT NOT NULL,content TEXT NOT NULL,sources_json TEXT NOT NULL DEFAULT '[]',sufficient INTEGER,created_at TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS idx_conversation_messages ON conversation_messages(conversation_id,created_at);
    CREATE TABLE IF NOT EXISTS conversation_compactions(id TEXT PRIMARY KEY,conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,through_message_id TEXT NOT NULL REFERENCES conversation_messages(id) ON DELETE CASCADE,summary TEXT NOT NULL,source_ids_json TEXT NOT NULL DEFAULT '[]',provider TEXT,model TEXT,estimated_tokens INTEGER,created_at TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS idx_conversation_compactions ON conversation_compactions(conversation_id,created_at DESC);
    CREATE TABLE IF NOT EXISTS knowledge_exports(id TEXT PRIMARY KEY,user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,status TEXT NOT NULL,include_transcript INTEGER NOT NULL,include_comments INTEGER NOT NULL,path TEXT,error_code TEXT,record_count INTEGER,created_at TEXT NOT NULL,expires_at TEXT NOT NULL,kind TEXT NOT NULL DEFAULT 'metadata');
    CREATE INDEX IF NOT EXISTS idx_knowledge_exports_user ON knowledge_exports(user_id,created_at DESC);
    CREATE TABLE IF NOT EXISTS platform_connections(user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,platform TEXT NOT NULL CHECK(platform IN ('facebook','instagram')),encrypted_payload TEXT NOT NULL,status TEXT NOT NULL,cookie_count INTEGER NOT NULL,last_validated_at TEXT,last_used_at TEXT,last_error_code TEXT,created_at TEXT NOT NULL,updated_at TEXT NOT NULL,PRIMARY KEY(user_id,platform));
    CREATE TABLE IF NOT EXISTS ai_provider_connections(user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,provider TEXT NOT NULL CHECK(provider IN ('openai','cerebras')),encrypted_payload TEXT NOT NULL,status TEXT NOT NULL,key_hint TEXT NOT NULL,verified_at TEXT NOT NULL,created_at TEXT NOT NULL,updated_at TEXT NOT NULL);
  `);
    const keyColumns = this.database.prepare("PRAGMA table_info(api_keys)").all() as Array<{ name: string }>;
    if (!keyColumns.some((column) => column.name === "scope"))
      this.database.exec("ALTER TABLE api_keys ADD COLUMN scope TEXT NOT NULL DEFAULT 'full' CHECK(scope IN ('full','capture'))");
    this.migrateAiProviderConnections();
    this.database.exec(`
      CREATE TABLE IF NOT EXISTS ai_task_selections(
        user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
        transcription_provider TEXT CHECK(transcription_provider IN ('openai','cerebras')),
        transcription_model TEXT,
        analysis_provider TEXT CHECK(analysis_provider IN ('openai','cerebras')),
        analysis_model TEXT,
        analysis_thinking_level TEXT CHECK(analysis_thinking_level IN ('minimal','low','medium','high')),
        updated_at TEXT NOT NULL
      );
    `);
    const selectionColumns = (
      this.database
        .prepare("PRAGMA table_info(ai_task_selections)")
        .all() as Array<{
        name: string;
      }>
    ).map((column) => column.name);
    if (!selectionColumns.includes("analysis_thinking_level"))
      this.database.exec(
        "ALTER TABLE ai_task_selections ADD COLUMN analysis_thinking_level TEXT CHECK(analysis_thinking_level IN ('minimal','low','medium','high'))",
      );
    // Check and add nullable columns under one write lock. Preview replicas
    // can start against the same existing database at the same time.
    const nullableColumns = {
      users: {
        ask_sources_panel: "INTEGER",
        send_with: "TEXT CHECK(send_with IN ('enter','mod-enter'))",
      },
      conversations: {
        pinned_at: "TEXT",
        ask_provider: "TEXT",
        ask_model: "TEXT",
        ask_thinking_level: "TEXT",
      },
      conversation_messages: {
        provider: "TEXT",
        model: "TEXT",
        thinking_level: "TEXT",
      },
      ai_task_selections: {
        ask_provider: "TEXT",
        ask_model: "TEXT",
        ask_thinking_level: "TEXT",
      },
      account_ai_usage: {
        provider: "TEXT CHECK(provider IN ('openai','cerebras'))",
        model: "TEXT",
      },
    };
    this.database.transaction(() => {
      for (const [table, columns] of Object.entries(nullableColumns)) {
        const existing = this.database
          .prepare(`PRAGMA table_info(${table})`)
          .all() as Array<{ name: string }>;
        for (const [column, definition] of Object.entries(columns)) {
          if (!existing.some((item) => item.name === column))
            this.database.exec(
              `ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`,
            );
        }
      }
    }).immediate();
    if (!hadTaskSelections)
      this.database.exec(`
        INSERT OR IGNORE INTO ai_task_selections(user_id,transcription_provider,transcription_model,analysis_provider,analysis_model,analysis_thinking_level,updated_at)
        SELECT user_id,
               CASE WHEN provider='openai' AND status='verified' THEN 'openai' ELSE NULL END,
               NULL,
               CASE WHEN status='verified' THEN provider ELSE NULL END,
               NULL,
               NULL,
               updated_at
        FROM ai_provider_connections;
      `);
    this.database.exec(`
      CREATE TABLE IF NOT EXISTS ai_provider_configurations(
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        provider TEXT NOT NULL CHECK(provider IN ('openai','cerebras')),
        transcription_model TEXT,
        analysis_model TEXT,
        thinking_level TEXT CHECK(thinking_level IN ('minimal','low','medium','high')),
        updated_at TEXT NOT NULL,
        PRIMARY KEY(user_id,provider)
      );
      INSERT OR IGNORE INTO ai_provider_configurations(user_id,provider,transcription_model,analysis_model,thinking_level,updated_at)
      SELECT user_id,provider,MAX(transcription_model),MAX(analysis_model),MAX(thinking_level),MAX(updated_at)
      FROM (
        SELECT user_id,transcription_provider AS provider,transcription_model,NULL AS analysis_model,NULL AS thinking_level,updated_at
        FROM ai_task_selections WHERE transcription_provider IS NOT NULL
        UNION ALL
        SELECT user_id,analysis_provider AS provider,NULL AS transcription_model,analysis_model,analysis_thinking_level AS thinking_level,updated_at
        FROM ai_task_selections WHERE analysis_provider IS NOT NULL
      )
      GROUP BY user_id,provider;
    `);
    const exportColumns = (
      this.database
        .prepare("PRAGMA table_info(knowledge_exports)")
        .all() as Array<{ name: string }>
    ).map((column) => column.name);
    if (!exportColumns.includes("kind"))
      this.database.exec(
        "ALTER TABLE knowledge_exports ADD COLUMN kind TEXT NOT NULL DEFAULT 'metadata'",
      );
    this.database.exec(
      "CREATE VIRTUAL TABLE IF NOT EXISTS captures_fts_v3 USING fts5(capture_id UNINDEXED,title,takeaways,creator,synopsis,description,topics,entities,transcript,user_note)",
    );
    for (const domain of libraryDomains)
      this.ensureLibraryNode(null, domain, "domain");
    const columns = (
      this.database.prepare("PRAGMA table_info(jobs)").all() as Array<{
        name: string;
      }>
    ).map((column) => column.name);
    if (!columns.includes("error_code"))
      this.database.exec("ALTER TABLE jobs ADD COLUMN error_code TEXT");
    if (!columns.includes("error_detail"))
      this.database.exec("ALTER TABLE jobs ADD COLUMN error_detail TEXT");
    if (!columns.includes("display_title"))
      this.database.exec("ALTER TABLE jobs ADD COLUMN display_title TEXT");
    if (!columns.includes("ai_provider"))
      this.database.exec(
        "ALTER TABLE jobs ADD COLUMN ai_provider TEXT CHECK(ai_provider IN ('openai','cerebras'))",
      );
    if (!columns.includes("transcription_provider"))
      this.database.exec(
        "ALTER TABLE jobs ADD COLUMN transcription_provider TEXT CHECK(transcription_provider IN ('openai','cerebras'))",
      );
    if (!columns.includes("transcription_model"))
      this.database.exec(
        "ALTER TABLE jobs ADD COLUMN transcription_model TEXT",
      );
    if (!columns.includes("analysis_provider"))
      this.database.exec(
        "ALTER TABLE jobs ADD COLUMN analysis_provider TEXT CHECK(analysis_provider IN ('openai','cerebras'))",
      );
    if (!columns.includes("analysis_model"))
      this.database.exec("ALTER TABLE jobs ADD COLUMN analysis_model TEXT");
    if (!columns.includes("analysis_thinking_level"))
      this.database.exec(
        "ALTER TABLE jobs ADD COLUMN analysis_thinking_level TEXT CHECK(analysis_thinking_level IN ('minimal','low','medium','high'))",
      );
    const eventColumns = (
      this.database.prepare("PRAGMA table_info(job_events)").all() as Array<{
        name: string;
      }>
    ).map((column) => column.name);
    if (!eventColumns.includes("failure_code"))
      this.database.exec("ALTER TABLE job_events ADD COLUMN failure_code TEXT");
    this.database.exec(`
      UPDATE jobs SET analysis_provider=ai_provider
      WHERE analysis_provider IS NULL AND ai_provider IS NOT NULL;
      UPDATE jobs SET transcription_provider='openai'
      WHERE transcription_provider IS NULL AND ai_provider='openai';
    `);
    const userColumns = (
      this.database.prepare("PRAGMA table_info(users)").all() as Array<{
        name: string;
      }>
    ).map((column) => column.name);
    if (!userColumns.includes("default_language"))
      this.database.exec(
        "ALTER TABLE users ADD COLUMN default_language TEXT NOT NULL DEFAULT 'English'",
      );
    if (!userColumns.includes("translate_foreign"))
      this.database.exec(
        "ALTER TABLE users ADD COLUMN translate_foreign INTEGER NOT NULL DEFAULT 1",
      );
    if (!userColumns.includes("display_name"))
      this.database.exec("ALTER TABLE users ADD COLUMN display_name TEXT");
    if (!userColumns.includes("avatar_color"))
      this.database.exec("ALTER TABLE users ADD COLUMN avatar_color TEXT");
    if (!userColumns.includes("suspended_at"))
      this.database.exec("ALTER TABLE users ADD COLUMN suspended_at TEXT");
    const captureColumns = (
      this.database.prepare("PRAGMA table_info(captures)").all() as Array<{
        name: string;
      }>
    ).map((column) => column.name);
    if (!captureColumns.includes("source_language"))
      this.database.exec(
        "ALTER TABLE captures ADD COLUMN source_language TEXT",
      );
    if (!captureColumns.includes("translated_transcript"))
      this.database.exec(
        "ALTER TABLE captures ADD COLUMN translated_transcript TEXT",
      );
    if (!captureColumns.includes("translation_language"))
      this.database.exec(
        "ALTER TABLE captures ADD COLUMN translation_language TEXT",
      );
    if (!captureColumns.includes("comments_json"))
      this.database.exec(
        "ALTER TABLE captures ADD COLUMN comments_json TEXT NOT NULL DEFAULT '[]'",
      );
    this.migrateOwnership();
    // Run after the legacy ownership table rebuild so every schema retains it.
    const ownedJobColumns = this.database
      .prepare("PRAGMA table_info(jobs)").all() as Array<{ name: string }>;
    if (!ownedJobColumns.some((column) => column.name === "archived_at"))
      this.database.exec("ALTER TABLE jobs ADD COLUMN archived_at TEXT");
    const messageColumns = (
      this.database
        .prepare("PRAGMA table_info(conversation_messages)")
        .all() as Array<{
        name: string;
      }>
    ).map((column) => column.name);
    if (!messageColumns.includes("status"))
      this.database.exec(
        "ALTER TABLE conversation_messages ADD COLUMN status TEXT NOT NULL DEFAULT 'complete'",
      );
    if (!messageColumns.includes("request_id"))
      this.database.exec(
        "ALTER TABLE conversation_messages ADD COLUMN request_id TEXT",
      );
    if (!messageColumns.includes("error_code"))
      this.database.exec(
        "ALTER TABLE conversation_messages ADD COLUMN error_code TEXT",
      );
    if (!messageColumns.includes("retry_of"))
      this.database.exec(
        "ALTER TABLE conversation_messages ADD COLUMN retry_of TEXT REFERENCES conversation_messages(id)",
      );
    if (!messageColumns.includes("user_message_id"))
      this.database.exec(
        "ALTER TABLE conversation_messages ADD COLUMN user_message_id TEXT REFERENCES conversation_messages(id)",
      );
    this.database.exec(
      "CREATE UNIQUE INDEX IF NOT EXISTS idx_conversation_request ON conversation_messages(conversation_id,request_id) WHERE request_id IS NOT NULL; CREATE UNIQUE INDEX IF NOT EXISTS idx_conversation_pending ON conversation_messages(conversation_id) WHERE role='assistant' AND status='pending'",
    );
    const indexed = Number(
      (
        this.database
          .prepare("SELECT COUNT(*) n FROM captures_fts_v3")
          .get() as { n: number }
      ).n,
    );
    const captureCount = Number(
      (
        this.database.prepare("SELECT COUNT(*) n FROM captures").get() as {
          n: number;
        }
      ).n,
    );
    if (indexed !== captureCount) {
      this.database.transaction(() => {
        this.database.exec("DELETE FROM captures_fts_v3");
        this.database.exec(insertCaptureSearch);
      })();
    }
    this.database.exec(`
      UPDATE jobs
      SET display_title = (SELECT captures.title FROM captures WHERE captures.job_id = jobs.id)
      WHERE display_title IS NULL
        AND EXISTS (SELECT 1 FROM captures WHERE captures.job_id = jobs.id);

      UPDATE jobs
      SET display_title = (SELECT captures.title FROM captures WHERE captures.note_path LIKE '%' || jobs.result_note_path LIMIT 1)
      WHERE display_title IS NULL
        AND result_note_path IS NOT NULL
        AND EXISTS (SELECT 1 FROM captures WHERE captures.note_path LIKE '%' || jobs.result_note_path)
    `);
  }
  private migrateAiProviderConnections() {
    const primaryKey = (
      this.database
        .prepare("PRAGMA table_info(ai_provider_connections)")
        .all() as Array<{
        name: string;
        pk: number;
      }>
    )
      .filter((column) => column.pk > 0)
      .sort((a, b) => a.pk - b.pk)
      .map((column) => column.name);
    if (
      primaryKey.length === 2 &&
      primaryKey[0] === "user_id" &&
      primaryKey[1] === "provider"
    )
      return;
    this.database.transaction(() => {
      this.database.exec(`
        CREATE TABLE ai_provider_connections_v2(
          user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          provider TEXT NOT NULL CHECK(provider IN ('openai','cerebras')),
          encrypted_payload TEXT NOT NULL,
          status TEXT NOT NULL,
          key_hint TEXT NOT NULL,
          verified_at TEXT NOT NULL,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          PRIMARY KEY(user_id,provider)
        );
        INSERT OR IGNORE INTO ai_provider_connections_v2
          (user_id,provider,encrypted_payload,status,key_hint,verified_at,created_at,updated_at)
        SELECT user_id,provider,encrypted_payload,status,key_hint,verified_at,created_at,updated_at
        FROM ai_provider_connections;
        DROP TABLE ai_provider_connections;
        ALTER TABLE ai_provider_connections_v2 RENAME TO ai_provider_connections;
      `);
    })();
  }
  private migrateOwnership() {
    const columns = (
      this.database.prepare("PRAGMA table_info(jobs)").all() as Array<{
        name: string;
      }>
    ).map((column) => column.name);
    if (columns.includes("owner_user_id")) return;
    const owner = this.database
      .prepare(
        "SELECT id FROM users ORDER BY CASE WHEN username='demo' THEN 0 ELSE 1 END,created_at LIMIT 1",
      )
      .get() as { id: string } | undefined;
    const count = Number(
      (
        this.database.prepare("SELECT COUNT(*) n FROM jobs").get() as {
          n: number;
        }
      ).n,
    );
    if (count && !owner)
      throw new Error("Cannot migrate owned content without an existing user");
    this.database.pragma("foreign_keys = OFF");
    try {
      this.database.transaction(() => {
        this.database.exec(
          `CREATE TABLE jobs_owned(id TEXT PRIMARY KEY,owner_user_id TEXT NOT NULL REFERENCES users(id),source_url TEXT NOT NULL,normalized_url TEXT NOT NULL,source_hash TEXT NOT NULL,user_note TEXT,status TEXT NOT NULL,attempts INTEGER NOT NULL DEFAULT 0,error TEXT,result_note_path TEXT,created_at TEXT NOT NULL,updated_at TEXT NOT NULL,next_attempt_at TEXT NOT NULL,error_code TEXT,error_detail TEXT,display_title TEXT,ai_provider TEXT CHECK(ai_provider IN ('openai','cerebras')),transcription_provider TEXT CHECK(transcription_provider IN ('openai','cerebras')),transcription_model TEXT,analysis_provider TEXT CHECK(analysis_provider IN ('openai','cerebras')),analysis_model TEXT,analysis_thinking_level TEXT CHECK(analysis_thinking_level IN ('minimal','low','medium','high')),UNIQUE(owner_user_id,source_hash));`,
        );
        this.database
          .prepare(
            `INSERT INTO jobs_owned SELECT id,?,source_url,normalized_url,source_hash,user_note,status,attempts,error,result_note_path,created_at,updated_at,next_attempt_at,error_code,error_detail,display_title,ai_provider,transcription_provider,transcription_model,analysis_provider,analysis_model,analysis_thinking_level FROM jobs`,
          )
          .run(owner?.id ?? "");
        this.database.exec(
          `CREATE TABLE captures_owned(id TEXT PRIMARY KEY,owner_user_id TEXT NOT NULL REFERENCES users(id),job_id TEXT NOT NULL UNIQUE REFERENCES jobs_owned(id),source_hash TEXT NOT NULL,source_url TEXT NOT NULL,platform TEXT NOT NULL,source_type TEXT NOT NULL,source_id TEXT NOT NULL,title TEXT NOT NULL,creator TEXT,creator_url TEXT,description TEXT,transcript TEXT NOT NULL,synopsis TEXT NOT NULL,why_useful TEXT,analysis_json TEXT NOT NULL,topics_text TEXT NOT NULL,entities_text TEXT NOT NULL,published_at TEXT,duration_seconds REAL,note_path TEXT NOT NULL,created_at TEXT NOT NULL,source_language TEXT,translated_transcript TEXT,translation_language TEXT,comments_json TEXT NOT NULL DEFAULT '[]',UNIQUE(owner_user_id,source_hash),UNIQUE(owner_user_id,platform,source_id));`,
        );
        this.database
          .prepare(
            `INSERT INTO captures_owned SELECT id,?,job_id,source_hash,source_url,platform,source_type,source_id,title,creator,creator_url,description,transcript,synopsis,why_useful,analysis_json,topics_text,entities_text,published_at,duration_seconds,note_path,created_at,source_language,translated_transcript,translation_language,comments_json FROM captures`,
          )
          .run(owner?.id ?? "");
        this.database.exec(
          "DROP TABLE captures; DROP TABLE jobs; ALTER TABLE jobs_owned RENAME TO jobs; ALTER TABLE captures_owned RENAME TO captures; CREATE INDEX idx_jobs_queue ON jobs(status,next_attempt_at,created_at); CREATE UNIQUE INDEX idx_captures_platform_source ON captures(owner_user_id,platform,source_id)",
        );
      })();
    } finally {
      this.database.pragma("foreign_keys = ON");
    }
    const problems = this.database.pragma("foreign_key_check") as unknown[];
    if (problems.length)
      throw new Error("Ownership migration failed foreign-key validation");
  }
  private mapJob(row: Row | undefined): JobRecord | null {
    if (!row) return null;
    return {
      id: String(row.id),
      ownerUserId: String(row.owner_user_id),
      sourceUrl: String(row.source_url),
      normalizedUrl: String(row.normalized_url),
      displayTitle: row.display_title as string | null,
      sourceHash: String(row.source_hash),
      userNote: row.user_note as string | null,
      status: row.status as JobStatus,
      attempts: Number(row.attempts),
      error: row.error as string | null,
      errorCode: row.error_code as string | null,
      errorDetail: row.error_detail as string | null,
      resultNotePath: row.result_note_path as string | null,
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
      nextAttemptAt: String(row.next_attempt_at),
      archivedAt: (row.archived_at as string | null) ?? null,
      aiProvider: (row.ai_provider as JobRecord["aiProvider"]) ?? null,
      transcriptionProvider:
        (row.transcription_provider as JobRecord["transcriptionProvider"]) ??
        null,
      transcriptionModel: (row.transcription_model as string | null) ?? null,
      analysisProvider:
        (row.analysis_provider as JobRecord["analysisProvider"]) ?? null,
      analysisModel: (row.analysis_model as string | null) ?? null,
      analysisThinkingLevel:
        (row.analysis_thinking_level as JobRecord["analysisThinkingLevel"]) ??
        null,
    };
  }
  private mapAsset(row: Row): AssetRecord {
    return {
      id: String(row.id),
      captureId: String(row.capture_id),
      kind: row.kind as AssetKind,
      path: String(row.path),
      mimeType: String(row.mime_type),
      sizeBytes: Number(row.size_bytes),
      position: Number(row.position),
    };
  }
  private mapCapture(row: Row, detail: boolean): CaptureRecord {
    const storedAnalysis = JSON.parse(
      String(row.analysis_json),
    ) as AnalysisResult;
    const analysis: AnalysisResult = {
      ...storedAnalysis,
      takeaways: storedAnalysis.takeaways ?? [],
      classification: storedAnalysis.classification ?? unclassified,
    };
    return {
      id: String(row.id),
      ownerUserId: String(row.owner_user_id),
      jobId: String(row.job_id),
      sourceHash: String(row.source_hash),
      sourceUrl: String(row.source_url),
      platform: String(row.platform),
      sourceType: row.source_type as SourceType,
      sourceId: String(row.source_id),
      title: String(row.title),
      creator: row.creator as string | null,
      creatorUrl: row.creator_url as string | null,
      description: detail ? (row.description as string | null) : null,
      transcript: detail ? String(row.transcript) : "",
      sourceLanguage: row.source_language as string | null,
      translatedTranscript: detail
        ? (row.translated_transcript as string | null)
        : null,
      translationLanguage: row.translation_language as string | null,
      comments: detail
        ? (JSON.parse(String(row.comments_json ?? "[]")) as SocialComment[])
        : [],
      synopsis: String(row.synopsis),
      whyUseful: detail ? (row.why_useful as string | null) : null,
      analysis: detail
        ? analysis
        : {
            ...analysis,
            evidence: [],
            recommendations: [],
            claimsNeedingVerification: [],
          },
      topics: analysis.topics,
      entities: detail ? analysis.entities : [],
      publishedAt: row.published_at as string | null,
      durationSeconds:
        row.duration_seconds === null ? null : Number(row.duration_seconds),
      notePath: String(row.note_path),
      createdAt: String(row.created_at),
      assets: this.assets(String(row.id)),
    };
  }
}

function normalizePlace(value: string) {
  const cleaned = value.trim();
  const aliases: Record<string, string> = {
    lisboa: "Lisbon",
    oporto: "Porto",
    usa: "United States",
    uk: "United Kingdom",
  };
  return (
    aliases[cleaned.toLowerCase()] ??
    cleaned.replace(/\b\p{L}/gu, (letter) => letter.toUpperCase())
  );
}

function captureSortExpression(key: CaptureSortKey) {
  switch (key) {
    case "title":
      return "NULLIF(lower(trim(c.title)), '')";
    case "savedAt":
      return "c.created_at";
    case "source":
      return `CASE
        WHEN NULLIF(trim(c.platform), '') IS NULL THEN NULL
        ELSE lower(trim(c.platform)) || CASE
          WHEN NULLIF(trim(c.creator), '') IS NULL THEN ''
          ELSE ' · ' || lower(trim(c.creator))
        END
      END`;
    case "category":
      return "NULLIF(lower(trim(category.label)), '')";
    case "topic":
      return `(
        SELECT MIN(lower(trim(CAST(topic.value AS TEXT))))
        FROM json_each(
          CASE
            WHEN json_valid(c.analysis_json) THEN
              CASE
                WHEN json_type(c.analysis_json, '$.topics')='array'
                THEN json_extract(c.analysis_json, '$.topics')
                ELSE '[]'
              END
            ELSE '[]'
          END
        ) AS topic
        WHERE topic.type='text' AND trim(CAST(topic.value AS TEXT))<>''
      )`;
  }
}
