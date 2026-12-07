import { useCallback, useEffect, useRef, useState } from "react";
import {
  Check,
  ChevronRight,
  CircleCheck,
  ExternalLink,
  Info,
  LoaderCircle,
  RefreshCw,
  TriangleAlert,
  X,
} from "lucide-react";
import { ActionButton } from "../components/ui/primitives";
import { useDialogFocus } from "../components/use-dialog-focus";
import {
  boundedText,
  dismissOutcome,
  failedBeforePublication,
  failedStepIndex,
  failureCause,
  failureOutcome,
  isActiveRun,
  lastReprocessedAt,
  outcomeIsNews,
  pendingPublicationMessage,
  recoveryBlockedMessage,
  reprocessSteps,
  reprocessedLabel,
  runStepIndex,
  useCaptureReprocess,
  type AiRequirement,
  type ReprocessRun,
} from "../shared/reprocess";
import type { CaptureNote } from "./capture-copy";
import "./capture-reprocess.css";

type DialogKind = "confirm" | "no-video" | "no-ai";

const EARLIER_RUNS_SHOWN = 5;

function logTime(iso: string) {
  const timestamp = Date.parse(iso);
  if (!Number.isFinite(timestamp)) return "—";
  return new Intl.DateTimeFormat(undefined, {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  }).format(new Date(timestamp));
}

type LogLine = { id: string; tone?: "run" | "retry" | "err"; iso: string; text: string };

/** Whole runs are numbered; earlier runs collapse to one summary line each. */
function logLines(runs: ReprocessRun[]): LogLine[] {
  const [latest, ...older] = runs;
  if (!latest) return [];
  const lines: LogLine[] = older
    .filter((run) => !isActiveRun(run))
    .slice(0, EARLIER_RUNS_SHOWN)
    .reverse()
    .map((run) => ({
      id: `${run.id}:summary`,
      tone: "run",
      iso: run.finishedAt ?? run.updatedAt,
      text:
        run.status === "complete"
          ? `Reprocess run ${run.runNumber} finished · title, note and frames updated`
          : `Reprocess run ${run.runNumber} failed at ${reprocessSteps[failedStepIndex(run)]!.label}${failedBeforePublication(run) ? " · previous note kept" : ""}`,
    }));
  const n = latest.runNumber;
  lines.push({
    id: `${latest.id}:start`,
    tone: "run",
    iso: latest.createdAt,
    text: `Reprocess run ${n} started · saved video, current AI settings`,
  });
  if (latest.events[0]?.phase !== "queued")
    lines.push({ id: `${latest.id}:queued`, iso: latest.createdAt, text: "Queued" });
  for (const event of latest.events) {
    const message = boundedText(event.message);
    if (event.phase === "complete") {
      lines.push({ id: event.id, tone: "run", iso: event.createdAt, text: `Reprocess run ${n} finished · title, note and frames updated` });
      continue;
    }
    if (event.phase === "failed") {
      lines.push({
        id: event.id,
        tone: "err",
        iso: event.createdAt,
        text: `Reprocess run ${n} failed at ${reprocessSteps[failedStepIndex(latest)]!.label} · ${
          failedBeforePublication(latest)
            ? "previous title, note and frames kept"
            : "review the saved capture before retrying"
        }`,
      });
      continue;
    }
    const label = reprocessSteps.find((step) => step.phase === event.phase)?.label ?? "Reprocessing";
    lines.push({
      id: event.id,
      tone: /\bretry|retrying|attempt\b/i.test(message) ? "retry" : undefined,
      iso: event.createdAt,
      text: message && message.replace(/\.$/, "") !== label ? `${label} · ${message}` : label,
    });
  }
  return lines;
}

function Steps({ run }: { run: ReprocessRun }) {
  const at = runStepIndex(run);
  const failed = run.status === "failed";
  return (
    <ol className="rp-steps" aria-label="Reprocess steps">
      {reprocessSteps.map((step, index) => {
        const state =
          index < at ? "done" : index === at ? (failed ? "fail" : "now") : "";
        return (
          <li
            key={step.phase}
            className={state || undefined}
            aria-current={state === "now" ? "step" : undefined}
          >
            {step.label}
            <span className="sr-only">
              {state === "done"
                ? ", done"
                : state === "now"
                  ? ", in progress"
                  : state === "fail"
                    ? ", failed"
                    : ", not started"}
            </span>
          </li>
        );
      })}
    </ol>
  );
}

function ActivityLog({
  runs,
  open,
  onToggle,
}: {
  runs: ReprocessRun[];
  open: boolean;
  onToggle: (open: boolean) => void;
}) {
  const lines = logLines(runs);
  const list = useRef<HTMLOListElement>(null);
  useEffect(() => {
    if (open && list.current) list.current.scrollTop = list.current.scrollHeight;
  }, [open, lines.length]);
  return (
    <details
      className="rp-log"
      open={open}
      onToggle={(event) => onToggle(event.currentTarget.open)}
    >
      <summary>
        <ChevronRight aria-hidden="true" />
        {open ? "Hide" : "Show"} activity log
      </summary>
      <ol ref={list} tabIndex={0} aria-label="Reprocess activity log">
        {lines.map((line) => (
          <li key={line.id} className={line.tone}>
            <time dateTime={line.iso}>{logTime(line.iso)}</time>
            <span>{line.text}</span>
          </li>
        ))}
      </ol>
    </details>
  );
}

function ReprocessDialog({
  kind,
  aiRequirement,
  platform,
  sourceUrl,
  starting,
  error,
  onCancel,
  onStart,
  onOpenSettings,
}: {
  kind: DialogKind;
  aiRequirement: AiRequirement;
  platform: string;
  sourceUrl: string;
  starting: boolean;
  error: string;
  onCancel: () => void;
  onStart: () => void;
  onOpenSettings: () => void;
}) {
  const ref = useRef<HTMLElement>(null);
  useDialogFocus(ref, onCancel);
  const shownKind = useRef(kind);
  useEffect(() => {
    // The initial focus belongs to useDialogFocus; later swaps move it here.
    if (shownKind.current === kind) return;
    shownKind.current = kind;
    ref.current?.querySelector<HTMLElement>("[data-autofocus]")?.focus({ preventScroll: true });
  }, [kind]);
  return (
    <div className="note-dialog-scrim rp-scrim" role="presentation" onClick={onCancel}>
      <section
        ref={ref}
        className="note-dialog rp-dialog"
        id="rp-dialog"
        data-dialog={kind}
        data-requirement={kind === "no-ai" ? aiRequirement : undefined}
        role={kind === "confirm" ? "alertdialog" : "dialog"}
        aria-modal="true"
        aria-labelledby="rp-dialog-title"
        tabIndex={-1}
        onClick={(event) => event.stopPropagation()}
      >
        {kind === "confirm" ? (
          <>
            <h2 id="rp-dialog-title">Reprocess this video?</h2>
            <p>
              Social Knowledge will analyze the saved video again with your
              current AI settings and replace what it generated for this
              capture.
            </p>
            <div className="rp-effects">
              <div>
                <h3>Updates</h3>
                <ul className="up">
                  <li><RefreshCw aria-hidden="true" />Title</li>
                  <li><RefreshCw aria-hidden="true" />Note, topics and evidence</li>
                  <li><RefreshCw aria-hidden="true" />Frames</li>
                </ul>
              </div>
              <div>
                <h3>Stays the same</h3>
                <ul>
                  <li><Check aria-hidden="true" />Original video and link</li>
                  <li><Check aria-hidden="true" />Transcript (reused as is)</li>
                  <li><Check aria-hidden="true" />Your manual filing</li>
                </ul>
              </div>
            </div>
            <p className="rp-cost">
              <Info aria-hidden="true" />
              <span>
                Uses your configured AI provider, so normal provider usage
                applies. Your current note stays available until the new one is
                ready.
              </span>
            </p>
            {error && (
              <p className="note-dialog-error" role="alert">
                {error}
              </p>
            )}
            <div className="note-dialog-actions">
              <ActionButton data-autofocus onClick={onCancel}>
                Cancel
              </ActionButton>
              <ActionButton variant="primary" disabled={starting} onClick={onStart}>
                {starting ? "Starting…" : "Reprocess video"}
              </ActionButton>
            </div>
          </>
        ) : kind === "no-video" ? (
          <>
            <h2 id="rp-dialog-title">Saved video unavailable</h2>
            <p>
              Reprocessing works from the video saved in your archive, and this
              capture’s copy is missing. Social Knowledge won’t download it
              again on its own.
            </p>
            <p>Your note is unchanged. You can still watch the post on {platform}.</p>
            <div className="note-dialog-actions">
              <ActionButton data-autofocus onClick={onCancel}>
                Close
              </ActionButton>
              <a
                className="ui-btn ui-btn-primary"
                href={sourceUrl}
                target="_blank"
                rel="noreferrer"
                aria-label={`Open original post on ${platform}`}
              >
                Open original <ExternalLink aria-hidden="true" />
              </a>
            </div>
          </>
        ) : (
          <>
            <h2 id="rp-dialog-title">Set up AI to reprocess</h2>
            {aiRequirement === "visual" ? (
              <p>
                Reprocessing reviews the video’s frames with OpenAI, even when
                another provider writes your summaries, and this account has no
                working OpenAI connection. Connect OpenAI in AI &amp; models,
                then reprocess this capture.
              </p>
            ) : (
              <p>
                Reprocessing reviews the video with an AI provider, and no
                working analysis provider is set up for this account. Choose one
                in AI &amp; models, then reprocess this capture.
              </p>
            )}
            <p>Nothing has been changed.</p>
            <div className="note-dialog-actions">
              <ActionButton data-autofocus onClick={onCancel}>
                Cancel
              </ActionButton>
              <ActionButton variant="primary" onClick={onOpenSettings}>
                Open AI &amp; models
              </ActionButton>
            </div>
          </>
        )}
      </section>
    </div>
  );
}

/**
 * Reprocess state for the open capture. Returns the pieces the capture modal
 * places in its title row, status slot, Frames tab and metadata.
 */
export function useCaptureReprocessUi({
  capture,
  platform,
  onCompleted,
  onViewFrames,
  onOpenSettings,
}: {
  capture: CaptureNote | null;
  platform: string;
  /** The same capture finished a run; reload its note, filing and frames. */
  onCompleted: (captureId: string) => void;
  onViewFrames: () => void;
  onOpenSettings?: () => void;
}) {
  const captureId = capture?.sourceType === "video" ? capture.id : null;
  const completed = useRef(onCompleted);
  completed.current = onCompleted;
  const onFinished = useCallback((run: ReprocessRun) => {
    if (run.status === "complete") completed.current(run.captureId);
  }, []);
  const { runs, status, start } = useCaptureReprocess(captureId, onFinished);
  const [dialog, setDialog] = useState<DialogKind | null>(null);
  const [aiRequirement, setAiRequirement] = useState<AiRequirement>("analysis");
  const [starting, setStarting] = useState(false);
  const [startError, setStartError] = useState("");
  const [retryError, setRetryError] = useState("");
  const [logOpen, setLogOpen] = useState(false);
  const [announcement, setAnnouncement] = useState("");
  const [focusPanel, setFocusPanel] = useState(0);
  const [, setDismissed] = useState(0);
  const panelRef = useRef<HTMLElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const currentId = useRef(captureId);
  currentId.current = captureId;

  useEffect(() => {
    setDialog(null);
    setStarting(false);
    setStartError("");
    setRetryError("");
    setLogOpen(false);
    setAnnouncement("");
  }, [captureId]);

  const latest = runs[0] ?? null;
  const active = isActiveRun(latest);
  const blocked = latest ? recoveryBlockedMessage(latest) : null;

  const announced = useRef<{ captureId: string | null; key: string | null }>({
    captureId: null,
    key: null,
  });
  useEffect(() => {
    if (status !== "ready") return;
    const key = latest
      ? `${latest.id}:${latest.status}:${latest.phase}${blocked ? ":blocked" : ""}`
      : "";
    const previous = announced.current;
    announced.current = { captureId, key };
    if (previous.captureId !== captureId || previous.key === key || !latest) return;
    const sameRun = previous.key?.startsWith(`${latest.id}:`);
    setAnnouncement(
      latest.status === "complete"
        ? "Video reprocessed. Title, note and frames were updated."
        : latest.status === "failed"
          ? `Reprocessing didn’t finish. ${failureOutcome(latest)}`
          : blocked
            ? `Recovery needs attention. ${blocked}`
            : sameRun
              ? `Reprocessing: ${reprocessSteps[runStepIndex(latest)]!.label}.`
              : `Reprocessing started. ${reprocessSteps[runStepIndex(latest)]!.label}.`,
    );
  }, [status, captureId, latest?.id, latest?.status, latest?.phase, blocked]);

  useEffect(() => {
    if (!focusPanel) return;
    // Runs after the closed dialog's own focus restoration.
    const frame = requestAnimationFrame(() => panelRef.current?.focus());
    return () => cancelAnimationFrame(frame);
  }, [focusPanel]);

  const hasVideo = Boolean(capture?.assets.some((asset) => asset.kind === "video"));

  function request() {
    if (active) {
      panelRef.current?.focus();
      return;
    }
    setStartError("");
    setDialog(hasVideo ? "confirm" : "no-video");
  }

  async function begin(fromDialog: boolean) {
    if (starting) return;
    const forCapture = captureId;
    setStarting(true);
    setStartError("");
    setRetryError("");
    const result = await start();
    if (currentId.current !== forCapture) return;
    setStarting(false);
    if (result.kind === "started") {
      setDialog(null);
      setFocusPanel((value) => value + 1);
    } else if (result.kind === "error") {
      if (fromDialog) setStartError(result.message);
      else setRetryError(result.message);
    } else {
      if (result.kind === "no-ai") setAiRequirement(result.requirement);
      setDialog(result.kind);
    }
  }

  const openSettings = () => {
    setDialog(null);
    if (onOpenSettings) onOpenSettings();
    else window.location.assign("/app?settings=ai");
  };

  if (!capture || !captureId)
    return {
      trigger: null,
      panel: null,
      dialog: null,
      framesAction: null,
      announcer: null,
      dialogOpen: false,
      reprocessedLabel: null,
    };

  const trigger = (
    <button
      ref={triggerRef}
      type="button"
      className="ui-btn ui-btn-default rp-trigger"
      id="rp-trigger"
      aria-disabled={active || undefined}
      aria-label={active ? "Reprocessing video" : "Reprocess video"}
      title={active ? "Reprocessing video" : "Reprocess video"}
      onClick={request}
    >
      {active ? (
        <LoaderCircle className="rp-spin" aria-hidden="true" />
      ) : (
        <RefreshCw aria-hidden="true" />
      )}
      <span>{active ? "Reprocessing…" : "Reprocess video"}</span>
    </button>
  );

  const log = (
    <ActivityLog runs={runs} open={logOpen} onToggle={setLogOpen} />
  );
  let panel = null;
  if (latest && active) {
    const step = reprocessSteps[runStepIndex(latest)]!;
    const pending = pendingPublicationMessage(latest);
    panel = (
      <section
        ref={panelRef}
        className="rp"
        id="rp-panel"
        data-status="running"
        tabIndex={-1}
        aria-labelledby="rp-panel-title"
      >
        <div className="rp-top">
          <LoaderCircle className="rp-spin" aria-hidden="true" />
          <div className="rp-text">
            <b id="rp-panel-title">
              Reprocessing video · {blocked ? "Recovery needs attention" : step.label}
            </b>
            <p>
              {blocked
                ? blocked
                : pending
                  ? `${pending} You can close this note while it finishes.`
                  : `${step.help} Your current note stays readable until the new version is ready, and you can close this note while it runs.`}
            </p>
          </div>
        </div>
        <Steps run={latest} />
        {log}
      </section>
    );
  } else if (latest?.status === "failed") {
    const step = reprocessSteps[failedStepIndex(latest)]!;
    panel = (
      <section
        ref={panelRef}
        className="rp is-warn"
        id="rp-panel"
        data-status="failed"
        tabIndex={-1}
        aria-labelledby="rp-panel-title"
      >
        <div className="rp-top">
          <TriangleAlert aria-hidden="true" />
          <div className="rp-text">
            <b id="rp-panel-title">Reprocessing didn’t finish</b>
            <p>
              {step.label} stopped. {failureCause(latest)} {failureOutcome(latest)}
            </p>
          </div>
        </div>
        <Steps run={latest} />
        <div className="rp-actions">
          <ActionButton
            icon={RefreshCw}
            data-act="retry"
            disabled={starting}
            onClick={() => void begin(false)}
          >
            {starting ? "Starting…" : "Try again"}
          </ActionButton>
          {retryError && (
            <span className="rp-error" role="alert">
              {retryError}
            </span>
          )}
        </div>
        {log}
      </section>
    );
  } else if (latest?.status === "complete" && outcomeIsNews(latest)) {
    panel = (
      <section
        ref={panelRef}
        className="rp is-ok"
        id="rp-panel"
        data-status="success"
        tabIndex={-1}
        aria-labelledby="rp-panel-title"
      >
        <div className="rp-top">
          <CircleCheck aria-hidden="true" />
          <div className="rp-text">
            <b id="rp-panel-title">Video reprocessed</b>
            <p>
              The title, note and frames now reflect your current AI settings.
              The transcript, original video and your manual filing are
              unchanged.
            </p>
          </div>
          <button
            type="button"
            className="nv-iconbtn rp-x"
            aria-label="Dismiss"
            onClick={() => {
              dismissOutcome(latest);
              setDismissed((value) => value + 1);
              triggerRef.current?.focus();
            }}
          >
            <X aria-hidden="true" />
          </button>
        </div>
        <div className="rp-actions">
          <ActionButton data-act="view-frames" onClick={onViewFrames}>
            View frames
          </ActionButton>
        </div>
        {log}
      </section>
    );
  }

  const framesAction = active ? (
    <p className="cf-help">
      {blocked
        ? "Reprocessing needs attention before it can continue."
        : "Reprocessing is in progress. New frames appear here when it finishes."}
    </p>
  ) : (
    <ActionButton icon={RefreshCw} data-act="reprocess-frames" onClick={request}>
      Reprocess video
    </ActionButton>
  );

  const reprocessedAt = lastReprocessedAt(runs);
  return {
    trigger,
    panel,
    dialog: dialog && (
      <ReprocessDialog
        kind={dialog}
        aiRequirement={aiRequirement}
        platform={platform}
        sourceUrl={capture.sourceUrl}
        starting={starting}
        error={startError}
        onCancel={() => setDialog(null)}
        onStart={() => void begin(true)}
        onOpenSettings={openSettings}
      />
    ),
    framesAction,
    announcer: (
      <div
        className="sr-only"
        role="status"
        aria-live="polite"
        aria-label="Video reprocessing status"
      >
        {announcement}
      </div>
    ),
    dialogOpen: dialog !== null,
    reprocessedLabel: reprocessedAt ? reprocessedLabel(reprocessedAt) : null,
  };
}
