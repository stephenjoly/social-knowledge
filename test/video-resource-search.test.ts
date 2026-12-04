import { describe, expect, it } from "vitest";
import { modelPageUrl, videoResourceSearchResultSchema } from "../src/video-resource-search.js";

describe("legacy resource provenance", () => {
  it("keeps prior source-backed suggestions readable without searching", () => {
    const url = "https://www.printables.com/model/123-example";
    const resource = { itemId: "item-1", title: "Holder", url, match: "similar", query: "Holder", retrievedAt: "2026-12-03", sources: [{ url, title: "Holder" }] };
    expect(videoResourceSearchResultSchema.parse({ status: "found", message: "Historical suggestion", resources: [resource] }).resources).toHaveLength(1);
    expect(videoResourceSearchResultSchema.safeParse({ status: "found", message: "Unverified", resources: [{ ...resource, sources: [] }] }).success).toBe(false);
  });
  it("continues to reject unsafe and non-model URLs in old records", () => {
    for (const url of ["javascript:alert(1)", "https://evil.com/model/123", "https://www.printables.com/search?q=holder", "https://user:pass@www.printables.com/model/123"]) expect(modelPageUrl(url)).toBeNull();
  });
});
