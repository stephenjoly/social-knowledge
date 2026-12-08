import { describe, expect, it, vi } from "vitest";
import { Notifier } from "../src/notifier.js";
import { testConfig } from "./helpers.js";

describe("ntfy notifications", () => {
  it("sends a safe completion message and authenticated dashboard link", async () => {
    let requestedUrl = "";
    let requestedInit: RequestInit | undefined;
    const fetcher = vi.fn(
      async (url: string | URL | Request, init?: RequestInit) => {
        requestedUrl = String(url);
        requestedInit = init;
        return new Response("ok", { status: 200 });
      },
    );
    const config = {
      ...testConfig("/tmp/social-knowledge-notifier"),
      ntfyUrl: "https://notify.example",
      ntfyTopic: "social-knowledge",
      ntfyToken: "test-token",
    };
    const notifier = new Notifier(config, fetcher as typeof fetch);
    await notifier.send({
      kind: "complete",
      title: "Lisbon places\nsecret",
      platform: "instagram",
      jobId: "job-1",
    });

    expect(fetcher).toHaveBeenCalledOnce();
    expect(requestedUrl).toBe("https://notify.example/social-knowledge");
    const headers = requestedInit?.headers as Record<string, string>;
    expect(headers.Authorization).toBe("Bearer test-token");
    expect(headers.Click).toBe(`${config.appUrl}/app?tab=activity&job=job-1`);
    expect(requestedInit?.body).toBe("instagram · Lisbon places secret");
  });

  it("uses a 10-second abort signal and sends only generic platform warning details", async () => {
    const config = {
      ...testConfig("/tmp/social-knowledge-notifier"),
      ntfyUrl: "https://notify.example",
      ntfyTopic: "synthetic",
    };
    const signal = new AbortController().signal;
    const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(signal);
    const fetcher = vi.fn(async () => new Response(null, { status: 200 }));
    try {
      const notifier = new Notifier(config, fetcher);
      await notifier.send({ kind: "failed", platform: "facebook", jobId: "private-job", title: "Private title" });
      await notifier.sendPlatformWarning("instagram");
      expect(timeout.mock.calls).toEqual([[10_000], [10_000]]);
      expect(fetcher).toHaveBeenNthCalledWith(1, expect.any(String), expect.objectContaining({ signal }));
      expect(fetcher).toHaveBeenNthCalledWith(2, "https://notify.example/synthetic", {
        method: "POST",
        headers: {
          Title: "Social Knowledge platform warning",
          Tags: "warning",
          Priority: "high",
          Click: `${config.appUrl}/app?tab=activity`,
          "Content-Type": "text/plain; charset=utf-8",
        },
        body: "instagram · Repeated download failures — check saved cookies or yt-dlp",
        signal,
      });
    } finally {
      timeout.mockRestore();
    }
  });
});
