import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { RecommendationText } from "../web/shared/recommendation-text.js";

describe("recommendation links", () => {
  it("links HTTPS sources while retaining the similarity caveat", () => {
    const html = renderToStaticMarkup(<RecommendationText text="Similar design: https://www.printables.com/model/123-example. Check dimensions before printing." />);
    expect(html).toContain('href="https://www.printables.com/model/123-example"');
    expect(html).toContain("Similar design:");
    expect(html).toContain("Check dimensions before printing.");
    expect(html).toContain('rel="noopener noreferrer"');
  });
  it("keeps unsafe schemes as escaped text", () => {
    const html = renderToStaticMarkup(<RecommendationText text={'javascript:alert(1) <script>bad</script> https://user:pass@example.com'} />);
    expect(html).not.toContain("href=");
    expect(html).not.toContain("<script>");
  });
});
