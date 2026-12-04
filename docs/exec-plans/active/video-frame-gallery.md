# Capture frame gallery — proposed scope

Status: active; Stephen approved implementation and isolated preview on 2026-12-04.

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
Continuing the unmerged PR86 branch and already-isolated preview because this feature depends on its video pipeline. Fetched staging is contained by the current branch. Sampler work is delegated with separate file ownership; a second backend worker owns persistence and API services, and the parent owns their ingestion/reanalysis integration. Cursor authentication currently blocks the required Opus UI worker; user has been asked to reconnect while backend work proceeds.


### Backend milestone
- Sampler saves final decisions and bounded thumbnails; 57 focused sampler tests pass with real FFmpeg.
- Capture orchestration assigns immutable gallery references. Reanalysis stages adjacent private artifacts and supports apply/retry/rollback without changing originals.
- Integration verification: 32 worker/reanalysis tests pass; TypeScript passes at this checkpoint.
- UI and deployed acceptance remain pending Cursor authentication. No gallery UI is deployed yet; do not treat backend completion as feature completion.
- Backend milestone full `npm run check`: passed, 658 tests across 57 files, including real FFmpeg.
- Read-only backend review: no actionable findings; 137 focused tests passed across eight files. Review scope covers backend only.
- Supplied reel local extraction/storage: 34 sampled, 34 retained and 34 retrievable thumbnails, timestamps 0–16.5s. This does not replace the pending deployed gallery/model acceptance.
- Metadata reads verify all saved thumbnail digests on each page, bounded at 32 MiB; individual thumbnail reads validate one image plus the bounded manifest. No cache is introduced.
