# My Notes in the capture viewer

Status: implemented and tested locally for staging review
Owner: Codex
Started: 2026-12-13

## Context

Capture submission already stored one optional note in `jobs.user_note`.
The capture viewer omitted it, and Inbox search missed words found only there.

## Scope

- In the shared desktop and phone viewer, show **My Notes** on the Note tab
  after Bottom line. Offer Add note when empty and Edit when populated.
  Save and Cancel work inline. Keep a failed draft for retry. Saving an empty
  note clears it. Preserve line breaks and the current 2,000-character limit.
- Return `capture.userNote` as text or null from `GET /api/v1/captures/:id`.
  Accept `{ userNote: string | null }` at `PATCH /api/v1/captures/:id/user-note`.
  Only the signed-in owner may read or edit the linked job's note.
- Inbox, Ask and connected-app search match existing and edited notes. Ask
  distinguishes the owner's words from the creator's. Platform comments remain
  read-only under Details.
- Exclude returning the note field to connected apps, changes to ingestion,
  regeneration of previously published Markdown and changes to exports.

## Acceptance criteria

- A submitted note appears on reopen. Add, edit, cancel, retry and clear work
  on desktop and phone without changing comments, attribution or generated text.
- A unique term finds only the owner's capture. Edits and clearing remove old
  matches immediately. Existing notes work without resubmission.
- Reject invalid input and cross-account reads or writes. Keep drafts and
  late responses isolated when switching captures.

## Approach

Use the linked job as the single source of truth in `src/db.ts`. Build
the new search index transactionally from captures and their same-owner jobs.
Validate requests in `src/app.ts`. Extend the existing modal in
`web/pages/capture-detail.tsx` and refresh affected Inbox searches after saves.

## Progress

- [x] Inspect capture submission, detail, comments and search.
- [x] Confirm scope and implement the detail, edit and search contracts.
- [x] Implement the viewer and update the user guide.
- [x] Verify persistence, owner isolation, search and viewer behavior.

## Decisions

- 2026-12-13 — Stephen approved matching in Ask and connected apps too. Keep
  the connected-app response fields unchanged and label matched notes in Ask.
- Reuse the same search index for topic filters and text. The initial
  transaction builds `captures_fts_v3` from saved records even if the old
  index was complete. Older index tables on existing installations remain
  in place for compatibility. Note edits leave Activity timestamps alone.

## Verification

Synthetic SQLite, API, Ask and connected-app tests cover backfill, restart,
authorization, stale matches, failed writes and separation from comments.
All 18 Chromium viewer tests and all three My Notes WebKit tests passed,
including failed and delayed requests. WebKit rejects the existing clipboard
permission setup. Run `npm run check` and record CI and preview results on
the [tracking issue](https://github.com/stephenjoly/social-knowledge/issues/120)
or its linked draft PR.

## Risks and recovery

Keep the original job column intact and any search data rebuildable. A failed
save must leave the prior note and matching results intact. Reverting the
feature retains notes. Published Markdown can still include the earlier text.
