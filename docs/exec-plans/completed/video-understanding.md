# Video understanding: implementation spec and shared brief

Status: complete for the approved implementation scope. Scope approved by Stephen on 2026-12-03.
Workspace: wks_adf7d1aea6149267 (/home/paseo/.paseo/worktrees/0ztajp0b/neat-walrus).
Reference reel: https://www.facebook.com/share/r/1G9J3d1Lou/?mibextid=wwXIfr

## Behaviour and screens
Existing capture note is the review surface; no redesign. Sample the complete video at one-second intervals, conservatively remove near duplicates, retain timestamps and useful action sequences, and bound disk, subprocess, model and search work. Preserve a representative frame per distinct demonstrated item. A vision-capable observation step records visible objects/actions/text and distinguishes relevant narration from unrelated music/lyrics, with uncertainty. Summary follows demonstrated subject, never background lyrics. Text-only analysis must receive validated visual observations or explicitly fail; never silently discard images. Runtime instructions live in a versioned, tested playbook loaded by the app.
For actionable objects such as 3D prints, search for useful source files using observed evidence. Include actual returned source URLs; label verified exact matches vs similar designs, and omit unsupported matches. Retrieval is bounded and external material remains untrusted. Explain uncertainty rather than invent manufacturing methods, product identities or links.

## Acceptance checks
Use the exact reel with the actual implemented pipeline: recognize music/unhelpful lyrics, recover each visually supported demonstrated item, select representative timestamped frames, produce a useful note, and attempt Printables/file discovery. Human inspection compares frames to output. No claim of exact-match downloads without evidence. Deterministic synthetic tests cover duplicates with small text changes, actions, late video coverage, transcript irrelevance, text-only provider routing, search attribution and missing evidence. Full npm run check passes. One review artifact/preview with synthetic seeded data and a step-by-step script, plus separate private evidence for the authorized reel.

## Database and rollout
Keep original video and source URL. Implement a scoped reanalysis path with dry-run review, owner checks, previous-analysis backup and coherent regenerated notes/search; validate on disposable fixtures. Production archive writes and rollout need separate concrete approval after review. No bulk automatic rewrite, production deployment, unrelated UI changes or speculative full native-video platform migration in this milestone.

## Work boundaries
Foreman owns integration, provider routing, runtime configuration, worker wiring, database/reanalysis, documentation and final checks. Worker A will own frame selection module, processor and its focused tests. Worker B will own video observation/playbook/analysis modules and focused tests. Research assignments initially read-only, report in /tmp. Contracts to be agreed before edits; do not edit shared src/types.ts/package.json without foreman coordination. Start from fresh origin/staging after research.

## Approved contracts and ownership
- ProcessedMedia gains optional `frames: Array<{path:string; timestampSeconds:number}>`; `framePaths` stays for compatibility. New processor populates both.
- AnalysisResult gains optional `videoUnderstanding` (typed in dedicated observation module) with version, timestamped observed items, audio relevance and selected frame timestamps; optional external resources use separately validated retrieval sources.
- A dedicated vision observer uses the owner's existing OpenAI connection (already required for transcription). The chosen text summary provider receives the structured observations. Vision failure must not silently fall back to lyrics-only success.
- Worker frame implementation owns src/video-frames.ts, src/media-processor.ts and focused frame/processor tests only.
- Worker analysis implementation owns src/analyzer.ts, new src/video-understanding.ts/playbook/resources modules and focused analysis tests only.
- Worker maintenance owns src/reprocess.ts, new src/reanalysis.ts, src/db.ts additions and test/reanalysis.test.ts only.
- Foreman owns src/types.ts, src/config.ts, src/index.ts, src/worker.ts, src/ai-providers.ts, title generation, note rendering integration, package scripts and durable docs.

## Implementation and verification checkpoint

- Complete-grid sampler, conservative deduplication, audio classification, versioned visual playbook, verified per-item representatives and chosen-provider text summaries implemented.
- Actual authorized reel: 17 retained samples at seconds 0–16; music-only audio and unrelated lyrics; all three demonstrated objects identified. Corrected a model reference drift with an item-specific verification pass; final representatives at 6, 12 and 16 seconds independently inspected.
- Actual OpenAI observation/search plus Cerebras summary found a source-backed similar Printables carrying-handle design. No exact model identity or downloadable-file availability claimed. Only the carrying handle had sufficient printing evidence for automatic search.
- Private disposable-copy repair: real extraction plus replay of live analysis; dry-run preserved original data, apply updated the useful note, rollback restored exact prior note and capture state. Production unchanged.
- Full check passed 539 tests before final review. Reviewer reproduced multi-batch aggregation overflow; final fix separates batch/aggregate limits and records any detail-budget omissions, with three regression tests. Final check and CI recorded below.
- Synthetic existing capture-note screen passed Playwright on desktop and 390px mobile, including visible HTTPS actions within viewport. Screenshots in ignored `artifacts/video-understanding/`. No redesign.
- Storage read-only verification: production original media is in a Docker named volume on vm-dokploy's local ext4 disk, not a NAS mount.

## Decisions and limits

Original media stays archived; sampled frames are processing scratch, with one chosen thumbnail archived and per-item timestamps retained. One frame per second can miss faster events. Videos with more than 240 retained frames use an explicit whole-timeline overview, not full observation of every second. Resource search is optional and bounded. Production rollout and archive changes remain separately reviewable; no bulk rewrite or deployment was performed.

## Final local verification

`PATH=/tmp/video-understanding-tools/bin:$PATH npm run check`: 52 files, 542 tests passed, plus TypeScript, production build and documentation/site checks. The reviewer’s aggregation finding is covered by regressions for narration, merged item details and explicit detail-budget omissions. Synthetic Playwright acceptance passed on desktop and mobile. PR #86 targets staging; its latest checks and native preview record remote acceptance. Deployment and production repair remain outside this completed implementation scope.
