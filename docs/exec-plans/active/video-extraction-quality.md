# Video extraction quality and truthful processing logs

Status: active follow-up to PR86; user directed this refinement on 2026-12-04.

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
