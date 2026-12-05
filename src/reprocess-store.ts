import { randomUUID } from "node:crypto";
import type { JobStore, AskSelection } from "./db.js";
import type { ReprocessRun, ReprocessEvent } from "./reprocess-types.js";
export class ReprocessStore {
  constructor(private readonly store: JobStore) {}
  list(owner: string, captureId?: string): ReprocessRun[] {
    const rows = this.store.database
      .prepare(
        captureId
          ? "SELECT payload_json FROM reprocess_runs WHERE owner_user_id=? AND capture_id=? ORDER BY created_at DESC,rowid DESC LIMIT 20"
          : "SELECT payload_json FROM reprocess_runs WHERE owner_user_id=? AND (status IN ('queued','running') OR id IN (SELECT id FROM reprocess_runs WHERE owner_user_id=? ORDER BY created_at DESC,rowid DESC LIMIT 50)) ORDER BY created_at DESC,rowid DESC",
      )
      .all(...(captureId ? [owner, captureId] : [owner, owner])) as {
      payload_json: string;
    }[];
    return rows
      .map((r) => JSON.parse(r.payload_json) as ReprocessRun)
      .map((r) => ({
        ...r,
        events: (
          this.store.database
            .prepare(
              "SELECT payload_json FROM reprocess_events WHERE run_id=? ORDER BY rowid DESC LIMIT 200",
            )
            .all(r.id) as { payload_json: string }[]
        )
          .reverse()
          .map((e) => JSON.parse(e.payload_json) as ReprocessEvent),
      }));
  }
  active(owner: string, captureId: string) {
    return this.list(owner, captureId).find(
      (r) => r.status === "queued" || r.status === "running",
    );
  }
  enqueue(
    owner: string,
    captureId: string,
    selection: AskSelection,
    noteDigest?: string,
  ) {
    return this.store.database.transaction(() => {
      const active = this.active(owner, captureId);
      if (active) return { run: active, reused: true };
      if (
        this.list(owner).filter(
          (r) => r.status === "queued" || r.status === "running",
        ).length >= 20
      )
        throw new Error("reprocess_queue_full");
      const capture = this.store.getOwnedCapture(owner, captureId);
      if (!capture) throw new Error("not_found");
      const now = new Date().toISOString();
      const count = this.store.database
        .prepare("SELECT count(*) AS n FROM reprocess_runs WHERE capture_id=?")
        .get(captureId) as { n: number };
      const run: ReprocessRun = {
        id: randomUUID(),
        captureId,
        captureTitle: capture.title,
        runNumber: count.n + 1,
        status: "queued",
        phase: "queued",
        createdAt: now,
        updatedAt: now,
        startedAt: null,
        finishedAt: null,
        errorCode: null,
        errorMessage: null,
        events: [],
      };
      this.store.database
        .prepare("INSERT INTO reprocess_runs VALUES (?,?,?,?,?,?,?,?)")
        .run(
          run.id,
          owner,
          captureId,
          JSON.stringify({
            ...selection,
            noteDigest,
            baseline: this.store.ownedReanalysisState(owner, captureId),
          }),
          JSON.stringify(run),
          run.status,
          run.phase,
          now,
        );
      return { run, reused: false };
    })();
  }
  next() {
    return this.store.database
      .prepare(
        "SELECT id,owner_user_id,selection_json,payload_json FROM reprocess_runs WHERE status='queued' OR (status='running' AND phase='updating_note') ORDER BY created_at,rowid LIMIT 1",
      )
      .get() as
      | {
          id: string;
          owner_user_id: string;
          selection_json: string;
          payload_json: string;
        }
      | undefined;
  }
  update(run: ReprocessRun, phase: ReprocessRun["phase"], message: string) {
    const now = new Date().toISOString();
    run.phase = phase;
    run.updatedAt = now;
    run.status =
      phase === "complete"
        ? "complete"
        : phase === "failed"
          ? "failed"
          : phase === "queued"
            ? "queued"
            : "running";
    if (run.status === "running") run.startedAt ??= now;
    if (run.status === "complete") {
      run.errorCode = null;
      run.errorMessage = null;
    }
    if (run.status === "complete" || run.status === "failed")
      run.finishedAt = now;
    this.store.database.transaction(() => {
      this.store.database
        .prepare(
          "UPDATE reprocess_runs SET payload_json=?,status=?,phase=? WHERE id=?",
        )
        .run(JSON.stringify({ ...run, events: [] }), run.status, phase, run.id);
      const event: ReprocessEvent = {
        id: randomUUID(),
        createdAt: now,
        phase,
        message,
      };
      this.store.database
        .prepare("INSERT INTO reprocess_events VALUES (?,?,?)")
        .run(event.id, run.id, JSON.stringify(event));
    })();
  }
  recover() {
    const rows = this.store.database
      .prepare(
        "SELECT payload_json FROM reprocess_runs WHERE status='running' AND phase!='updating_note'",
      )
      .all() as { payload_json: string }[];
    for (const row of rows) {
      const run = JSON.parse(row.payload_json) as ReprocessRun;
      run.errorCode = "interrupted";
      run.errorMessage = "Processing was interrupted. Try again.";
      this.update(run, "failed", run.errorMessage);
    }
  }
}
