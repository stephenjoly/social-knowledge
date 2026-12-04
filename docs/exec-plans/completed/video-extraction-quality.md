# Video extraction quality and truthful processing logs

Status: completed implementation and preview acceptance; production rollout remains separately gated. User directed this refinement on 2026-12-04.

## Scope and acceptance
Continue the approved video-understanding implementation. User's real capture missed the visibly demonstrated second desk hook. Trace the actual queued job and deployed worker, not just an isolated model run. Verify sampled/retained/observed timestamps and repeatedly test the exact reel through the intended pipeline. Improve temporal sampling when evidence justifies it (bounded denser sampling for short clips plus conservative similarity suppression), preserve distinct items and numbered sequences, and fail or revisit missing evidence instead of confidently asserting absent items.

Remove automatic similar-print discovery from this workflow. Creator bio/source-link discovery is deferred to its own scoped ticket. Improve safe processing logs to describe actual extraction milestones/counts and label overall job run numbers unambiguously; do not suggest each step was attempted twice. Existing Activity/capture screens only, no layout/design changes. Existing production rollout/bulk changes exclusion remains.

## Ownership
Parent: runtime/queue diagnosis, integration, resource-search removal, exact-reel end-to-end evaluation, docs and final checks.
Worker logging: src/activity.ts, web/pages/activity.tsx, associated tests; text/behavior only. Agree bounded progress message contract with parent before edits.
Worker extraction: initially read-only assessment of sampler/observer completeness and numbered-item omissions, independent from runtime diagnosis; no edits until cause established.

## Verification
Regression tests at affected boundaries; full npm run check. Verify actual worker implementation in preview, queued job provenance and all three items over repeated real runs. One preview link with meaningful actual-reel acceptance evidence; synthetic fixtures only test presentation. Do not put private media/credentials into source or logs.

## Confirmed cause and approved isolation
Permanent staging’s old worker claimed the failed preview job through shared SQLite. Missing videoUnderstanding metadata confirms it never exercised this PR’s observer. The owner approved PR86-only queue/storage isolation and copying only the review account configuration in-place. Dokploy v0.30.8 shares previewEnv globally, so an exact-host operator file selects the approved subdirectories before worker startup. See deployment model for rollback; no production or other-preview writes.

## Implementation and decisions
- 2 fps for clips through 120 seconds; 1 fps longer. Existing conservative pixel/tile deduplication, anchors and processing budgets remain. Exact-reel extraction retains all 34 candidates; deduplication does not drop a numbered segment.
- Numbered observations require visual evidence. Possible duplicates with the same explicit marker and overlapping verified frames receive a bounded identity check; only positive visual confirmation merges them. Distinct physical components remain separate observations, grouped by section in summary takeaways. Three demonstrations need not imply exactly three raw observations.
- Batch limitations include their time range; summary instructions resolve local uncertainty against other batches. The repeated-name takeaway deletion found in review is fixed with same-name, overlapping-name and overflow regressions.
- Audio/progress messages are controlled tokens, independently validated for API/UI display. Overall job run numbers remain distinct from per-stage work and manual retry counts. Terminal event timestamps bound completed timings even after later reanalysis or metadata updates.
- Similar-print discovery is removed from runtime. Creator bio retrieval remains deferred.

## Actual acceptance evidence
The exact supplied reel was downloaded through the isolated HTTP queue and archived. Its job exists only in PR86's database, and the original shared capture is preserved. Three final independent dry-run analyses of that archived reel all passed: 34/34 observed frames, music-only audio, unrelated lyrics, positive bottle/desk-hook/multi-bag functions, all numbered sections, and no resource-search suggestions. All three selected representative timestamps 6, 11.5 and 16.5 seconds. Direct inspection of 11.5 seconds confirms the blue desk-edge clamp and bag attachment.

The third reviewed manifest was applied only to the isolated preview capture, preserving the original and rollback state. Browser acceptance passed on the actual capture and the separately labeled synthetic fixture; the actual test checks the persisted observations, safe queued logs, desktop/mobile note, and Activity overall-run copy. Production and bulk archives were not modified. Archived media and private evaluation artifacts remain outside git.

## Review script and recovery
Preview: https://preview-social-knowledge-staging-y3qjds-0s0l86.staging.stephenjoly.net/app

1. Sign in with the existing `video-review-pr86` account; isolation requires a fresh session. The default demo-member account does not own these captures.
2. In Inbox, open **Three 3D-Printed Bag Accessories: Bottle Carrier, Desk Hanger and Carrying Handle**. Check takeaways for 1/3, 2/3 and 3/3 and their timestamped evidence.
3. Open Activity, select the actual reel and expand **Show timing and logs**. Check sampled/retained counts, observation through 34/34, audio and **Overall job run 1**. Historical queue logs describe the original run; reanalysis does not rewrite that history.
4. **Three useful bag accessories — synthetic demo** is a separate presentation fixture. Existing capture Note and Activity inspector are the matching screens; no design/layout changes were requested.

The private applied manifest supports owner/capture-scoped rollback with the shipped CLI. Remove only PR86's matching override and redeploy to reverse queue isolation; retain both sets of data. No volume deletion is needed. See [video operations](../../video-understanding.md) and [deployment model](../../deployment-model.md).

## Final local verification
Full `npm run check`: 55 test files, 613 tests passed with real FFmpeg, plus server/web TypeScript, production build and documentation/static-site checks. Completed/failed event timing regressions pass. The deployed browser suite exercises the actual saved capture and synthetic presentation independently; final preview acceptance evidence is linked from PR86.
