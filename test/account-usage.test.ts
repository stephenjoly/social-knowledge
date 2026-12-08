import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { afterEach, expect, it, vi } from "vitest";
import { AiProviderService } from "../src/ai-providers.js";
import { generationEstimate, transcriptionMeasurement } from "../src/ai-usage.js";
import { buildApp } from "../src/app.js";
import { AuthService, SESSION_COOKIE } from "../src/auth.js";
import { JobStore } from "../src/db.js";
import { EventHub } from "../src/events.js";
import { testConfig } from "./helpers.js";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function videoJob(store: JobStore, ownerUserId: string, slug: string) {
  const url = `https://www.instagram.com/reel/${slug}/`;
  return store.createOrGet({ ownerUserId, sourceUrl: url, normalizedUrl: url, sourceHash: slug }).job;
}

function saveVideo(store: JobStore, job: ReturnType<typeof videoJob>, sizeBytes: number, shortEdgePixels?: number) {
  const fileName = `source-${randomUUID()}.mp4`;
  store.setStatus(job.id, "processing");
  store.saveJobVideo(job.ownerUserId, job.id, {
    fileName, sizeBytes, metadata: {
      id: job.id, platform: "instagram", title: null, description: null,
      uploader: null, uploaderUrl: null, webpageUrl: job.sourceUrl,
      uploadDate: null, durationSeconds: 1, comments: [],
      ...(shortEdgePixels === undefined ? {} : { shortEdgePixels }),
    },
  });
  return fileName;
}

function publishVideo(store: JobStore, job: ReturnType<typeof videoJob>, file: string, bytes: number) {
  const captureId = randomUUID();
  store.database.prepare(`
    INSERT INTO captures(id,owner_user_id,job_id,source_hash,source_url,platform,source_type,source_id,title,
      transcript,synopsis,analysis_json,topics_text,entities_text,note_path,created_at)
    VALUES(?,?,?,?,?,'instagram','video',?,'Synthetic video','','','{}','','','Synthetic.md',?)
  `).run(captureId, job.ownerUserId, job.id, job.sourceHash, job.sourceUrl, job.id, job.createdAt);
  const insert = store.database.prepare("INSERT INTO assets VALUES (?,?,?,?,?,?,?)");
  insert.run(randomUUID(), captureId, "video", file, "video/mp4", bytes, 0);
  insert.run(randomUUID(), captureId, "audio", file + ".mp3", "audio/mpeg", 900, 1);
}

it("reports the viewer’s month and counts each owned original across saved and published records", async () => {
  // Still November in Toronto. November starts before the DST offset changes.
  vi.setSystemTime(new Date("2026-12-01T04:50:00.000Z"));
  const store = new JobStore(":memory:");
  const app = buildApp(testConfig(os.tmpdir()), store, new EventHub());
  try {
    const owner = store.createUser("usage-owner", "unused", "member");
    const other = store.createUser("usage-other", "unused", "admin");
    const token = "synthetic-usage-session";
    store.createSession(owner.id, AuthService.hashToken(token), "2026-12-01T05:00:00.000Z");
    const headers = { cookie: `${SESSION_COOKIE}=${token}` };
    const record = (ownerUserId: string, recordedAt: string, costNanoUsd: number) =>
      store.recordAiUsage({ ownerUserId, recordedAt, task: "transcription", quantity: 120, costNanoUsd });
    record(owner.id, "2026-11-01T03:59:59.999Z", 500_000_000);
    store.recordAiUsage({
      ownerUserId: owner.id, recordedAt: "2026-11-01T04:00:00.000Z", task: "transcription",
      quantity: 120, costNanoUsd: 320_000_000, model: { provider: "openai", model: "gpt-4o-mini-transcribe" },
    });
    record(owner.id, "2026-12-01T04:20:00.000Z", 10_000_000);
    record(owner.id, "2026-12-01T04:50:00.001Z", 700_000_000);
    record(other.id, "2026-11-20T12:00:00.000Z", 4_500_000_000);

    const saved = videoJob(store, owner.id, "saved");
    const savedName = saveVideo(store, saved, 300, 1080);
    store.database.prepare("UPDATE job_events SET created_at=? WHERE job_id=? AND message='Video saved'")
      .run("2026-11-23T04:59:59.999Z", saved.id);
    const sameFile = `/private/fixture/media/2026/12/${saved.id}/${savedName}`;
    publishVideo(store, saved, sameFile, 300);
    publishVideo(store, videoJob(store, owner.id, "alias"), sameFile, 300);
    publishVideo(store, videoJob(store, owner.id, "legacy"), "/private/fixture/legacy.mp4", 200);
    const alternate = videoJob(store, owner.id, "unpublished-alias");
    const alternateName = saveVideo(store, alternate, 50, 720);
    publishVideo(store, videoJob(store, owner.id, "published-alias"),
      `/private/fixture/media/${alternate.id}/${alternateName}`, 50);
    const failed = videoJob(store, owner.id, "failed");
    saveVideo(store, failed, 100, 719);
    store.setStatus(failed.id, "failed");
    store.database.prepare("DELETE FROM job_events WHERE job_id=? AND message='Video saved'").run(failed.id);
    saveVideo(store, videoJob(store, other.id, "other"), 800);

    expect((await app.inject("/api/v1/account/usage")).statusCode).toBe(401);
    expect((await app.inject({ url: "/api/v1/account/usage?timeZone=Unknown%2FZone", headers })).statusCode).toBe(400);
    expect((await app.inject({ url: `/api/v1/account/usage?ownerUserId=${other.id}`, headers })).statusCode).toBe(400);
    const result = await app.inject({ url: "/api/v1/account/usage?timeZone=America%2FToronto", headers });
    expect(result.statusCode).toBe(200);
    expect(result.headers["cache-control"]).toBe("no-store");
    expect(result.json()).toMatchObject({
      period: { start: "2026-11-01T04:00:00.000Z", timeZone: "America/Toronto" },
      ai: {
        hasActivity: true,
        estimatedUsd: 0.33,
        models: [
          { provider: "openai", model: "gpt-4o-mini-transcribe", estimatedUsd: 0.32, tasks: ["transcription"] },
          { provider: null, model: null, estimatedUsd: 0.01, tasks: ["transcription"] },
        ],
        tasks: [
          { task: "transcription", quantity: 240, estimatedUsd: 0.33 },
          { task: "analysis", quantity: 0, estimatedUsd: null },
          { task: "ask", quantity: 0, estimatedUsd: null },
        ],
      },
      videoStorage: {
        videoCount: 4,
        sizeBytes: 650,
        weeks: [
          { start: "2026-11-03T05:00:00.000Z", sizeBytes: 0 },
          { start: "2026-11-10T05:00:00.000Z", sizeBytes: 0 },
          { start: "2026-11-17T05:00:00.000Z", sizeBytes: 300 },
          { start: "2026-11-24T05:00:00.000Z", end: "2026-11-30T05:00:00.000Z", sizeBytes: 250 },
        ],
        resolutions: {
          "1080-and-up": { videoCount: 1, sizeBytes: 300 },
          "720-to-1079": { videoCount: 1, sizeBytes: 50 },
          "below-720": { videoCount: 1, sizeBytes: 100 },
          unknown: { videoCount: 1, sizeBytes: 200 },
        },
        undated: { videoCount: 1, sizeBytes: 100 },
      },
    });
    expect(result.body).not.toContain("/private/fixture");
  } finally {
    await app.close();
    store.close();
  }
});

it("adds usage recording to an existing database and keeps an unpriced event distinct from inactivity", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "account-usage-migration-"));
  const filename = path.join(root, "existing.sqlite");
  const legacy = new Database(filename);
  legacy.exec("CREATE TABLE users(id TEXT PRIMARY KEY,username TEXT NOT NULL UNIQUE,password_hash TEXT NOT NULL,role TEXT NOT NULL,created_at TEXT NOT NULL)");
  const id = randomUUID();
  const start = "2026-12-01T00:00:00.000Z", end = "2026-12-31T23:59:59.000Z";
  legacy.prepare("INSERT INTO users VALUES(?,?,?,?,?)").run(id, "legacy-account", "unused", "member", start);
  legacy.exec(`CREATE TABLE account_ai_usage(
    id INTEGER PRIMARY KEY, owner_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    task TEXT NOT NULL, quantity REAL, cost_nano_usd INTEGER, recorded_at TEXT NOT NULL
  )`);
  legacy.prepare("INSERT INTO account_ai_usage(owner_user_id,task,quantity,cost_nano_usd,recorded_at) VALUES(?,?,?,?,?)")
    .run(id, "ask", 1, 50_000_000, start);
  legacy.close();
  try {
    const store = new JobStore(filename);
    try {
      expect(store.aiUsage(id, "2026-11-01T00:00:00.000Z", "2026-11-30T00:00:00.000Z"))
        .toMatchObject({ hasActivity: false, estimatedUsd: null, models: [] });
      store.recordAiUsage({
        ownerUserId: id, task: "analysis", quantity: 2, costNanoUsd: null, recordedAt: start,
        model: { provider: "openai", model: "synthetic-unpriced" },
      });
    } finally { store.close(); }
    const reopened = new JobStore(filename);
    try {
      expect(reopened.getUserById(id)?.username).toBe("legacy-account");
      expect(reopened.aiUsage(id, start, end)).toMatchObject({
        hasActivity: true, estimatedUsd: null, knownEstimatedUsd: 0.05, unpricedCount: 1,
        models: [
          { model: null, estimatedUsd: 0.05 },
          { model: "synthetic-unpriced", estimatedUsd: null, unpricedCount: 1 },
        ],
        tasks: [
          { task: "transcription", quantity: 0, estimatedUsd: null },
          { task: "analysis", quantity: 2, estimatedUsd: null },
          { task: "ask", quantity: 1, estimatedUsd: 0.05 },
        ],
      });
      expect(reopened.deleteUser("legacy-account")).toBe(true);
      expect(reopened.aiUsage(id, start, end).hasActivity).toBe(false);
    } finally { reopened.close(); }
  } finally { await rm(root, { recursive: true, force: true }); }
});

it("prices standard, cached, audio, and long-context usage without guessing unknown rates", () => {
  expect(generationEstimate("openai", "gpt-6-luna", {
    input_tokens: 3_000, output_tokens: 100, input_tokens_details: { cached_tokens: 2_000 },
  })).toBe(170_000);
  expect(generationEstimate("openai", "gpt-6.1-sol", {
    input_tokens: 300_000, output_tokens: 100,
  })).toBe(1_201_500_000);
  expect(generationEstimate("openai", "gpt-audio-1.5", {
    prompt_tokens: 1_000, prompt_tokens_details: { audio_tokens: 900 }, completion_tokens: 100,
  })).toBe(30_050_000);
  expect(generationEstimate("cerebras", "qwen-3.8-27b", {
    prompt_tokens: 10_000, prompt_tokens_details: { cached_tokens: 9_000 }, completion_tokens: 1_000,
  })).toBe(11_390_000);
  expect(generationEstimate("openai", "custom-model", { input_tokens: 100, output_tokens: 100 })).toBeNull();
  expect(generationEstimate("openai", "gpt-6-luna", { input_tokens: -1, output_tokens: 100 })).toBeNull();
  expect(transcriptionMeasurement("gpt-4o-mini-transcribe", undefined, 120)).toEqual({
    quantity: 120, costNanoUsd: 6_000_000,
  });
  expect(transcriptionMeasurement("gpt-4o-mini-transcribe", {
    type: "tokens", input_tokens: 1_000, output_tokens: 100,
  }, 120)).toEqual({ quantity: 120, costNanoUsd: 1_750_000 });
});

it("records owner-scoped model calls and terminal stream usage while preserving streamed deltas", async () => {
  const store = new JobStore(":memory:");
  const regular = { input_tokens: 3_000, output_tokens: 100, input_tokens_details: { cached_tokens: 2_000 } };
  const eventStream = (events: unknown[]) => new Response(
    events.map(event => `data: ${JSON.stringify(event)}\n\n`).join("") + "data: [DONE]\n\n",
    { headers: { "Content-Type": "text/event-stream" } },
  );
  vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url.endsWith("/models")) return Response.json({ data: [] });
    const request = JSON.parse(String(init?.body ?? "{}"));
    if (url.endsWith("/chat/completions")) return eventStream([
      { choices: [{ delta: { content: "Cerebras reply" }, finish_reason: "stop" }] },
      { choices: [], usage: { prompt_tokens: 1000, completion_tokens: 100 } },
    ]);
    if (request.stream) return eventStream([
      { type: "response.output_text.delta", delta: "OpenAI reply" },
      ...(request.input === "Unpriced" ? [] : [{ type: "response.completed", response: { usage: regular } }]),
    ]);
    return Response.json({ output_text: "Analysis", usage: regular });
  }));
  try {
    const first = store.createUser("first-usage-account", "unused");
    const second = store.createUser("second-usage-account", "unused");
    const service = new AiProviderService(store, testConfig(os.tmpdir()));
    await service.verifyAndSave(first.id, "openai", "synthetic-openai-key");
    await service.verifyAndSave(second.id, "cerebras", "synthetic-cerebras-key");
    const routed = service.routedClient();
    const model = "gpt-6-luna";
    const start = "2000-01-01T00:00:00.000Z", end = "2999-01-01T00:00:00.000Z";
    await service.runForUser(first.id, () => Promise.all([
      routed.responses.create({ model, input: "First analysis step" }),
      service.videoClient().responses.create({ model, input: "Second analysis step" }),
    ]), "openai", model);
    const read = async (userId: string, provider: "openai" | "cerebras", selectedModel: string, input: string) =>
      service.runForUser(userId, async () => {
        const stream = await routed.responses.create({ model: selectedModel, stream: true, input });
        const deltas: string[] = [];
        for await (const event of stream) if (event.type === "response.output_text.delta") deltas.push(event.delta);
        return deltas;
      }, provider, selectedModel, null, "ask");
    const replies = await Promise.all([
      read(first.id, "openai", model, "Priced"),
      read(second.id, "cerebras", "qwen-3.8-27b", "Priced"),
    ]);
    expect(replies).toEqual([["OpenAI reply"], ["Cerebras reply"]]);
    service.recordAskReply(first.id);
    service.recordAskReply(second.id);
    const firstUsage = store.aiUsage(first.id, start, end);
    const secondUsage = store.aiUsage(second.id, start, end);
    expect(firstUsage.estimatedUsd).toBe(0.00051);
    expect(firstUsage.tasks).toContainEqual(expect.objectContaining({
      task: "analysis", quantity: 1, estimatedUsd: 0.00034,
    }));
    expect(firstUsage.models).toMatchObject([
      { provider: "openai", model, tasks: ["analysis", "ask"], estimatedUsd: 0.00051 },
    ]);
    expect(secondUsage.models).toMatchObject([
      { provider: "cerebras", model: "qwen-3.8-27b", tasks: ["ask"], estimatedUsd: 0.001139 },
    ]);
    expect(secondUsage.tasks).toContainEqual(expect.objectContaining({
      task: "ask", quantity: 1, estimatedUsd: 0.001139,
    }));
    await read(first.id, "openai", model, "Unpriced");
    expect(store.aiUsage(first.id, start, end)).toMatchObject({ hasActivity: true, estimatedUsd: null });
    expect(store.aiUsage(second.id, start, end).estimatedUsd).toBe(0.001139);
  } finally { store.close(); }
});
