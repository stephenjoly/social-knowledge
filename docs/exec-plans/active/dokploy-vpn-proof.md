# Persist VPN startup through Dokploy Compose

Status: active
Owner: Codex / Stephen
Started: 2026-12-07

## Context

The WireGuard feature is implemented in PR #107. Installed Dokploy v0.30.8
Applications cannot persist the required Linux capabilities. Earlier preview
patches proved networking but did not prove deployment durability. Stephen
approved an isolated Compose proof; Dokploy owns every lifecycle operation.

## Scope

One disposable Compose resource, one application container, a dedicated hostname,
three new named volumes, independent deployment secrets and the existing settings
UI. Existing Applications, PR previews, staging and production remain untouched.
No production cutover, Docker service patches, host runners, privileged mode,
Docker socket mounts or proxy containers.

## Acceptance criteria

- Dokploy builds/deploys versioned Compose configuration with the required
  supervisor permissions; app and downloads remain unprivileged.
- An administrator enables a profile and a real protected download passes.
- Saved encrypted configuration, storage, protection and permissions survive
  redeploy, forced recreation and Dokploy stop/start.
- An unavailable tunnel blocks downloads across restart while HTTP stays healthy.
- Remove scoped private credentials and synthetic fixtures after verification.

## Approach

Use a separate proof branch derived from PR #107 and current staging. Select the
Dockerfile's proof-only target, containing a fixed acceptance CLI. Execute it
through Dokploy's supported saved Compose command, after `up`. Use the existing
HTTPS administrator API for configuration; no profile enters source control,
Compose configuration, arguments or logs. Inspect runtime state read-only.

## Progress

- [x] Verify tagged Dokploy schemas and obtain approval for this milestone.
- [x] Implement and locally check portable proof configuration and CLI.
- [ ] Create the isolated Dokploy resource and verify activation/download.
- [ ] Prove lifecycle persistence and unavailable-tunnel blocking.
- [ ] Remove test credentials, record evidence and document the next boundary.

Initial deployment passed the runtime permission/storage checks and connected the
authorized profile. The first download check exposed a proof-runner mistake: it
prefixed its UUID workdir, which the existing broker correctly rejected. The
runner now uses the real queue's UUID grammar; no broker validation was relaxed.

## Decisions

- 2026-12-07: Use regular Dokploy Compose, not Swarm stack mode. Keep native
  collaborator-authorized Application previews; Compose has no native PR previews.
- 2026-12-07: Keep acceptance CLI out of the default production image. It uses
  real application services and prints only an allowlisted, secret-free receipt.

## Verification

Run `npm run check`; syntax-check the CLI. Inspect Compose parsing and safety
properties locally. On Dokploy, verify deployment revision, mounts, permissions,
process identity, health, connection, media decode, receipt/encrypted-profile
hash persistence and fail-closed readiness. Repeat only the relevant checks after
each lifecycle transition.

## Risks and recovery

Only the new resource is affected. Stop it through Dokploy on failure; never fix
permissions through direct Docker commands. Do not request fresh volumes.
Production migration needs separate approval, verified backups, preserved external
volumes/keys, one SQLite writer and a VPN-capable rollback image.
