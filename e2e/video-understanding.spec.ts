import { expect, test } from "@playwright/test";
import { videoReviewAccount } from "../scripts/video-review-fixture.js";

test("Capture note: visual takeaways and evidence times", async ({ page }) => {
  test.skip(process.env.VIDEO_UNDERSTANDING_REVIEW !== "true", "Requires the dedicated disposable video-review fixture");
  const login = await page.request.post("/api/auth/login", { data: videoReviewAccount });
  expect(login.ok()).toBe(true);
  await page.goto("/app");
  await page.getByText("Three useful bag accessories — synthetic demo", { exact: true }).first().click();
  await expect(page.getByRole("heading", { name: "Three useful bag accessories — synthetic demo" })).toBeVisible();
  await expect(page.getByText("A quick-release bottle clip attaches a bottle to a backpack.", { exact: true })).toBeVisible();
  await expect(page.getByText("A screw clamp holds a bag hook against the edge of a desk.", { exact: true })).toBeVisible();
  await expect(page.getByText("A carrying handle gathers several shopping-bag handles into one grip.", { exact: true })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Evidence", exact: true })).toBeVisible();
  await page.screenshot({ path: "artifacts/video-understanding/capture-note-desktop.png", fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await page.screenshot({ path: "artifacts/video-understanding/capture-note-mobile.png", fullPage: true });
});
