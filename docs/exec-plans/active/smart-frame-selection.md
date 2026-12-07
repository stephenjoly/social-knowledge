# Smart 3-Stage Frame Selection and Short-Form Video Viewer Pipeline

Status: active
Owner: agent
Started: 2026-12-07

## Context

Production inspection of 23 captures with recorded frame galleries showed **100.0% frame retention (`1,860 / 1,860` retained, `0` skipped)** across every real video, including static font-card lists (`39/39`), talking-head videos with animated captions (`102/102`), green-screen slide tutorials (`140/140`), and rapid visual restaurant/place listicles (`37/37`).

Two root causes compounded:
1. `areNearDuplicate` in `src/video-frames.ts` vetoes suppression whenever any single RGB channel pixel differs by `> 8` (defeated by normal H.264 quantization/grain), AND real short-form reels have continuous background motion (escalators, handheld shots, Ken Burns zoom, green-screen corner presenters) that pixel comparison alone cannot collapse.
2. Sending every sampled frame at `detail: "high"` in isolated 24-frame batches without holistic reel triage or post-synthesis curation inflates vision cost/latency, creates B-roll/karaoke item fragmentation (20–30 noisy items), and fills the `Retained` Frames view with redundant frames instead of the minimal visual proof for the note's insights.

## Scope

Included:
- **Stage 1 (`src/video-frames.ts`, `src/media-processor.ts`):** Upgrade `areNearDuplicate` to tolerate realistic H.264 compression noise/ringing while preserving localized text/icon/color changes on static backgrounds, keeping dense uniform sampling (`2 fps` ≤120 s, `1 fps` >120 s) and `All sampled` thumbnails intact.
- **Stage 2 (`src/video-observer.ts`, `src/video-playbook.ts`):** Add a holistic viewer triage pass (`detail: "low"` using 384 px thumbnails when available, alongside transcript, audio classification, and source description) before targeted `detail: "high"` observation; bump playbook to `video-understanding/3` to distinguish visual listicles, slide/UI tutorials, physical demos, and talking-head/B-roll reels; parallelize bounded item representative verification.
- **Stage 3 (`src/frame-curator.ts`, `src/analyzer.ts`, `src/video-analyzer-factory.ts`):** Add post-synthesis claim-to-frame curation that maps finalized takeaways/entities/items to the minimal set of necessary supporting frames (targeting 1 sharpest frame per distinct insight, or 1 cover frame for speech-only talking-head reels), with deterministic safeguards so distinct grounded items/numbered sections are never silently lost and Cerebras text-only analysis routing remains strictly honored.
- **Frame Gallery & UI (`src/frame-gallery.ts`, `src/frame-gallery-store.ts`, `src/frame-gallery-routes.ts`, `web/pages/capture-frames.tsx`):** Support backward-compatible `version: 2` curated gallery manifests alongside existing `version: 1` manifests, record honest skip reasons (`redundant`, `unneeded`), store concise per-frame `supportingNote` labels, and update the Frames tab + viewer copy.
- **Verification:** Deterministic unit/integration tests, full `npm run check`, and an isolated read-only dry-run evaluation across 5 real production reel archetypes without mutating production or committing private data.

Excluded:
- Bulk automatic reprocessing of existing production captures (existing `version: 1` galleries remain readable; owners opt in per capture via **Reprocess video**).
- Production deployment (requires owner authorization and staged backup-first rollout after staging QA).

## Acceptance criteria

- Static/H.264-noisy duplicate frames collapse in Stage 1 while localized small text/color changes remain preserved.
- Holistic Stage-2 triage scans Stage-1 candidates at `detail: "low"` with transcript/audio context, selects meaningful keyframes, and safely falls back to Stage-1 candidates on triage error.
- Stage-3 curation runs after note synthesis via the explicit vision client (never sending images to a text-only analysis provider), prunes redundant/filler frames to ~1 frame per distinct insight/item, and preserves every distinct grounded item/numbered section.
- Existing `version: 1` frame galleries and `video-understanding/1` & `video-understanding/2` records remain 100% valid and readable; new curated runs persist immutable `version: 2` manifests with strict validation and zero path/secret leakage.
- `Retained` view in `web/pages/capture-frames.tsx` displays only the final curated supporting frames with concise labels; `All sampled` preserves every sampled timestamp with accurate skip reasons and video seek.
- `npm run check` passes completely, and isolated dry-run evaluation on 5 real production reels confirms dramatic frame reduction with zero missed restaurants/fonts/slides.

## Approach

1. Implement Stage 1 noise-tolerant tiled comparison (`src/video-frames.ts`) and update unit tests.
2. Add `video-understanding/3` playbooks (`src/video-playbook.ts`) and Stage-2 holistic triage + bounded-concurrency verification in `src/video-observer.ts`.
3. Implement Stage-3 `FrameCurator` (`src/frame-curator.ts`), wire into `Analyzer` (`src/analyzer.ts`) and `createVideoAnalyzer` (`src/video-analyzer-factory.ts`).
4. Extend `src/frame-gallery.ts`, `src/frame-gallery-store.ts`, `src/frame-gallery-routes.ts`, and `web/pages/capture-frames.tsx` for backward-compatible `v1`/`v2` curated manifests, `redundant`/`unneeded` skip reasons, and `supportingNote` labels.
5. Add comprehensive unit tests across all new boundaries and run `npm run check`.
6. Run isolated read-only dry-run evaluation against 5 real production reels, inspect frame counts and extracted knowledge quality, and tune prompts/thresholds if needed.
7. Update `docs/video-understanding.md` and `ARCHITECTURE.md`, move plan to `completed/`, push branch, and open draft PR to `staging`.

## Progress

- [x] Empirical production audit of 23 captures and tile-level H.264 delta measurements across 4 reel archetypes
- [x] Stage 1: Noise-tolerant, text-safe `areNearDuplicate` (`src/video-frames.ts`)
- [x] Stage 2: Holistic `detail: "low"` viewer triage (48-frame windows with compact `coversStartSeconds`/`coversEndSeconds` spans) + `video-understanding/3` targeted `detail: "high"` observation + bounded-concurrency verification (`src/video-observer.ts`, `src/video-playbook.ts`)
- [x] Stage 3: Post-synthesis claim-to-frame curation (`src/frame-curator.ts`, `src/analyzer.ts`, `src/video-analyzer-factory.ts`)
- [x] Backward-compatible `v2` curated gallery persistence, API, and Frames UI (`src/frame-gallery.ts`, `src/frame-gallery-store.ts`, `src/frame-gallery-routes.ts`, `web/pages/capture-frames.tsx`)
- [x] Deterministic unit tests and local check suite
- [x] Isolated read-only 5-reel dry-run evaluation (`434/434` -> `42/434` frames retained across 5 archetypes, `-90.3%`, 100% recall on real visual items)
- [x] Durable docs update (`ARCHITECTURE.md`, `docs/video-understanding.md`)
- [ ] CI verification, staging preview Playwright/UI acceptance, and move plan to `completed/`

## Decisions

- 2026-12-07: Use individual `detail: "low"` 384 px thumbnails (85 tokens/frame, exact `FRAME_ID` binding, zero FFmpeg `drawtext`/font dependency) rather than stitched contact sheets for holistic Stage-2a triage and Stage-3 curation.
- 2026-12-07: Replace per-dropped-frame JSON enumeration in Stage-2a triage with compact `coversStartSeconds`/`coversEndSeconds` ranges on `selectedFrames` (~10x fewer output tokens per 48-frame window) and canonicalize minor `<=0.6s` adjacent timestamp drift on verified `frameId`s while rejecting forged IDs.
- 2026-12-07: Allow `items: []` in Stage-2 observation when `audio.kind === "unknown"` and `transcriptRelevance.kind === "relevant"` with a non-empty transcript, matching talking-head reels where audio sampling returned `unknown`.
- 2026-12-07: Keep Stage-1 `areNearDuplicate` strictly conservative against localized text changes; rely on semantic Stage-2a triage and Stage-3 curation to collapse background motion, Ken Burns zoom, handheld jitter, and green-screen corner presenters.
- 2026-12-07: Keep `FrameGalleryStore` `version: 1` validation unchanged for legacy/non-curated galleries and write `version: 2` manifests for curated galleries (`coverage: "curated" | "curated_overview"`) so existing production galleries and rollback remain untouched.
- 2026-12-07: Inject `FrameCurator` explicitly via `createVideoAnalyzer` using `providers.videoClient()` (OpenAI vision) so text-only analysis providers (Cerebras) never receive image inputs.

## Empirical dry-run evaluation (isolated read-only production media, no mutations)

| Reel archetype | Before (`v2`) | After (`v3`) | Retained reduction | Notes |
|---|---:|---:|---:|---|
| Static text/font-card visual list | `39 / 39` | `8 / 39` | `-79%` | 1 intro + all 7 cards, exact 1 frame each |
| Multi-place roundup (15 items + camera motion) | `37 / 37` (20 items) | `15 / 37` (15 items) | `-59%` | Exact 15/15 named places, 0 missed, 0 duplicates |
| Talking head + animated karaoke captions | `102 / 102` (4 items) | `1 / 102` (0 visual items) | `-99%` | 1 cover frame, 1 high-res image, 25.9 s total |
| Travel listicle + noisy B-roll | `116 / 116` (24 noisy items) | `12 / 116` (12 items) | `-90%` | 12 real stops, zero ATM/banknote/street B-roll |
| Slides/UI demo + corner presenter (70 s) | `140 / 140` (16 items) | `6 / 140` (6 items) | `-96%` | 6 crisp slides/UIs, 39 high-res images (down from 222), 68 s |
| **Total (5 reels)** | **`434 / 434`** | **`42 / 434`** | **`-90.3%`** | Zero missed visual items across all 5 reels |

## Verification

- `npm run check` (docs, site, typecheck, build, Vitest suite)
- Isolated read-only dry-run evaluation against 5 representative real reels across archetypes (static font list, multi-place roundup, talking head + karaoke captions, travel listicle + B-roll, slides/UI + corner presenter) verifying retained counts, insight recall, and latency/call reduction
- Preview/Playwright verification of Frames UI (`Retained`, `All sampled`, viewer dialog, mobile layout)

## Risks and recovery

- **Risk:** Over-aggressive triage or curation could drop a brief 0.5–1 s restaurant/font flash.
  - **Mitigation:** Dense 2 fps Stage-1 sampling is untouched; Stage-2a triage falls back safely to Stage-1 candidates on error/empty visual output; Stage-3 has deterministic guards preventing silent loss of grounded items or distinct numbered sections.
- **Risk:** Existing persisted `v1` galleries or `video-understanding/1|2` SQLite rows fail parsing.
  - **Mitigation:** Strictly additive schema support (`version: 1 | 2`, `playbookVersion: "video-understanding/1" | "video-understanding/2" | "video-understanding/3"`, optional `frameCuration` and `supportingNote`); existing tests verify `v1` round-trips unchanged.
- **Recovery:** Reprocessing uses journaled staging/publication with immutable gallery versions and full rollback to previous `v1` galleries without model calls.
