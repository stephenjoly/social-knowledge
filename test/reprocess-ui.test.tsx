import { expect, it } from "vitest";
import { reprocessRowStatus } from "../web/pages/activity";
import {
  failureOutcome,
  failureCause,
  pendingPublicationMessage,
  recoveryBlockedMessage,
} from "../web/shared/reprocess";
import type { ReprocessRun } from "../src/reprocess-types.js";
const run: ReprocessRun = {
  id: "run",
  captureId: "capture",
  captureTitle: "Synthetic",
  runNumber: 2,
  status: "failed",
  phase: "failed",
  createdAt: "2026-12-05T00:00:00Z",
  updatedAt: "2026-12-05T00:00:00Z",
  startedAt: null,
  finishedAt: null,
  errorCode: "reprocess_failed",
  errorMessage: null,
  events: [
    {
      id: "event",
      createdAt: "2026-12-05T00:00:00Z",
      phase: "reviewing_video",
      message: "Reviewing video",
    },
  ],
};
it("analysis failures explain that prior content was preserved", () => {
  expect(failureOutcome(run)).toContain("unchanged");
  expect(reprocessRowStatus(run).next).toContain("Previous note kept");
});
it("publication failures never promise unchanged content", () => {
  const publishing = {
    ...run,
    events: [
      ...run.events,
      { ...run.events[0]!, id: "publishing", phase: "updating_note" as const },
    ],
  };
  expect(failureOutcome(publishing)).toContain("review it before retrying");
  expect(reprocessRowStatus(publishing).next).not.toContain("kept");
});
it("pending publication exposes safe recovery guidance rather than terminal failure", () => {
  const pending = {
    ...run,
    status: "running" as const,
    phase: "updating_note" as const,
    errorCode: "publication_pending",
    errorMessage: "Resuming the saved update.",
  };
  expect(pendingPublicationMessage(pending)).toBe("Resuming the saved update.");
  expect(reprocessRowStatus(pending).next).toBe("Resuming the saved update");
});
it("ambiguous recovery shows operator guidance without a promise to resume", () => {
  const blocked = {
    ...run,
    status: "running" as const,
    phase: "updating_note" as const,
    errorCode: "recovery_blocked",
    errorMessage: "A legacy repair lock needs operator inspection.",
  };
  expect(recoveryBlockedMessage(blocked)).toBe(blocked.errorMessage);
  expect(pendingPublicationMessage(blocked)).toBeNull();
  expect(reprocessRowStatus(blocked)).toMatchObject({
    text: "Recovery needs attention",
    tone: "warn",
  });
});
it("a queued visual prerequisite failure explains the missing OpenAI connection", () => {
  const missing = { ...run, errorCode: "visual_provider_required", events: [] };
  expect(failureCause(missing)).toContain("OpenAI");
  expect(failureCause(missing)).toContain("AI & models");
  expect(failureOutcome(missing)).toContain("unchanged");
});
