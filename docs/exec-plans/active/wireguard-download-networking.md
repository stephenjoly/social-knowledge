# Optional administrator-managed WireGuard downloads

Status: active
Owner: Codex / Stephen
Started: 2026-12-07

## Context

Stephen approved one application container with optional, instance-wide WireGuard
download protection, configured by administrators through profile upload or manual
entry. The app, AI, and notifications retain ordinary networking. The example
profile has one peer, IPv4/IPv6 addresses and default routes, DNS, and keepalive.
Its real credentials must never become fixtures or be used without authorization.

## Scope

Implement a private network supervisor, isolated download execution, encrypted
instance configuration, admin settings/API, queue pause/recovery, installation
guidance, and deterministic/Linux/browser verification. Exclude external proxies,
multiple profiles, provider login, rootless support, and platform rate controls.

## Acceptance criteria

- Prove namespace/DNS/IPv6 isolation and tunnel failure on disposable Linux Docker
  before implementing the screen. No physical interface enters the download namespace.
- Disabled installations behave as before; enabled but unavailable protection never
  permits direct downloads, including after restart or helper failure.
- Only administrators manage the shared profile. Private keys are encrypted, never
  returned after saving, and excluded from logs, analytics and exports.
- Upload and manual entry share validation; hooks and split-tunnel routing are rejected.
- Network interruptions do not consume capture attempts; reanalysis remains available.
- Verify focused tests, full checks, real kernel integration, browser flows and preview.

## Approach

Use an optional single-container startup supervisor with kernel WireGuard and a
download namespace. Ordinary startup remains unprivileged. Communicate through a
private Unix socket with fixed validated operations. Kernel WireGuard's encrypted
transport socket stays in its birthplace namespace; only its tunnel interface moves
into the downloader namespace. Serve the container's loopback DNS address separately
inside that namespace and forward only to configured VPN DNS. This avoids changing
the app resolver or requiring filesystem mounts for named namespaces.

Start on current origin/staging in an isolated worktree because the original
workspace contains unrelated capture-video work and an active reviewer.

## Progress

- [x] Inspect current code, deployment, authorization, storage, and sample profile structure.
- [x] Create isolated feature branch/worktree from freshly fetched staging.
- [ ] Prove Linux namespace and DNS behavior using synthetic keys and endpoints.
- [ ] Implement validated supervisor and application service/storage/API.
- [ ] Integrate queue recovery and administrator settings.
- [ ] Complete security, browser, full-check and Linux integration verification.
- [ ] Publish draft PR/preview and review instructions; update durable docs.

## Decisions

- 2026-12-07: V1 uses Linux Docker with kernel WireGuard; unsupported hosts cannot
  enable protection. No privileged mode, host networking, Docker socket, or real keys.
- 2026-12-07: All profile values are data, never wg-quick scripts or shell commands.

## Verification

Use vm-dev's Linux Docker only for task-labelled disposable fixtures, without
changing existing services, host routing, credentials or production data. Run
focused Vitest checks, npm run check, browser acceptance and a synthetic WireGuard
peer failure/recovery harness. Keep screenshots in a linked review folder.

## Risks and recovery

Namespace administration needs elevated supervisor permissions; drop privileges
before application or downloader execution. Persist enabled intent before allowing
worker startup; helper/configuration/decryption failure leaves downloads blocked.
Use an additive migration. A deployment rollback must preserve the enabled-intent
guard rather than reverting to an older binary that ignores protection.
