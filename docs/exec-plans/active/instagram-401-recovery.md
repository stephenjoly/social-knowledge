# Recover Instagram downloads after a saved-session rejection

Status: active
Owner: Stephen / Codex
Started: 2026-12-06

## Context

Fifteen recent Instagram submissions in production failed during download with
HTTP 401. The deployed downloader could read video bytes from two of the same
Reels anonymously. The existing fallback handles an authenticated JSON parse
failure. The worker currently retries this 401 with the same saved session.

## Scope

Extend the Instagram fallback to terminal 401 errors from the cookie-backed
extractor. Use existing Activity failure guidance and Social sessions status.
Verify the existing Shortcut receipt through success and failure. Recover the
diagnosed production jobs after staging acceptance and a verified backup.
Platform support for YouTube and TikTok is a later release.

## Acceptance criteria

- One anonymous attempt follows an Instagram 401 with uploaded or configured
  cookies. It preserves source attribution, limits, and output handling.
- A rejected uploaded session needs attention. Anonymous success keeps the
  saved cookies and their last successful use time.
- A login-required anonymous result retains the reconnect-and-retry guidance.
  Facebook, already-anonymous attempts, and unrelated errors keep their
  existing behavior.
- The Shortcut receipt distinguishes a queued job, an archived capture, and
  a terminal failure.
- In production, two previously failed Reels produce verified video and archive
  entries before the remaining diagnosed jobs are retried.

## Approach

Reuse the existing anonymous retry and saved-session status paths. Validate with
deterministic subprocess fixtures, repository checks, a Dokploy preview, and
permanent staging. Promote the verified staging SHA through the release PR.
Retry via the account-owned submission endpoint using the original links and
confirm the worker completed each job.

## Progress

- [x] Confirm the failure and anonymous recovery from production.
- [x] Agree on implementation and rollout scope with Stephen.
- [ ] Pass regression, runtime smoke, and repository checks.
- [ ] Verify the preview, staging, and Shortcut receipts.
- [ ] Promote to production and verify recovery.

## Decisions

- 2026-12-06: Keep the current downloader version. The production probe isolated
  the failure to the saved-session path and recovered on the existing version.

## Verification

Run the downloader tests and `npm run check`. Run
`node scripts/verify-instagram-fallback.mjs --check-ytdlp --http-401` and repeat
without `--http-401` for the JSON case. Verify success and failure through the
Shortcut receipt API and validate production media after promotion.

## Risks and recovery

Retain the verified online SQLite backup and previous Dokploy release. Roll
back the application if the release breaks capture. A login-gated Reel may
still need a refreshed session. Preserve failed jobs for a later retry.
