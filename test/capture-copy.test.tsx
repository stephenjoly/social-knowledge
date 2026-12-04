import { describe, expect, it } from "vitest";
import {
  formatCapture,
  unavailable,
  type CaptureNote,
} from "../web/pages/capture-copy";

const capture: CaptureNote = {
  id: "herbs",
  jobId: "internal-job",
  notePath: "private/note.md",
  title: "Fresh herbs",
  creator: "grower",
  platform: "instagram",
  sourceUrl: "https://www.instagram.com/reel/herbs/",
  sourceType: "video",
  createdAt: "2026-01-01",
  topics: ["Food"],
  description: "A caption\n# From creator",
  transcript: "Uno\nDos",
  translatedTranscript: "One\nTwo",
  sourceLanguage: "es",
  translationLanguage: "en",
  synopsis: "Keep stems fresh.",
  whyUseful: "Reduce waste.",
  assets: [],
  comments: [],
  analysis: {
    takeaways: ["Use water"],
    recommendations: ["Trim stems"],
    claimsNeedingVerification: ["Lasts a week"],
    entities: [],
    evidence: [
      {
        source: "transcript",
        claim: "Shows stems",
        timestampSeconds: 0,
        quote: "Here",
      },
    ],
  },
};
const filing = {
  state: "filed",
  nodeId: "internal-node",
  path: ["Food", "Storage"],
} as const;
const render = (format: Parameters<typeof formatCapture>[2], c = capture) =>
  formatCapture(c, { ...filing, path: [...filing.path] }, format);
describe("single capture clipboard formats", () => {
  it("includes the complete annotated note and legacy takeaways", () => {
    const text = render("summary");
    for (const part of [
      "Fresh herbs",
      "@grower",
      capture.sourceUrl,
      "Bottom line\nKeep stems fresh. Reduce waste.",
      "Key takeaways\n- Use water",
      "Actions & recommendations\n- Trim stems",
      "Claims to verify\n- Lasts a week",
      "[0:00] Shows stems (transcript) — “Here”",
    ])
      expect(text).toContain(part);
    const legacy = render("summary", {
      ...capture,
      analysis: { ...capture.analysis, takeaways: [] },
    });
    expect(legacy).toContain("Key takeaways\n- Trim stems");
    expect(legacy).not.toContain("Actions & recommendations");
  });
  it("preserves translation order, language labels and line breaks", () => {
    expect(render("transcript")).toContain(
      "Translation · Spanish → English\nOne\nTwo\n\nOriginal\nUno\nDos",
    );
  });
  it("distinguishes source material from archive analysis in Markdown", () => {
    const text = render("brief");
    expect(text).toContain("## Archive analysis\nBottom line");
    expect(text).toContain("## Source material");
    expect(text).toContain("> A caption\n> # From creator");
    expect(text).toContain("> Original\n> Uno\n> Dos");
  });
  it("projects nested fields and excludes internal values", () => {
    const asset = {
      id: "internal-id",
      kind: "video" as const,
      mimeType: "video/mp4",
      sizeBytes: 42,
      path: "private/media",
      url: "internal-url",
    };
    const text = render("json", {
      ...capture,
      creatorUrl: "https://internal.invalid/creator",
      assets: [asset],
    });
    expect(JSON.parse(text)).toMatchObject({
      sourceUrl: capture.sourceUrl,
      filing: { state: "filed", path: ["Food", "Storage"] },
      assets: [{ kind: "video", sizeBytes: 42, mimeType: "video/mp4" }],
    });
    expect(text).not.toMatch(/private|internal/);
  });
  it("keeps partial captures usable", () => {
    const empty = {
      ...capture,
      synopsis: " ",
      whyUseful: null,
      transcript: "",
      translatedTranscript: null,
      analysis: {
        takeaways: [],
        recommendations: [],
        entities: [],
        claimsNeedingVerification: [],
        evidence: [],
      },
    };
    expect(unavailable(empty, "summary")).toBe("No summary saved");
    expect(unavailable(empty, "transcript")).toBe("No transcript saved");
    expect(
      unavailable({ ...empty, translatedTranscript: "One" }, "transcript"),
    ).toBeUndefined();
    for (const format of ["brief", "json"] as const)
      expect(render(format, empty)).toContain(capture.sourceUrl);
  });
});
