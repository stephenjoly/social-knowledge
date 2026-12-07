import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type ImgHTMLAttributes,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import { ChevronLeft, ChevronRight, ImageOff, Info, Play, X } from "lucide-react";
import type {
  FrameGalleryResponse,
  FrameSelectionReason,
  PublicGalleryFrame,
} from "../../src/frame-gallery";
import { ActionButton, cx } from "../components/ui/primitives";
import { useDialogFocus } from "../components/use-dialog-focus";
import { api } from "../shared/api";
import "./capture-frames.css";

type FrameView = "retained" | "all";
type Gallery = Extract<FrameGalleryResponse, { gallery: object }>["gallery"];
type Meta = Omit<Gallery, "view" | "frames" | "nextOffset">;
interface ViewPages {
  frames: PublicGalleryFrame[];
  nextOffset: number | null;
  status: "loading" | "ready" | "more" | "error";
}

const PAGE_SIZE = 60;
const views: Array<{ id: FrameView; label: string }> = [
  { id: "retained", label: "Retained" },
  { id: "all", label: "All sampled" },
];

/** Exact sample time, keeping sub-second grid positions such as 0:01.5. */
export function frameTime(seconds: number) {
  const total = Math.round(Math.max(0, seconds) * 100) / 100;
  const minutes = Math.floor(total / 60);
  const rest = total - minutes * 60;
  const whole = Math.floor(rest);
  const fraction = Math.round((rest - whole) * 100);
  const decimals = fraction
    ? `.${String(fraction).padStart(2, "0").replace(/0$/, "")}`
    : "";
  return `${minutes}:${String(whole).padStart(2, "0")}${decimals}`;
}

function interval(framesPerSecond: number) {
  const seconds = 1 / framesPerSecond;
  return `${Number(seconds.toFixed(2))} s`;
}

const shortLabels: Record<FrameSelectionReason, string> = {
  distinct: "Retained",
  anchor: "Retained · anchor",
  sharper: "Retained · sharper",
  similar: "Skipped: similar",
  replaced_by_sharper: "Skipped: sharper kept",
  redundant: "Skipped: same insight",
  unneeded: "Skipped: not needed",
};

/** Sample IDs index the uniform sampling grid, so related times are exact. */
function relatedTime(frame: PublicGalleryFrame, framesPerSecond: number) {
  const index = frame.relatedSampleId?.match(/^sample-(\d{6})$/)?.[1];
  return index === undefined
    ? null
    : frameTime(Number(index) / framesPerSecond);
}

function reasonText(frame: PublicGalleryFrame, framesPerSecond: number) {
  const related = relatedTime(frame, framesPerSecond);
  if (frame.retained && frame.supportingNote) {
    return `Kept to support: ${frame.supportingNote.replace(/\.+$/, "")}.`;
  }
  switch (frame.reason) {
    case "distinct":
      return "Retained: visibly different from the previous retained frame.";
    case "anchor":
      return "Retained as a timeline anchor, a regular checkpoint kept even when the scene is unchanged.";
    case "sharper":
      return related
        ? `Retained: sharper than the similar frame at ${related}, which it replaced.`
        : "Retained: sharper than a similar earlier frame, which it replaced.";
    case "similar":
      return related
        ? `Skipped: too similar to the frame at ${related}.`
        : "Skipped: too similar to an earlier frame.";
    case "replaced_by_sharper":
      return related
        ? `Skipped: replaced by the sharper similar frame at ${related}.`
        : "Skipped: replaced by a sharper similar frame.";
    case "redundant":
      return related
        ? `Skipped: repeats the same insight or scene as the kept frame at ${related}.`
        : "Skipped: repeats an insight or scene already represented by another kept frame.";
    case "unneeded":
      return "Skipped: transition, background motion, or filler frame not needed to support the note.";
  }
}

function coverageText(meta: Meta) {
  if (meta.coverage === "curated") {
    const scanned = meta.scannedFrameCount ?? meta.sampledFrameCount;
    const observed = meta.observedFrameCount ?? meta.retainedFrameCount;
    const noun = meta.retainedFrameCount === 1 ? "frame" : "frames";
    return `Visual analysis scanned ${scanned} candidate frames across the full video, inspected ${observed} in detail, and kept ${meta.retainedFrameCount} key ${noun} supporting the note.`;
  }
  if (meta.coverage === "curated_overview") {
    const scanned = meta.scannedFrameCount ?? "some";
    const observed = meta.observedFrameCount ?? meta.retainedFrameCount;
    const noun = meta.retainedFrameCount === 1 ? "frame" : "frames";
    return `Long video: visual analysis scanned an overview of ${scanned} candidate frames, inspected ${observed} in detail, and kept ${meta.retainedFrameCount} key ${noun}.`;
  }
  if (meta.coverage === "complete_retained")
    return `Visual analysis reviewed all ${meta.retainedFrameCount} retained frames.`;
  if (meta.coverage === "sampled_overview")
    return `Long video: visual analysis reviewed an overview of ${meta.observedFrameCount ?? "some"} of ${meta.retainedFrameCount} retained frames, so not every retained frame was inspected.`;
  return "Which retained frames visual analysis reviewed was not recorded.";
}

const retryDelays = [1000, 2000, 4000];
const noPreview = (
  <span className="cf-noimg">
    <ImageOff aria-hidden="true" />
    No preview
  </span>
);

/** Spreads retries of neighbouring cards so they don't arrive as one burst. */
function retryStagger(sampleId: string) {
  return (Number(sampleId.slice(-6)) % 12) * 90;
}

/**
 * A lazy image that retries transient failures, such as proxy rate limits
 * during a lazy-load burst, before showing its fallback. Key it by `src`.
 */
function RetryImage({
  src,
  stagger,
  fallback,
  ...props
}: Omit<ImgHTMLAttributes<HTMLImageElement>, "src" | "onError"> & {
  src: string;
  stagger: number;
  fallback: ReactNode;
}) {
  const [attempt, setAttempt] = useState(0);
  const [waiting, setWaiting] = useState(false);
  const [failed, setFailed] = useState(false);
  const timer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(timer.current), []);
  if (failed) return fallback;
  return (
    <img
      {...props}
      key={attempt}
      src={src}
      style={waiting ? { visibility: "hidden" } : undefined}
      onError={() => {
        const delay = retryDelays[attempt];
        if (delay === undefined) {
          setFailed(true);
          return;
        }
        setWaiting(true);
        timer.current = window.setTimeout(() => {
          setWaiting(false);
          setAttempt(attempt + 1);
        }, delay + stagger);
      }}
    />
  );
}

function cardLabel(frame: PublicGalleryFrame) {
  const detail =
    frame.retained && frame.supportingNote
      ? frame.supportingNote
      : shortLabels[frame.reason];
  return `Frame at ${frameTime(frame.timestampSeconds)}, ${detail}${frame.summaryFrame ? ", summary frame" : ""}`;
}

/** Frames tab content. Requests nothing until the tab is first selected. */
export function FramesPane({
  captureId,
  active,
  canPlay,
  onPlay,
  notRecordedAction,
}: {
  captureId: string;
  active: boolean;
  canPlay: boolean;
  onPlay: (seconds: number) => void;
  /** Offered when no frame history exists, such as starting a reprocess. */
  notRecordedAction?: ReactNode;
}) {
  const [view, setView] = useState<FrameView>("retained");
  const [meta, setMeta] = useState<Meta | null>(null);
  const [pages, setPages] = useState<Partial<Record<FrameView, ViewPages>>>(
    {},
  );
  const [missing, setMissing] = useState<
    "not_recorded" | "unavailable" | null
  >(null);
  const [focusIndex, setFocusIndex] = useState(0);
  const [viewer, setViewer] = useState<number | null>(null);
  const [infoOpen, setInfoOpen] = useState(false);
  const infoRef = useRef<HTMLDivElement>(null);
  const alive = useRef(true);
  const galleryId = useRef<string | null>(null);
  const listRef = useRef<HTMLUListElement>(null);
  const pendingFocus = useRef<number | null>(null);
  const pendingPlay = useRef<number | null>(null);
  const wasViewing = useRef(false);

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  const load = useCallback(
    async (target: FrameView, offset: number) => {
      setPages((current) => ({
        ...current,
        [target]: {
          frames: current[target]?.frames ?? [],
          nextOffset: current[target]?.nextOffset ?? null,
          status: offset === 0 ? "loading" : "more",
        },
      }));
      try {
        const result = await api<FrameGalleryResponse>(
          `/api/v1/captures/${encodeURIComponent(captureId)}/frames?view=${target}&offset=${offset}&limit=${PAGE_SIZE}`,
        );
        if (!alive.current) return false;
        if (!result.gallery) {
          setMissing(result.reason);
          setPages({});
          return false;
        }
        const { frames, nextOffset, view: _loadedView, ...next } =
          result.gallery;
        // A reanalysis can activate a new gallery version between pages.
        const replaced =
          galleryId.current !== null && galleryId.current !== next.id;
        galleryId.current = next.id;
        setMeta(next);
        setMissing(null);
        if (replaced && offset > 0) {
          // Later pages of a new version would leave its first page missing.
          setViewer(null);
          setPages({});
          return false;
        }
        if (replaced) setViewer(null);
        setPages((current) => ({
          ...(replaced ? {} : current),
          [target]: {
            frames:
              offset === 0 || replaced
                ? frames
                : [...(current[target]?.frames ?? []), ...frames],
            nextOffset,
            status: "ready",
          },
        }));
        return true;
      } catch {
        if (!alive.current) return false;
        setPages((current) => ({
          ...current,
          [target]: {
            frames: current[target]?.frames ?? [],
            nextOffset: current[target]?.nextOffset ?? null,
            status: "error",
          },
        }));
        return false;
      }
    },
    [captureId],
  );

  useEffect(() => {
    if (active && !missing && !pages[view]) void load(view, 0);
  }, [active, view, missing, pages, load]);

  const current = pages[view];
  const frames = current?.frames ?? [];
  const total = meta
    ? view === "retained"
      ? meta.retainedFrameCount
      : meta.sampledFrameCount
    : 0;

  useEffect(() => {
    const index = pendingFocus.current;
    if (index === null || index >= frames.length) return;
    pendingFocus.current = null;
    setFocusIndex(index);
    listRef.current
      ?.querySelectorAll<HTMLElement>("[data-frame-sample]")
      [index]?.focus({ preventScroll: false });
  }, [frames.length]);

  useEffect(() => {
    if (viewer !== null) {
      wasViewing.current = true;
      return;
    }
    if (!wasViewing.current) return;
    wasViewing.current = false;
    // Runs after the viewer's own focus restoration so the final target wins.
    const seconds = pendingPlay.current;
    pendingPlay.current = null;
    requestAnimationFrame(() => {
      if (!alive.current) return;
      if (seconds !== null) onPlay(seconds);
      else
        listRef.current
          ?.querySelectorAll<HTMLElement>("[data-frame-sample]")
          [focusIndex]?.focus({ preventScroll: false });
    });
  }, [viewer, focusIndex, onPlay]);

  function chooseView(next: FrameView) {
    if (next === view) return;
    setView(next);
    setFocusIndex(0);
  }

  async function loadMore() {
    if (!current || current.nextOffset === null || current.status === "more")
      return false;
    return load(view, current.nextOffset);
  }

  function onGridKey(event: KeyboardEvent<HTMLUListElement>) {
    if (event.metaKey || event.ctrlKey || event.altKey) return;
    const columns =
      listRef.current &&
      getComputedStyle(listRef.current)
        .gridTemplateColumns.split(" ")
        .filter(Boolean).length;
    const step = Math.max(1, columns || 1);
    const last = frames.length - 1;
    const next =
      event.key === "ArrowRight"
        ? focusIndex + 1
        : event.key === "ArrowLeft"
          ? focusIndex - 1
          : event.key === "ArrowDown"
            ? focusIndex + step
            : event.key === "ArrowUp"
              ? focusIndex - step
              : event.key === "Home"
                ? 0
                : event.key === "End"
                  ? last
                  : null;
    if (next === null) return;
    // Arrow keys inside the grid move between frames, not between captures.
    event.preventDefault();
    event.stopPropagation();
    const index = Math.min(last, Math.max(0, next));
    setFocusIndex(index);
    listRef.current
      ?.querySelectorAll<HTMLElement>("[data-frame-sample]")
      [index]?.focus();
  }

  useEffect(() => {
    if (!infoOpen) return;
    const onDown = (event: PointerEvent) => {
      if (!infoRef.current?.contains(event.target as Node)) setInfoOpen(false);
    };
    const onKey = (event: globalThis.KeyboardEvent) => {
      if (event.key === "Escape") setInfoOpen(false);
    };
    document.addEventListener("pointerdown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("pointerdown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [infoOpen]);

  if (!active && !current && !missing) return null;

  if (missing)
    return (
      <div
        className="cf-state"
        data-testid="frames-state"
        data-frames-reason={missing}
        role="status"
      >
        <h2>
          {missing === "not_recorded"
            ? "Frame history not recorded"
            : "Frame history unavailable"}
        </h2>
        <p>
          {missing === "not_recorded"
            ? "This capture was saved before Social Knowledge kept a record of which video frames were sampled and retained. Earlier decisions can't be reconstructed, and the capture won't be reanalysed automatically."
            : "The saved frame history for this capture couldn't be read. The note, transcript and video are unaffected."}
        </p>
        {missing === "not_recorded" && notRecordedAction && (
          <>
            <p>Reprocess the video to sample new frames with current settings.</p>
            {notRecordedAction}
          </>
        )}
      </div>
    );

  if (!meta)
    return current?.status === "error" ? (
      <div className="cf-state" role="alert" data-testid="frames-state">
        <p>Frames couldn't be loaded.</p>
        <ActionButton onClick={() => void load(view, 0)}>Retry</ActionButton>
      </div>
    ) : (
      <p className="cf-state" role="status" aria-busy="true">
        Loading frames…
      </p>
    );

  const skipped = meta.sampledFrameCount - meta.retainedFrameCount;
  const hasSummary = frames.some((frame) => frame.summaryFrame);
  const viewerFrame = viewer === null ? undefined : frames[viewer];

  return (
    <div className="cf" data-testid="frames-pane">
      <div className="cf-bar">
        <div className="cf-filters" role="group" aria-label="Show frames">
          {views.map((item) => (
            <button
              type="button"
              key={item.id}
              aria-pressed={view === item.id}
              data-testid={`frames-view-${item.id}`}
              onClick={() => chooseView(item.id)}
            >
              {item.label}{" "}
              <small>
                (
                {item.id === "retained"
                  ? meta.retainedFrameCount
                  : meta.sampledFrameCount}
                )
              </small>
            </button>
          ))}
        </div>
        <div
          ref={infoRef}
          className={cx("cf-info", infoOpen && "is-open")}
        >
          <button
            type="button"
            className="cf-info-btn"
            aria-label="Frame selection details"
            aria-expanded={infoOpen}
            aria-describedby="cf-info-tip"
            onClick={() => setInfoOpen((open) => !open)}
          >
            <Info size={15} aria-hidden="true" />
          </button>
          <div
            id="cf-info-tip"
            role="tooltip"
            className="cf-info-tip"
            aria-label="Frame selection summary"
          >
            <p className="cf-counts" data-testid="frames-summary">
              <b>{meta.sampledFrameCount}</b> frames sampled every{" "}
              {interval(meta.framesPerSecond)} ·{" "}
              <b>{meta.retainedFrameCount}</b> retained
              {skipped > 0 && (
                <>
                  {" "}
                  · <b>{skipped}</b> skipped
                </>
              )}
            </p>
            <p className="cf-help">
              {meta.coverage === "curated" || meta.coverage === "curated_overview"
                ? "Sampled frames are taken at a fixed interval, then narrowed to the key frames that support distinct insights in the note."
                : "Sampled frames are taken at a fixed interval, not every frame encoded in the video. Similar consecutive frames are skipped before analysis."}
            </p>
            <p className="cf-help" data-testid="frames-coverage">
              {coverageText(meta)}
              {hasSummary &&
                " Summary frame marks the frame chosen to represent an item in this note."}
            </p>
          </div>
        </div>
      </div>
      {current?.status === "loading" ? (
        <p className="cf-state" role="status" aria-busy="true">
          Loading frames…
        </p>
      ) : current?.status === "error" && frames.length === 0 ? (
        <div className="cf-state" role="alert">
          <p>Frames couldn't be loaded.</p>
          <ActionButton onClick={() => void load(view, 0)}>Retry</ActionButton>
        </div>
      ) : frames.length === 0 ? (
        <p className="cf-state" role="status">
          {view === "retained"
            ? "No frames were retained."
            : "No frames were sampled."}
        </p>
      ) : (
        <>
          <ul
            ref={listRef}
            className="cf-grid"
            aria-label={view === "retained" ? "Retained frames" : "All sampled frames"}
            aria-describedby="cf-grid-hint"
            onKeyDown={onGridKey}
          >
            {frames.map((frame, index) => {
              const skippedFrame = !frame.retained;
              return (
                <li key={frame.sampleId}>
                  <button
                    type="button"
                    className={cx("cf-card", skippedFrame && "is-skipped")}
                    data-frame-sample={frame.sampleId}
                    data-frame-retained={String(frame.retained)}
                    data-frame-reason={frame.reason}
                    data-frame-summary={String(frame.summaryFrame)}
                    aria-label={cardLabel(frame)}
                    tabIndex={index === Math.min(focusIndex, frames.length - 1) ? 0 : -1}
                    onFocus={() => setFocusIndex(index)}
                    onClick={() => {
                      setFocusIndex(index);
                      setViewer(index);
                    }}
                  >
                    <span className="cf-thumb">
                      {frame.thumbnailUrl ? (
                        <RetryImage
                          key={frame.thumbnailUrl}
                          src={frame.thumbnailUrl}
                          stagger={retryStagger(frame.sampleId)}
                          fallback={noPreview}
                          alt=""
                          loading="lazy"
                          decoding="async"
                        />
                      ) : (
                        noPreview
                      )}
                      {frame.summaryFrame && (
                        <span className="cf-badge">Summary frame</span>
                      )}
                      <span className="cf-time">
                        {frameTime(frame.timestampSeconds)}
                      </span>
                    </span>
                    <span
                      className="cf-label"
                      title={
                        frame.retained && frame.supportingNote
                          ? frame.supportingNote
                          : undefined
                      }
                    >
                      {frame.retained && frame.supportingNote
                        ? frame.supportingNote
                        : shortLabels[frame.reason]}
                    </span>
                  </button>
                </li>
              );
            })}
          </ul>
          <p id="cf-grid-hint" className="cf-hint">
            Arrow keys move between frames. Enter opens a larger view.
          </p>
          {(current?.nextOffset !== null || current?.status === "more") && (
            <div className="cf-more">
              <span role="status">
                Showing {frames.length} of {total}
              </span>
              <ActionButton
                disabled={current?.status === "more"}
                onClick={() => {
                  pendingFocus.current = frames.length;
                  void loadMore();
                }}
              >
                {current?.status === "more" ? "Loading…" : "Load more frames"}
              </ActionButton>
            </div>
          )}
          {current?.status === "error" && frames.length > 0 && (
            <p className="cf-state" role="alert">
              More frames couldn't be loaded. Try Load more frames again.
            </p>
          )}
        </>
      )}
      {viewerFrame && viewer !== null && (
        <FrameViewer
          frame={viewerFrame}
          index={viewer}
          loaded={frames.length}
          total={total}
          framesPerSecond={meta.framesPerSecond}
          coverage={meta.coverage}
          preview={viewerFrame.thumbnailUrl}
          canPlay={canPlay}
          canLoadMore={current?.nextOffset !== null}
          onStep={async (direction) => {
            const next = viewer + direction;
            if (next < 0) return;
            if (next >= frames.length && !(await loadMore())) return;
            setFocusIndex(next);
            setViewer(next);
          }}
          onPlay={() => {
            pendingPlay.current = viewerFrame.timestampSeconds;
            setViewer(null);
          }}
          onClose={() => setViewer(null)}
        />
      )}
    </div>
  );
}

function FrameViewer({
  frame,
  index,
  loaded,
  total,
  framesPerSecond,
  coverage,
  preview,
  canPlay,
  canLoadMore,
  onStep,
  onPlay,
  onClose,
}: {
  frame: PublicGalleryFrame;
  index: number;
  loaded: number;
  total: number;
  framesPerSecond: number;
  coverage: Meta["coverage"];
  preview: string | null;
  canPlay: boolean;
  canLoadMore: boolean;
  onStep: (direction: number) => void;
  onPlay: () => void;
  onClose: () => void;
}) {
  const ref = useRef<HTMLElement>(null);
  useDialogFocus(ref, onClose);
  const time = frameTime(frame.timestampSeconds);
  const atEnd = index >= loaded - 1 && !canLoadMore;
  const observed =
    frame.observed === null
      ? null
      : frame.retained
        ? frame.observed
          ? "Reviewed by visual analysis."
          : coverage === "sampled_overview"
            ? "Not part of the visual analysis overview."
            : "Not reviewed by visual analysis."
        : frame.observed
          ? "Reviewed in detail during analysis, then pruned as unnecessary for the final note."
          : null;

  return (
    <div
      className="cf-scrim"
      role="presentation"
      onClick={(event) => {
        event.stopPropagation();
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <section
        ref={ref}
        className="cf-viewer"
        role="dialog"
        aria-modal="true"
        aria-labelledby="cf-viewer-title"
        aria-describedby="cf-viewer-reason"
        data-testid="frame-viewer"
        onKeyDown={(event) => {
          if (event.metaKey || event.ctrlKey || event.altKey) return;
          if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
          // Keep arrows on this layer; the capture modal would change notes.
          event.preventDefault();
          event.stopPropagation();
          if ((event.target as HTMLElement).closest("video")) return;
          onStep(event.key === "ArrowLeft" ? -1 : 1);
        }}
      >
        <div className="cf-viewer-bar">
          <h2 id="cf-viewer-title">Frame at {time}</h2>
          <span className="cf-pos">
            {index + 1} of {total}
          </span>
          <button
            type="button"
            className="nv-iconbtn"
            aria-label="Previous frame"
            disabled={index === 0}
            onClick={() => onStep(-1)}
          >
            <ChevronLeft aria-hidden="true" />
          </button>
          <button
            type="button"
            className="nv-iconbtn"
            aria-label="Next frame"
            disabled={atEnd}
            onClick={() => onStep(1)}
          >
            <ChevronRight aria-hidden="true" />
          </button>
          <button
            type="button"
            className="nv-iconbtn"
            aria-label="Close frame"
            data-autofocus
            onClick={onClose}
          >
            <X aria-hidden="true" />
          </button>
        </div>
        <div className="cf-viewer-img">
          {preview ? (
            <RetryImage
              key={preview}
              src={preview}
              stagger={0}
              fallback={
                <span className="cf-noimg">
                  <ImageOff aria-hidden="true" />
                  Preview couldn't be loaded
                </span>
              }
              alt={`Saved preview of the video at ${time}`}
            />
          ) : (
            <span className="cf-noimg">
              <ImageOff aria-hidden="true" />
              Preview not saved for this frame
            </span>
          )}
        </div>
        <div className="cf-viewer-meta">
          <div className="cf-tags">
            <span
              className={cx("cf-status", frame.retained ? "is-kept" : "is-skipped")}
            >
              {shortLabels[frame.reason]}
            </span>
            {frame.summaryFrame && (
              <span className="cf-badge is-inline">Summary frame</span>
            )}
          </div>
          <p id="cf-viewer-reason">
            {reasonText(frame, framesPerSecond)}
            {observed ? ` ${observed}` : ""}
          </p>
          <p className="cf-help">
            Small saved preview (up to 384 px), not full resolution. Play from
            here to watch the archived video at this moment.
          </p>
        </div>
        <div className="cf-viewer-actions">
          {!canPlay && (
            <span className="cf-help">Archived video unavailable.</span>
          )}
          <ActionButton
            variant="primary"
            icon={Play}
            disabled={!canPlay}
            onClick={onPlay}
          >
            Play from here
          </ActionButton>
        </div>
      </section>
    </div>
  );
}
