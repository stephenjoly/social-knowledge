import { expect, test } from "@playwright/test";
import { hash } from "@node-rs/argon2";
import { mkdtemp, mkdir, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { buildApp } from "../src/app.js";
import { JobStore } from "../src/db.js";
import { EventHub } from "../src/events.js";
import { testConfig } from "../test/helpers.js";
import { createHash } from "node:crypto";
import { shortcutDownloads } from "../web/shortcut-downloads.js";
import { seedSavedVideoFailure, seedUsageReview } from "../scripts/ui-fixture.js";

const port = 8803;
let root = "";
let store: JobStore;
let app: ReturnType<typeof buildApp>;

test.beforeAll(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), "social-knowledge-e2e-alignment-"));
  await mkdir(path.join(root, "data"));
  const config = testConfig(root);
  config.appUrl = `http://127.0.0.1:${port}`;
  store = new JobStore(config.databasePath);
  store.createUser("qa-user", await hash("a-strong-qa-password"));
  app = buildApp(config, store, new EventHub());
  await app.listen({ host: "127.0.0.1", port });
});

test.afterAll(async () => {
  await app.close();
  store.close();
  await rm(root, { recursive: true, force: true });
});

const openTopic = async (page: import("@playwright/test").Page, topic: string, heading: string) => {
  await page.goto(`http://127.0.0.1:${port}/app?settings=${topic}`);
  await expect(page.getByRole("heading", { level: 1, name: heading, exact: true })).toBeVisible();
};

test("settings topics share one content column and reflow without horizontal overflow", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 1020 });
  await page.goto(`http://127.0.0.1:${port}/app?settings=account`);
  await page.getByLabel("Username").fill("qa-user");
  await page.getByLabel("Password").fill("a-strong-qa-password");
  await page.getByRole("button", { name: "Continue" }).click();
  await expect(page.getByRole("heading", { level: 1, name: "My account", exact: true })).toBeVisible();
  await expect(page.getByRole("navigation", { name: "Settings topics" })).toHaveCount(0);
  const geometry = () => page.evaluate(() => [".st-column", ".settings-topic-heading"].map(selector => {
    const rect = document.querySelector(selector)!.getBoundingClientRect();
    return { x: rect.x, y: rect.y + window.scrollY, width: selector === ".st-column" ? rect.width : 0 };
  }));
  const baseline = await geometry();
  await expect.poll(async () => (await page.locator(".sm-dialog").boundingBox())!.width).toBe(900);
  expect(baseline[0]!.width).toBeCloseTo(612, 0);
  const topics = [["ai", "AI & models"], ["connections", "Connections"], ["api", "API keys"], ["data", "Data & export"], ["usage", "Usage & storage"], ["people", "People & access"], ["overview", "My account"]] as const;
  for (const [topic, heading] of topics) {
    await openTopic(page, topic, heading);
    expect(await geometry()).toEqual(baseline);
  }
  await openTopic(page, "ai", "AI & models");
  for (const width of [1100, 1024, 820]) {
    await page.setViewportSize({ width, height: 1020 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
  }
  await page.setViewportSize({ width: 390, height: 844 });
  for (const [topic, heading] of topics) {
    await openTopic(page, topic, heading);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
  }
});

test("Usage & storage shows owned usage, unavailable estimates, and phone navigation", async ({ page }) => {
  const owner = store.createUser("usage-review", await hash("a-strong-qa-password"), "member");
  await page.setViewportSize({ width: 1440, height: 1020 });
  await page.goto(`http://127.0.0.1:${port}/app?settings=usage`);
  await page.getByLabel("Username").fill(owner.username);
  await page.getByLabel("Password").fill("a-strong-qa-password");
  await page.getByRole("button", { name: "Continue" }).click();
  const modal = page.getByRole("dialog", { name: "Settings" });
  const ai = modal.getByRole("region", { name: "AI usage" });
  const videos = modal.getByRole("region", { name: "Video storage" });
  await expect(ai).toContainText("No AI activity recorded this month");
  await expect(videos).toContainText("No saved videos yet");

  seedUsageReview(store, owner.id);
  await seedSavedVideoFailure(store, testConfig(root), owner.id);
  await modal.getByRole("button", { name: "Data & export" }).click();
  await modal.getByRole("button", { name: "Usage & storage" }).click();
  await expect(ai.getByText("US$2.38", { exact: true })).toBeVisible();
  const modelTable = ai.getByRole("table", { name: "Spend by model" });
  const taskTable = ai.getByRole("table", { name: "Spend by task" });
  await expect(modelTable.getByRole("row", { name: /gpt-6.1-sol/ })).toContainText("US$1.29");
  await expect(modelTable.getByRole("row", { name: /Model not recorded/ })).toContainText("US$0.22");
  await expect(taskTable.getByRole("row", { name: /Analysis/ })).toContainText("US$1.61");
  await expect(ai).toContainText("104 minutes");
  await expect(ai).toContainText("31 runs");
  await expect(ai).toContainText("42 replies");
  await expect(videos).toContainText("1 saved video");
  await expect(videos.getByRole("list", { name: "Weekly storage additions" }).getByRole("listitem")).toHaveCount(4);
  await expect(videos.getByRole("row", { name: /Below 720p/ })).toContainText("100%");

  store.recordAiUsage({ ownerUserId: owner.id, task: "analysis", quantity: 1, costNanoUsd: null });
  await page.setViewportSize({ width: 390, height: 844 });
  await openTopic(page, "usage", "Usage & storage");
  await expect(ai.getByText("Known spend this month", { exact: true })).toBeVisible();
  await expect(ai.getByText("The partial estimate excludes activity whose cost is unavailable.")).toBeVisible();
  await expect(ai).toContainText("32 runs");
  await expect(videos).toContainText("1 saved video");
  const topic = modal.getByRole("button", { name: "Usage & storage" });
  await expect(topic).toHaveAttribute("aria-current", "page");
  await expect(topic).toBeInViewport({ ratio: 1 });
  await page.evaluate(async () => { await document.fonts.ready; });
  await expect.poll(() => topic.evaluate(button => {
    const right = button.getBoundingClientRect().right;
    const rail = button.closest("nav")!.getBoundingClientRect();
    return right <= rail.right - 8;
  })).toBe(true);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);

  await page.route("**/api/v1/account/usage?*", route => route.fulfill({ status: 503, json: {} }), { times: 1 });
  await page.reload();
  await expect(modal.getByText("Usage and storage could not be loaded.")).toBeVisible();
  await modal.getByRole("button", { name: "Try again" }).click();
  await expect(videos).toContainText("1 saved video");
});

test("signed-in users can download the signed Shortcut from API key settings", async ({ page }) => {
  await page.goto(`http://127.0.0.1:${port}/app`);
  await expect(page.getByRole("link", { name: "Add to iPhone" })).toHaveCount(0);
  await page.getByLabel("Username").fill("qa-user");
  await page.getByLabel("Password").fill("a-strong-qa-password");
  await page.getByRole("button", { name: "Continue" }).click();
  await page.waitForSelector(".app-frame");
  await openTopic(page, "api", "API keys");
  const setup = page.getByRole("region", { name: "Social Knowledge Shortcut" });
  await expect(setup.getByRole("link", { name: "Add to iPhone", exact: true })).toHaveAttribute("href", shortcutDownloads.completion);
  await expect(page.getByRole("button", { name: "Create API key", exact: true })).toBeVisible();
  const guide = setup.getByRole("button", { name: "Setup guide", exact: true });
  await expect(guide).toHaveAttribute("aria-expanded", "false");
  await guide.click();
  await expect(guide).toHaveAttribute("aria-expanded", "true");
  await expect(setup).toContainText("contains no API key");
  await setup.getByRole("button", { name: "Create Shortcut key", exact: true }).click();
  await expect(setup.getByLabel("Shortcut key (shown only this visit)")).toHaveValue(/^sk_/);
  await expect(setup.getByRole("button", { name: "Create Shortcut key", exact: true })).toBeDisabled();
  await expect(page.locator(".st-key-list")).toContainText("Capture only");
  await page.evaluate(() => Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: async () => { throw new Error("denied"); } } }));
  await setup.getByRole("button", { name: "Copy Shortcut key", exact: true }).click();
  await expect(setup.getByRole("status")).toContainText("Select and copy");
  await page.evaluate(() => Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: async () => {} } }));
  await setup.getByRole("button", { name: "Copy Shortcut key", exact: true }).click();
  await expect(setup.getByRole("status")).toContainText("Key copied");
  await setup.getByRole("button", { name: "Test connection", exact: true }).click();
  await expect(setup.getByRole("status")).toContainText("Key accepted. Finish Transcription");
  expect(store.list(store.getUserByUsername("qa-user")!.id)).toEqual([]);
  const manifest = JSON.parse(await readFile("shortcuts/manifest.json", "utf8")) as { files: Array<{ variant: string; download: string; downloadSha256: string }> };
  for (const variant of ["completion", "receipt"] as const) {
    const artifact = manifest.files.find(file => file.variant === variant)!;
    const content = await readFile(`shortcuts/${artifact.download}`);
    await page.route(shortcutDownloads[variant], async route => {
      expect(route.request().headers().authorization).toBeUndefined();
      expect(route.request().headers().cookie).toBeUndefined();
      expect(route.request().headers().referer).toBeUndefined();
      await route.fulfill({ body: content, contentType: "application/octet-stream", headers: { "content-disposition": `attachment; filename="${artifact.download}"` } });
    });
    const link = setup.getByRole("link", { name: variant === "completion" ? "Add to iPhone" : "Receipt-only version", exact: true });
    await expect(link).toHaveAttribute("href", shortcutDownloads[variant]);
    const downloading = page.waitForEvent("download");
    await link.click();
    const download = await downloading;
    expect(download.suggestedFilename()).toBe(artifact.download);
    const downloaded = await readFile((await download.path())!);
    expect(createHash("sha256").update(downloaded).digest("hex")).toBe(artifact.downloadSha256);
    await expect(setup).toBeVisible();
  }
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(setup.getByRole("link", { name: "Add to iPhone", exact: true })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
  await page.locator(".st-key-list").getByRole("button", { name: "Revoke", exact: true }).click();
  await expect(setup.getByLabel("Shortcut key (shown only this visit)")).toHaveCount(0);
  await expect(setup.getByRole("status")).toHaveCount(0);
  await expect(setup.getByRole("button", { name: "Create Shortcut key", exact: true })).toBeEnabled();
  await setup.screenshot({ path: path.join(os.tmpdir(), "social-shortcut-settings-mobile.png") });
});
