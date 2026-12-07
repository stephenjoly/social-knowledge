export interface ReprocessEvent {
  id: string;
  createdAt: string;
  phase: ReprocessRun["phase"];
  message: string;
}
export interface ReprocessRun {
  id: string;
  captureId: string;
  captureTitle: string;
  runNumber: number;
  status: "queued" | "running" | "complete" | "failed";
  phase:
    | "queued"
    | "selecting_frames"
    | "reviewing_video"
    | "updating_note"
    | "complete"
    | "failed";
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  updatedAt: string;
  errorCode: string | null;
  errorMessage: string | null;
  events: ReprocessEvent[];
}
