import { describe, expect, it, vi } from "vitest";
import type OpenAI from "openai";
import { VideoResourceSearch, modelPageUrl, returnedSources } from "../src/video-resource-search.js";
import type { VideoUnderstanding } from "../src/video-observer.js";
const url = "https://www.printables.com/model/123-example";
function observation(printable = true): VideoUnderstanding {
  const frame = { frameId: "frame-0", timestampSeconds: 0 };
  return { version: 1, playbookVersion: "video-understanding/1", coverage: { mode: "complete_retained", retainedFrameCount: 1, observedFrameCount: 1, sampledTimestamps: [0], durationSeconds: 1, warnings: [] },
    items: [{ id: "item-1", name: "Load holder", function: "Holds a load", actions: ["Holds"], visibleText: [], supportingFrames: [frame], representativeFrame: frame, uncertainties: [], resourceIntent: printable ? "printable_model" : "none", resourceEvidence: printable ? "Visible printer build plate" : "" }],
    transcriptRelevance: { kind: "unrelated", explanation: "Song", basis: "cross_modal_inference" }, audio: { kind: "music_only", description: "Singing", basis: "audio_model", sampledRanges: [] }, representativeTimestampSeconds: 0, limitations: [] };
}
describe("VideoResourceSearch", () => {
  it("requires actual search sources and labels recommendations similar", async () => {
    const create = vi.fn().mockResolvedValue({ output_text: JSON.stringify({ resources: [{ title: "Holder", url }, { title: "Invented", url: "https://www.printables.com/model/999-fake" }] }), output: [{ type: "web_search_call", action: { sources: [{ url, title: "Holder" }] } }] });
    const result = await new VideoResourceSearch(() => ({ responses: { create } }) as unknown as OpenAI, "vision").search(observation());
    expect(result.resources).toHaveLength(1);
    expect(result.resources[0]).toMatchObject({ url, match: "similar", sources: [{ url, title: "Holder" }] });
    expect(create.mock.calls[0]?.[0]).toMatchObject({ max_tool_calls: 2, tools: [{ type: "web_search", filters: { allowed_domains: ["printables.com"] } }], include: ["web_search_call.action.sources"] });
  });
  it("does not search ordinary physical objects and recovers from optional search failure", async () => {
    const create = vi.fn().mockRejectedValue(new Error("timeout"));
    const search = new VideoResourceSearch(() => ({ responses: { create } }) as unknown as OpenAI, "vision");
    expect((await search.search(observation(false))).status).toBe("not_applicable");
    expect(create).not.toHaveBeenCalled();
    expect((await search.search(observation())).status).toBe("unavailable");
  });
  it("rejects unsafe and non-model URLs and accepts citation sources", () => {
    for (const candidate of ["javascript:alert(1)", "https://evil.com/model/123", "https://www.printables.com/search?q=holder", "https://user:pass@www.printables.com/model/123"]) expect(modelPageUrl(candidate)).toBeNull();
    expect(returnedSources([{ type: "message", content: [{ annotations: [{ type: "url_citation", url, title: "Holder" }] }] }])).toEqual([{ url, title: "Holder" }]);
  });
});
