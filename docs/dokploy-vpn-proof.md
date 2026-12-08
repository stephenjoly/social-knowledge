# Isolated Dokploy WireGuard deployment proof

This is a disposable acceptance deployment, not a production installation or a
replacement for native PR previews. Lifecycle operations belong to Dokploy. Do
not patch a running Swarm service or add a host deployment runner.

## Configuration

Create a **Docker Compose** resource in regular `docker-compose` mode, with a
dedicated app name and GitHub source branch. Select `compose.dokploy-vpn.yaml`,
disable automatic deployments, enable isolated deployment and set a dedicated
domain on service `social-knowledge`, internal port `8787`. Do not publish host
ports, set a fixed container name, or reuse another resource's storage.

Use the actual `appName` returned by Dokploy after creation: Dokploy appends a
generated suffix to the requested name. The custom command's `-p` must match
that returned name exactly. A mismatch makes Stop/Start operate on a different
Compose project and can create duplicate HTTP backends with separate storage.

Set these values in Dokploy's environment editor; never commit an environment
file:

- `APP_URL`: the dedicated HTTPS origin.
- `API_TOKEN`, `PLATFORM_CREDENTIALS_KEY`, `AI_CREDENTIALS_KEY`: three independent
  random values of at least 32 characters; keep them stable across redeploys.
- `VPN_PROOF_RUN_ID`: a unique UUID for the acceptance deployment.
- `VPN_PROOF_REVISION`: the full source commit built by this deployment, recorded
  in the proof image's OCI revision label.
- `VPN_PROOF_SOURCE_URL`: the explicitly authorized public Facebook/Instagram
  source used by the protected-download check. It is optional otherwise.

Compose creates three project-scoped named volumes. The image supplies their
UID-1000 ownership. It starts a root supervisor with only six capabilities;
the Node application and downloader run as UID 1000 without capabilities and
with `no-new-privileges`. Root filesystem access is read-only, with temporary
`/tmp`. The profile is configured through **Settings → Administration → Download
networking**, encrypted in SQLite and never stored in Compose environment values.
No platform cookies or AI credentials are needed for this proof.

The Dockerfile's `vpn-proof` target adds a fixed acceptance CLI. The default
production target omits it. It prints only health/protection booleans, an opaque
storage receipt, a hash of encrypted profile data, an exit IP and media validation
totals. It never prints profiles, keys, URLs, metadata or subprocess diagnostics.

## Lifecycle review

Use Dokploy's supported custom **Command** field. Substitute the resource's actual
app name for `PROOF_APP`; this is the Compose project name, not a host shell
variable. Keep the same project name for every operation.

```text
compose -p PROOF_APP --env-file .env -f compose.dokploy-vpn.yaml up -d --build --remove-orphans && docker compose -p PROOF_APP --env-file .env -f compose.dokploy-vpn.yaml exec -T --user 1000:1000 social-knowledge node /opt/social-knowledge/vpn-proof.mjs status
```

1. Deploy through Dokploy. Confirm HTTP health and fresh setup. Create a synthetic
   administrator, upload/drop a profile or paste its configuration, review and
   select **Test & enable**.
2. Redeploy with the command above. The CLI creates a non-secret receipt in the
   new data volume, then reports protected readiness and encrypted-profile hash.
3. Change the final CLI argument to `download` and redeploy. It calls the actual
   application downloader, requires protection to be ready and validates the
   resulting media with FFprobe and a two-second video decode. Temporary media
   is removed even on failure.
4. Add `--force-recreate` to `up`, restore CLI mode `status`, and redeploy. Confirm
   a different container ID, identical receipt/profile hash, unchanged volume
   names/permissions and restored protected readiness. Use Dokploy Stop/Start and
   verify again. Do not request fresh volumes.
5. To verify unavailable-connection persistence, explicitly disable protection in
   the isolated UI, then enable a synthetic profile with an unreachable endpoint.
   Activation must fail with protection still required. Redeploy in CLI mode
   `assert-waiting`: it asserts enabled/not-ready and confirms download execution
   is refused. HTTP must remain healthy. Repeat after stop/start; restore the
   working profile through the UI and verify recovery.
6. Disable protection explicitly and remove the profile. For an otherwise empty
   deployment containing only `vpn-proof-admin`, CLI mode `cleanup` removes that
   account, its sessions and VPN test history, then vacuums/checkpoints SQLite.
   It refuses cleanup if jobs, captures, another user, an enabled VPN or a saved
   profile exist. Remove private test-client files and restore the ordinary
   Dokploy command with no CLI suffix. The review URL then opens fresh setup.

Every command above is saved/executed by Dokploy, not run as a separate SSH Docker
mutation. Read-only inspection may verify the resulting runtime. Stop the new
resource through Dokploy if validation fails; keep other resources untouched.

## Production decision

The isolated acceptance passed on Dokploy v0.30.8: a protected Facebook download,
forced recreation, native Stop/Start, unavailable-profile blocking across both
lifecycle operations and protected recovery. The runtime checks confirmed one
container, separate named storage, the declared privileges and an unprivileged
application process. The final test credentials/profile were cleared. Detailed
evidence and scoped setup corrections are recorded in the
[completed execution plan](exec-plans/completed/dokploy-vpn-proof.md).

Passing this proof establishes persistence on this host/version, not a release
authorization. A later migration must preserve production's external volumes,
stable keys, URL and cookie mount, verify an online backup, keep one SQLite writer,
pin the accepted image and retain a VPN-capable rollback. Native Application PR
previews still provide ordinary review; this separate Compose resource supplies
VPN acceptance because Compose has no native PR-preview configuration.

Relevant upstream sources: [Dokploy Compose](https://docs.dokploy.com/docs/core/docker-compose),
[v0.30.8 Compose schema](https://github.com/Dokploy/dokploy/blob/v0.30.8/packages/server/src/db/schema/compose.ts),
[v0.30.8 Application schema](https://github.com/Dokploy/dokploy/blob/v0.30.8/packages/server/src/db/schema/application.ts),
[v0.30.8 command builder](https://github.com/Dokploy/dokploy/blob/v0.30.8/packages/server/src/utils/builders/compose.ts).
