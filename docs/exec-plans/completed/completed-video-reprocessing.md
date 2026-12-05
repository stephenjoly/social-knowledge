# Completed-video reprocessing

Status: completed (local implementation; release not authorized)
Owner: Foreman with backend and UI workers
Started: 2026-12-05

## Context
The existing owner-scoped operator reanalysis engine can rebuild saved videos, but the app only retries failed ingestion jobs. User approved the local mock-up and implementation plan.

## Scope
Single completed-video reprocessing, durable owner-scoped runs, shared worker scheduling, recovered publication, capture/Frames controls, Activity/sidebar progress. Preserve original media, transcript, user note and manual filing. No bulk action, downloads, retranscription, cancel/undo UI or production rollout.

## Acceptance criteria
- Duplicate requests share one active run; wrong-owner access cannot disclose records.
- Current capture remains readable until publication; failure and stale-state rejection preserve prior content.
- Interrupted analysis requires explicit retry; publication recovery reuses the existing durable journal without repeating paid analysis.
- Real stages and safe logs distinguish run number from stage retry attempts.
- Approved desktop/mobile flow works through real local API, database, worker and frame extraction with synthetic media and deterministic AI.

## Approach
Backend worker owns src and backend tests; UI worker owns web; foreman owns fixtures, browser tests, documentation and integration. Shared API contract is in /tmp/video-reprocess-implementation-brief.md during implementation. Additive run/event tables; original capture job remains complete. Current provider selections are snapshotted per run.

## Progress
- [x] Design and plan approved
- [x] Workers assigned with disjoint ownership
- [x] Backend and UI implemented
- [x] End-to-end local fixture and browser acceptance
- [x] Final checks, local checkpoint and handoff

## Decisions
- 2026-12-05: Local-only implementation and synthetic review. User forbids publishing new branches, PRs and external previews. This overrides repository default push workflow.
- 2026-12-05: Prior demo-only takedown is authorized separately; repository remains public by user choice. Historical commit exposure must be reported honestly.

## Verification
Focused ownership/migration/recovery tests; npm run check; Chromium desktop1280x800 and mobile390x844; a saved synthetic video through real FFmpeg and durable reanalysis, with model boundary mocked and clearly reported.

## Risks and recovery
Keep private manifests and backups out of responses/source control. Preserve existing journal and stale-state checks, prevent duplicate active runs in SQLite, and share ingestion concurrency. No automatic archive rewrite or production migration is performed by this task.

## Results
- Final full repository check passed: 673 tests across 61 files, both TypeScript checks, build, documentation and site checks. Includes three UI regressions for honest publication-failure messaging.
- Six Chromium journeys passed: confirmation/success/Frames, failure/retry, missing media, close/refresh/Activity persistence, mobile geometry/focus, and missing-AI guidance (HTTP prerequisite response intercepted for that UI state).
- Real FFmpeg fixture traversed HTTP, SQLite, shared worker, reanalysis journal and gallery publication with deterministic synthetic AI. Capture ID, original video SHA, transcript, assets and manual filing stayed intact.
- Review found a planning snapshot race; fixed by binding the queued note digest to the exact journal note bytes after source hashing, before analysis. Regression demonstrates preservation and zero model calls.
- Local screenshots: artifacts/reprocess-implementation/. No external preview, push or production change.

## Local review
Run `npm run build`, then `npx tsx scripts/reprocess-review-server.ts` with FFmpeg/ffprobe available. Open http://127.0.0.1:4187/app using the existing synthetic review account. This creates disposable synthetic data only and blocks external model requests.

1. Open **Frame selection — synthetic demo**, choose **Reprocess video**, review confirmation and confirm.
2. Close the note or refresh. Activity and the processing indicator retain the background run.
3. Reopen the same capture after completion, then choose **View frames**.
4. **Frame selection — synthetic long demo** intentionally fails its first AI review; **Try again** starts a new run and succeeds.
5. **Three useful bag accessories — synthetic demo** demonstrates the missing saved-video state.

The additive schema creates no runs for existing captures. Production requires a separately reviewed backup and explicit release authorization.

## Separate demo takedown
The prior public design PR was closed, its remote branch deleted, and the Dokploy preview removed. Cache purges were requested. Historical immutable public GitHub commit content remains accessible; this is not a claim of complete historical removal. No repository visibility change was authorized.
