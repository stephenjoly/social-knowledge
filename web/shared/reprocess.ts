import { useCallback, useEffect, useRef, useState } from "react";
import type { ReprocessEvent, ReprocessRun } from "../../src/reprocess-types";
import { api } from "./api";

export type { ReprocessEvent, ReprocessRun };

/** Window event that asks every reprocess consumer to reload its runs. */
export const reprocessChangedEvent = "reprocess-changed";
export type ReprocessChangedDetail = {
  captureId?: string;
  completed?: boolean;
  origin?: string;
};

const POLL_MS = 2000;

export const reprocessSteps = [
  {
    phase: "queued",
    label: "Queued",
    help: "Waiting for the background worker.",
  },
  {
    phase: "selecting_frames",
    label: "Selecting frames",
    help: "Sampling the saved video and keeping distinct frames.",
  },
  {
    phase: "reviewing_video",
    label: "Reviewing video",
    help: "Your AI provider is reviewing the frames with the existing transcript.",
  },
  {
    phase: "updating_note",
    label: "Updating note",
    help: "Writing the new title, note and frames.",
  },
] as const;

export function isActiveRun(run: ReprocessRun | null | undefined) {
  return run?.status === "queued" || run?.status === "running";
}

function stepOf(phase: ReprocessRun["phase"]) {
  return reprocessSteps.findIndex((step) => step.phase === phase);
}

/** The step a failed run stopped at: the last working phase it recorded. */
export function failedStepIndex(run: ReprocessRun) {
  for (let index = run.events.length - 1; index >= 0; index -= 1) {
    const step = stepOf(run.events[index]!.phase);
    if (step >= 0) return step;
  }
  return 0;
}

/** Current step for an active run, the stopped step for a failed one, 4 when complete. */
export function runStepIndex(run: ReprocessRun) {
  if (run.status === "complete") return reprocessSteps.length;
  if (run.status === "failed") return failedStepIndex(run);
  return Math.max(0, stepOf(run.phase));
}

/** Server messages are validated upstream; still render them as bounded plain text. */
export function boundedText(value: unknown, max = 240) {
  if (typeof value !== "string") return "";
  const clean = value.replace(/[\u0000-\u001f\u007f]+/g, " ").trim();
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}

const failureCauses: Record<string, string> = {
  interrupted: "The run was interrupted before the new version was saved.",
  analysis_provider_required:
    "No working AI analysis provider is set up for this account. Choose one in AI & models, then try again.",
  visual_provider_required:
    "Video frames are reviewed with OpenAI, even when another provider writes summaries, and this account has no working OpenAI connection. Connect OpenAI in AI & models, then try again.",
  saved_video_missing: "The saved video is no longer available.",
  stale_capture: "The capture changed after reprocessing was requested.",
  reprocess_failed: "Frame selection or the AI review didn’t finish.",
};

export function failureCause(run: ReprocessRun) {
  if (run.errorCode && Object.hasOwn(failureCauses, run.errorCode))
    return failureCauses[run.errorCode]!;
  return boundedText(run.errorMessage) || "The cause wasn’t recorded.";
}

const UPDATING_NOTE_STEP = reprocessSteps.findIndex((step) => step.phase === "updating_note");

/**
 * A failure before Updating note left the previous version untouched. Once
 * publication began, part of the update may already be saved.
 */
export function failedBeforePublication(run: ReprocessRun) {
  return failedStepIndex(run) < UPDATING_NOTE_STEP;
}

export function failureOutcome(run: ReprocessRun) {
  return failedBeforePublication(run)
    ? "Your previous title, note and frames are unchanged."
    : "Saved capture remains available; review it before retrying.";
}

/** Safe recovery text while an interrupted publication resumes from its saved update. */
export function pendingPublicationMessage(run: ReprocessRun) {
  if (!isActiveRun(run) || run.errorCode !== "publication_pending") return null;
  return (
    boundedText(run.errorMessage) ||
    "Publication is incomplete. It will resume from the saved update."
  );
}

/**
 * Safe operator guidance while recovery can't safely continue. The run stays
 * active, so it is never offered for a paid retry.
 */
export function recoveryBlockedMessage(run: ReprocessRun) {
  if (!isActiveRun(run) || run.errorCode !== "recovery_blocked") return null;
  return (
    boundedText(run.errorMessage) ||
    "Recovery is blocked and needs operator attention before this update can continue."
  );
}

/** Latest finished-successfully time, used for the "reprocessed …" metadata. */
export function lastReprocessedAt(runs: ReprocessRun[]) {
  let latest: string | null = null;
  for (const run of runs)
    if (run.status === "complete" && run.finishedAt)
      if (!latest || Date.parse(run.finishedAt) > Date.parse(latest))
        latest = run.finishedAt;
  return latest;
}

export function reprocessedLabel(iso: string, now = new Date()) {
  const at = new Date(iso);
  if (!Number.isFinite(at.getTime())) return null;
  const time = at.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });
  const startOfDay = (date: Date) =>
    new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
  const days = Math.round((startOfDay(now) - startOfDay(at)) / 86_400_000);
  if (days === 0) return `reprocessed today at ${time}`;
  if (days === 1) return `reprocessed yesterday at ${time}`;
  return `reprocessed ${at.toLocaleDateString(undefined, { month: "short", day: "numeric", year: at.getFullYear() === now.getFullYear() ? undefined : "numeric" })}`;
}

/**
 * Runs this page has seen queued or running, so a later outcome is news to
 * the user. Outcomes the user dismissed stay dismissed until reload.
 */
const seenActive = new Set<string>();
const dismissedOutcomes = new Set<string>();
export const outcomeIsNews = (run: ReprocessRun) =>
  seenActive.has(run.id) && !dismissedOutcomes.has(run.id);
export const dismissOutcome = (run: ReprocessRun) => dismissedOutcomes.add(run.id);

export function notifyReprocessChanged(detail: ReprocessChangedDetail = {}) {
  window.dispatchEvent(new CustomEvent<ReprocessChangedDetail>(reprocessChangedEvent, { detail }));
}

function uniqueNewestFirst(runs: ReprocessRun[]) {
  const seen = new Set<string>();
  return runs
    .filter((run) => (seen.has(run.id) ? false : (seen.add(run.id), true)))
    .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
}

/** Runs that moved from active to an outcome since the previous response. */
function finishedSince(previous: Map<string, ReprocessRun["status"]>, next: ReprocessRun[]) {
  const finished = next.filter((run) => {
    const before = previous.get(run.id);
    return (before === "queued" || before === "running") && !isActiveRun(run);
  });
  previous.clear();
  for (const run of next) {
    previous.set(run.id, run.status);
    if (isActiveRun(run)) seenActive.add(run.id);
  }
  return finished;
}

/**
 * Loads `url` on mount, polls every 2 s only while a run is active, and
 * reloads on focus, tab return and `reprocess-changed`.
 */
function usePolledRuns(
  endpoint: string | null,
  /** Distinguishes otherwise identical endpoints, such as one per account. */
  scope: string,
  options: {
    matches?: (detail: ReprocessChangedDetail) => boolean;
    onFinished?: (run: ReprocessRun) => void;
  } = {},
) {
  const url = endpoint ? `${scope}\n${endpoint}` : null;
  const [state, setState] = useState<{
    url: string | null;
    runs: ReprocessRun[];
    status: "idle" | "loading" | "ready" | "error";
  }>({ url, runs: [], status: url ? "loading" : "idle" });
  const [tick, setTick] = useState(0);
  const request = useRef(0);
  const statuses = useRef(new Map<string, ReprocessRun["status"]>());
  const origin = useRef(Math.random().toString(36).slice(2));
  const optionsRef = useRef(options);
  optionsRef.current = options;
  const urlRef = useRef(url);
  urlRef.current = url;

  const refresh = useCallback(async () => {
    const target = urlRef.current;
    if (!target) return;
    const id = ++request.current;
    try {
      const result = await api<{ runs?: unknown }>(target.slice(target.indexOf("\n") + 1));
      if (id !== request.current || target !== urlRef.current) return;
      const runs = uniqueNewestFirst(Array.isArray(result.runs) ? (result.runs as ReprocessRun[]) : []);
      const finished = finishedSince(statuses.current, runs);
      setState({ url: target, runs, status: "ready" });
      for (const run of finished) {
        optionsRef.current.onFinished?.(run);
        notifyReprocessChanged({
          captureId: run.captureId,
          completed: run.status === "complete",
          origin: origin.current,
        });
      }
    } catch {
      if (id !== request.current || target !== urlRef.current) return;
      setState((current) => ({
        url: target,
        runs: current.url === target ? current.runs : [],
        status: current.url === target && current.status === "ready" ? "ready" : "error",
      }));
    } finally {
      if (id === request.current) setTick((value) => value + 1);
    }
  }, []);

  useEffect(() => {
    request.current += 1;
    statuses.current.clear();
    setState({ url, runs: [], status: url ? "loading" : "idle" });
    if (url) void refresh();
  }, [url, refresh]);

  const runs = state.url === url ? state.runs : [];
  const anyActive = runs.some(isActiveRun);
  useEffect(() => {
    if (!url || !anyActive) return;
    const timer = window.setTimeout(() => void refresh(), POLL_MS);
    return () => window.clearTimeout(timer);
  }, [url, anyActive, tick, refresh]);

  useEffect(() => {
    if (!url) return;
    const onChanged = (event: Event) => {
      const detail = (event as CustomEvent<ReprocessChangedDetail>).detail ?? {};
      if (detail.origin === origin.current) return;
      if (optionsRef.current.matches && !optionsRef.current.matches(detail)) return;
      void refresh();
    };
    const onVisible = () => {
      if (document.visibilityState === "visible") void refresh();
    };
    const onFocus = () => void refresh();
    window.addEventListener(reprocessChangedEvent, onChanged);
    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      window.removeEventListener(reprocessChangedEvent, onChanged);
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [url, refresh]);

  /** Shows a run the server just accepted before the next response arrives. */
  const merge = useCallback((run: ReprocessRun) => {
    if (isActiveRun(run)) seenActive.add(run.id);
    statuses.current.set(run.id, run.status);
    setState((current) => ({
      ...current,
      runs: uniqueNewestFirst([run, ...current.runs.filter((item) => item.id !== run.id)]),
      status: "ready",
    }));
  }, []);

  return {
    runs,
    status: state.url === url ? state.status : url ? "loading" : "idle",
    refresh,
    merge,
    origin: origin.current,
  };
}

/** Account-wide runs for Activity and the sidebar indicator. */
export function useReprocessRuns(
  ownerId: string | null,
  onFinished?: (run: ReprocessRun) => void,
) {
  // Scoped by owner so another account never sees the previous runs.
  const { runs, refresh } = usePolledRuns(
    ownerId ? "/api/v1/reprocess-runs" : null,
    ownerId ?? "",
    { onFinished },
  );
  return { runs, refresh };
}

/** Which AI prerequisite a start was refused for. */
export type AiRequirement = "analysis" | "visual";

export type StartResult =
  | { kind: "started"; run: ReprocessRun }
  | { kind: "no-video" }
  | { kind: "no-ai"; requirement: AiRequirement }
  | { kind: "error"; message: string };

/** Runs for one capture, with the start action. */
export function useCaptureReprocess(
  captureId: string | null,
  onFinished?: (run: ReprocessRun) => void,
) {
  const url = captureId
    ? `/api/v1/captures/${encodeURIComponent(captureId)}/reprocess`
    : null;
  const polled = usePolledRuns(url, captureId ?? "", {
    matches: (detail) => !detail.captureId || detail.captureId === captureId,
    onFinished,
  });
  const { merge, refresh, origin } = polled;

  const start = useCallback(async (): Promise<StartResult> => {
    if (!captureId) return { kind: "error", message: "This capture isn’t loaded yet." };
    try {
      const result = await api<{ run: ReprocessRun; reused: boolean }>(
        `/api/v1/captures/${encodeURIComponent(captureId)}/reprocess`,
        { method: "POST", body: "{}" },
      );
      if (result.run?.captureId === captureId) merge(result.run);
      notifyReprocessChanged({ captureId, origin });
      void refresh();
      return { kind: "started", run: result.run };
    } catch (error) {
      const { status, body } = error as { status?: number; body?: { error?: unknown } };
      const code = typeof body?.error === "string" ? body.error : "";
      if (code === "visual_provider_required") return { kind: "no-ai", requirement: "visual" };
      if (code === "analysis_provider_required") return { kind: "no-ai", requirement: "analysis" };
      if (code === "saved_video_missing") return { kind: "no-video" };
      if (status === 428) return { kind: "no-ai", requirement: "analysis" };
      void refresh();
      return {
        kind: "error",
        message:
          status === 429 || code === "reprocess_queue_full"
            ? "Too many reprocess runs are waiting for this account. Try again after some finish."
            : status === 404
              ? "This capture is no longer available."
              : status === 409
                ? "This capture can’t be reprocessed. Only completed video captures with a saved video can."
                : "Reprocessing couldn’t start. Check your connection and try again.",
      };
    }
  }, [captureId, merge, refresh, origin]);

  return { runs: polled.runs, status: polled.status, refresh, start };
}
