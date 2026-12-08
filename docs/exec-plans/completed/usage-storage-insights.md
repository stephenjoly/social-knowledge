# Show model spend and video storage insights

Status: completed
Owner: Codex
Started: 2026-12-08

## Context

Stephen approved the revised Usage & storage Pen.dev mockup, including separate spend tables and blue, orange, and teal chart colors. The existing ledger records task costs without model attribution. The archive records original file sizes and save events.

## Scope

Extend the existing account-scoped Settings tab on desktop and phone. Show recorded estimated USD by model and task, four weeks of additions among originals still saved, and current bytes and counts by resolution. Provider invoices, retroactive model attribution, and reconstruction of deleted media are outside scope.

## Acceptance criteria

- Spend by model and Spend by task are visible without opening a disclosure. Both reconcile to the known monthly estimate. Earlier entries appear under Model not recorded, and missing estimates are labeled.
- Storage counts each retained or published original once. The timeline uses the first recorded save date in the viewer's time zone. The resolution chart uses the shorter edge and includes Unknown.
- The release preserves existing SQLite data and ownership, and the charts have readable exact values on desktop and phone.

## Approach

Store provider and model on metered calls. Retain the shorter edge from the existing media probe and use saved-video events and published capture dates for the timeline. Aggregate owned originals from the same records used for the current storage total. Promote the accepted staging digest through Dokploy Compose.

## Progress

- [x] Revised design approved.
- [x] Application, migration, and fixtures implemented.
- [x] Local checks and browser acceptance passed.

## Decisions

- 2026-12-08. Keep earlier priced usage in the total and its task. Label the known subtotal when some activity could not be priced.
- 2026-12-08. Use the dimensions measured when preserving an original. Files without recorded dimensions still count in the Unknown group.

## Verification

The accounting, provider, saved-video, and media-processor tests passed. The full
`npm run check` passed with 797 tests and seven VPN supervisor checks. All three
Settings Playwright journeys passed. A synthetic browser review at 1440, 390,
and 320 pixels reconciled four model rows, 128 saved originals, and four weeks
of storage additions. Record staging and production acceptance in the release PR.

## Risks and recovery

Use additive migrations and keep old SQLite records readable. Verify an online backup and retain the previous image digest before promotion.
