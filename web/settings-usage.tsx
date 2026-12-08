import { useEffect, useId, useState, type ReactNode } from "react";
import { Info } from "lucide-react";
import { ActionButton, Card, CardRow, SectionHeading } from "./components/ui/primitives";
import { Feedback, SettingsSection } from "./settings-ui";
import { api } from "./shared/api";
import type { AccountUsage } from "./shared/types";

const labels = { transcription: "Transcription", analysis: "Analysis", ask: "Ask AI" };
const providers = { openai: "OpenAI", cerebras: "Cerebras" };
const resolutionBands = [
  { id: "1080-and-up", label: "1080p and up", color: "var(--usage-blue)" },
  { id: "720-to-1079", label: "720–1079p", color: "var(--usage-orange)" },
  { id: "below-720", label: "Below 720p", color: "var(--usage-teal)" },
  { id: "unknown", label: "Unknown", color: "var(--usage-unknown)" },
] as const;
const decimal = new Intl.NumberFormat("en-US", { maximumFractionDigits: 2 });
const currency = new Intl.NumberFormat("en-US", {
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});

function usd(value: number) {
  return value > 0 && value < 0.01 ? "<US$0.01" : `US$${currency.format(value)}`;
}

function quantityText(task: AccountUsage["ai"]["tasks"][number]) {
  const { quantity } = task;
  if (quantity === null) return "Duration unavailable";
  if (task.task === "transcription") {
    if (quantity > 0 && quantity < 60) return "Less than 1 minute";
    const minutes = Math.round(quantity / 60);
    return `${decimal.format(minutes)} ${minutes === 1 ? "minute" : "minutes"}`;
  }
  if (task.task === "analysis") return `${decimal.format(quantity)} ${quantity === 1 ? "run" : "runs"}`;
  return `${decimal.format(quantity)} ${quantity === 1 ? "reply" : "replies"}`;
}

function videoSize(bytes: number) {
  if (!bytes) return "0 GB";
  const units = ["B", "KB", "MB", "GB", "TB", "PB"];
  const unit = Math.min(Math.floor(Math.log10(bytes) / 3), units.length - 1);
  return `${decimal.format(bytes / 1000 ** unit)} ${units[unit]}`;
}

function SpendSection({ title, firstColumn, share, empty, children, after }: {
  title: string;
  firstColumn: string;
  share?: string;
  empty?: string;
  children?: ReactNode;
  after?: ReactNode;
}) {
  const headingId = useId();
  return (
    <section className="st-usage-spend" aria-labelledby={headingId}>
      <h3 id={headingId} className="st-usage-subtitle">{title}</h3>
      <Card>
        {empty ? <CardRow title={empty} /> : (
          <table className="st-usage-table" aria-labelledby={headingId}>
            <thead>
              <tr>
                <th scope="col">{firstColumn}</th>
                {share && <th scope="col" className="st-usage-share-column"><span className="sr-only">{share}</span></th>}
                <th scope="col">Estimated cost</th>
              </tr>
            </thead>
            <tbody>{children}</tbody>
          </table>
        )}
      </Card>
      {after}
    </section>
  );
}

function SpendAmount({ knownEstimatedUsd, unpricedCount }: AccountUsage["ai"]["tasks"][number] | AccountUsage["ai"]["models"][number]) {
  if (knownEstimatedUsd === null) {
    return unpricedCount
      ? <span className="st-usage-note">Estimate unavailable</span>
      : <span aria-label="No recorded cost">—</span>;
  }
  return (
    <>
      <span className="st-usage-cost">{usd(knownEstimatedUsd)}</span>
      {unpricedCount > 0 && <span className="st-usage-detail">Partial estimate</span>}
    </>
  );
}

function AiSpending({ ai, range }: { ai: AccountUsage["ai"]; range: string }) {
  const headingId = useId();
  const priced = ai.knownEstimatedUsd ?? 0;
  return (
    <section className="st-section st-usage st-usage-ai" aria-labelledby={headingId}>
      <SectionHeading headingId={headingId} title="AI usage" description={`This month · ${range}`} />
      <Card>
        <CardRow title={ai.unpricedCount && ai.knownEstimatedUsd !== null ? "Known spend this month" : "Month-to-date total"}
          className="st-usage-row st-usage-total">
          {ai.knownEstimatedUsd !== null ? (
            <span className="st-usage-estimate">
              <strong className="st-usage-figure">{usd(ai.knownEstimatedUsd)}</strong>
              <span>{ai.unpricedCount ? "partial estimate" : "estimated"}</span>
            </span>
          ) : ai.hasActivity ? (
            <span className="st-usage-unavailable"><Info size={14} aria-hidden="true" /> Estimate unavailable</span>
          ) : (
            <span className="st-usage-figure" aria-label="No recorded spend">—</span>
          )}
        </CardRow>
      </Card>
      <SpendSection
        title="Spend by model"
        firstColumn={ai.unpricedCount ? "Model · share of priced spend" : "Model · share of total"}
        share={ai.unpricedCount ? "Share of priced spend" : "Share of total"}
        empty={ai.models.length ? undefined : "No AI activity recorded by model this month"}
        after={ai.models.some(model => model.model === null) && (
          <p className="st-usage-note">Activity logged without a model name still counts toward its task and the monthly total.</p>
        )}
      >
        {ai.models.map(model => {
          const share = priced ? (model.knownEstimatedUsd ?? 0) / priced * 100 : 0;
          return (
            <tr key={JSON.stringify([model.provider, model.model])}>
              <th scope="row">
                {model.model ?? "Model not recorded"}
                <span className="st-usage-detail">
                  {[model.provider && providers[model.provider], ...model.tasks.map(task => labels[task])].filter(Boolean).join(" · ")}
                </span>
              </th>
              <td className="st-usage-share-column">
                {model.knownEstimatedUsd !== null && priced > 0 && (
                  <>
                    <span className="sr-only">{decimal.format(share)}%</span>
                    <span className="st-usage-share-track" aria-hidden="true">
                      <span style={{ width: `${share}%`, backgroundColor: model.model ? "var(--usage-blue)" : "var(--usage-unknown)" }} />
                    </span>
                  </>
                )}
              </td>
              <td><SpendAmount {...model} /></td>
            </tr>
          );
        })}
      </SpendSection>
      <SpendSection title="Spend by task" firstColumn="Task · quantity"
        empty={ai.hasActivity ? undefined : "No AI activity recorded this month"}>
        {ai.tasks.map(task => (
          <tr key={task.task}>
            <th scope="row">{labels[task.task]}<span className="st-usage-detail">{quantityText(task)}</span></th>
            <td><SpendAmount {...task} /></td>
          </tr>
        ))}
      </SpendSection>
      <div className="st-usage-notes">
        {ai.unpricedCount > 0 && (
          <p className="st-usage-note">
            {ai.knownEstimatedUsd === null
              ? "Cost estimates are unavailable for the recorded activity."
              : "The partial estimate excludes activity whose cost is unavailable."}
          </p>
        )}
        <p className="st-usage-note">Estimates cover AI activity recorded in Social Knowledge using your connected providers.</p>
      </div>
    </section>
  );
}

function StorageTimeline({ storage, date }: {
  storage: AccountUsage["videoStorage"];
  date: Intl.DateTimeFormat;
}) {
  const headingId = useId();
  const maximum = Math.max(1, ...storage.weeks.map(week => week.sizeBytes));
  const added = storage.weeks.reduce((sum, week) => sum + week.sizeBytes, 0);
  return (
    <figure className="st-usage-chart" aria-labelledby={headingId}>
      <div className="st-usage-chart-head">
        <div>
          <h3 id={headingId} className="st-usage-subtitle">New storage by week saved</h3>
          <p className="st-usage-note">Space used today by originals first saved each week.</p>
        </div>
        <div className="st-usage-chart-total">
          <strong>{videoSize(added)}</strong>
          <span className="st-usage-detail">added in 4 weeks</span>
        </div>
      </div>
      <ol className="st-usage-weeks" role="list" aria-label="Weekly storage additions">
        {storage.weeks.map(week => (
          <li key={week.start}>
            <span className="st-usage-week-plot">
              <span>{videoSize(week.sizeBytes)}</span>
              <span className="st-usage-week-bar" aria-hidden="true" style={{ height: `${week.sizeBytes / maximum * 80}px` }} />
            </span>
            <span className="st-usage-week-date">
              {date.formatRange(new Date(week.start), new Date(week.end))}
            </span>
          </li>
        ))}
      </ol>
      {storage.undated.videoCount > 0 && (
        <p className="st-usage-note">
          {videoCountLabel(storage.undated.videoCount)} ({videoSize(storage.undated.sizeBytes)}) with no save date still count toward current storage.
        </p>
      )}
    </figure>
  );
}

function videoCountLabel(count: number) {
  return `${decimal.format(count)} saved ${count === 1 ? "video" : "videos"}`;
}

function StorageResolution({ storage }: { storage: AccountUsage["videoStorage"] }) {
  const headingId = useId();
  const bands = resolutionBands.map(band => {
    const amount = storage.resolutions[band.id];
    return { ...band, ...amount, share: storage.sizeBytes ? amount.sizeBytes / storage.sizeBytes * 100 : 0 };
  }).filter(band => band.videoCount > 0);
  const slices = bands.filter(band => band.share > 0);
  let offset = 0;
  return (
    <figure className="st-usage-chart" aria-labelledby={headingId}>
      <div>
        <h3 id={headingId} className="st-usage-subtitle">Share of storage by resolution</h3>
        <p className="st-usage-note">Grouped by the shorter edge, so portrait and landscape videos match.</p>
      </div>
      <div className="st-usage-resolution-body">
        <div className="st-usage-donut" aria-hidden="true">
          <svg viewBox="0 0 120 120" focusable="false">
            <circle cx={60} cy={60} r={49} fill="none" stroke="var(--subtle)" strokeWidth={22} />
            {slices.map(({ id, color, share }) => {
              const gap = slices.length > 1 ? Math.min(0.65, share / 2) : 0;
              const start = offset + gap / 2;
              offset += share;
              return <circle key={id} cx={60} cy={60} r={49} fill="none" stroke={color} strokeWidth={22}
                pathLength={100} strokeDasharray={`${share - gap} 100`} strokeDashoffset={-start} transform="rotate(-90 60 60)" />;
            })}
          </svg>
          <div className="st-usage-donut-label">
            <strong>{videoSize(storage.sizeBytes)}</strong>
            <span className="st-usage-detail">{decimal.format(storage.videoCount)} {storage.videoCount === 1 ? "video" : "videos"}</span>
          </div>
        </div>
        <table className="st-usage-table st-usage-resolution-table" aria-labelledby={headingId}>
          <thead><tr>
            <th scope="col">Resolution</th>
            <th scope="col">Videos</th>
            <th scope="col">Size</th>
            <th scope="col">Share of bytes</th>
          </tr></thead>
          <tbody>
            {bands.map(({ id, label, color, sizeBytes, videoCount, share }) => (
              <tr key={id}>
                <th scope="row"><span className="st-usage-swatch" aria-hidden="true" style={{ backgroundColor: color }} />{label}</th>
                <td>{decimal.format(videoCount)}</td>
                <td>{videoSize(sizeBytes)}</td>
                <td>{Math.round(share)}%</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {storage.resolutions.unknown.videoCount > 0 && (
        <p className="st-usage-note">Videos with unknown resolution still count toward current storage.</p>
      )}
    </figure>
  );
}

export function UsageSettings() {
  const [usage, setUsage] = useState<AccountUsage | null>(null);
  const [error, setError] = useState(false);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    const query = new URLSearchParams(timeZone ? { timeZone } : {});
    api<AccountUsage>(`/api/v1/account/usage?${query}`, { signal: controller.signal })
      .then(result => {
        if (!controller.signal.aborted) setUsage(result);
      })
      .catch(() => {
        if (!controller.signal.aborted) setError(true);
      });
    return () => controller.abort();
  }, [attempt]);

  if (error) return (
    <div className="st-usage-load-error">
      <Feedback error>Usage and storage could not be loaded.</Feedback>
      <ActionButton onClick={() => { setError(false); setAttempt(value => value + 1); }}>
        Try again
      </ActionButton>
    </div>
  );
  if (!usage) return <p role="status" className="st-description">Loading usage and storage…</p>;

  const { period, ai, videoStorage } = usage;
  const date = new Intl.DateTimeFormat("en-US", {
    month: "short", day: "numeric", timeZone: period.timeZone,
  });
  const range = date.formatRange(new Date(period.start), new Date(period.asOf));
  const { videoCount, sizeBytes } = videoStorage;
  return (
    <>
      <AiSpending ai={ai} range={range} />
      <hr className="st-usage-divider" />
      <SettingsSection
        className="st-usage"
        title="Video storage"
        after={videoCount > 0 && <p className="st-usage-note">Includes originals saved while analysis is pending or failed. Each video file counts once.</p>}
      >
        <CardRow
          title="Saved originals"
          description={videoCount === 0 ? "No saved videos yet" : `${videoCountLabel(videoCount)} · as of ${date.format(new Date(period.asOf))}`}
          className="st-usage-row st-usage-storage"
        >
          <strong className="st-usage-figure">{videoSize(sizeBytes)}</strong>
        </CardRow>
        {videoCount > 0 && (
          <>
            <StorageTimeline storage={videoStorage} date={date} />
            <StorageResolution storage={videoStorage} />
          </>
        )}
      </SettingsSection>
    </>
  );
}
