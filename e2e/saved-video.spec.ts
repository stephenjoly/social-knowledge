import { expect, test } from "@playwright/test";
import { fixtureAccount, savedVideoFixtureTitle } from "../scripts/ui-fixture.js";

test.skip(
  process.env.SAVED_VIDEO_REVIEW !== "true",
  "Run with SAVED_VIDEO_REVIEW=true and the disposable UI fixture server",
);

test("Activity plays a saved video after analysis fails and offers analysis retry", async ({ page }, info) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  const { username, password } = fixtureAccount;
  expect((await page.request.post("/api/auth/login", { data: { username, password } })).status()).toBe(200);
  await page.goto("/app?tab=activity");

  const attention = page.getByRole("region", { name: "Needs attention" });
  const openVideo = attention.getByRole("button", { name: new RegExp(`^${savedVideoFixtureTitle}`) });
  await expect(openVideo).toContainText("Video saved · Analysis needs attention");
  await openVideo.click();
  const details = page.getByRole("region", { name: "Capture details" });
  await expect(details.getByRole("list", { name: "Stages" }))
    .toContainText("Analysis needs attention");
  const video = details.locator("video[aria-label='Saved video']");
  await expect(video).toBeVisible();
  await expect.poll(() => video.evaluate((player: HTMLVideoElement) => player.duration)).toBe(3);
  await video.evaluate((player: HTMLVideoElement) => { player.currentTime = 1.5; });
  await expect.poll(() => video.evaluate((player: HTMLVideoElement) => player.seeking)).toBe(false);
  expect(await video.evaluate((player: HTMLVideoElement) => player.currentTime)).toBeCloseTo(1.5, 1);
  const src = await video.getAttribute("src");
  expect(src).toMatch(/^\/api\/v1\/jobs\/[0-9a-f-]+\/video$/);
  await page.screenshot({ path: info.outputPath("activity-saved-video-desktop.png") });

  await details.getByRole("button", { name: "Show timing and logs" }).click();
  const logEntries = details.getByRole("list", { name: "Processing log entries" });
  await expect(logEntries).toBeVisible();
  await expect(logEntries).toContainText("Processing media · Video saved");
  const copyLogs = details.getByRole("button", { name: "Copy safe logs" });
  await expect(copyLogs).toBeVisible();
  await copyLogs.scrollIntoViewIfNeeded();
  await expect(copyLogs).toBeInViewport();
  await details.getByRole("button", { name: "Hide timing and logs" }).click();

  await page.setViewportSize({ width: 390, height: 844 });
  await openVideo.click();
  await expect(details.getByRole("heading", { name: savedVideoFixtureTitle })).toBeVisible();
  const retry = details.getByRole("button", { name: `Retry analysis for ${savedVideoFixtureTitle}` });
  await expect(retry).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390);
  await page.screenshot({ path: info.outputPath("activity-saved-video-mobile.png") });

  const response = page.waitForResponse((request) =>
    request.url().endsWith(src!.replace(/\/video$/, "/retry")) && request.request().method() === "POST");
  await retry.click();
  const receipt = await response;
  expect(receipt.status()).toBe(200);
  expect(await receipt.json()).toMatchObject({ job: { status: "queued", videoSaved: true } });
});
