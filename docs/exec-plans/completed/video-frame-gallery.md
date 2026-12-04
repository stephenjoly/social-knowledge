# Capture frame gallery

Status: complete — implementation and isolated preview acceptance on 2026-12-04. Production rollout remains outside this scope.

## Outcome and screens
Add a **Frames** tab to the existing capture detail modal alongside Note, Transcript and Details. It lets the owner inspect the sampled video chronology and understand frame selection. Preserve the existing media panel and responsive visual language; no archive-grid redesign.

## Behavior
- Default to **Retained (N)**, with a second **All sampled (M)** view. “All sampled” means the half-second/one-second sampling grid, not every native encoded video frame.
- Show chronological thumbnail cards with exact timestamps (including half seconds). Preserve source aspect ratios without cropping meaningful content.
- In All sampled, dim/desaturate similarity-dropped thumbnails and add a readable **Skipped: similar** label; never rely on gray alone. Sharper-replacement cases use an accurate reason. Dropped cards remain inspectable.
- Highlight verified item representative frames with a **Summary frame** badge. Do not describe every retained frame as inspected by AI: long-video overview limits may select only a subset. Show a concise coverage explanation when that happens.
- Selecting a card opens a larger view with timestamp and selection status; **Play from here** seeks the archived video to that time. Keyboard navigation, focus restoration and mobile use remain supported.
- Display sample/retained counts and sampling interval. Lazy-load thumbnails and paginate or progressively load long galleries; no unbounded initial image request fan-out.
- For legacy captures without saved frame-selection history, show an honest unavailable state. Do not invent historical dropped/retained decisions or silently reanalyze existing captures. Non-video captures do not offer an irrelevant frame gallery.

## Required supporting data
Persist bounded small gallery thumbnails for sampled frames plus a versioned selection manifest, including sample identity/timestamp, final retained/dropped decision and reason, observation coverage and representative associations. Keep existing larger model-input images temporary. Record final decisions after sharper-frame replacements so manifest counts agree with the actual analysis. Images/metadata remain owner-scoped through validated media/API routes; no internal paths in responses. Archival, cleanup and explicit reanalysis must preserve a coherent frame-history version and remain recoverable. Establish dimension/byte/count limits before implementation; unavailable gallery assets must be represented honestly.

## Acceptance and review
- Existing Note, Transcript and Details behavior remains intact. Desktop/mobile Frames cards, filter counts, enlarged view and playback seeking work with keyboard access.
- New capture manifest matches the sampler's final choices and model observation coverage, including deduplication and sharper replacement regressions. Cross-owner requests cannot fetch frame data or thumbnails.
- Test the actual supplied Suvidi reel through the preview pipeline: expected 34 sampled/retained frames and representative evidence for all three numbered accessories. This reel retained every sample, so it should have no falsely grayed cards.
- Seed a separately labeled synthetic example with known similarity drops, to verify gray cards, reasons and filter counts. Include a legacy missing-history state and bounded long-gallery behavior.
- Run focused checks, full npm run check, and deployed browser acceptance. Provide one preview link and a short review script for the existing capture modal and new Frames tab. Design/styling work uses the required Cursor Opus worker; backend/logic work has separate file ownership.

## Out of scope
Manual keep/drop editing, changing dedup thresholds, new sampling/AI-analysis behavior, automatic old-capture backfill, frame exports, creator bio/Printables discovery, production rollout and bulk archive changes. This approval covers implementation and an isolated review preview, not production deployment.

## Implementation progress
Continuing the unmerged PR86 branch and already-isolated preview because this feature depends on its video pipeline. Fetched staging is contained by the current branch. Sampler work is delegated with separate file ownership; a second backend worker owns persistence and API services, and the parent owns their ingestion/reanalysis integration. Cursor authentication was restored by Stephen. Opus5.5 through Cursor now owns the Frames interface; a separate Codex worker owns synthetic fixtures and the parent owns browser acceptance.


### Backend milestone
- Sampler saves final decisions and bounded thumbnails; 57 focused sampler tests pass with real FFmpeg.
- Capture orchestration assigns immutable gallery references. Reanalysis stages adjacent private artifacts and supports apply/retry/rollback without changing originals.
- Integration verification: 32 worker/reanalysis tests pass; TypeScript passes at this checkpoint.
- UI implementation is complete; final deployed browser acceptance remains pending at this checkpoint.
- Backend milestone full `npm run check`: passed, 658 tests across 57 files, including real FFmpeg.
- Read-only backend review: no actionable findings; 137 focused tests passed across eight files. Review scope covers backend only.
- Supplied reel local extraction/storage: 34 sampled, 34 retained and 34 retrievable thumbnails, timestamps 0–16.5s. This does not replace the pending deployed gallery/model acceptance.
- Metadata reads verify all saved thumbnail digests on each page, bounded at 32 MiB; individual thumbnail reads validate one image plus the bounded manifest. No cache is introduced.

### UI and live evidence preparation
- Cursor authentication restored; required Opus UI worker now owns the three scoped web files.
- Synthetic fixtures are ready: 12 samples/four retained/eight real similarity drops, plus a clearly authored 62-card/three-observation pagination example. The legacy bag demo stays without frame history.
- Isolated preview real reel was explicitly reanalyzed with the new gallery pipeline. Reviewed result again recovered all three numbered accessories, music-only audio and unrelated lyrics; all 34 samples were retained/observed and all thumbnails served through the authenticated API. Summary timestamps are 6, 11.5 and 16.5 seconds. Applied only this reviewed capture; private repair manifest and prior result remain available for rollback.
- Six gallery browser tests cover filtering, skipped-card inspection, keyboard/focus/playback, mobile layout, legacy history, bounded pagination, failure recovery, version changes and real-reel representatives. Five local journeys pass; the sixth requires the deployed real reel. The existing modal keyboard and evidence-seeking regression tests also pass.
- Full `npm run check` passes: 660 tests across 58 files, TypeScript, build and documentation checks.
- Early desktop visual inspection passed: existing modal layout, readable counts/reasons, gray skipped cards and uncropped previews. Final preview comparison remains pending.

### Deployed visual review corrections
- Initial deployed browser journeys passed (eight checks), but direct screenshot inspection reproduced desktop portrait clipping and transient upstream thumbnail rate limits. These were not treated as completed acceptance.
- The enlarged image is now pinned within its bounded box with contain sizing; retries retain native lazy loading, use three delayed/staggered attempts and clean up on unmount. No proxy limits are changed.
- New geometry and transient-429 regressions fail against the prior preview. The corrected local UI passes all six synthetic gallery journeys, including portrait sizing at 1280×720 and 390×844; the real-reel check awaits the next deployed bundle.

## Completed verification and review

- Full final `npm run check`: 660 tests across 58 files, TypeScript, build and documentation checks pass.
- Deployed UI commit `f66575a5a1b87d9e629cf9db6d2ad3530670d306`: preview served the matching `app-CkMAwQA0.js` bundle; container health was healthy.
- Final deployed Playwright: **nine passed**, including the actual reel's three accessories, music/lyrics handling, all 34 saved samples, summary representatives, Activity evidence, filters, skipped-card inspection, keyboard/focus/playback, mobile layout, legacy history, pagination, request/version recovery, portrait geometry and transient-thumbnail retry.
- Existing modal keyboard and evidence-seeking regressions: two passed locally.
- Final screenshot comparison at 1280×720 and 390×844: portrait evidence is complete within its preview box, status/actions remain readable, skipped grid cards open in full color, long-page thumbnails recover from transient rate limits, and there is no horizontal page overflow. Local screenshots are retained in `artifacts/frame-gallery/` (ignored by git).

### Review script

[Open the isolated PR86 preview](https://preview-social-knowledge-staging-y3qjds-0s0l86.staging.stephenjoly.net/app) using the existing `video-review-pr86` account.

1. In Inbox open **Three 3D-Printed Bag Accessories: Bottle Carrier, Desk Hanger and Multi-Bag Handle**, then **Frames**. There are 34 retained samples. Open the summary frame at **0:11.5** to inspect the previously missed desk hanger, then use **Play from here**. All sampled has no gray cards because this reel retained every sample.
2. Open **Frame selection — synthetic demo**. Retained shows four cards; All sampled shows 12, including eight similarity drops. Inspect a gray card to see its reason and original colors.
3. Open **Frame selection — synthetic long demo**. Load more to go from 60 to 62 cards. Its coverage explicitly says only three frames were observed; this authored example tests presentation, not model accuracy.
4. Open **Three useful bag accessories — synthetic demo** to see the honest legacy missing-history state.

### Recovery and remaining boundaries

Only the authorized review capture was reanalyzed. Its private repair journal and previous analysis/gallery references remain available for rollback. Existing records are never backfilled automatically; production and bulk reanalysis are outside this completed scope. The isolated preview contains the three clearly labeled synthetic review fixtures and the supplied reel. Keep these available through review; archive only this task's synthetic fixtures after review, preserving other accounts and shared storage.

Thumbnails are intentionally small (384 px maximum); the archived video provides full playback. Metadata validation reads up to 32 MiB per page and is uncached. Image retries are bounded to three attempts with increasing delays; permanently unavailable images keep an honest fallback.
