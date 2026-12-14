import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { AuthService, SESSION_COOKIE } from "../src/auth.js";
import { JobStore } from "../src/db.js";
import { EventHub } from "../src/events.js";
import { unclassified } from "../src/library.js";
import { testConfig } from "./helpers.js";

function seed(store: JobStore, ownerUserId: string, userNote?: string) {
  const sourceUrl = "https://www.instagram.com/reel/synthetic-notes/";
  const { job } = store.createOrGet({
    ownerUserId, sourceUrl, normalizedUrl: sourceUrl, sourceHash: "synthetic-notes", userNote,
  });
  const title = "Lisbon bakeries";
  return store.createCapture({
    job, title, platform: "instagram", sourceType: "video", sourceId: "synthetic-notes",
    creator: "Baker", creatorUrl: null, description: null,
    transcript: "Bread", translatedTranscript: "Pain", sourceLanguage: "en", translationLanguage: "fr",
    comments: [{ author: "Visitor", text: "CommentOnly", likeCount: 1, isPinned: false }],
    analysis: {
      title, synopsis: "Morning pastries", whyUseful: null, takeaways: ["Try brioche"],
      topics: ["breakfast"], entities: [], recommendations: [], claimsNeedingVerification: [],
      evidence: [], classification: unclassified,
    },
    publishedAt: null, durationSeconds: null, notePath: "Captures/synthetic-notes.md", assets: [],
  })!;
}

describe("capture user notes", () => {
  const cleanups: Array<() => void | Promise<void>> = [];
  afterEach(async () => {
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  });

  function fixture() {
    const root = mkdtempSync(join(tmpdir(), "capture-note-"));
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    const store = new JobStore(":memory:");
    cleanups.push(() => store.close());
    const app = buildApp(testConfig(root), store, new EventHub());
    cleanups.push(() => app.close());
    function session(userId: string) {
      const token = randomUUID();
      store.createSession(userId, AuthService.hashToken(token), new Date(Date.now() + 3600000).toISOString());
      return { cookie: `${SESSION_COOKIE}=${token}` };
    }
    const admin = store.createInitialUser("admin", "hash")!;
    const owner = store.createUser("owner", "hash", "member");
    const capture = seed(store, owner.id, "  WeekendBrunch  ");
    const headers = session(owner.id);
    const other = session(admin.id);
    const url = `/api/v1/captures/${capture.id}`;
    const update = (payload: object, viewer = headers) =>
      app.inject({ method: "PATCH", url: url + "/user-note", headers: viewer, payload });
    const search = async (query: string, viewer = headers) =>
      (await app.inject({ url: "/api/v1/captures?search=" + encodeURIComponent(query), headers: viewer })).json().captures;
    return { store, app, owner, admin, capture, headers, other, url, update, search };
  }

  it("edits the original note, leaves comments intact and removes stale matches on edit and clear", async () => {
    const { store, app, capture, headers, url, update, search } = fixture();
    const read = async () => (await app.inject({ url, headers })).json().capture;
    expect(await read()).toMatchObject({ userNote: "WeekendBrunch", comments: capture.comments });
    expect(await search("Lisbon weekend")).toMatchObject([{ id: capture.id }]);
    expect((await search("weekend"))[0]).not.toHaveProperty("userNote");
    expect(await search("CommentOnly")).toEqual([]);
    const userNote = "Café-Quince\n<em>Try Tuesday</em>";
    const saved = await update({ userNote: " " + userNote + "  " });
    expect(saved.statusCode).toBe(200);
    expect(saved.json()).toEqual({ userNote });
    expect(store.get(capture.jobId)?.userNote).toBe(userNote);
    expect(await read()).toMatchObject({ userNote, comments: capture.comments, analysis: capture.analysis });
    expect(await search("WeekendBrunch")).toEqual([]);
    expect(await search("cafe quin")).toHaveLength(1);
    expect((await update({ userNote: "  \n " })).json()).toEqual({ userNote: null });
    expect((await read()).userNote).toBeNull();
    expect(await search("Quince")).toEqual([]);
    expect((await update({ userNote: "x".repeat(2000) })).statusCode).toBe(200);
    expect((await update({ userNote: null })).json()).toEqual({ userNote: null });
    expect(store.get(capture.jobId)?.userNote).toBeNull();
  });

  it("enforces browser authentication, validates input and checks both owners even for admins", async () => {
    const { store, app, admin, capture, headers, other, url, update, search } = fixture();
    const payload = { userNote: "Overwrite" };
    expect((await app.inject({ url, headers: other })).statusCode).toBe(404);
    expect((await update(payload, other)).statusCode).toBe(404);
    expect(await search("weekend", other)).toEqual([]);
    expect((await app.inject({ method: "PATCH", url: url + "/user-note", payload })).statusCode).toBe(401);
    for (const invalid of [{}, { userNote: 1 }, { userNote: "x".repeat(2001) }, { ...payload, comments: [] }]) {
      expect((await update(invalid)).statusCode).toBe(400);
    }
    expect((await app.inject({ url: "/api/v1/captures/invalid", headers })).statusCode).toBe(400);
    expect((await app.inject({ method: "PATCH", url: "/api/v1/captures/invalid/user-note", headers, payload })).statusCode).toBe(400);
    store.database.prepare("UPDATE jobs SET owner_user_id=? WHERE id=?").run(admin.id, capture.jobId);
    expect((await app.inject({ url, headers })).statusCode).toBe(404);
    expect((await update(payload)).statusCode).toBe(404);
    expect(store.get(capture.jobId)?.userNote).toBe("WeekendBrunch");
  });

  it("rolls back the note and its index entry together if reindexing fails", async () => {
    const { store, capture, update, search } = fixture();
    // Simulate an invalid derived record inside this disposable database.
    store.database.prepare("UPDATE captures SET analysis_json='invalid' WHERE id=?").run(capture.id);
    expect((await update({ userNote: "Incomplete" })).statusCode).toBe(500);
    expect(store.get(capture.jobId)?.userNote).toBe("WeekendBrunch");
    store.database.prepare("UPDATE captures SET analysis_json=? WHERE id=?").run(JSON.stringify(capture.analysis), capture.id);
    expect(await search("weekend")).toHaveLength(1);
    expect(await search("Incomplete")).toEqual([]);
  });

  it("finds note-only matches through Agent API and MCP without returning private text", async () => {
    const { app, store, owner, admin, capture, update } = fixture();
    await update({ userNote: "Nightjar private reminder" });
    for (const user of [owner, admin]) {
      const key = "sk_" + "a".repeat(11) + randomUUID().replaceAll("-", "");
      store.createApiKey(user.id, "Test", AuthService.hashToken(key), key.slice(0, 10));
      const headers = { authorization: "Bearer " + key };
      const agent = await app.inject({ url: "/api/v1/knowledge/search?q=nightjar", headers });
      const mcp = await app.inject({
        method: "POST", url: "/mcp", headers: { ...headers, accept: "application/json, text/event-stream" },
        payload: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "search_knowledge", arguments: { query: "nightjar" } } },
      });
      expect(agent.statusCode).toBe(200);
      expect(mcp.statusCode).toBe(200);
      for (const results of [agent.json().results, mcp.json().result.structuredContent.results]) {
        expect(results.map((item: { id: string }) => item.id)).toEqual(user === owner ? [capture.id] : []);
      }
      expect(agent.body + mcp.body).not.toContain("private reminder");
    }
    await update({ userNote: null });
    expect(store.searchKnowledge(owner.id, "nightjar")).toEqual([]);
  });

  it("limits MCP note reads to explicit requests from the owner and separates them from comments", async () => {
    const { app, store, owner, admin, capture, update } = fixture();
    const callAs = (userId: string) => {
      const key = "sk_" + "b".repeat(11) + randomUUID().replaceAll("-", "");
      store.createApiKey(userId, "Test", AuthService.hashToken(key), key.slice(0, 10));
      return async (name: string, args: object) => {
        const response = await app.inject({
          method: "POST", url: "/mcp",
          headers: { authorization: "Bearer " + key, accept: "application/json, text/event-stream" },
          payload: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } },
        });
        expect(response.statusCode).toBe(200);
        return response.json().result;
      };
    };
    const call = callAs(owner.id);
    const read = { captureId: capture.id, includeUserNote: true };
    const query = { query: "weekend", notesOnly: true };
    const search = await call("search_knowledge", query);
    expect(search.structuredContent.results).toMatchObject([{ id: capture.id }]);
    expect(JSON.stringify(search)).not.toContain("WeekendBrunch");
    const postOnly = await call("search_knowledge", { query: "Lisbon", notesOnly: true });
    expect(postOnly.structuredContent.results).toEqual([]);
    const plain = await call("get_capture", { captureId: capture.id, includeComments: true });
    expect(plain.structuredContent.capture).not.toHaveProperty("userNote");
    expect(JSON.stringify(plain)).not.toContain("WeekendBrunch");
    const detail = await call("get_capture", read);
    expect(detail.structuredContent.capture.userNote).toBe("WeekendBrunch");
    expect(detail.structuredContent.capture).not.toHaveProperty("comments");
    const foreign = callAs(admin.id);
    expect((await foreign("search_knowledge", query)).structuredContent.results).toEqual([]);
    const denied = await foreign("get_capture", read);
    expect(denied.isError).toBe(true);
    expect(JSON.stringify(denied)).not.toContain("WeekendBrunch");
    await update({ userNote: "Revised" });
    expect((await call("get_capture", { ...read, includeComments: true })).structuredContent.capture)
      .toMatchObject({ userNote: "Revised", comments: capture.comments });
    await update({ userNote: null });
    expect((await call("get_capture", read)).structuredContent.capture.userNote).toBeNull();
  });

  it("backfills already indexed archives and preserves edits across restart", () => {
    const root = mkdtempSync(join(tmpdir(), "capture-note-upgrade-"));
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    const file = join(root, "archive.sqlite");
    let store = new JobStore(file);
    cleanups.push(() => store.close());
    const owner = store.createUser("owner", "hash");
    const capture = seed(store, owner.id, "Wildflower");
    // Simulate a fully populated pre-note search index in a disposable archive.
    store.database.exec(`
      CREATE VIRTUAL TABLE captures_fts_v2 USING fts5(capture_id UNINDEXED,title,takeaways,creator,synopsis,description,topics,entities,transcript);
      INSERT INTO captures_fts_v2 SELECT capture_id,title,takeaways,creator,synopsis,description,topics,entities,transcript FROM captures_fts_v3;
      DROP TABLE captures_fts_v3;
    `);
    store.close();
    store = new JobStore(file);
    expect(store.listCaptures({ userId: owner.id, search: "wild brioche pain", limit: 5 }).captures).toHaveLength(1);
    expect(store.searchKnowledge(owner.id, "wildflower")[0]?.capture.id).toBe(capture.id);
    store.updateCaptureUserNote(owner.id, capture.id, "Sunflower");
    store.close();
    store = new JobStore(file);
    expect(store.getOwnedCaptureDetail(owner.id, capture.id)?.userNote).toBe("Sunflower");
    expect(store.searchKnowledge(owner.id, "wildflower")).toEqual([]);
    expect(store.searchKnowledge(owner.id, "sunflower")).toHaveLength(1);
  });
});
