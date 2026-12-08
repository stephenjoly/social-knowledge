# Production reliability hardening

Status: complete (implementation and local verification; staging and production rollout pending)
Owner: implementation agent + reviewer
Started: 2026-12-07

## Context
Overlapping containers can both recover and run the same queue. Database outages are invisible to the health check, and slow external requests, expired auth rows, and failed-job video files accumulate operational cost. Ask citation rejections lack evidence about which validation rule failed.

## Scope
Harden worker ownership and shutdown, health, request budgets, retention, notifications, and citation diagnostics; update the yt-dlp pin. No schema migration, deployment, or change to Ask's validation policy.

## Acceptance criteria
- Only the worker lock holder recovers or processes jobs; contenders remain healthy and take over after release or process death.
- Health reflects SQLite availability; shutdown attempts a WAL checkpoint and has a bounded worker drain.
- Housekeeping prunes expired auth records and only old failed-job media with no capture references.
- AI and ntfy calls have bounded request options; repeated download warnings are platform-scoped, rate-limited, and private.
- Citation rejection logs contain only validation reasons, counts, and booleans; `npm run check` passes.

## Approach
Add a dedicated SQLite lock before worker recovery, then implement lifecycle, housekeeping, and external-call limits. Verify behavior using temporary databases and files, blocked requests, and deterministic clocks. Validate the first release on staging before production promotion.

## Progress
- [x] Confirmed branch and inspected runtime, storage, and deployment boundaries.
- [x] Implement and verify the hardening changes locally.
- [ ] Verify rollout behavior on staging before promotion.

## Decisions
- 2026-12-07: Keep the worker lock through drain, including after a drain timeout until the process exits or the active tick settles; releasing it earlier permits overlapping writes.
- 2026-12-07: Move standalone CLI scratch outside the worker directory so restart cleanup cannot interfere with an in-progress CLI run.

## Verification
The full `npm run check` passed on Node 22 after review fixes (68 test files, 762 tests). Local smoke checks confirmed healthy HTTP during overlap, a single shutdown on mixed signals, scratch cleanup after takeover, and WAL truncation with a lingering SSE connection at shutdown. In staging, verify those handoff behaviors and ordinary capture processing after takeover.

## Risks and recovery
An old binary does not participate in locking, so avoid overlapping worker generations on the first rollout or rollback across this change. Locking depends on SQLite-compatible filesystem locks on shared storage. On forced shutdown the next worker recovers interrupted jobs. Retention intentionally removes expired failed-job download checkpoints; retries will download again. Set `SAVED_VIDEO_RETENTION_DAYS=0` to disable video pruning. Keep citation-format debt open until live diagnostics establish the actual cause.
