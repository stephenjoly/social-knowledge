import { afterEach, describe, expect, it } from "vitest";
import Database from "better-sqlite3";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AuthService } from "../src/auth.js";
import { JobStore } from "../src/db.js";

describe("JobStore", () => {
  it("retires only the requested owner's live GPT-5 choices, preserving history and queued snapshots across reopen", () => {
    const root = mkdtempSync(join(tmpdir(), "retire-model-"));
    const filename = join(root, "db.sqlite");
    let store = new JobStore(filename);
    try {
      const owner = store.createUser("retire-owner", "hash");
      const other = store.createUser("retire-other", "hash");
      const legacy = { provider: "openai" as const, model: "gpt-5-mini", thinkingLevel: "minimal" as const };
      for (const user of [owner, other]) {
        store.saveAiTaskSelections(user.id, { transcriptionProvider: "openai", transcriptionModel: "gpt-4o-transcribe", analysisProvider: "openai", analysisModel: "gpt-5.2", analysisThinkingLevel: "high", askProvider: "openai", askModel: legacy.model, askThinkingLevel: "minimal" });
        store.saveAiProviderConfiguration(user.id, "openai", { transcriptionModel: "gpt-4o-transcribe", analysisModel: "gpt-5", thinkingLevel: null });
      }
      const chat = store.createConversation(owner.id, "Historical GPT-5 chat", legacy)!;
      const untouched = store.createConversation(other.id, "Other owner", legacy)!;
      const current = store.createConversation(owner.id, "Current choice", { ...legacy, model: "gpt-6-astra", thinkingLevel: "medium" })!;
      const notFamily = store.createConversation(owner.id, "Different model", { ...legacy, model: "gpt-50", thinkingLevel: null })!;
      const turn = store.beginConversationTurn(owner.id, chat.id, "Question", "historical");
      store.setConversationAttemptSelection(owner.id, chat.id, turn.assistantId, legacy);
      store.completeConversationAttempt(owner.id, chat.id, turn.assistantId, "Saved answer", [], false);
      const before = store.getConversation(owner.id, chat.id)!;
      const job = store.createOrGet({ ownerUserId: owner.id, sourceUrl: "https://www.instagram.com/reel/retire/", normalizedUrl: "https://www.instagram.com/reel/retire/", sourceHash: "retire-snapshot", transcriptionProvider: "openai", transcriptionModel: "gpt-4o-transcribe", analysisProvider: "openai", analysisModel: "gpt-5", analysisThinkingLevel: "minimal" }).job;
      const tasksBefore = store.aiTaskSelections(owner.id);
      const otherBefore = store.aiTaskSelections(other.id);
      expect(store.retireGpt5Selections(owner.id)).toBe(4);
      expect(store.retireGpt5Selections(owner.id)).toBe(0);
      expect(store.aiTaskSelections(owner.id)).toEqual({ ...tasksBefore, analysisModel: "gpt-6-luna", askModel: "gpt-6-luna", askThinkingLevel: "low" });
      expect(store.aiTaskSelections(other.id)).toEqual(otherBefore);
      expect(store.getConversation(other.id, untouched.id)).toEqual(untouched);
      expect(store.getConversation(owner.id, current.id)).toEqual(current);
      expect(store.getConversation(owner.id, notFamily.id)).toEqual(notFamily);
      expect(store.getConversation(owner.id, chat.id)).toEqual({ ...before, selection: { ...legacy, model: "gpt-6-luna", thinkingLevel: "low" } });
      expect(store.aiProviderConfiguration(owner.id, "openai")).toMatchObject({ analysisModel: "gpt-6-luna", thinkingLevel: null });
      expect(store.get(job.id)).toEqual(job);
      store.close();
      store = new JobStore(filename);
      expect(store.retireGpt5Selections(owner.id)).toBe(0);
      expect(store.getConversation(owner.id, chat.id)!.messages).toEqual(before.messages);
      expect(store.get(job.id)).toEqual(job);
    } finally { store.close(); rmSync(root, { recursive: true, force: true }); }
  });

  it("migrates the pre-chat-picker schema in place and keeps historical rows nullable", () => {
    const root = mkdtempSync(join(tmpdir(), "chat-migration-"));
    const filename = join(root, "old.sqlite");
    let store = new JobStore(filename);
    try {
      const owner = store.createUser("legacy-chat-owner", "hash");
      const other = store.createUser("legacy-other", "hash");
      const chat = store.createConversation(owner.id, "Legacy chat")!;
      store.addConversationMessage(
        owner.id,
        chat.id,
        "user",
        "Historical question",
      );
      store.addConversationMessage(
        owner.id,
        chat.id,
        "assistant",
        "Historical answer",
      );
      const pending = store.beginConversationTurn(
        owner.id,
        chat.id,
        "Interrupted question",
        "legacy-request",
      );
      store.updatePreferences(owner.id, {
        defaultLanguage: "French",
        translateForeign: false,
      });
      store.saveAiTaskSelections(owner.id, {
        transcriptionProvider: null,
        transcriptionModel: null,
        analysisProvider: "openai",
        analysisModel: "gpt-5-mini",
        analysisThinkingLevel: "low",
      });
      store.close();
      // Remove only the new columns: this restores the exact schema preceding M1.
      const legacy = new Database(filename);
      for (const [table, columns] of Object.entries({
        users: ["ask_sources_panel", "send_with"],
        conversations: [
          "pinned_at",
          "ask_provider",
          "ask_model",
          "ask_thinking_level",
        ],
        conversation_messages: ["provider", "model", "thinking_level"],
        ai_task_selections: ["ask_provider", "ask_model", "ask_thinking_level"],
      }))
        for (const column of columns)
          legacy.exec(`ALTER TABLE ${table} DROP COLUMN ${column}`);
      legacy.close();
      store = new JobStore(filename);
      expect(store.getConversation(owner.id, chat.id)).toMatchObject({
        title: "Legacy chat",
        pinnedAt: null,
        selection: null,
      });
      expect(
        store.getConversation(owner.id, chat.id)!.messages[1],
      ).toMatchObject({
        content: "Historical answer",
        provider: null,
        model: null,
        thinkingLevel: null,
      });
      expect(store.getConversation(other.id, chat.id)).toBeNull();
      expect(store.preferences(owner.id)).toEqual({
        defaultLanguage: "French",
        translateForeign: false,
        askSourcesPanel: true,
        sendWith: "enter",
      });
      expect(store.aiTaskSelections(owner.id)).toMatchObject({
        analysisProvider: "openai",
        analysisModel: "gpt-5-mini",
        analysisThinkingLevel: "low",
        askProvider: null,
        askModel: null,
        askThinkingLevel: null,
      });
      expect(
        store.getConversation(owner.id, chat.id)!.messages.at(-1)!.status,
      ).toBe("pending");
      expect(store.recoverInterruptedConversationAttempts()).toBe(0);
      store.database.prepare("UPDATE conversation_messages SET created_at=? WHERE id=?").run(new Date(Date.now() - 300000).toISOString(), pending.assistantId);
      expect(store.recoverInterruptedConversationAttempts()).toBe(1);
      expect(store.recoverInterruptedConversationAttempts()).toBe(0);
      const recovered = store
        .getConversation(owner.id, chat.id)!
        .messages.find((message) => message.id === pending.assistantId)!;
      expect(recovered).toMatchObject({
        id: pending.assistantId,
        status: "failed",
        errorCode: "provider_error",
      });
      const retry = store.beginConversationRetry(
        owner.id,
        chat.id,
        pending.assistantId,
        "recovered-retry",
      );
      store.setConversationAttemptSelection(
        owner.id,
        chat.id,
        retry.assistantId,
        { provider: "openai", model: "gpt-5", thinkingLevel: "high" },
      );
      store.completeConversationAttempt(
        owner.id,
        chat.id,
        retry.assistantId,
        "Recovered answer",
        [],
        false,
      );
      expect(
        store.getConversation(owner.id, chat.id)!.messages.at(-1),
      ).toMatchObject({ model: "gpt-5", status: "complete" });
      store.updateConversation(owner.id, chat.id, { pinned: true });
      store.close();
      store = new JobStore(filename);
      expect(store.getConversation(owner.id, chat.id)!.pinnedAt).not.toBeNull();
      expect(
        store.getConversation(owner.id, chat.id)!.messages.at(-1),
      ).toMatchObject({ content: "Recovered answer", model: "gpt-5" });
    } finally {
      store.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
  it("creates at most one initial administrator", () => {
    const store = new JobStore(":memory:");
    expect(store.createInitialUser("first-admin", "hash")).toMatchObject({
      username: "first-admin",
      role: "admin",
    });
    expect(store.createInitialUser("second-admin", "hash")).toBeNull();
    expect(store.userCount()).toBe(1);
    store.close();
  });

  it("keeps invitation bearer tokens hashed and creates the assigned isolated role once", () => {
    const store = new JobStore(":memory:");
    const administrator = store.createInitialUser("first-admin", "hash")!;
    const rawToken = "private-invitation-bearer-token";
    const invitation = store.createInvitation({
      createdByUserId: administrator.id,
      role: "member",
      tokenHash: AuthService.hashToken(rawToken),
      expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
    });

    const persisted = store.database
      .prepare("SELECT token_hash AS tokenHash FROM invitations WHERE id=?")
      .get(invitation.id) as { tokenHash: string };
    expect(persisted.tokenHash).toBe(AuthService.hashToken(rawToken));
    expect(persisted.tokenHash).not.toContain(rawToken);

    expect(
      store.redeemInvitation({
        tokenHash: AuthService.hashToken(rawToken),
        username: "invited-member",
        passwordHash: "member-password-hash",
      }),
    ).toMatchObject({
      ok: true,
      user: { username: "invited-member", role: "member" },
    });
    expect(
      store.redeemInvitation({
        tokenHash: AuthService.hashToken(rawToken),
        username: "second-use",
        passwordHash: "second-password-hash",
      }),
    ).toEqual({ ok: false, reason: "invalid_invitation" });
    expect(store.listUsers()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ username: "first-admin", role: "admin" }),
        expect.objectContaining({ username: "invited-member", role: "member" }),
      ]),
    );
    expect(store.listInvitations()[0]).toMatchObject({
      id: invitation.id,
      consumedAt: expect.any(String),
    });
    store.close();
  });

  it("rejects expired and revoked invitations and regenerates an unused invitation", () => {
    const store = new JobStore(":memory:");
    const administrator = store.createInitialUser("first-admin", "hash")!;
    const expiredToken = "expired-invitation-token";
    store.createInvitation({
      createdByUserId: administrator.id,
      role: "admin",
      tokenHash: AuthService.hashToken(expiredToken),
      expiresAt: new Date(Date.now() - 1_000).toISOString(),
    });
    expect(
      store.inspectInvitation(AuthService.hashToken(expiredToken)),
    ).toBeNull();
    expect(
      store.redeemInvitation({
        tokenHash: AuthService.hashToken(expiredToken),
        username: "expired-admin",
        passwordHash: "hash",
      }),
    ).toEqual({ ok: false, reason: "invalid_invitation" });

    const revokedToken = "revoked-invitation-token";
    const revoked = store.createInvitation({
      createdByUserId: administrator.id,
      role: "member",
      tokenHash: AuthService.hashToken(revokedToken),
      expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
    });
    expect(store.revokeInvitation(revoked.id)).toBe(true);
    expect(
      store.inspectInvitation(AuthService.hashToken(revokedToken)),
    ).toBeNull();

    const original = store.createInvitation({
      createdByUserId: administrator.id,
      role: "admin",
      tokenHash: AuthService.hashToken("replace-me"),
      expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
    });
    const replacement = store.regenerateInvitation({
      id: original.id,
      createdByUserId: administrator.id,
      tokenHash: AuthService.hashToken("replacement-token"),
      expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
    });
    expect(replacement).toMatchObject({ role: "admin", revokedAt: null });
    expect(
      store.inspectInvitation(AuthService.hashToken("replace-me")),
    ).toBeNull();
    expect(
      store.inspectInvitation(AuthService.hashToken("replacement-token")),
    ).toMatchObject({
      id: replacement?.id,
      role: "admin",
    });
    store.close();
  });

  const stores: JobStore[] = [];
  afterEach(() => stores.splice(0).forEach((store) => store.close()));

  it("deduplicates jobs by normalized source hash", () => {
    const store = new JobStore(":memory:");
    stores.push(store);
    const ownerUserId = store.createUser("owner-one", "hash").id;
    const input = {
      ownerUserId,
      sourceUrl: "https://www.instagram.com/reel/example",
      normalizedUrl: "https://www.instagram.com/reel/example",
      sourceHash: "abc123",
    };

    const first = store.createOrGet(input);
    const second = store.createOrGet(input);

    expect(first.created).toBe(true);
    expect(second.created).toBe(false);
    expect(second.job.id).toBe(first.job.id);

    store.setDisplayTitle(first.job.id, "AI-generated title");
    expect(store.get(first.job.id)?.displayTitle).toBe("AI-generated title");
  });

  it("recovers interrupted jobs", () => {
    const store = new JobStore(":memory:");
    stores.push(store);
    const ownerUserId = store.createUser("owner-two", "hash").id;
    const { job } = store.createOrGet({
      ownerUserId,
      sourceUrl: "https://fb.watch/example",
      normalizedUrl: "https://fb.watch/example",
      sourceHash: "def456",
    });
    expect(store.claimNext()?.id).toBe(job.id);
    expect(store.get(job.id)?.status).toBe("downloading");

    store.recoverInterruptedJobs();
    expect(store.get(job.id)?.status).toBe("queued");
  });

  it("deletes an account and its owned processing records", () => {
    const store = new JobStore(":memory:");
    stores.push(store);
    const user = store.createUser("temporary-owner", "hash");
    const { job } = store.createOrGet({
      ownerUserId: user.id,
      sourceUrl: "https://www.instagram.com/reel/temporary",
      normalizedUrl: "https://www.instagram.com/reel/temporary",
      sourceHash: "temporary123",
    });

    expect(store.deleteUser(user.username)).toBe(true);
    expect(store.getUserByUsername(user.username)).toBeUndefined();
    expect(store.get(job.id)).toBeNull();
  });

  it("stores selected comments with a capture", () => {
    const store = new JobStore(":memory:");
    stores.push(store);
    const ownerUserId = store.createUser("owner-three", "hash").id;
    const { job } = store.createOrGet({
      ownerUserId,
      sourceUrl: "https://www.instagram.com/reel/comments",
      normalizedUrl: "https://www.instagram.com/reel/comments",
      sourceHash: "comments123",
    });
    const capture = store.createCapture({
      job,
      sourceType: "video",
      sourceId: "comments",
      platform: "instagram",
      title: "A commented capture",
      creator: "creator",
      creatorUrl: null,
      description: null,
      transcript: "Transcript",
      sourceLanguage: "en",
      translatedTranscript: null,
      translationLanguage: null,
      comments: [
        {
          author: "viewer",
          text: "Save this place",
          likeCount: 12,
          isPinned: false,
        },
      ],
      analysis: {
        title: "A commented capture",
        synopsis: "Synopsis",
        whyUseful: null,
        takeaways: ["Seller A sells lamps."],
        topics: ["travel"],
        entities: [],
        recommendations: [],
        claimsNeedingVerification: [],
        evidence: [],
        classification: {
          primaryDomain: "Travel",
          country: "Portugal",
          city: "Lisbon",
          subcategory: "Restaurants",
          secondaryTopics: [],
          confidence: 0.9,
        },
      },
      publishedAt: null,
      durationSeconds: 30,
      notePath: "Social Knowledge/commented.md",
      assets: [],
    });

    expect(capture?.comments).toEqual([
      {
        author: "viewer",
        text: "Save this place",
        likeCount: 12,
        isPinned: false,
      },
    ]);
    expect(store.listCaptures({ limit: 10 }).captures[0]?.comments).toEqual([]);

    store.replaceCaptureAnalysis(
      capture!.id,
      {
        title: "Updated seller guide",
        synopsis: "A clearer synopsis.",
        whyUseful: "Use this as a sourcing shortlist.",
        takeaways: ["Seller A sells lamps."],
        topics: ["shopping"],
        entities: [],
        recommendations: [],
        claimsNeedingVerification: [],
        evidence: [],
        classification: {
          primaryDomain: "Travel",
          country: "Portugal",
          city: "Lisbon",
          subcategory: "Restaurants",
          secondaryTopics: [],
          confidence: 0.9,
        },
      },
      "Social Knowledge/updated.md",
    );
    expect(store.getCapture(capture!.id)?.analysis.takeaways).toEqual([
      "Seller A sells lamps.",
    ]);
    expect(store.get(job.id)?.displayTitle).toBe("Updated seller guide");

    store.assignClassification(capture!.id, capture!.analysis.classification);
    const leaf = store.libraryAssignment(capture!.id)!;
    expect(
      store.libraryBreadcrumb(leaf.nodeId).map((node) => node.label),
    ).toEqual(["Travel", "Portugal", "Lisbon", "Restaurants"]);
    const manualTarget = store
      .libraryTree()
      .find((node) => node.label === "Learning")!;
    store.moveCapture(capture!.id, manualTarget.id);
    store.assignClassification(capture!.id, capture!.analysis.classification);
    expect(store.libraryAssignment(capture!.id)?.nodeId).toBe(manualTarget.id);
    const designNode = store
      .libraryTree()
      .find((node) => node.label === "Home & Design")!;
    store.moveCapture(capture!.id, designNode.id);
    // Taxonomy labels are tokenized, not substring-matched: "des" must not
    // accidentally match the "design" part of Home & Design.
    expect(store.searchKnowledge(ownerUserId, "des", 10)).toEqual([]);
    expect(
      store.searchKnowledge(ownerUserId, "me brief bulleted list", 10),
    ).toEqual([]);
  });

  it("creates turns idempotently, enforces one active attempt, and retries without duplicating the user", () => {
    const store = new JobStore(":memory:");
    stores.push(store);
    const user = store.createUser("chat-user", "hash");
    const conversation = store.createConversation(user.id)!;
    const requestId = crypto.randomUUID();
    const first = store.beginConversationTurn(
      user.id,
      conversation.id,
      "Where should I eat?",
      requestId,
    );
    expect(
      store.beginConversationTurn(
        user.id,
        conversation.id,
        "ignored duplicate",
        requestId,
      ),
    ).toMatchObject({ assistantId: first.assistantId, existing: true });
    expect(() =>
      store.beginConversationTurn(
        user.id,
        conversation.id,
        "Another question",
        crypto.randomUUID(),
      ),
    ).toThrow("conversation_busy");
    store.failConversationAttempt(
      user.id,
      conversation.id,
      first.assistantId,
      "failed",
      "provider_error",
    );
    const retry = store.beginConversationRetry(
      user.id,
      conversation.id,
      first.assistantId,
      crypto.randomUUID(),
    );
    const messages = store.getConversation(user.id, conversation.id)!.messages;
    expect(messages.filter((message) => message.role === "user")).toHaveLength(
      1,
    );
    expect(retry.userMessageId).toBe(first.userMessageId);
    expect(() =>
      store.beginConversationRetry(
        user.id,
        conversation.id,
        first.assistantId,
        crypto.randomUUID(),
      ),
    ).toThrow("conversation_busy");
  });

  it("scopes source deduplication and archive reads to each owner", () => {
    const store = new JobStore(":memory:");
    stores.push(store);
    const first = store.createUser("first-owner", "hash"),
      second = store.createUser("second-owner", "hash");
    const source = {
      sourceUrl: "https://instagram.com/reel/shared",
      normalizedUrl: "https://instagram.com/reel/shared",
      sourceHash: "shared",
    };
    const one = store.createOrGet({ ownerUserId: first.id, ...source }),
      two = store.createOrGet({ ownerUserId: second.id, ...source });
    expect(one.job.id).not.toBe(two.job.id);
    expect(store.list(first.id).map((job) => job.id)).toEqual([one.job.id]);
    expect(store.getOwned(first.id, two.job.id)).toBeNull();
  });

  it("stores provider credentials and task selections independently per owner", () => {
    const store = new JobStore(":memory:");
    stores.push(store);
    const first = store.createUser("ai-owner", "hash");
    const second = store.createUser("other-ai-owner", "hash");

    store.saveAiProviderConnection(
      first.id,
      "openai",
      "openai-secret",
      "oa…key",
    );
    store.saveAiProviderConnection(
      first.id,
      "cerebras",
      "cerebras-secret",
      "cb…key",
    );
    expect(
      store.aiProviderConnections(first.id).map(({ provider }) => provider),
    ).toEqual(["cerebras", "openai"]);
    expect(store.aiProviderConnections(second.id)).toEqual([]);

    const selections = store.saveAiTaskSelections(first.id, {
      transcriptionProvider: "openai",
      transcriptionModel: "transcribe-model",
      analysisProvider: "cerebras",
      analysisModel: "analysis-model",
    });
    expect(selections).toMatchObject({
      transcriptionProvider: "openai",
      transcriptionModel: "transcribe-model",
      analysisProvider: "cerebras",
      analysisModel: "analysis-model",
    });
    expect(store.aiTaskSelections(second.id)).toEqual({
      askProvider: null,
      askModel: null,
      askThinkingLevel: null,
      transcriptionProvider: null,
      transcriptionModel: null,
      analysisProvider: null,
      analysisModel: null,
      analysisThinkingLevel: null,
      updatedAt: null,
    });

    expect(store.deleteAiProviderConnection(first.id, "openai")).toBe(true);
    expect(store.aiProviderConnection(first.id, "openai")).toBeUndefined();
    expect(store.aiProviderConnection(first.id, "cerebras")).toBeDefined();
  });

  it("snapshots task selections on jobs and rebinds them on retry", () => {
    const store = new JobStore(":memory:");
    stores.push(store);
    const owner = store.createUser("snapshot-owner", "hash");
    const created = store.createOrGet({
      ownerUserId: owner.id,
      sourceUrl: "https://instagram.com/reel/snapshot",
      normalizedUrl: "https://instagram.com/reel/snapshot",
      sourceHash: "snapshot",
      transcriptionProvider: "openai",
      transcriptionModel: "transcribe-v1",
      analysisProvider: "cerebras",
      analysisModel: "analyze-v1",
      analysisThinkingLevel: "high",
    }).job;
    expect(created).toMatchObject({
      transcriptionProvider: "openai",
      transcriptionModel: "transcribe-v1",
      analysisProvider: "cerebras",
      analysisModel: "analyze-v1",
      analysisThinkingLevel: "high",
      aiProvider: "cerebras",
    });

    store.database
      .prepare("UPDATE jobs SET status='failed' WHERE id=?")
      .run(created.id);
    expect(
      store.retry(created.id, {
        transcriptionProvider: "openai",
        transcriptionModel: "transcribe-v2",
        analysisProvider: "openai",
        analysisModel: "analyze-v2",
        analysisThinkingLevel: null,
      }),
    ).toBe(true);
    expect(store.get(created.id)).toMatchObject({
      transcriptionModel: "transcribe-v2",
      analysisProvider: "openai",
      analysisModel: "analyze-v2",
      analysisThinkingLevel: null,
      aiProvider: "openai",
    });
  });

  it("adds thinking to an existing task-selection table before reading it", () => {
    const directory = mkdtempSync(join(tmpdir(), "social-knowledge-db-"));
    const filename = join(directory, "selection-migration.sqlite3");
    try {
      const legacy = new Database(filename);
      legacy.exec(`
        CREATE TABLE users(id TEXT PRIMARY KEY,username TEXT NOT NULL UNIQUE,password_hash TEXT NOT NULL,role TEXT NOT NULL,created_at TEXT NOT NULL);
        CREATE TABLE ai_task_selections(user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,transcription_provider TEXT,transcription_model TEXT,analysis_provider TEXT,analysis_model TEXT,updated_at TEXT NOT NULL);
        INSERT INTO users VALUES('user-1','legacy-selection','hash','admin','2026-01-01T00:00:00.000Z');
        INSERT INTO ai_task_selections VALUES('user-1','openai','gpt-4o-mini-transcribe','openai','gpt-5-mini','2026-01-01T00:00:00.000Z');
      `);
      legacy.close();

      const migrated = new JobStore(filename);
      expect(migrated.aiTaskSelections("user-1")).toMatchObject({
        transcriptionProvider: "openai",
        transcriptionModel: "gpt-4o-mini-transcribe",
        analysisProvider: "openai",
        analysisModel: "gpt-5-mini",
        analysisThinkingLevel: null,
      });
      expect(migrated.aiProviderConfiguration("user-1", "openai")).toEqual({
        transcriptionModel: "gpt-4o-mini-transcribe",
        analysisModel: "gpt-5-mini",
        thinkingLevel: null,
      });
      migrated.close();
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("does not create task assignments for a newly connected provider on restart", () => {
    const directory = mkdtempSync(join(tmpdir(), "social-knowledge-db-"));
    const filename = join(directory, "no-auto-assign.sqlite3");
    try {
      const first = new JobStore(filename);
      const user = first.createUser("new-provider", "hash");
      first.saveAiProviderConnection(user.id, "openai", "encrypted", "sk…test");
      first.close();

      const restarted = new JobStore(filename);
      expect(restarted.aiTaskSelections(user.id)).toMatchObject({
        transcriptionProvider: null,
        analysisProvider: null,
      });
      expect(
        restarted.aiProviderConfiguration(user.id, "openai"),
      ).toBeUndefined();
      restarted.close();
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("migrates legacy provider rows and job routing without losing secrets", () => {
    const directory = mkdtempSync(join(tmpdir(), "social-knowledge-db-"));
    const filename = join(directory, "legacy.sqlite3");
    try {
      const legacy = new Database(filename);
      legacy.exec(`
        CREATE TABLE users(id TEXT PRIMARY KEY,username TEXT NOT NULL UNIQUE,password_hash TEXT NOT NULL,role TEXT NOT NULL,created_at TEXT NOT NULL);
        CREATE TABLE jobs(id TEXT PRIMARY KEY,owner_user_id TEXT NOT NULL REFERENCES users(id),source_url TEXT NOT NULL,normalized_url TEXT NOT NULL,source_hash TEXT NOT NULL,user_note TEXT,status TEXT NOT NULL,attempts INTEGER NOT NULL DEFAULT 0,error TEXT,result_note_path TEXT,created_at TEXT NOT NULL,updated_at TEXT NOT NULL,next_attempt_at TEXT NOT NULL,error_code TEXT,error_detail TEXT,display_title TEXT,ai_provider TEXT CHECK(ai_provider IN ('openai','cerebras')),UNIQUE(owner_user_id,source_hash));
        CREATE TABLE job_events(id TEXT PRIMARY KEY,job_id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,status TEXT NOT NULL,message TEXT,created_at TEXT NOT NULL);
        CREATE TABLE ai_provider_connections(user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,provider TEXT NOT NULL CHECK(provider IN ('openai','cerebras')),encrypted_payload TEXT NOT NULL,status TEXT NOT NULL,key_hint TEXT NOT NULL,verified_at TEXT NOT NULL,created_at TEXT NOT NULL,updated_at TEXT NOT NULL);
        INSERT INTO users VALUES('user-1','legacy','hash','admin','2026-01-01T00:00:00.000Z');
        INSERT INTO ai_provider_connections VALUES('user-1','openai','encrypted-secret','verified','sk…1234','2026-01-01T00:00:00.000Z','2026-01-01T00:00:00.000Z','2026-01-01T00:00:00.000Z');
        INSERT INTO jobs VALUES('job-1','user-1','https://example.com','https://example.com','hash',NULL,'complete',1,NULL,NULL,'2026-01-01T00:00:00.000Z','2026-01-01T00:00:00.000Z','2026-01-01T00:00:00.000Z',NULL,NULL,NULL,'openai');
        INSERT INTO job_events VALUES('event-1','job-1','queued','Legacy event','2026-01-01T00:00:00.000Z');
      `);
      legacy.close();

      const migrated = new JobStore(filename);
      expect(migrated.aiProviderConnectionSecret("user-1", "openai")).toEqual({
        provider: "openai",
        status: "verified",
        encryptedPayload: "encrypted-secret",
      });
      expect(migrated.aiTaskSelections("user-1")).toMatchObject({
        transcriptionProvider: "openai",
        transcriptionModel: null,
        analysisProvider: "openai",
        analysisModel: null,
      });
      expect(migrated.get("job-1")).toMatchObject({
        transcriptionProvider: "openai",
        analysisProvider: "openai",
        aiProvider: "openai",
      });
      expect(migrated.events("job-1")).toMatchObject([
        { id: "event-1", message: "Legacy event", failureCode: null },
      ]);
      migrated.close();
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("handles hyphenated, punctuated, and takeaway-only inbox searches without FTS5 syntax errors", () => {
    const directory = mkdtempSync(join(tmpdir(), "social-knowledge-fts-"));
    const store = new JobStore(join(directory, "db.sqlite3"));
    try {
      const owner = store.createUser("fts-owner", "hash", "admin");
      const { job } = store.createOrGet({
        ownerUserId: owner.id,
        sourceUrl: "https://www.instagram.com/reel/clean-fragrances/",
        normalizedUrl: "https://www.instagram.com/reel/clean-fragrances/",
        sourceHash: "hash-clean-fragrances",
      });
      store.createCapture({
        job,
        platform: "instagram",
        sourceType: "video",
        sourceId: "clean-fragrances",
        title: "7 Clean-Smelling Fragrances, from Musk Therapy to L’Immensité",
        creator: "creator",
        creatorUrl: null,
        description: null,
        transcript: "Short transcript",
        sourceLanguage: "en",
        translatedTranscript: null,
        translationLanguage: null,
        comments: [],
        analysis: {
          title: "7 Clean-Smelling Fragrances, from Musk Therapy to L’Immensité",
          synopsis: "Seven clean fragrance recommendations.",
          whyUseful: null,
          takeaways: [
            "Prada L’Homme — powdery hand soap.",
            "Byredo Mojave Ghost Absolu — soft floral.",
          ],
          topics: ["fragrance"],
          entities: [],
          recommendations: [],
          claimsNeedingVerification: [],
          evidence: [],
          classification: {
            primaryDomain: "Shopping & Products",
            country: null,
            city: null,
            subcategory: "Beauty",
            secondaryTopics: ["fragrance"],
            confidence: 0.9,
          },
        },
        publishedAt: null,
        durationSeconds: 74,
        notePath: `Social Knowledge/Users/${owner.id}/Captures/instagram-clean-fragrances.md`,
        assets: [],
      });

      expect(store.listCaptures({ userId: owner.id, search: "7 Clean-Smelling", limit: 10 }).captures).toHaveLength(1);
      expect(store.listCaptures({ userId: owner.id, search: "L'Immensité", limit: 10 }).captures).toHaveLength(1);
      expect(store.listCaptures({ userId: owner.id, search: "Missing: Clean-Smelling", limit: 10 }).captures).toHaveLength(0);
      expect(store.listCaptures({ userId: owner.id, search: "Mojave Ghost", limit: 10 }).captures).toHaveLength(1);
      expect(store.listCaptures({ userId: owner.id, search: "--- ::: ()", limit: 10 }).captures).toHaveLength(0);
    } finally {
      store.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
