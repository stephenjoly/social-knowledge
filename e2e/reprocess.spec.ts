import { test, expect, type Page } from "@playwright/test";
import { videoReviewAccount } from "../scripts/video-review-fixture.js";

test.describe.configure({ mode: "serial" });
test.beforeEach(async ({ page }) => {
  test.skip(
    process.env.REPROCESS_REVIEW !== "true",
    "Requires isolated local reprocess review server",
  );
  expect(
    (
      await page.request.post("/api/auth/login", { data: videoReviewAccount })
    ).ok(),
  ).toBe(true);
});
async function open(page: Page, title: string) {
  await page.goto("/app");
  await page.getByText(title, { exact: true }).first().click();
  await expect(
    page.getByRole("heading", { name: title, exact: true }),
  ).toBeVisible();
}
test("completed video: confirm, background progress, same capture and refreshed Frames", async ({
  page,
}) => {
  await open(page, "Frame selection — synthetic demo");
  await page
    .getByRole("button", { name: "Reprocess video", exact: true })
    .first()
    .click();
  const confirm = page.getByRole("alertdialog");
  await expect(confirm).toBeVisible();
  await confirm.getByRole("button", { name: "Cancel", exact: true }).click();
  await page
    .getByRole("button", { name: "Reprocess video", exact: true })
    .first()
    .click();
  await confirm
    .getByRole("button", { name: "Reprocess video", exact: true })
    .click();
  await expect(
    page.getByText("Reprocessing video", { exact: false }).first(),
  ).toBeVisible();
  await expect(
    page.getByRole("heading", {
      name: "Reprocessed saved video — synthetic demo",
      exact: true,
    }),
  ).toBeVisible({ timeout: 30000 });
  await page.getByRole("button", { name: "View frames", exact: true }).click();
  await expect(page.getByTestId("frames-summary")).toContainText("12");
  await page.reload();
  await page
    .getByText("Reprocessed saved video — synthetic demo", { exact: true })
    .first()
    .click();
  await expect(
    page.getByText("reprocessed", { exact: false }).first(),
  ).toBeVisible();
});
test("failure leaves old note and Try again completes a new run", async ({
  page,
}) => {
  await open(page, "Frame selection — synthetic long demo");
  await page
    .getByRole("button", { name: "Reprocess video", exact: true })
    .first()
    .click();
  await page
    .getByRole("alertdialog")
    .getByRole("button", { name: "Reprocess video", exact: true })
    .click();
  await expect(
    page.getByRole("button", { name: "Try again", exact: true }),
  ).toBeVisible({ timeout: 30000 });
  await expect(
    page.getByRole("heading", {
      name: "Frame selection — synthetic long demo",
      exact: true,
    }),
  ).toBeVisible();
  await page.getByRole("button", { name: "Try again", exact: true }).click();
  await expect(
    page.getByRole("heading", {
      name: "Reprocessed long fixture",
      exact: true,
    }),
  ).toBeVisible({ timeout: 30000 });
});
test("phone confirmation fits and missing media is explained", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await open(page, "Three useful bag accessories — synthetic demo");
  await page
    .getByRole("button", { name: "Reprocess video", exact: true })
    .first()
    .click();
  await expect(
    page
      .getByText(
        /saved video.*(missing|unavailable)|saved video.*not available/i,
      )
      .first(),
  ).toBeVisible();
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth,
    ),
  ).toBe(true);
});

test("background run survives closing and refreshing; Activity shows it separately", async ({
  page,
}) => {
  await open(page, "Reprocessed saved video — synthetic demo");
  await page
    .getByRole("button", { name: "Reprocess video", exact: true })
    .first()
    .click();
  const started = page.waitForResponse(
    (response) =>
      response.request().method() === "POST" &&
      response.url().endsWith("/reprocess"),
  );
  await page
    .getByRole("alertdialog")
    .getByRole("button", { name: "Reprocess video", exact: true })
    .click();
  const { run } = await (await started).json();
  await page.getByRole("button", { name: "Close note", exact: true }).click();
  await expect(
    page.getByRole("region", { name: "Processing", exact: true }),
  ).toBeVisible();
  await page.reload();
  await page.getByRole("button", { name: "Activity", exact: true }).click();
  const runs = page.getByRole("region", {
    name: "Video reprocessing",
    exact: true,
  });
  await expect(runs).toBeVisible();
  await expect(
    runs.locator(`[data-reprocess-run="${run.id}"]`),
  ).toHaveAttribute("data-reprocess-status", "complete", { timeout: 30000 });
  await page.screenshot({
    path: "artifacts/reprocess-implementation/desktop-activity.png",
  });
});

test("mobile confirmation is contained and keyboard dismissible", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await open(page, "Reprocessed saved video — synthetic demo");
  await page
    .getByRole("button", { name: "Reprocess video", exact: true })
    .first()
    .click();
  const dialog = page.getByRole("alertdialog");
  await expect(dialog).toBeVisible();
  const box = await dialog.boundingBox();
  expect(box).not.toBeNull();
  expect(box!.x).toBeGreaterThanOrEqual(0);
  expect(box!.y).toBeGreaterThanOrEqual(0);
  expect(box!.x + box!.width).toBeLessThanOrEqual(390);
  expect(box!.y + box!.height).toBeLessThanOrEqual(844);
  await page.screenshot({
    path: "artifacts/reprocess-implementation/mobile-confirm.png",
  });
  await page.keyboard.press("Escape");
  await expect(dialog).not.toBeVisible();
  await expect(
    page.getByRole("button", { name: "Reprocess video", exact: true }).first(),
  ).toBeFocused();
});

test("missing AI configuration opens account settings guidance", async ({
  page,
}) => {
  await open(page, "Reprocessed saved video — synthetic demo");
  await page.route("**/api/v1/captures/*/reprocess", async (route) => {
    if (route.request().method() === "POST")
      await route.fulfill({
        status: 428,
        contentType: "application/json",
        body: JSON.stringify({ error: "analysis_provider_required" }),
      });
    else await route.continue();
  });
  await page
    .getByRole("button", { name: "Reprocess video", exact: true })
    .first()
    .click();
  await page
    .getByRole("alertdialog")
    .getByRole("button", { name: "Reprocess video", exact: true })
    .click();
  await expect(
    page.getByRole("heading", { name: "Set up AI to reprocess", exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Open AI & models", exact: true }),
  ).toBeVisible();
  await page.screenshot({
    path: "artifacts/reprocess-implementation/desktop-missing-ai.png",
  });
});
