# Video understanding and scoped repair

New video captures run a three-stage frame selection and understanding pipeline while keeping the original transcript and video archived:

1. **Stage 1 (dense sampling + codec-noise-tolerant deduplication):** FFmpeg samples the complete bounded video at two frames per second through 120 seconds, and one frame per second for longer videos. Tile-aware pixel comparison (`src/video-frames.ts`) tolerates routine H.264 compression noise while preserving localized text, icon, and color changes so rapid visual cards are never dropped prematurely.
2. **Stage 2 (holistic triage + targeted observation):** When enough candidates remain, `VideoObserver` scans 384-pixel preview thumbnails at `detail: "low"` in 48-frame chronological windows alongside the transcript, audio classification, and source description (`video-understanding/3` in `src/video-playbook.ts`). It classifies the reel type (visual list, tutorial slides, physical demo, talking head, narrative B-roll, or mixed), collapses repeated scenes/motion and echo captions, and passes only the selected keyframes to high-detail observation and bounded-concurrency representative verification. Any triage failure falls back safely to direct observation of all Stage-1 candidates.
3. **Stage 3 (post-synthesis claim-to-frame curation):** After the chosen text analysis provider synthesizes the final knowledge brief, `VideoFrameCurator` (`src/frame-curator.ts`) maps the finalized takeaways, entities, and grounded items back to the minimal set of necessary visual proof frames using the owner's OpenAI vision connection (never sending images to a text-only analysis provider such as Cerebras). Deterministic safeguards protect distinct grounded items and numbered sections (`1/3`, `2/3`, `3/3`), while talking-head-only reels retain a single cover frame.

## Runtime and limits

`src/video-analyzer-factory.ts` composes the same analysis for ingestion and repair. Vision and audio observation use the owner's OpenAI connection, already required for transcription. The selected analysis provider receives validated text observations. A text-only route rejects direct image input rather than silently dropping it. The final title and representative thumbnail follow analysis; no early transcript-only title is generated.

- `VIDEO_VISION_MODEL` defaults to `gpt-6-luna`; `VIDEO_AUDIO_MODEL` defaults to `gpt-audio-1.5`.
- Observation and summarization can incur provider charges. Automatic similar-print discovery is disabled; creator bio/source-link retrieval is deferred.
- `MAX_DURATION_SECONDS` defaults to 1,800 and cannot exceed the sampler's 1,800-second ceiling. Video-stream duration defines the grid; container duration is also checked against the configured maximum. A longer audio tail does not require a fabricated final video frame.
- Extraction has a ten-minute total deadline, ten-second scratch batches, a 1,280-pixel maximum edge, 5 MiB per JPEG and 512 MiB total retained JPEGs. Limit violations fail explicitly and remove partial extraction output.
- Initial observation allows ten batches and four minutes; a separate item-specific pass verifies representative images within three minutes and a total 150 MiB image budget. Per-batch details and explanations have separate aggregate limits; any detail-budget omission is recorded. Possible cross-batch duplicates with the same numbered section and overlapping verified frames receive a bounded visual identity check; matching labels alone never authorize merging.
- Every retained image is observed for short videos. Above 240 retained frames, the observer uses an evenly distributed overview through the end and records a coverage warning. Even two-frame-per-second sampling can miss faster events; deduplication does not establish semantic equivalence.
- Audio observation covers the whole clip through 30 seconds, otherwise first/middle/last ten-second windows. It reports those ranges and an unknown result on failure; it cannot certify all audio in a long video.

Numbered demonstrations may contain multiple physical components. The summary groups their verified functions under the exact visible section marker while preserving separate observations and timestamped evidence. Acceptance checks section/function coverage rather than requiring one raw observation per accessory. Batch-local uncertainty is scoped to its time range and must not override evidence from later batches. For unnumbered videos (places, recipes, tutorials, reviews, advice), summary post-processing filters only false-absence hallucinations against observed items rather than overwriting synthesized takeaways with raw scene inventories, allowing up to 16 standalone takeaways for genuine multi-item lists and keeping `claimsNeedingVerification` focused on material caveats.

Safe provenance is stored alongside the analysis and included in full knowledge projections. It contains timestamps and source URLs, never local frame paths. The note records audio/relevance and coverage limitations. Activity logs report sampling/retention counts, observation progress, audio classification and item count. Overall job run numbers refer to the whole pipeline, not repeated attempts at each step. Completed processing durations use terminal event timestamps, so later reanalysis or metadata edits do not inflate the original run.

## Saved frame history

Newly processed captures save small JPEG thumbnails and the final retention decision for each sampled timestamp. This history is separate from the larger temporary images supplied to the model. Each gallery permits at most 1,800 samples, a 384-pixel long edge, 64 KiB per image and 32 MiB of thumbnails. Samples whose optional thumbnail exceeds a budget remain in the history with explicit unavailability. Sharper replacements preserve both samples and their final reasons.

The owner-scoped gallery API exposes retained or all sampled frames in pages of at most 60, exact timestamps, scanned/observed coverage, verified item representative badges, and optional per-frame `supportingNote` labels. Curated runs write backward-compatible `version: 2` gallery manifests (`coverage: "curated" | "curated_overview"`) recording `redundant` (same insight/scene covered by a kept frame) and `unneeded` (filler/B-roll/echo caption) skip reasons alongside Stage-1 `similar` drops, while existing `version: 1` manifests remain readable without migration. Retained does not necessarily mean observed, and in `All sampled` view skipped frames that were inspected before final curation remain transparently labeled. Older captures without saved history return `not_recorded`; no implicit reanalysis or historical selection reconstruction occurs. The capture detail Frames tab defaults to retained samples and can show all samples, with skipped cards dimmed and labeled. Each card opens a larger preview and can seek the archived video. The interface reports actual scan/observation coverage, loads pages of at most 60 cards and uses lazy images.

Gallery versions live beneath `MEDIA_DIR/frame-galleries/<owner>/<job>/<version>` and use immutable manifests with image digests. Only the owned capture's active analysis reference can be served through HTTP. Original media assets and exports remain unchanged. Gallery versions retained for rollback must stay with the archive; do not delete them independently of the associated repair lifecycle.

## Reanalyze one archived capture

Build with `npm run build`. Run the CLI in the intended runtime with its existing storage configuration. Every command requires an explicit owner and capture. There is no bulk mode. Production application requires the normal staged, backup-first review in [deployment model](deployment-model.md).

```sh
npm run captures:reprocess -- --owner OWNER_ID --capture CAPTURE_ID --dry-run /private/repair.json
npm run captures:reprocess -- --owner OWNER_ID --capture CAPTURE_ID --apply /private/repair.json
npm run captures:reprocess -- --owner OWNER_ID --capture CAPTURE_ID --rollback /private/repair.json
```

Dry-run reads the owned archived video, processes it with the ingestion analyzer, and writes a private review manifest containing before/after analysis and notes. It does not update the capture or note. Inspect it locally; it contains private archive data and must not be committed, uploaded to previews or shared in logs. Keep the original manifest and its adjacent `.frames` directory through the repair lifecycle. The sidecar contains the prepared gallery and is bound to the journal by its digest; it is published only during apply. Rollback restores the previous gallery reference along with the previous analysis. Interrupted apply can reuse the same immutable gallery version.

Apply checks ownership, fingerprints and unchanged capture/note state before replacing analysis and the note. It updates search and automatic classification while preserving manual filing, original source and media. Rollback restores the prior analysis, note and classification and refuses to overwrite intervening edits. Apply and rollback need no model calls. A durable state journal supports retry after interruption; derived library maps are regenerated, and rerunning the same command retries that publication. Do not remove the manifest during interrupted recovery.

Repairs use a separate `.lock.sqlite` file adjacent to each manifest. Its
operating-system lock releases when the process exits; the file remains for
reuse. Do not delete the SQLite lock or its sidecars to bypass a live writer.
Existing PID-based `.lock` files are reclaimed only when their recorded process
is provably dead and the file is unchanged. A live-looking or ambiguous legacy
token produces **Recovery needs attention**, including when a restarted
container reused the PID.

For an ambiguous legacy token, an operator must establish exclusive maintenance
access: stop the application and any repair CLI using that archive, preserve the
database, note, manifest and backup, then verify that no old writer remains.
Only after that verification may the operator remove the specific stale legacy
`.lock` file. Preserve the journal, `.frames` directory and `.lock.sqlite` file.
Restarting the application resumes the saved publication without new analysis.
Normal transient publication failures wait at least five seconds between
attempts and allow other queued work to proceed.

## Verification and review

Deterministic synthetic tests cover media sampling, audio uncertainty, visual evidence, provider routing, resource provenance, ownership and recoverable repair. `npm run check` is the integration gate. Real FFmpeg tests require `ffmpeg` and `ffprobe` on PATH. The default browser review in `e2e/video-understanding.spec.ts` uses the synthetic fixture in `scripts/video-review-fixture.ts` and checks presentation. A separate opt-in `VIDEO_REEL_CAPTURE_ID` acceptance reads the actual evaluated reel capture and checks its grounded inventory and queued progress evidence.

Start the Paseo **Video understanding preview** script after building. At its preview URL, sign in with the intentionally public synthetic account in `scripts/video-review-fixture.ts`. Open **Three useful bag accessories — synthetic demo**, inspect the three takeaways, then check **Evidence** on desktop and mobile. No design frame changes were requested; the existing capture-note screen is the reference. Stopping the script removes its temporary database and notes.

The authorized real-reel evaluation is separate from this synthetic browser fixture. Private media, contact sheets and model responses stay outside source control. A successful evaluation does not apply a repair or deploy production.
