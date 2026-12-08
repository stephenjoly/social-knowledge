# Show account AI usage and video storage

Status: completed
Owner: Codex
Started: 2026-12-07

## Context

Stephen approved Pen.dev concept A, a dedicated **Usage & storage** tab in the existing Settings popup. Account-owned saved videos already have persisted sizes. AI providers report usage as requests finish, and the app has no historical usage ledger.

## Scope

Show estimated USD spend for the viewer’s current calendar month, with transcription time, analysis runs, and completed Ask AI replies. Show the current recorded size and count of saved original videos, including originals retained during pending or failed analysis. Use the existing desktop modal and full-screen phone layout. Provider invoices, historical cost backfill, quotas, and media management are outside this change.

## Acceptance criteria

- Members and administrators open **Settings → Usage & storage**, including via `?settings=usage`, and see only their account’s figures. The selected tab is visible on phones.
- Model usage, cached tokens, and measured transcription time support the estimate. Missing usage or pricing preserves task quantities where known and displays an unavailable estimate.
- The view distinguishes no recorded AI use from unavailable spend. It counts each recorded original once across retained and published media, with an explicit empty video state.
- Unauthenticated reads fail. Switching tabs or closing Settings keeps its existing navigation, focus, and unsaved-change behavior.

## Approach

Add an owner-scoped, additive SQLite ledger with time, task quantity, and estimated cost. Meter existing provider responses and streaming terminal usage, using checked-in public list rates. Connection tests contribute spend. Reuse viewer-local date helpers, existing storage metadata, and shared Settings sections through one session-only endpoint.

## Progress

- [x] Reviewed and selected the design.
- [x] Account-scoped accounting and aggregate endpoint.
- [x] Settings panel and synthetic desktop/phone acceptance.

## Decisions

- 2026-12-07: Show costs for usage recorded by Social Knowledge. Store estimates at the rate used when recording, and distinguish an unpriced request from zero cost.

## Verification

`npm run check` passed with 740 tests. Focused Playwright acceptance passed all three Settings journeys, including the selected phone tab after fonts load. The seeded browser review covers populated usage and retained video storage.

## Risks and recovery

The schema addition requires no data rewrite. Missing provider usage leaves an unpriced entry when a response was received. An accounting write failure does not retry a paid request or interrupt its result.
