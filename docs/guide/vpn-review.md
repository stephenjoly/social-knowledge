# Download networking review

This developer review uses disposable synthetic accounts, keys and a simulated
supervisor. It does not establish a real VPN. The separate Linux integration
harness exercises real kernel WireGuard with generated keys and a synthetic peer.

## Browser review

After building, start the loopback-only review:

~~~bash
npm run build
npx tsx scripts/vpn-review-server.ts
~~~

Open http://127.0.0.1:4196/app?settings=network. Sign in as vpn-review-admin or
vpn-review-member using the synthetic password printed by the review process.
Both use the synthetic password **Synthetic-Vpn-Review-2026!**. Download the
sample while signed in at http://127.0.0.1:4196/__review/profile.conf, or use the
local profile path printed by the process. The review displays a synthetic-mode
notice; use the sample instead of real provider credentials. Stopping the
review process removes only its disposable database
and profile.

The review follows the existing Settings layout and these states:

1. **Download networking — disabled:** confirm the normal connection explanation
   and upload/paste alternatives.
2. **Profile review:** drag the synthetic file into the upload area (or use the
   file picker) and inspect endpoint, interface, DNS and full-tunnel routes.
   The area highlights during a file drag and accepts one profile at a time.
   Private keys must not appear in the review.
3. **Connected:** test and enable. Confirm the synthetic exit IP and shared scope.
4. **Waiting:** from the signed-in page's browser console, submit an outage with
   fetch('/__review/tunnel/down', { method: 'POST' }). The Settings status updates
   within five seconds; Activity explains why downloads wait. Replace down with
   up to simulate recovery.
5. **Disable protection:** acknowledge direct networking before disabling. Try
   **Paste configuration**, paste the synthetic file's complete contents, review
   the imported settings and enable again. Editing the text requires a fresh
   review. Saved private keys must not repopulate the text area.
6. **Member access:** sign in as vpn-review-member. The administration topic is
   absent, a direct topic URL opens My account, and administration APIs deny access.

Automated browser checks:

~~~bash
E2E_BASE_URL=http://127.0.0.1:4197 npx playwright test e2e/download-network.spec.ts --workers=1
~~~

Screenshots are written to the ignored artifacts/vpn-review folder. The review
server must remain loopback-only and must not replace a production runtime.

## Real Linux networking proof

On a disposable Linux Docker host:

~~~bash
docker build -f deploy/vpn/Dockerfile.proof -t sk-wireguard-proof .
docker network create sk-wireguard-proof
docker run --rm --network sk-wireguard-proof --read-only \
  --tmpfs /tmp:rw,noexec,nosuid,size=64m --cap-drop ALL \
  --cap-add NET_ADMIN --cap-add SYS_ADMIN --cap-add SETUID --cap-add SETGID \
  --cap-add NET_BIND_SERVICE --cap-add KILL sk-wireguard-proof
docker network rm sk-wireguard-proof
~~~

The fixture checks protected DNS/HTTP, interface and route isolation, process
privileges, exclusion of application environment secrets, cancellation, generation
tokens, outage, recovery and interface deletion. It uses no real provider keys,
public downloads, host networking, Docker socket mount or host route changes.
