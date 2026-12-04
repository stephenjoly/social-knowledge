import { expect, test, type Page, type Locator } from "@playwright/test";
import { videoReviewAccount } from "../scripts/video-review-fixture.js";
import type { FrameGalleryResponse } from "../src/frame-gallery.js";

const enabled = process.env.VIDEO_UNDERSTANDING_REVIEW === "true";
async function openCapture(page: Page, title: string) {
  await page.goto("/app");
  await page.getByText(title, { exact: true }).first().click();
  await expect(
    page.getByRole("heading", { name: title, exact: true }),
  ).toBeVisible();
}
// Chromium accepts secure session cookies on loopback HTTP; Playwright's API
// client does not. Forward only this authenticated test session for API setup.
async function captureApi(page: Page, url: string) {
  const session = (await page.context().cookies()).find(
    (cookie) => cookie.name === "social_knowledge_session",
  );
  expect(session).toBeTruthy();
  return page.request.get(url, {
    headers: { cookie: `${session!.name}=${session!.value}` },
  });
}
async function loadedImage(image: Locator) {
  await expect(image).toHaveCount(1);
  await expect
    .poll(
      () =>
        image.evaluate((node) => {
          const image = node as HTMLImageElement;
          return image.complete && image.naturalWidth > 0;
        }),
      { timeout: 12_000 },
    )
    .toBe(true);
}
async function previewFits(page: Page) {
  const image = page.getByTestId("frame-viewer").locator("img");
  await loadedImage(image);
  const fits = await image.evaluate((node) => {
    const image = node as HTMLImageElement;
    const box = image.parentElement!.getBoundingClientRect();
    const rect = image.getBoundingClientRect();
    return (
      getComputedStyle(image).objectFit === "contain" &&
      rect.top >= box.top - 1 &&
      rect.left >= box.left - 1 &&
      rect.bottom <= box.bottom + 1 &&
      rect.right <= box.right + 1
    );
  });
  expect(fits).toBe(true);
}
async function findCapture(page: Page, title: string) {
  const response = await captureApi(page, "/api/v1/captures?limit=50");
  expect(response.ok()).toBe(true);
  const { captures } = await response.json();
  const capture = captures.find(
    (item: { title: string }) => item.title === title,
  );
  expect(capture).toBeTruthy();
  return capture as { id: string; title: string };
}

test.beforeEach(async ({ page }) => {
  test.skip(
    !enabled,
    "Requires the dedicated video review account and fixtures",
  );
  const login = await page.request.post("/api/auth/login", {
    data: videoReviewAccount,
  });
  expect(login.ok()).toBe(true);
});

test("Frames: retained/all filters, skipped cards, keyboard and playback", async ({
  page,
}) => {
  const capture = await findCapture(page, "Frame selection — synthetic demo");
  const response = await captureApi(
    page,
    `/api/v1/captures/${capture.id}/frames?view=all`,
  );
  const body = (await response.json()) as FrameGalleryResponse;
  expect(body.gallery).not.toBeNull();
  const gallery = body.gallery!;
  const skipped = gallery.frames.find((frame) => !frame.retained)!;
  expect(skipped).toBeTruthy();
  expect(gallery.sampledFrameCount).toBeGreaterThan(gallery.retainedFrameCount);
  const requests: string[] = [];
  page.on("request", (request) => {
    if (/\/captures\/[^/]+\/frames\?/.test(request.url()))
      requests.push(request.url());
  });
  await openCapture(page, capture.title);
  expect(requests).toHaveLength(0);
  await page.getByRole("tab", { name: "Frames", exact: true }).click();
  await expect(page.locator("[data-frame-sample]")).toHaveCount(
    gallery.retainedFrameCount,
  );
  await page.getByRole("button", { name: /All sampled/ }).click();
  await expect(page.locator("[data-frame-sample]")).toHaveCount(
    gallery.sampledFrameCount,
  );
  const card = page.locator(`[data-frame-sample="${skipped.sampleId}"]`);
  await expect(card).toHaveAttribute("data-frame-retained", "false");
  await expect(card).toContainText(/similar/i);
  await card.focus();
  await page.keyboard.press("Enter");
  await expect(
    page.getByRole("button", { name: "Close frame", exact: true }),
  ).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(card).toBeFocused();
  await expect(
    page.getByRole("tab", { name: "Frames", exact: true }),
  ).toBeVisible();
  await card.click();
  await page
    .getByRole("button", { name: "Play from here", exact: true })
    .click();
  await expect(
    page.getByRole("button", { name: "Close frame", exact: true }),
  ).toHaveCount(0);
  await expect
    .poll(() =>
      page
        .locator("video")
        .evaluate((video) => (video as HTMLVideoElement).currentTime),
    )
    .toBeGreaterThanOrEqual(skipped.timestampSeconds);
  await page
    .locator("video")
    .evaluate((video) => (video as HTMLVideoElement).pause());
  await page.screenshot({
    path: "artifacts/frame-gallery/synthetic-all-desktop.png",
    fullPage: true,
  });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole("tab", { name: "Frames", exact: true }).click();
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth,
    ),
  ).toBe(true);
  await card.scrollIntoViewIfNeeded();
  await card.click();
  await expect(
    page.getByRole("button", { name: "Play from here", exact: true }),
  ).toBeVisible();
  await previewFits(page);
  await page.screenshot({
    path: "artifacts/frame-gallery/synthetic-enlarged-mobile.png",
    fullPage: true,
  });
});

test("Frames: legacy capture has honest missing history", async ({ page }) => {
  await openCapture(page, "Three useful bag accessories — synthetic demo");
  await page.getByRole("tab", { name: "Frames", exact: true }).click();
  await expect(page.locator("[data-frame-sample]")).toHaveCount(0);
  await expect(page.getByRole("tabpanel")).toContainText(
    /not (saved|recorded)|no saved|before.*frame|older capture/i,
  );
  await page.screenshot({
    path: "artifacts/frame-gallery/legacy-missing-history.png",
    fullPage: true,
  });
});

test("Frames: actual reel preserves all 34 samples and all summary representatives", async ({
  page,
}) => {
  const captureId = process.env.VIDEO_REEL_CAPTURE_ID;
  test.skip(!captureId, "Requires authorized real-reel reanalysis");
  const detail = await captureApi(page, `/api/v1/captures/${captureId}`);
  expect(detail.ok()).toBe(true);
  const { capture } = await detail.json();
  const response = await captureApi(
    page,
    `/api/v1/captures/${captureId}/frames?view=all`,
  );
  const body = (await response.json()) as FrameGalleryResponse;
  expect(body.gallery).toMatchObject({
    sampledFrameCount: 34,
    retainedFrameCount: 34,
    observedFrameCount: 34,
    framesPerSecond: 2,
    coverage: "complete_retained",
  });
  const gallery = body.gallery!;
  expect(
    gallery.frames.every((frame) => frame.retained && frame.thumbnailAvailable),
  ).toBe(true);
  const representatives = new Set(
    capture.analysis.videoUnderstanding.items.map(
      (item: { representativeFrame: { timestampSeconds: number } }) =>
        item.representativeFrame.timestampSeconds,
    ),
  );
  expect(
    new Set(
      gallery.frames
        .filter((frame) => frame.summaryFrame)
        .map((frame) => frame.timestampSeconds),
    ),
  ).toEqual(representatives);
  await openCapture(page, capture.title);
  await page.getByRole("tab", { name: "Frames", exact: true }).click();
  await expect(page.locator("[data-frame-sample]")).toHaveCount(34);
  await page.getByRole("button", { name: /All sampled/ }).click();
  await expect(page.locator("[data-frame-sample]")).toHaveCount(34);
  await expect(page.locator('[data-frame-retained="false"]')).toHaveCount(0);
  await loadedImage(page.locator("[data-frame-sample]").first().locator("img"));
  await page.screenshot({
    path: "artifacts/frame-gallery/actual-reel-desktop.png",
    fullPage: true,
  });
  const second = capture.analysis.videoUnderstanding.items.find(
    (item: { visibleText: string[] }) => item.visibleText.includes("2/3"),
  );
  expect(second).toBeTruthy();
  const frame = gallery.frames.find(
    (frame) =>
      frame.timestampSeconds === second.representativeFrame.timestampSeconds,
  )!;
  await page.locator(`[data-frame-sample="${frame.sampleId}"]`).click();
  await previewFits(page);
  await page.screenshot({
    path: "artifacts/frame-gallery/actual-second-item.png",
    fullPage: true,
  });
  await page.setViewportSize({ width: 390, height: 844 });
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth,
    ),
  ).toBe(true);
  await previewFits(page);
  await page.screenshot({
    path: "artifacts/frame-gallery/actual-reel-mobile.png",
    fullPage: true,
  });
});

test("Frames: long gallery loads bounded pages and discloses limited observation", async ({
  page,
}) => {
  await openCapture(page, "Frame selection — synthetic long demo");
  await page.getByRole("tab", { name: "Frames", exact: true }).click();
  await expect(page.locator("[data-frame-sample]")).toHaveCount(60);
  await expect(page.getByRole("tabpanel")).toContainText(/3.*62|62.*3/);
  await page.getByRole("button", { name: /Load more frames/i }).click();
  await expect(page.locator("[data-frame-sample]")).toHaveCount(62);
  await expect(
    page.getByRole("button", { name: /Load more frames/i }),
  ).toHaveCount(0);
  await page
    .locator('[data-frame-sample="sample-000061"]')
    .scrollIntoViewIfNeeded();
  for (let index = 54; index < 62; index++) {
    await loadedImage(
      page
        .locator(
          '[data-frame-sample="sample-' + String(index).padStart(6, "0") + '"]',
        )
        .locator("img"),
    );
  }
  await page.screenshot({
    path: "artifacts/frame-gallery/long-gallery-pagination.png",
    fullPage: true,
  });
});

test("Frames: a failed metadata request can be retried", async ({ page }) => {
  const capture = await findCapture(page, "Frame selection — synthetic demo");
  let fail = true;
  await page.route(
    `**/api/v1/captures/${capture.id}/frames?*`,
    async (route) => {
      if (fail) {
        fail = false;
        await route.fulfill({
          status: 503,
          json: { error: "synthetic unavailable" },
        });
      } else await route.continue();
    },
  );
  await openCapture(page, capture.title);
  await page.getByRole("tab", { name: "Frames", exact: true }).click();
  await expect(page.getByRole("alert")).toContainText(
    "Frames couldn't be loaded",
  );
  await page.getByRole("button", { name: "Retry", exact: true }).click();
  await expect(page.locator("[data-frame-sample]")).toHaveCount(4);
});

test("Frames: changing gallery versions restarts pagination from the beginning", async ({
  page,
}) => {
  const capture = await findCapture(
    page,
    "Frame selection — synthetic long demo",
  );
  let changed = false;
  let restarted = false;
  await page.route(
    `**/api/v1/captures/${capture.id}/frames?*`,
    async (route) => {
      const offset = Number(
        new URL(route.request().url()).searchParams.get("offset"),
      );
      const response = await route.fetch();
      const body = (await response.json()) as FrameGalleryResponse;
      if (offset > 0) changed = true;
      else if (changed) restarted = true;
      if (changed && body.gallery)
        body.gallery.id = "00000000-0000-4000-8000-000000000001";
      await route.fulfill({ response, json: body });
    },
  );
  await openCapture(page, capture.title);
  await page.getByRole("tab", { name: "Frames", exact: true }).click();
  await expect(page.locator("[data-frame-sample]")).toHaveCount(60);
  await page
    .getByRole("button", { name: "Load more frames", exact: true })
    .click();
  await expect.poll(() => restarted).toBe(true);
  await expect(page.locator("[data-frame-sample]")).toHaveCount(60);
  await expect(page.locator("[data-frame-sample]").first()).toHaveAttribute(
    "data-frame-sample",
    "sample-000000",
  );
  await page
    .getByRole("button", { name: "Load more frames", exact: true })
    .click();
  await expect(page.locator("[data-frame-sample]")).toHaveCount(62);
});

test("Frames: portrait preview fits and recovers from a transient rate limit", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  let attempts = 0;
  await page.route(
    "**/frame-galleries/*/frames/sample-000000",
    async (route) => {
      attempts++;
      if (attempts === 1)
        await route.fulfill({
          status: 429,
          headers: { "Retry-After": "1" },
          body: "Too Many Requests",
        });
      else
        await route.fulfill({
          status: 200,
          contentType: "image/svg+xml",
          body: '<svg xmlns="http://www.w3.org/2000/svg" width="216" height="384"><rect width="216" height="384" fill="blue"/><rect x="0" y="340" width="216" height="44" fill="red"/></svg>',
        });
    },
  );
  await openCapture(page, "Frame selection — synthetic demo");
  await page.getByRole("tab", { name: "Frames", exact: true }).click();
  const card = page.locator('[data-frame-sample="sample-000000"]');
  await loadedImage(card.locator("img"));
  expect(attempts).toBeGreaterThan(1);
  await card.click();
  await previewFits(page);
  await page.setViewportSize({ width: 390, height: 844 });
  await previewFits(page);
});
