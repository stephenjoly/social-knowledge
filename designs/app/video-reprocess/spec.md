# Reprocess video: one-page proposal

Status: mock-up for approval. No runtime, API or data changes are included.

## Behaviour

- **Entry.** A secondary `Reprocess video` button sits in the capture modal's title row beside Copy, for completed video captures. On phones it becomes a 44 px icon button with the same accessible name, following the existing `Ask about this` pattern. The legacy Frames empty state (`Frame history not recorded`) offers the same action.
- **Confirmation.** A nested dialog that follows the existing `note-dialog` pattern. It says that the saved video is analysed again with the current AI settings. The title, note, topics, evidence and frames are updated. The original video and link, the transcript (reused, not re-transcribed) and the user's manual filing are kept. Automatic classification may be updated, so the copy promises only manual filing. The synthetic capture is labelled "filed by you". It also states that the configured AI provider is used and that the current note stays available until the new one is ready. Focus starts on Cancel; Escape or the scrim cancels and returns focus to the trigger.
- **Progress.** An inline panel between the header and the tabs shows the concrete phases Queued, Selecting frames, Reviewing video and Updating note, with no percentage or ETA. While a run is active, the trigger shows `Reprocessing…` and is marked `aria-disabled`; this only reflects state, and the server prevents duplicate runs. Existing content stays readable, and the user may close the modal while the run continues. Phase changes are announced through a polite live region.
- **Logs.** An expandable activity log numbers whole runs (`Reprocess run 2`) separately from attempts within a step (`batch 2, attempt 1 of 3 timed out · retrying`). Earlier runs collapse to one summary line.
- **Success.** The same capture updates in place, the metadata gains `reprocessed today at HH:MM`, and a dismissible confirmation offers `View frames`.
- **Failure.** Previous content is unchanged. The panel names the failed step and its cause, and offers `Try again`, which starts the next run number without asking for confirmation again.
- **Saved video missing.** The dialog explains that reprocessing uses the archived copy, that it won't be downloaded again automatically, and offers `Open original`.
- **AI setup missing.** The dialog explains that nothing changed and offers `Open AI & models`. AI provider setup is per user under existing permissions, so this action is shown to every member.

## Acceptance for implementation (proposed)

- Owner-scoped and allowed only for completed video captures that have saved media. The server enforces at most one active run per capture and rejects duplicate requests; client state is advisory. The server returns the missing-media and missing-AI conditions explicitly.
- A background run appears in Activity and in the existing sidebar processing indicator, using their current designs; no new UI is needed for this.
- The engine's existing semantics are kept: frames are regenerated, the existing transcript and user note are reused, and title, analysis and gallery are published atomically. Source assets, the transcript and manual library placement are preserved; automatic placement may change. Frames follow the current sampler (2 frames/s for videos up to 120 s).
- The modal reflects the job phase from real job state; the text above is the user-facing copy.
- Keyboard access, focus restoration, live-region announcements, reduced motion, and no horizontal overflow at 1280×800 and 390×844.

## Out of scope

Bulk reanalysis, automatic migration of old captures, print-file discovery, provider or model settings changes, new transcription, cancel-in-flight or undo, user-facing history or rollback (operator rollback remains), production writes. Queue, API and persistence design follow approval.
