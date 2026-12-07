import { test, expect, type Page } from "@playwright/test";
import { videoReviewAccount } from "../scripts/video-review-fixture.js";
import type { ReprocessRun } from "../src/reprocess-types.js";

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
    page.getByRole("status", {
      name: "Video reprocessing status",
      exact: true,
    }),
  ).toContainText(/Reprocessing/);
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

for (const viewport of [
  { width: 1280, height: 800 },
  { width: 390, height: 844 },
]) {
  test(`missing visual provider explains OpenAI setup at ${viewport.width}px`, async ({
    page,
  }) => {
    await page.setViewportSize(viewport);
    await open(page, "Reprocessed saved video — synthetic demo");
    await page.route("**/api/v1/captures/*/reprocess", async (route) => {
      if (route.request().method() === "POST")
        await route.fulfill({
          status: 428,
          contentType: "application/json",
          body: JSON.stringify({ error: "visual_provider_required" }),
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
    const dialog = page
      .getByRole("dialog")
      .filter({
        has: page.getByRole("button", {
          name: "Open AI & models",
          exact: true,
        }),
      })
      .last();
    await expect(dialog).toContainText("OpenAI");
    await expect(dialog).toContainText(/frames|visual/i);
    await expect(
      dialog.getByRole("button", { name: "Open AI & models", exact: true }),
    ).toBeVisible();
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth,
      ),
    ).toBe(true);
    await page.screenshot({
      path: `artifacts/reprocess-fixes/visual-provider-${viewport.width}.png`,
    });
  });
}

test("legacy recovery needs operator attention without offering another paid run", async ({
  page,
}) => {
  // Chromium accepts this secure test session on loopback HTTP; the API client
  // needs the same scoped cookie forwarded explicitly for fixture inspection.
  const session = (await page.context().cookies()).find(
    (cookie) => cookie.name === "social_knowledge_session",
  )!;
  expect(session).toBeTruthy();
  const headers = { cookie: `${session.name}=${session.value}` };
  const capturesResponse = await page.request.get("/api/v1/captures?limit=50", {
    headers,
  });
  expect(capturesResponse.ok()).toBe(true);
  const { captures } = (await capturesResponse.json()) as {
    captures: Array<{ id: string; title: string }>;
  };
  const capture = captures.find(
    (c) => c.title === "Reprocessed saved video — synthetic demo",
  )!;
  expect(capture).toBeTruthy();
  const runsResponse = await page.request.get(
    `/api/v1/captures/${capture.id}/reprocess`,
    { headers },
  );
  expect(runsResponse.ok()).toBe(true);
  const { runs } = (await runsResponse.json()) as { runs: ReprocessRun[] };
  const message =
    "Recovery needs operator attention. The previous repair lock could not be verified.";
  const blocked: ReprocessRun = {
    ...runs[0]!,
    status: "running",
    phase: "updating_note",
    finishedAt: null,
    errorCode: "recovery_blocked",
    errorMessage: message,
  };
  let submissions = 0;
  await page.route(
    `**/api/v1/captures/${capture.id}/reprocess`,
    async (route) => {
      if (route.request().method() === "POST") {
        submissions += 1;
        await route.continue();
      } else await route.fulfill({ json: { runs: [blocked] } });
    },
  );
  await page.route("**/api/v1/reprocess-runs", (route) =>
    route.fulfill({ json: { runs: [blocked] } }),
  );
  await open(page, capture.title);
  await expect(page.locator("#rp-panel")).toContainText(message);
  await expect(
    page.getByRole("button", { name: "Try again", exact: true }),
  ).toHaveCount(0);
  const trigger = page.getByRole("button", {
    name: "Reprocessing video",
    exact: true,
  });
  await trigger.focus();
  await trigger.press("Enter");
  await expect(page.locator("#rp-panel")).toBeFocused();
  expect(submissions).toBe(0);
  await page.getByRole("button", { name: "Close note", exact: true }).click();
  await page.getByRole("button", { name: "Activity", exact: true }).click();
  await expect(
    page.getByRole("region", { name: "Video reprocessing", exact: true }),
  ).toContainText("Recovery needs attention");
  await page.screenshot({
    path: "artifacts/reprocess-fixes/recovery-blocked.png",
  });
});
