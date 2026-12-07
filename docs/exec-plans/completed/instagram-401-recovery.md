# Recover Instagram downloads after a saved-session rejection

Status: complete (implementation and preview acceptance)
Owner: Stephen / Codex
Started: 2026-12-06

## Context

Recent Instagram submissions in production failed during download with HTTP
401. The deployed downloader could read video bytes from two of the same
Reels anonymously. The existing JSON parse fallback did not handle this
response, so the worker retried with the same saved session.

## Scope

Extend the existing Instagram fallback to terminal 401 errors from the
cookie-backed extractor. Use the existing Activity failure guidance and
Social sessions status. Verify the Shortcut receipt through success and
failure. The rollout follows the staging and production release process below.

## Acceptance criteria

- One anonymous attempt follows an Instagram 401 with uploaded or configured
  cookies while preserving source attribution, limits, and output handling.
- A rejected uploaded session needs attention. Anonymous success preserves
  the saved cookies and their last successful use time.
- A login-required result keeps the reconnect-and-retry guidance. Facebook,
  already-anonymous attempts, and unrelated errors retain their behavior.
- The Shortcut API distinguishes a queued job, an archived capture, and a
  terminal failure.

## Approach

Reuse the existing anonymous retry and saved-session status paths. Validate
with deterministic subprocess fixtures, repository checks, a Dokploy preview,
and permanent staging. Promote the verified staging SHA through the release PR.

## Progress

- [x] Confirm the failure and anonymous recovery from production.
- [x] Agree on the implementation and rollout scope with Stephen.
- [x] Pass regression, runtime smoke, and repository checks.
- [x] Verify the preview and Shortcut API receipts with isolated fixtures.

## Decisions

- 2026-12-06: Keep the current downloader version. The production probe
  recovered public video using the existing version.

## Verification

The three new regression cases failed before the patch. `npm run check` passed
all 695 tests with a canonical temporary directory on macOS and two Vitest
workers. The subprocess smoke passed with `--check-ytdlp --http-401` and with
`--check-ytdlp` for the original JSON case.

The [native preview for PR #93](https://github.com/stephenjoly/social-knowledge/pull/93)
passed the public smoke test. Its compiled worker processed isolated synthetic
Instagram and Facebook videos through FFmpeg, media archival, and Markdown
publication. The Shortcut API returned queued receipts, completed receipts
for both playable videos, and a terminal reconnect result for the login-required
fixture. The test removed its temporary data.

## Rollout

Record staging and production verification on the release PR. Check the exact
staging SHA and run the synthetic acceptance before promotion. Verify the
production SHA and a fresh online SQLite backup. Use the original submissions
to retry two diagnosed failures and check for playable video, the archive
entries, and completed receipts. Retry the remaining diagnosed jobs after
both checks pass.

## Risks and recovery

Retain the verified online SQLite backup and previous Dokploy release. Roll
back the application if the release breaks capture. A login-gated Reel may
still need a refreshed session. Preserve failed jobs for a later retry.
