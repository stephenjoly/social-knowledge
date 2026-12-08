# Deployment model

Social Knowledge uses one public source repository and isolated runtime environments. Publishing the source does not publish an archive or require the private application to be internet-accessible.

## Environments

| Environment | Source | Data | Purpose |
|---|---|---|---|
| Pull request | A `codex/*` branch targeting `staging` | Shared synthetic staging database, vault, and media volumes; preview credentials | CI, review, and native Dokploy preview acceptance |
| Staging | The `staging` branch built by Dokploy | Synthetic volumes shared with previews; staging credentials | Combined browser, API, OAuth, MCP, migration, and ingestion acceptance |
| Production | The `main` state promoted by an approved `staging` to `main` PR | Existing persistent production volumes | Personal archive and Apple Shortcut endpoint |
| GitHub Pages | Static files under `site/` | No application data or credentials | Public project homepage |

## Landing-page source

The approved Unfold page is authored under `designs/landing/`. Run
`node scripts/sync-landing-site.mjs` after changing its runtime assets to update
the public `site/` bundle. The explicit copy list includes only HTML, CSS,
JavaScript, the local font and its licence; design notes and other workspace
files are excluded. `npm run check:site` (also part of `npm run check`) rejects
stale public assets before merge.

The application build also packages this bundle under `dist-ui/landing/`, so
Dokploy serves the landing at the application's base URL. `/login` serves the
existing authentication/setup screens and `/app` requires a browser session.
Runtime-only integration reuses existing link styling for Sign in/Open app and
forwards legacy fragment invitations. Keep `APP_URL` set to the origin, without
an `/app` suffix; API, Shortcut, MCP and OAuth URLs are unchanged. GitHub Pages
remains an independent static project homepage, without instance login links.

The compact Get started block remains a labeled preview while the one-line
installer and portable iPhone Shortcut onboarding are deferred. Static-page
approval does not certify those flows. The existing GitHub Pages workflow
publishes `site/` on matching `main` changes; preparing a feature-branch bundle
does not deploy the public page or the private application.

## Documentation site

The application serves static project documentation at `/docs/`. Its intended
production address is `https://social-knowledge.stephenjoly.net/docs/`; a feature
branch does not make that route live in production. The normal staging and
approved production promotion path publishes it with the application.

`docs/guide/` holds the public Markdown sources. `docs-site/manifest.json`
explicitly selects the published pages and assets, and the normal application
build generates `dist-ui/docs/`. Docker includes those source/build inputs and
ships only the generated output. Adding an internal plan or another repository
Markdown file does not publish it automatically.

The homepage navbar and footer expose a Docs link. In the integrated application
it opens the same instance's `/docs/`; the standalone GitHub Pages bundle links
to `https://social-knowledge.stephenjoly.net/docs/`. The link remains visible on
phones. Search runs locally from the generated index, without a hosted search
service. The light/dark preference is stored in the reader's browser only.

Documentation requires no account and shares the instance's network reachability.
It does not require a new hostname, DNS change, service, database or external
search provider. Existing `/app`, API, OAuth and MCP access rules remain in force.
GitHub Pages continues to publish the separate project landing page under `site/`.

## Promotion

1. Create a `codex/*` branch from freshly fetched `origin/staging` and open a feature PR targeting `staging`.
2. CI must pass type checking, unit/integration tests, documentation checks, and the production build. Dokploy creates a collaborator-authorized disposable preview from the staging Application.
3. Validate affected flows in the preview using synthetic data, then merge approved work into `staging`.
4. Dokploy automatically builds and deploys permanent staging from `staging` into isolated volumes and credentials.
5. Test the combined staging release and record its full SHA. Include a production-shaped migration test when the schema changes. Retest if staging advances.
6. When the owner authorizes production, run **Prepare Production Release** or open a `staging` to `main` PR using the release template. Pull requests into `main` from any other branch fail policy validation.
7. Before merging, verify an online SQLite backup and retain the current production deployment as the rollback target. Production uses the image-only Compose resource: after the authorized release merge, explicitly promote the accepted staging digest through Dokploy. A main merge alone does not change its pinned image.
8. Verify the actual resulting `main` commit in production: health, browser login, capture submission, search/export, Agent API, OAuth, and MCP. CI or PR merge status alone is not deployment evidence.

When first deploying the worker-lock release, or rolling back to a binary
that predates the lock, stop the old worker before starting the replacement
on the same data volume. Once both versions participate in locking, start-first
handoff is supported. A healthy `/health` confirms SQLite is reachable, not
that this replica owns the worker lock: verify capture progress after handoff.
Set `SAVED_VIDEO_RETENTION_DAYS=0` to disable removal of old failed-job media;
it does not disable expired authentication record cleanup.

## Why production does not move

The production hostname, API keys, sessions, Apple Shortcut endpoint, Docker volume names, and stored archive remain unchanged. The current Compose resource retains the existing data/vault volumes and NAS media volume. SQLite migrations continue to execute in place at application startup.

Staging never mounts production volumes or production social-cookie files. It uses its own API token, OpenAI credential or constrained test credential, users, OAuth clients, and content. Its volumes can be reset without affecting production.

## Preview links

Optional WireGuard permissions need a Dokploy Compose resource on the installed
v0.30.8 deployment: its native Application model cannot persist the required
Linux capabilities. The separately approved [isolated VPN deployment proof](dokploy-vpn-proof.md)
uses its own branch, domain, volumes and secrets. It does not replace Application
previews or authorize a staging/production migration.

The [production VPN cutover procedure](dokploy-vpn-production.md) prepares a
separate image-only Dokploy Compose resource. Its digest is promoted from accepted
staging, and all external volumes/environment values are retained. Production
handoff was approved and completed with release PR #115 on 2026-12-08. The native
production Application is retained stopped with automatic deployment disabled;
the Compose resource is the sole active production owner. WireGuard remains
disabled until an administrator configures and enables it. Future deployment-owner
changes still require explicit approval.

GitHub Actions validates every pull request and pushes to `staging` and `main`. Dokploy builds the root Dockerfile for native staging and previews; production promotes its accepted immutable image. GitHub does not publish runtime container images. Permanent staging follows `staging`. Only feature PRs targeting `staging` receive collaborator-authorized disposable previews. All previews intentionally share staging's synthetic SQLite database, vault, and media volumes. Their runtime credentials come from the preview environment settings. Release PRs reuse permanent staging and must not create another preview. Staging and previews never mount production storage or credentials.

Preview writes are visible to staging and other previews. Use task-specific synthetic accounts and fixtures, preserve other tasks' data, and coordinate resets or incompatible schema changes. A preview container is disposable; removing it does not imply its shared data can be deleted.

Dokploy must keep **Require collaborator permissions** enabled, use a small preview limit, and remove preview Applications when PRs close. A preview URL proves only that an environment was created; it is not a health or acceptance attestation.

For convenient manual testing, the staging Application may set `DEMO_ACCOUNTS_ENABLED=true`; preview Applications use the shared synthetic member and administrator accounts in the non-production database. Never enable the flag on production or place real data in a demo account.

## First production cutover checklist

- Record the running production image ID and external volume names.
- Verify an online SQLite backup and its integrity.
- Confirm the candidate digest passed staging acceptance.
- Keep the production hostname, bound port, environment, cookie mount, and volume declarations unchanged.
- Change only `image:` to the accepted immutable digest and recreate the service.
- Run the complete production acceptance suite.
- Preserve the prior image and database backup until the release has remained healthy.

### Scoped preview queue isolation

PR86 opts into isolated subdirectories of the existing synthetic mounts. At startup, an exact `DOKPLOY_DEPLOY_URL` hostname beginning with `preview-` may select an operator-owned `DATA_DIR/preview-storage/<hostname>.json` file containing only `{ "namespace": "preview-pr86" }`. The validated namespace is appended to DATA_DIR, VAULT_DIR and MEDIA_DIR before the database or worker starts. Missing overrides preserve existing behavior; malformed overrides fail startup. Removing the matching override and redeploying restores the original paths. No other preview or production configuration is changed. Mount sharing alone is insufficient queue isolation: validate the effective database path and the worker that claimed the test job.
