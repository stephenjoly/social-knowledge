# Optional administrator-managed WireGuard downloads

Status: complete; promoted through staging and deployed with production VPN disabled
Owner: Codex / Stephen
Started: 2026-12-07

## Context

Stephen approved one application container with optional, instance-wide WireGuard
download protection, configured by administrators through profile upload or pasted
configuration. The app, AI, and notifications retain ordinary networking. The example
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
- Upload and pasted configuration share validation; hooks and split-tunnel routing are rejected.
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
- [x] Prove Linux namespace and DNS behavior using synthetic keys and endpoints.
- [x] Implement validated supervisor and application service/storage/API.
- [x] Integrate queue recovery and administrator settings.
- [x] Complete focused security, browser, full-check and Linux integration verification.
- [x] Provide a loopback synthetic preview, review instructions and durable documentation.
- [x] Publish the approved feature branch, [issue #105](https://github.com/stephenjoly/social-knowledge/issues/105) and [draft PR #107](https://github.com/stephenjoly/social-knowledge/pull/107).
- [x] Verify an explicitly authorized provider profile and media download in an isolated Dokploy preview.
- [x] Complete human review and staged promotion; explicitly authorized production release #115 deployed on 2026-12-08.

Production's optional protection remains disabled with no saved profile. The
separate [production rollout record](../active/wireguard-production-rollout.md)
tracks the handoff evidence and private-content smoke permission limit.

## Decisions

- 2026-12-07: V1 uses Linux Docker with kernel WireGuard; unsupported hosts cannot
  enable protection. No privileged mode, host networking, Docker socket, or real
  keys in automated fixtures.
- 2026-12-07: All profile values are data, never wg-quick scripts or shell commands.
- 2026-12-07: A lifetime pipe ties a namespace to the supervisor process.
  Linux parent-death signals follow the creating thread; RPC handler threads are
  short-lived and cannot own the lifetime of a persistent namespace.
- 2026-12-07: The privileged broker has no DAC override or CHOWN capability.
  It validates output paths lexically; the ordinary application user opens media.
  Its control socket is restricted to root and the application group.
- 2026-12-07: Check kernel, capabilities, namespace and Docker DNS support before
  permitting activation. A supported host's failed connection attempt preserves
  enabled protection intent; unsupported startup cannot silently enable it.
- 2026-12-07: Replace separate manual fields with a complete-configuration paste
  area at Stephen's request. Both entry methods use the same parser and redacted
  review; edits invalidate review, and successful saves clear the draft.
- 2026-12-07: Keep saved-video retries eligible while VPN protection blocks new
  downloads. A missing saved file falls back to the protected download gate.
- 2026-12-07: Stephen explicitly authorized GitHub publication and use of the
  saved provider profile only in an isolated Dokploy preview. Live credentials
  remain outside source, automated fixtures, published reports and screenshots.

## Verification

Use vm-dev's Linux Docker only for task-labelled disposable fixtures, without
changing existing services, host routing, credentials or production data. Run
focused Vitest checks, npm run check, browser acceptance and a synthetic WireGuard
peer failure/recovery harness. Keep screenshots in a linked review folder.

### Completed verification

Core implementation verification baseline: da549e20a356ee70994d49e0a19b9e6d7a427f9b.
The real Linux networking proof used 9c291ca270a0fd7b0cb07207cf40c935cdfa69fe;
the subsequent clean staging merge changed video-analysis code and tests only.

- Built the actual Node 22 / Debian application image and parsed the optional
  Compose configuration. Ordinary startup retains its existing restricted user.
- Real kernel WireGuard fixture passed DNS/HTTP routing, sole-interface and
  IPv4/IPv6 route checks, unprivileged execution, no-new-privileges, environment
  credential exclusion, cancellation, generation fencing, outage/recovery and
  tunnel deletion. All keys and peer endpoints were synthetic.
- Packaged administrator activation, safe response projection, real protected
  download RPC, persisted protection after restart, and unavailable-supervisor
  startup passed. Ordinary app networking stayed available.
- Full npm run check passed inside the Linux application environment with
  development tools installed and VITEST_MAX_WORKERS=4: 67 files / 737 TypeScript
  tests, then all 7 Python control-plane tests.
- After integrating the two new staging commits, the full npm run check also
  passed locally with Node 22, canonical temporary paths and
  VITEST_MAX_WORKERS=2: 67 files / 742 TypeScript tests and all 7 Python tests.
- The administrator browser journey passed upload, pasted configuration, exit-IP
  display, outage/recovery, explicit disabling, member denial, unsupported
  installation state and mobile overflow checks, including a final run against
  the merged executable source.
- An isolated CLI browser verified real preview sign-in, the explicit synthetic
  review warning, and an authenticated HTTP-200 sample-profile attachment.
- The design detector found no issues in the new component. Its 9 palette
  advisories concern existing settings metadata, which was preserved.
- The subsequent upload-area refinement supports drag and drop through the same
  parser as file selection, with a drag highlight and single-file feedback.
  Full checks passed again (742 TypeScript / 7 Python tests). Chromium browser
  acceptance verified synthesized file drops, nested drag enter/leave cleanup,
  multiple-file rejection and the original picker; desktop/mobile layout checks
  also passed. Native Finder dragging was not automated.
- The pasted-configuration replacement passed full checks (742 TypeScript /
  7 Python tests) and the browser journey, including invalid-text preservation,
  review invalidation after edits, draft clearing after save and desktop/mobile
  layout checks. Profile contents remain outside logs and page-only analytics.
- Earlier Mac full runs hit filesystem-alias and maximum-duration media-fixture
  timeouts. Canonical temporary paths and lower test concurrency produced a
  passing full run; no test timeout or assertion was weakened.

The synthetic preview is http://127.0.0.1:4196/app?settings=network.
See [the review guide](../../guide/vpn-review.md) for demo accounts, sample upload,
screen states and outage controls. Screenshots and a concise verification receipt
are retained locally under the ignored artifacts/vpn-review directory.

### Live Dokploy acceptance

Executable revision: d9c6edfd5b27907c426d0c604a70c84c5592ff6e, including the
current staging saved-video integration. Full checks passed 68 files / 766
TypeScript tests and 7 Python tests. GitHub CI passed for the same revision.

Dokploy created the native [PR107 preview](https://preview-social-knowledge-staging-y3qjds-jlah1d.staging.stephenjoly.net/app?settings=network).
Only that preview received optional VPN startup permissions, a read-only root,
no-new-privileges, dedicated data/vault/media volumes and private test accounts.
The parent staging and production Applications were not changed.

- The real HTTPS upload/paste parser, activation and status APIs connected an
  explicitly authorized provider profile. The exit differed from ordinary egress;
  responses excluded private keys and member requests returned 403.
- Actual yt-dlp, running as UID 1000 inside the live WireGuard-only namespace,
  downloaded the public W3C Sintel trailer: 4,372,373 bytes / 52.209 seconds.
  FFprobe verified the downloaded MP4. This control download does not certify
  Facebook/Instagram authentication or extraction for arbitrary posts.
- A temporary endpoint block inside only the preview container simulated an
  outage. A synthetic job stayed queued with zero attempts, protection remained
  required and the dashboard stayed healthy. Removing the block restored VPN
  readiness automatically. The test job and block were removed.
- Chromium desktop/mobile checks ran on Dokploy with sessions kept on that host.
  They verified the real connected state, empty saved-key paste area and member
  UI/API denial. The disposable browser container was removed after the run.

Dokploy v0.30.8's native Application API has no per-preview capability setting.
The VPN test uses a scoped Swarm override of this native preview only. A native
rebuild can replace that override; restore the saved private preview spec with
the newly built image before testing again. Never apply it to the parent
Application. Close the PR through Dokploy for normal preview lifecycle cleanup;
remove only this task's dedicated volumes after removing the test profile.

Remove the provider profile and private operator sessions after acceptance,
leaving a fresh setup for the owner's own preview account. Secrets and session
tokens must not be copied into public review artifacts. The local synthetic
review is separate from this real runtime and cannot attest to a provider tunnel.
No production deployment or durable homelab configuration change was made, so a
wiki update was unnecessary. Production rollout remains outside this task.

## Risks and recovery

Namespace administration needs elevated supervisor permissions; drop privileges
before application or downloader execution. Persist enabled intent before allowing
worker startup; helper/configuration/decryption failure leaves downloads blocked.
Use an additive migration. A deployment rollback must preserve the enabled-intent
guard rather than reverting to an older binary that ignores protection.
