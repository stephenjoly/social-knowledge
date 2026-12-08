# Persist VPN startup through Dokploy Compose

Status: completed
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
- [x] Create the isolated Dokploy resource and verify activation/download.
- [x] Prove lifecycle persistence and unavailable-tunnel blocking.
- [x] Remove test credentials, record evidence and document the next boundary.

Initial deployment passed the runtime permission/storage checks and connected the
authorized profile. The first download check exposed a proof-runner mistake: it
prefixed its UUID workdir, which the existing broker correctly rejected. The
runner now uses the real queue's UUID grammar; no broker validation was relaxed.

The initial custom command also used the requested project name instead of
Dokploy's returned, suffixed `appName`. Native Start created a second empty
project, producing alternating HTTP authentication results. Both test projects
were verified empty after guarded credential cleanup and removed through
Dokploy. Acceptance restarted using the actual `appName`; commands now assert
that it matches before lifecycle operations. Native Stop is not a Dokploy defect.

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

Acceptance passed on the installed Dokploy v0.30.8 host on 2026-12-08 UTC:

| Check | Evidence |
|---|---|
| Local verification | `npm run check`: 68 files / 767 TypeScript tests, 7 Python tests; CLI syntax and Compose isolation assertions passed |
| Protected Reel download | 3,800,975 bytes, 38.871 seconds, audio present, FFprobe and two-second decode passed; deployment `lkvAlo_BFdIytLlsbjDYY` |
| Forced recreation | New container ID with identical receipt, ciphertext hash, volumes and privileges; deployment `OBTwjOK4TsbZMvw5NOxj2` |
| Native Stop/Start | Container verified exited before Start; same administrator session and saved protected connection returned; deployment `xfb-1aZvdeH3Sa4MHegQV` |
| Unavailable profile | Failed activation kept protection required; dashboard remained available; download execution refused after forced recreation (`W5hGW8JTinHks6HOAK6nY`) and native Stop/Start (`NB31P1IyUSbyUvvOj1t3h`); ciphertext hash/receipt persisted |
| Recovery | Working profile replacement restored protected readiness; deployment `jpan4Bzhdfm1yFbuvnLz6` |
| Credential cleanup | Profile explicitly disabled/removed, container recreated, guarded cleanup removed synthetic administrator/sessions/history and vacuumed/checkpointed SQLite; deployment `eXyBMkem8k8LVurzewsnS`; private host profile/client credentials removed |

The runtime/proof logic was tested at `f8d328d9ec818a0d6ddd8932fb591e389994992d`.
Subsequent changes only record documentation and results. Final review deployment
uses the final source revision label and the ordinary Compose command, with no
acceptance CLI suffix or retained test source URL. All runtime mutations were
Dokploy API operations; SSH/Docker inspection remained read-only.

The corrected resource has one application container, three separate named
volumes, no published host ports, no privileged mode or Docker socket mount,
read-only root and the six declared capabilities. Node/proof processes have UID
1000, zero effective capabilities and no-new-privileges. Connected VPN namespaces
contained only loopback and WireGuard; IPv6 default routing stayed in that
namespace. The application stayed available while the VPN was unavailable.

No production/staging deployment or configuration mutation was made by this
proof. The final read-only configuration comparison matched staging; production's
raw fingerprint differed from its initial snapshot although its deployed release
did not change. This difference is not attributed to this proof and was raised
with Stephen; no production correction was attempted.

Retain the separate proof for manual review, with fresh administrator setup and
VPN disabled. See [the operating/review script](../../dokploy-vpn-proof.md). This
temporary acceptance resource introduces no permanent host runner or production
placement change, so its lifecycle/evidence is kept here rather than changing
the homelab topology inventory.

## Risks and recovery

Only the new resource is affected. Stop it through Dokploy on failure; never fix
permissions through direct Docker commands. Do not request fresh volumes.

## Read-only follow-up — 2026-12-08

The original fingerprint difference is now explained. The rollback snapshot for
deployment `MekHZ03Ei-2oy30Omc6Yo` exactly reproduces the initial fingerprint.
Comparing that snapshot with current Dokploy settings identifies one field:
the `/media` mount's `volumeName` changed to a NAS-backed volume. Its mount record
ID and destination were retained. The other tracked fields, including environment
values and the database/vault mounts, match the original snapshot.

The original media volume is still present. A read-only manifest comparison found
all 56,663 original files at matching relative paths and sizes in the NAS volume,
plus 11,839 additional files. This was an inventory/size comparison, not a full
content-checksum verification. No storage rollback or production mutation was
performed during this follow-up. The available audit API was access-restricted,
so the actor that made the storage change was not attributed.

Separately, release PR #110 deployed Usage & storage at 04:40 UTC, after the
original warning. That later release accounts for the container restart observed
during diagnosis; it does not account for the earlier mount fingerprint. The
current 23 environment values, four mounts and file-based ingress match Dokploy's
saved configuration, and both container and public health checks pass.

This resolves the configuration discrepancy noted above. Any later VPN Compose
cutover must preserve the current NAS-backed media mapping alongside the existing
database/vault volumes, credentials and URL.
Production migration needs separate approval, verified backups, preserved external
volumes/keys, one SQLite writer and a VPN-capable rollback image.
