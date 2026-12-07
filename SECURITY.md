# Security

## Optional download VPN boundary

The VPN-enabled startup mode uses a privileged network supervisor with a private
Unix socket and fixed validated operations. Kernel WireGuard's encrypted transport
stays in the ordinary container namespace; protected download processes receive a
namespace with only loopback and WireGuard. DNS forwarding occurs inside that
namespace. The application and downloader run without effective capabilities.
The optional namespace-administration capability SYS_ADMIN is broad; this changes
the container's trust boundary and is never enabled by ordinary startup.

Only browser-session administrators may manage this instance-wide configuration.
The profile importer rejects hooks, additional peers, arbitrary commands, custom
routing and split tunnels. The supervisor independently validates profile fields
and the fixed yt-dlp argument grammar. It never invokes a shell or wg-quick.
Downloads receive no application environment credentials. WireGuard private and
preshared keys are authenticated-encrypted at rest with a separate key-derivation
context; plaintext is never returned after saving or included in portable exports.

An enabled requirement survives unavailable credentials, missing helpers and
restarts. A VPN outage blocks downloads rather than permitting direct networking.
Do not roll back such an installation to older binaries that ignore this setting;
use a VPN-capable rollback image or explicitly stop downloads first. VPN egress
does not change platform account identity supplied by saved social cookies.

## Reporting a vulnerability

Please do not open a public issue for a suspected vulnerability. Report it privately through GitHub's **Security → Report a vulnerability** flow after the repository is published.

Include the affected version or commit, reproduction steps, impact, and any suggested mitigation. Avoid including real access tokens, social-media cookies, personal archive content, or other sensitive data.

## Deployment model

Social Knowledge is designed as a private, self-hosted application. Keep the application on loopback or a private network, terminate TLS at a trusted reverse proxy, and configure `TRUSTED_PROXIES` with only the proxy addresses or CIDRs that directly connect to the app.

The first successful registration claims the administrator account without requiring the deployment's `API_TOKEN`. Therefore, an unclaimed instance exposed to the internet can be taken over by its first visitor. Keep a fresh deployment on loopback or a private network until its intended administrator has completed registration, then confirm browser login before widening access.

After the archive is claimed, only administrators can create accounts through 24-hour, single-use invitation links. Treat each invitation link as a password: share it only through a trusted private channel, never include it in tickets, logs, source control, or chat transcripts, and revoke it if it might have been disclosed. Administrator invitations grant account-management authority; use member invitations by default.

Store `API_TOKEN`, the OpenAI key, social-media cookie files, runtime databases, media, exports, invitation links, and knowledge-vault content outside Git. `API_TOKEN` remains for legacy Shortcut capture and an encryption-compatibility fallback; it is no longer a setup or browser-login credential. The checked-in `.gitignore` excludes the standard local paths, but operators are responsible for validating custom deployment paths.

`DEMO_ACCOUNTS_ENABLED` intentionally publishes synthetic login credentials through the login page. It is disabled by default and must be enabled only for isolated preview or staging Applications containing no real user information. Preview databases are disposable and isolated from one another; they do not share accounts or archive data even when they inherit the same demo credentials.

The public GitHub Pages project homepage is separate from the running application and does not require making the application publicly reachable. Built documentation under `/docs/` is anonymous and shares the application instance’s network reachability. It contains only explicitly selected static project guidance; it must never include account data, private archives, credentials, or internal execution plans. Serving documentation does not change the private dashboard or API authentication rules.
