# Submit WireGuard through staging for production

Status: complete; deployed with protection disabled and approved acceptance passed
Owner: Codex / Stephen
Started: 2026-12-08

## Context and authorization

Stephen requested submission of PR #107 to production after the isolated Dokploy
Compose proof passed. This milestone integrates the current accepted staging
changes, verifies the combined release, and submits its production release PR.
The earlier infrastructure approval covered an isolated proof. Production resource
cutover received explicit owner approval on 2026-12-08: "deploy to prod please."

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
- [x] Update #107 and verify CI/native preview and VPN Compose acceptance.
- [x] Validate combined staging and open production release PR #115.
- [x] Obtain production approval, verify the online backup and perform the Dokploy handoff.
- [x] Verify pinned image, original storage/environment, credential/session preservation, worker lock, public health and existing browser authentication.
- [x] Obtain scoped permission and pass the read-only production archive/media smoke test.

## Production evidence

Release #115 merged as `f445bf566541f4cc68efd78407b4a6b0094c1f24`; its tree equals
the accepted staging tree. Post-merge CI passed. Dokploy deployment
`6JL5UDu2GsznC-_9QMqJM` serves the accepted digest through
`social-knowledge-production-vpn-nohlfc`. The old worker is stopped, both production
resources have automatic deployment disabled, and the new unprivileged worker
holds its exclusive lock. The same data/vault/NAS mounts and 23 settings were
preserved. No saved WireGuard profile exists and protection remains disabled.

The online SQLite backup passed checksum, integrity and foreign-key checks.
Record counts and credential/session fingerprints matched. Public routes and
authentication gates passed. Automatic approval review initially blocked the
private-content test; the owner then explicitly authorized the scoped read-only
check. All seven checks passed in the existing browser session: authentication,
export list, archive search/catalog, capture detail and disabled VPN returned
HTTP 200; a media range of at most 1 KiB returned HTTP 206. Only status codes and
pass/fail left the browser. No record was modified, production capture submitted,
full media file downloaded or paid AI call invoked.

## Risks and recovery

Prevent simultaneous deployment owners: disable native production auto-deployment
at approved cutover, retain that resource stopped, and use Compose as the sole
active owner. Keep the current NAS media mapping. Do not roll back an enabled VPN
database to a binary that ignores protection. A VPN-capable image running without
a supervisor must leave protected downloads queued. Historical pre-VPN rollback
requires protection to be explicitly disabled first. Never use fresh volumes or
restore an older database merely for an application rollback.
