# Keep a saved video when analysis fails

Status: complete (implementation and preview acceptance)
Owner: Stephen / Codex
Started: 2026-12-07

## Context

A production Reel downloaded successfully and exhausted its attempts at the
visual verification item limit. Video publication currently follows AI
analysis, so Activity has a failed link while the archive has no video.

## Scope

Persist the validated source video on the media volume after media preparation
and before transcription or analysis. Activity's existing capture details
show the saved video. A terminal analysis failure shows **Video saved ·
Analysis needs attention** and offers **Retry analysis**. Retry rebuilds
processing files from the saved video. The completed capture and its note
appear in Inbox and Library.

The change covers capture recovery for existing platforms. Visual analysis
limits, new source platforms, and on-device Shortcut changes are outside this
release.

## Acceptance criteria

- A failed analysis leaves an owner-accessible video after a service restart
  and scratch cleanup. An owner can play and seek in Activity.
- A retry of that job uses the durable video and its source metadata. A
  successful retry publishes the normal capture against the same video file.
- The owner sees a truthful saved-video flag in Activity and Shortcut
  receipts. Playback requires the owner's browser session.
- Older failed jobs and jobs without valid retained files can use the normal
  download path. Existing completed captures retain their media and playback.

## Approach

Use an additive, owner-scoped download record for validated media metadata.
Publish the file atomically before recording its availability. Claim retries
with a saved video at media preparation. Use the existing archive directory
and Range streaming contract. Verify the worker, migration, API, and Activity
against disposable data, then open a PR targeting staging.

## Progress

- [x] Confirm the production failure and agree on the recovery behavior.
- [x] Implement and verify durable video, retry, and owner-scoped playback.
- [x] Verify Activity at desktop and phone widths and in the native PR preview.

## Decisions

- 2026-12-07: Use Activity for videos that still need analysis. Use the normal
  capture record once analysis and publication complete.

## Verification

After review hardening, final QA passed `npm run check` (65 test files,
730 tests). The saved-video integration test covered restart, cross-owner
access, Range playback, missing and symlinked files, and publication against
the same saved file. The synthetic Playwright run
(`SAVED_VIDEO_REVIEW=true npx tsx scripts/ui-e2e.ts e2e/saved-video.spec.ts`)
passed at desktop and phone widths, verifying Activity playback, seeking,
and the retry receipt.

The [native preview for PR #99](https://github.com/stephenjoly/social-knowledge/pull/99)
passed the public smoke test. The signed-in `demo-member` played the saved
video and sought through it in Activity, receiving a private byte-range
response.

The review hardening pass covered the Activity log allowlist, RFC 9110 Range
clamping, error cause preservation, deduplication cleanup, and a
production-shaped SQLite migration test.

Live browser QA caught a desktop inspector overflow with a saved video.
The fix in `web/activity.css` keeps the expanded **Show timing and logs**
section reachable on desktop, with coverage in `e2e/saved-video.spec.ts`.
Live QA verified the `Processing media · Video saved` log entry, RFC 9110
past-EOF Range clamping (`206`), and invalid Range rejection (`416`).

## Rollout

Merge [PR #99](https://github.com/stephenjoly/social-knowledge/pull/99) into
`staging`. Verify the exact deployed SHA, SQLite migration, and saved-video
journey on permanent staging. Take and verify an online production SQLite
backup before promoting `staging` to `main` through the release PR. Verify
the production SHA, migration, and capture flow, then retry
`12e5512d-d594-4acc-b4fe-44e42f3a1d2a`. The first retry needs a fresh
download; confirm the capture publishes or, if analysis still fails, that
the saved video is playable in Activity. Permanent staging verification
and production rollout are pending.

## Risks and recovery

The prior runtime can ignore the additive download records. Keep the SQLite
backup and media volume across promotion and rollback. A missing retained file
falls back to the original source on retry.
