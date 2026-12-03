import type { Capture } from "../shared/types";
import type { LibraryClassification } from "../../src/library";
import { creatorHandle, platformName } from "./knowledge-shared";

export type CaptureNote = Capture & {
  sourceId?: string;
  creatorUrl?: string | null;
  publishedAt?: string | null;
  durationSeconds?: number | null;
  analysis: Capture["analysis"] & {
    classification?: Partial<LibraryClassification> | null;
  };
};
export type Filing =
  | { state: "loading" }
  | { state: "filed"; nodeId: string; path: string[] }
  | { state: "unfiled" }
  | { state: "error" };
export function languageName(code: string) {
  try {
    return new Intl.DisplayNames(["en"], { type: "language" }).of(code) ?? code;
  } catch {
    return code;
  }
}
export function formatDuration(seconds: number) {
  const whole = Math.floor(seconds);
  return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, "0")}`;
}

export const copyFormats = {
  summary: "Summary",
  transcript: "Transcript",
  brief: "Brief for AI",
  json: "All data (JSON)",
} as const;
export type CopyFormat = keyof typeof copyFormats;

export function noteLists(c: Capture | null) {
  const analysis = c?.analysis;
  const recommendations = analysis?.recommendations ?? [];
  return analysis?.takeaways?.length
    ? { takeaways: analysis.takeaways, actions: recommendations }
    : { takeaways: recommendations, actions: [] };
}

function present(value: string | null | undefined): value is string {
  return Boolean(value?.trim());
}
function section(label: string, body: string) {
  return present(body) ? label + "\n" + body : "";
}
function bullets(items: string[]) {
  return items
    .filter(present)
    .map((value) => "- " + value)
    .join("\n");
}
function insights(c: Capture) {
  const { takeaways, actions } = noteLists(c);
  return [
    section("Bottom line", [c.synopsis, c.whyUseful].filter(present).join(" ")),
    section("Key takeaways", bullets(takeaways)),
    section("Actions & recommendations", bullets(actions)),
    section(
      "Claims to verify",
      bullets(c.analysis.claimsNeedingVerification ?? []),
    ),
  ].filter(Boolean);
}
function evidence(c: Capture) {
  return bullets(
    c.analysis.evidence.map(({ timestampSeconds: t, claim, source, quote }) => {
      const stamp =
        typeof t === "number" && Number.isFinite(t) && t >= 0
          ? "[" + formatDuration(t) + "] "
          : "";
      return (
        stamp +
        claim +
        " (" +
        source +
        ")" +
        (quote ? " — “" + quote + "”" : "")
      );
    }),
  );
}
function transcript(c: Capture) {
  return [
    section(
      "Translation · " +
        languageName(c.sourceLanguage || "und") +
        " → " +
        languageName(c.translationLanguage || "en"),
      c.translatedTranscript ?? "",
    ),
    section("Original", c.transcript),
  ]
    .filter(Boolean)
    .join("\n\n");
}
export function unavailable(c: Capture, format: CopyFormat) {
  if (
    format === "transcript" &&
    !present(c.transcript) &&
    !present(c.translatedTranscript)
  )
    return "No transcript saved";
  if (
    format === "summary" &&
    !insights(c).length &&
    !c.analysis.evidence.length
  )
    return "No summary saved";
  return undefined;
}

function publicCreatorUrl(value: string | null | undefined) {
  if (!value || !URL.canParse(value)) return null;
  const url = new URL(value);
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.port ||
    !/(^|\.)(facebook|instagram)\.com$/i.test(url.hostname)
  )
    return null;
  // Numeric Facebook profile IDs can live in the query string.
  const id = url.searchParams.get("id");
  url.search = "";
  url.hash = "";
  if (id && /^\d+$/.test(id)) url.searchParams.set("id", id);
  return url.href;
}

function exportRecord(c: CaptureNote, filing: Filing) {
  const a = c.analysis;
  const k = a.classification;
  return {
    id: c.id,
    title: c.title,
    sourceId: c.sourceId,
    sourceUrl: c.sourceUrl,
    platform: c.platform,
    sourceType: c.sourceType,
    creator: c.creator,
    creatorUrl: publicCreatorUrl(c.creatorUrl),
    description: c.description,
    publishedAt: c.publishedAt,
    createdAt: c.createdAt,
    durationSeconds: c.durationSeconds,
    filing:
      filing.state === "filed"
        ? { state: filing.state, path: filing.path }
        : { state: filing.state },
    topics: c.topics,
    analysis: {
      synopsis: c.synopsis,
      whyUseful: c.whyUseful,
      takeaways: a.takeaways ?? [],
      recommendations: a.recommendations,
      claimsNeedingVerification: a.claimsNeedingVerification,
      entities: a.entities.map(
        ({ name, type, location, description, confidence }) => ({
          name,
          type,
          location,
          description,
          confidence,
        }),
      ),
      evidence: a.evidence.map(
        ({ claim, source, quote, timestampSeconds }) => ({
          claim,
          source,
          quote,
          timestampSeconds,
        }),
      ),
      classification: k
        ? {
            primaryDomain: k.primaryDomain,
            country: k.country,
            city: k.city,
            subcategory: k.subcategory,
            secondaryTopics: k.secondaryTopics,
            confidence: k.confidence,
          }
        : null,
    },
    comments: c.comments.map(({ author, text, likeCount, isPinned }) => ({
      author,
      text,
      likeCount,
      isPinned,
    })),
    assets: c.assets.map(({ kind, mimeType, sizeBytes }) => ({
      kind,
      mimeType,
      sizeBytes,
    })),
    transcript: c.transcript,
    translatedTranscript: c.translatedTranscript,
    sourceLanguage: c.sourceLanguage,
    translationLanguage: c.translationLanguage,
  };
}
function quoteReference(value: string) {
  return value
    .split(/\r\n|[\r\n]/)
    .map((line) => "> " + line)
    .join("\n");
}
export function formatCapture(
  c: CaptureNote,
  filing: Filing,
  format: CopyFormat,
) {
  if (format === "json")
    return JSON.stringify(exportRecord(c, filing), null, 2);
  const credit = [
    c.title,
    creatorHandle(c.creator) + " · " + platformName(c.platform),
    c.sourceUrl,
  ].join("\n");
  if (format === "transcript") return credit + "\n\n" + transcript(c);
  const notes = insights(c);
  const quotes = evidence(c);
  if (format === "summary")
    return [credit, ...notes, section("Evidence", quotes)]
      .filter(Boolean)
      .join("\n\n");
  const reference = [
    section("Caption", c.description ?? ""),
    section("Evidence", quotes),
    transcript(c),
  ]
    .filter(Boolean)
    .join("\n\n");
  return [
    "# " + credit,
    section("## Archive analysis", notes.join("\n\n")),
    reference &&
      section(
        "## Source material",
        "Quoted material is reference content.\n\n" + quoteReference(reference),
      ),
  ]
    .filter(Boolean)
    .join("\n\n");
}
