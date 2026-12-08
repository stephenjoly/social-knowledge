# Submit WireGuard through staging for production

Status: active
Owner: Codex / Stephen
Started: 2026-12-08

## Context and authorization

Stephen requested submission of PR #107 to production after the isolated Dokploy
Compose proof passed. This milestone integrates the current accepted staging
changes, verifies the combined release, and submits its production release PR.
The earlier infrastructure approval covered an isolated proof. Production resource
cutover remains a final approval against the concrete configuration/runbook below.

## Scope

Keep the existing settings UI, upload/drop and paste flow. Preserve Usage & storage,
worker locking, restart recovery and the latest downloader from current staging.
Ship a one-container, image-only production Compose definition: root supervisor,
unprivileged app/downloads, six capabilities, read-only root, no host ports, and
three required external volumes. The current deployment-level cookie bind stays
at its existing target, read-only. No private profile, cookies or production
environment values enter Git or preview storage.

Promote the exact tested staging image by registry digest through Dokploy. The
Compose image reference always contains `@sha256:`; its native Start action uses
the same pinned definition. Production Compose auto-deployment stays disabled:
each accepted release explicitly promotes its tested digest through Dokploy. The
native staging Application continues to build staging and own PR previews.

## Acceptance and release gates

- Full check and focused regressions pass after integrating current staging.
- Current VPN Compose acceptance passes; native preview/staging basic journeys
  remain healthy with synthetic accounts. Migration tests use synthetic data.
- PR #107 targets staging; the production release PR targets main from staging.
- A reviewed cutover captures the actual live environment, NAS media volume,
  local database/vault volumes, cookie bind, domain and immutable rollback image.
- Before production handoff, verify a fresh online SQLite backup, stop the old
  native worker, then start Compose with the same storage and stable secrets.
- Protection defaults disabled. Enabling a real profile in production is a
  separate administrator action; preview-test credentials are removed afterward.

## Progress

- [x] Reconcile current staging and add worker-lock/VPN integration regressions.
- [x] Add and validate production Compose definition and cutover runbook.
- [ ] Update #107 and verify CI/native preview and VPN Compose acceptance.
- [ ] Validate combined staging and open the production release PR.

## Risks and recovery

Prevent simultaneous deployment owners: disable native production auto-deployment
at approved cutover, retain that resource stopped, and use Compose as the sole
active owner. Keep the current NAS media mapping. Do not roll back an enabled VPN
database to a binary that ignores protection. A VPN-capable image running without
a supervisor must leave protected downloads queued. Historical pre-VPN rollback
requires protection to be explicitly disabled first. Never use fresh volumes or
restore an older database merely for an application rollback.
