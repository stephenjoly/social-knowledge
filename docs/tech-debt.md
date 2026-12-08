# Technical debt

Track only specific, evidenced deficiencies that are intentionally deferred. This is not a feature wishlist.

Each entry should name the affected area, evidence, impact, desired end state, and removal test. Delete entries when resolved; link to an active execution plan when work begins.

## Current items

### Verify staging push-hook deployment delivery

On 2026-12-08, merging #107 passed GitHub CI but did not enqueue a native staging
deployment, despite the Application's enabled push deployment setting. Acceptance
used an explicit supported Dokploy deployment of the exact staging SHA. The cause
was not established and automatic hook delivery was not proven. Production's
Compose owner intentionally uses explicit digest promotion and is unaffected.

Removal test: trace one authorized staging push through the GitHub/Dokploy hook
and queue, then verify the resulting live source identity without a manual deploy.

### Note-viewer scrollbar geometry acceptance

Local Chromium review on 2026-12-06 reproduced five failures on both staging
`07d5b14` and the reprocess branch: the Ask modal shell preservation case and
the four real-media viewport cases in `e2e/note-viewer-modal.spec.ts`. Opening
the dialog changes the measured available width by 15 px; phone root width is
375 px for a 390 px viewport. These are separate from the introduced clipboard
status-selector failures fixed in the reprocess recovery work.

Desired end state: preserve the approved modal composition and exact background
geometry consistently with the browser's scrollbar behavior. Removal test: all
five cases pass on desktop and phone without weakening their overflow or scroll
preservation assertions. Evidence was compared against an independently built
staging checkout; this item does not assert that the reprocess changes caused it.

### Diagnose intermittent Ask citation-format rejections

On 2026-10-22, PR64's real-model conversational acceptance hit `invalid_citation`
on two initial archive-summary turns after greeting and app help. Explicit retry
completed with valid sources, and the following explanation separated a cited
saved idea from the assistant's suggested checklist. The original rejected
structured outputs were not retained, so the exact mismatch is unproven; do not
attribute it to grouped citations or relax validation. Bounded diagnostic replays
had valid declared/inline source sets and no out-of-range markers.

Impact: a user can need Retry even when retrieval found useful evidence. Safe,
count-only validation diagnostics now record failed rule codes without recording
private content. Keep this item open until production captures the exact
mismatch and a reproduced format problem receives a narrowly validated correction.
Removal test: deterministic regression for the captured reason, retained rejection
of fabricated/foreign/out-of-range citations, and live multi-turn acceptance with
the affected model. See the [natural conversation plan](exec-plans/completed/ask-natural-conversation.md).

### PR preview storage isolation

Runtime inspection on 2026-09-27 found PR #31's Dokploy preview and permanent staging mounting the same named data, vault, and media volumes. Account mutations and migrations in the preview can therefore affect staging. Dokploy v0.29.2 inherits parent Application mounts; preview environment variables do not override them.

Desired end state: automatic PR previews with synthetic credentials and storage isolated from permanent staging and production. A dedicated mount-free preview Application remains a possible remediation. On 2026-09-27 the owner accepted updating PR #31 against the existing shared staging storage because it contains only demo accounts. This task-specific exception permits its deployment and demo acceptance; it does not establish storage isolation. Removal test: inspect a freshly created and redeployed preview's actual container mounts, then verify preview writes cannot affect staging. See the [completed account-settings plan](exec-plans/completed/2026-09-27-account-settings.md).

On 2026-10-22, PR #64 reused and enriched shared synthetic staging storage at the owner’s explicit request. Live GPT-5 testing exposed a second requirement of this exception: runtimes sharing encrypted provider records must share a compatible encryption key ring. PR64’s per-preview encryption fallback could not read a credential written by permanent staging, despite persisted verified status. The owner approved an explicit preview `AI_CREDENTIALS_KEY` matching staging’s effective key, retaining the old PR64 key in `AI_CREDENTIALS_PREVIOUS_KEYS`. Keep provider encryption stable independently of per-preview API tokens; do not overwrite saved provider credentials to repair a runtime key mismatch. See the [provider recovery plan](exec-plans/completed/ask-provider-recovery.md).

PR86 follow-up confirmed an old staging worker claimed a new-preview video job from the shared queue. Its exact-host storage override isolates this preview only; automatic isolation for every preview remains deferred.

### Creator bio links for demonstrated prints

Deferred at the owner’s request: retrieve a creator’s source-linked bio and identify original model-file links, with attribution and uncertainty. Keep this separate from extraction quality. Acceptance must distinguish original files from similar designs, preserve owner authorization and remote-input boundaries, and never silently substitute unrelated Printables results. No automatic search or downloads in the current pipeline.
