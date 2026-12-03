# Video understanding: implementation spec and shared brief

Status: active. Scope approved by Stephen on 2026-12-03.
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
