# Reprocess recovery and AI prerequisite fixes

Status: completed (local implementation; release not authorized)
Owner: Foreman with backend and UI Workers
Started: 2026-12-06
Completed: 2026-12-07

## Context
Ship-readiness review reproduced two recovery defects: publication replay can overwrite a note edited during gallery publication, and persistent PID locks can strand recovery after container PID reuse. Reprocess also accepts a summary-only provider setup without its required OpenAI visual connection. Two introduced clipboard browser checks have ambiguous status selectors.

## Scope
User approved final state/byte guards, OS-managed per-manifest SQLite locks, five-second persisted publication retry eligibility, offline AI prerequisite validation, accurate existing-dialog guidance and clipboard assertions. Preserve media, transcripts, user notes, manual filing, backup/journal and CLI contracts. Keep the five geometry failures reproduced on staging separate.

## Acceptance criteria
- Later capture/note edits survive initial publication and recovery; applied journals verify without unnecessary note writes.
- Killing a lock owner releases its OS lock; live writers stay excluded and legacy ambiguous locks fail closed with safe operator guidance.
- Pending recovery neither repeats analysis nor starves other eligible work; repeated identical failures do not flood logs.
- Missing summary/visual connections or unreadable credentials are detected locally before processing; duplicates reuse the active run first.
- Regression, migration/isolation, full repository and affected desktop/mobile browser checks pass, with baseline failures reported separately.

## Approach
Shared contract /tmp/reprocess-fix-brief.md. Backend owns src and backend tests; UI owns web; foreman owns acceptance, synthetic fixture wiring, docs and integration. Retry eligibility is an additive private SQLite column. Lock files use a dedicated database connection, leaving the archive database available during slow work.

## Progress
- [x] Plan approved and ownership/contract written
- [x] Backend and UI fixes complete
- [x] Regression and browser acceptance complete
- [x] Full checks, final review and local checkpoints complete

## Decisions
- Work remains in the current feature worktree and local commits. No push, public preview, PR or deployment is authorized.
- Legacy ambiguous lock contents are preserved for operator inspection; no ownership is inferred from a reused PID.

## Verification
Focused Vitest fault/recovery, true child-process hard-stop, ownership and migration tests; npm run check; reprocess browser journeys and desktop/mobile copy checks with independent announcements; real FFmpeg with synthetic AI. Five existing geometry cases remain tracked separately.

## Risks and recovery
Keep credentials, filesystem paths and raw provider errors out of APIs and logs. Preserve original repair journals/backups and fail closed on uncertain state. Production requires a verified backup and separate explicit release authorization.

## Results
- Final `npm run check` passed: 689 tests across 62 files, both TypeScript checks, production build, documentation and site checks.
- Eleven affected Chromium journeys passed from a fresh disposable instance: the original six reprocess flows, visual-provider guidance on desktop and phone, operator-blocked recovery, and desktop/phone clipboard journeys. Reprocessing announcements are checked independently from Copy status.
- Real FFmpeg/HTTP/database/worker acceptance preserved the capture ID, original video digest, transcript, media assets and manual filing while publishing new analysis and frames. Synthetic credentials are locally encrypted and provider transports blocked; this is not a live-model accuracy evaluation.
- Runner-level child SIGKILL recovery completes without repeating analysis or replacing an already matching note (inode and timestamps unchanged). Legacy ambiguous locks remain intact; simulated operator correction permits recovery. Retry timing, event deduplication, queued-owner progress, credentials, migration and late-edit regressions pass.
- Final read-only review found no introduced P1/P2 defects. Runtime files were frozen before review; the subsequent two runner-level additions changed tests only.
- Local evidence logs: `/tmp/reprocess-fixes-evidence/`; screenshots: `artifacts/reprocess-fixes/`; review: `/tmp/reprocess-fix-final-review.md`. Five geometry failures reproduced on staging are recorded separately in `docs/tech-debt.md` and were not weakened or included in this patch.
- All changes are local. Nothing was pushed, publicly hosted or deployed. Production state and credentials were not accessed.

## Local review
Review URL: http://127.0.0.1:4187/app on the workspace host only. It has disposable synthetic data and no external provider transport. Use the existing synthetic review account; no real account or archive is involved. Recreate it with `npm run build` and `npx tsx scripts/reprocess-review-server.ts` with FFmpeg/ffprobe on PATH.

1. Open **Frame selection — synthetic demo**, choose **Reprocess video** and confirm. Close/reopen or refresh; Activity preserves the background run.
2. On completion, **View frames** shows the new gallery on the same capture.
3. **Frame selection — synthetic long demo** intentionally fails its first authored AI review. **Try again** completes a new numbered run.
4. **Three useful bag accessories — synthetic demo** demonstrates missing saved media. The provider and operator-state screenshots show the corresponding existing dialog and Activity designs; deterministic API and browser tests cover these states without modifying account credentials.
