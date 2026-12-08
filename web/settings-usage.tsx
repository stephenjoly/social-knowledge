import { useEffect, useState } from "react";
import { Info } from "lucide-react";
import { ActionButton, CardRow } from "./components/ui/primitives";
import { Feedback, SettingsSection } from "./settings-ui";
import { api } from "./shared/api";
import type { AccountUsage } from "./shared/types";

const labels = { transcription: "Transcription", analysis: "Analysis", ask: "Ask AI" };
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
  const range = new Intl.DateTimeFormat("en-US", {
    month: "short", day: "numeric", timeZone: period.timeZone,
  }).formatRange(new Date(period.start), new Date(period.asOf));
  const { videoCount, sizeBytes } = videoStorage;
  return (
    <>
      <SettingsSection
        className="st-usage"
        title="AI usage"
        description={`This month · ${range}`}
        after={<p className="st-usage-note">Estimates cover AI activity recorded in Social Knowledge using your connected providers.</p>}
      >
        <CardRow title="Month-to-date total" className="st-usage-row st-usage-total">
          {ai.estimatedUsd !== null ? (
            <span className="st-usage-estimate">
              <strong className="st-usage-figure">{usd(ai.estimatedUsd)}</strong>
              <span>estimated</span>
            </span>
          ) : ai.hasActivity ? (
            <span className="st-usage-unavailable"><Info size={14} aria-hidden="true" /> Estimate unavailable</span>
          ) : (
            <span className="st-usage-figure" aria-hidden="true">—</span>
          )}
        </CardRow>
        {ai.hasActivity ? ai.tasks.map(task => (
          <CardRow key={task.task} title={labels[task.task]} description={quantityText(task)} className="st-usage-row">
            <span className="st-usage-cost">
              {task.estimatedUsd === null ? <><span aria-hidden="true">—</span><span className="sr-only">No estimate</span></> : usd(task.estimatedUsd)}
            </span>
          </CardRow>
        )) : (
          <CardRow title="No AI activity recorded this month" description="Usage appears here after an AI task runs." />
        )}
      </SettingsSection>
      <hr className="st-usage-divider" />
      <SettingsSection
        className="st-usage"
        title="Video storage"
        after={videoCount > 0 && <p className="st-usage-note">Includes originals saved while analysis is pending or failed. Each video file counts once.</p>}
      >
        <CardRow
          title="Saved originals"
          description={videoCount === 0 ? "No saved videos yet" : `${decimal.format(videoCount)} saved ${videoCount === 1 ? "video" : "videos"}`}
          className="st-usage-row st-usage-storage"
        >
          <strong className="st-usage-figure">{videoSize(sizeBytes)}</strong>
        </CardRow>
      </SettingsSection>
    </>
  );
}
