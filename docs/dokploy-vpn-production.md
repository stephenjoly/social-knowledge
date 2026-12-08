# WireGuard production cutover through Dokploy

This is the reviewed cutover procedure for the optional download VPN. It does not
activate a profile. All production lifecycle/configuration changes use Dokploy;
SSH/Docker may inspect runtime state read-only. The production release PR promotes
accepted staging. Its infrastructure handoff needs final owner approval before
changing the active deployment owner.

## Current deployment

The owner approved the handoff on 2026-12-08. Release PR #115 promoted main commit
`f445bf566541f4cc68efd78407b4a6b0094c1f24`, whose tree matches accepted staging
`408924ea5c2b17e15c9da607dd6c4f230c20f4be`. Dokploy Compose resource
`social-knowledge-production-vpn-nohlfc` is the sole active production owner;
deployment `6JL5UDu2GsznC-_9QMqJM` uses the accepted staging image digest
`sha256:7cf8eb8968a5f6f112de2b8da112af185a2734f1ed56827d75be90a4dd724967`.

Both production resources have automatic deployment disabled. The old native
Application and its route are retained stopped/disabled for rollback. Existing
storage, environment and session/credential fingerprints matched after cutover;
the online SQLite backup passed integrity and foreign-key checks. Protection is
disabled and no WireGuard profile is saved. After explicit owner permission,
the existing browser session passed archive, search, export-list, capture-detail
and administrator VPN checks (HTTP 200), plus a media range of at most 1 KiB
(HTTP 206). Only status codes and pass/fail were reported; private content stayed
inside the browser. No production capture or paid AI call was invoked.

## Release inputs

Use `compose.dokploy-production-vpn.yaml` as the new regular Docker Compose
resource's path. Keep auto-deployment disabled. This resource promotes the exact
tested staging image instead of rebuilding an untested image from main. Before
each subsequent release, promote its accepted digest through Dokploy after the
staging-to-main PR passes. Existing native staging/PR preview behavior is retained.

Copy the live production environment inside the deployment host directly between
Dokploy APIs, keeping existing values byte-for-byte. Never copy it through chat,
the laptop, a PR or a test environment. Preserve `API_TOKEN`,
`PLATFORM_CREDENTIALS_KEY`/its existing fallback, `AI_CREDENTIALS_KEY`/previous keys,
URL, models, notification settings and runtime limits. Use the standard Compose
environment-file format; Dokploy prepares its quoting. Validate the rendered
container values against the source environment in memory before accepting the
handoff. Do not invent replacement encryption keys.

Add only these operator inputs in Dokploy:

- `RELEASE_IMAGE_REPOSITORY` and `RELEASE_IMAGE_SHA256`: split the accepted staging
  registry digest at `@sha256:`. Validate the digest is 64 hexadecimal characters.
- `DATA_VOLUME_NAME`, `VAULT_VOLUME_NAME`, `MEDIA_VOLUME_NAME`: the exact currently
  mounted volumes from the live service. Media now uses NAS storage; do not infer
  its name from historical self-hosting defaults. All three are required external
  volumes, so a missing volume fails instead of silently creating an empty archive.
- `FACEBOOK_COOKIES_HOST_PATH` and
  `FACEBOOK_COOKIES_TARGET`: the existing bind source/destination. Keep the app's
  cookie environment unchanged. No cookie contents enter Dokploy environment.

Read Dokploy's actual returned `appName`, including its generated suffix, and use
that exact Compose project name. Configure an isolated network and the existing
production domain on service `social-knowledge`, port `8787`. No host port,
container name, Docker socket or privileged mode is required.

## Before approval

Record the accepted staging SHA/tree, immutable digest and acceptance evidence.
The production release's main tree must match that accepted tree. Inspect the
current production resource, mounts, environment fingerprints, cookie bind,
ingress, worker state and known-good immutable image. Prepare the new resource
without starting it or exposing duplicate backends. Keep production credentials
out of the VPN acceptance resource.

Create and verify a fresh online SQLite backup on the production host, including
checksum, `integrity_check` and foreign-key checks. Retain the current production
image by immutable digest and the existing resource. Document active work and the
brief stop/start outage in the final approval request.

## Approved handoff

1. Disable automatic deployment on the old native production Application and
   confirm no pending deployment can restart it. Promote staging to main through
   the release PR after required checks and final approval.
2. Stop the old Application through Dokploy. Verify its task/worker stopped before
   starting Compose. VPN profiles require stop-first handoff even though ordinary
   workers can coordinate a start-first handoff with the SQLite worker lock.
3. Deploy the new Compose resource through Dokploy, using the exact external
   volumes, environment and accepted digest. The single Compose definition also
   retains the existing cookie bind. One application container must be running.
4. Check the pinned image, expected executable fingerprints, UID/capabilities,
   no-new-privileges, environment equality, NAS/data/vault mounts, cookie read-only
   bind and public route. Verify SQLite and worker-lock ownership.
5. Exercise login/session continuity, read-only archive/media, search, export-list,
   Agent API and OAuth/MCP discovery. Perform an authorized capture/retry only if
   its external credential/cost scope is already approved. Inspect actual capture
   progress; `/health` alone is insufficient worker evidence.
6. Leave protection disabled for this first rollout. An administrator can later
   upload/drop/paste the intended profile and enable it. Saved preview test keys
   are never transferred to production.

The saved Dokploy Command is the following single line, substituting the actual
app name. This installation-specific definition includes the existing cookie
bind; general installations without that bind use the ordinary self-hosting
Compose files.

```text
compose -p ACTUAL_APP_NAME --env-file .env -f compose.dokploy-production-vpn.yaml up -d --no-build --remove-orphans
```

The complete definition keeps native Dokploy Start on the same pinned image,
external volumes and cookie bind. The installed version's Start reads only
`composePath`, not extra files in a custom Command.

## Recovery

Keep one active worker/deployment owner. On failure, stop the new Compose resource
through Dokploy before starting the retained Application. Confirm protection is
disabled before starting the historical pre-VPN image. Once protection is enabled,
use a VPN-capable rollback image; absence of supervisor support must keep downloads
queued. Preserve NAS and database state written after handoff. Do not restore an
older database for a routine application rollback.
