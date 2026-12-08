# Architecture

Social Knowledge is a single-process TypeScript application with a React browser client. The monolith is intentional: one deployable owns ingestion, processing, search, export, and the authenticated UI while keeping data local and operational complexity low.

The same runtime serves the public Unfold landing at `/`, public documentation under `/docs/`, existing sign-in/first-account/invitation screens at `/login`, and the session-protected dashboard at `/app`. Signed-out app visits preserve their destination through login; signed-in login visits continue to the app or an allowlisted OAuth authorization URL. APIs, OAuth and MCP retain their origin-root paths. Old root tab/job/capture bookmarks redirect to `/app`, and a small public browser script forwards old fragment invitations to `/login` without putting tokens in HTTP requests. Unknown browser paths return 404 rather than the dashboard shell.

The build packages `site/` into `dist-ui/landing/`, separately from Vite assets, and adds instance sign-in/open-app links plus legacy-invitation handling. The links use `GET /api/auth/session`, an anonymous, non-cacheable endpoint that returns only an `authenticated` boolean. The standalone Pages bundle stays host-independent. Landing artwork and styling remain authored under `designs/landing/`.

The documentation build publishes only the pages and assets explicitly listed in
`docs-site/manifest.json` into `dist-ui/docs/`. User and operator guides live in
`docs/guide/`; planning notes and the rest of the repository documentation tree
are excluded from the public bundle. The documentation pages and local search
index contain static project guidance, never account or archive data. `/docs/`
is anonymous, while the existing `/app` authentication boundary is unchanged.
`scripts/build-docs.mjs` renders the allowlisted Markdown through ReactMarkdown
and `docs-site/template.mjs`; it validates local publication links and heading
anchors before replacing the prior output. The reader's styles and local search,
theme, and navigation behavior live in `docs-site/assets/`. The public landing's
Docs link points to `/docs/` in an application build and to the application docs
URL from the standalone GitHub Pages bundle.

## System map

Completed-video reprocessing has separate owner-scoped `reprocess_runs` and
`reprocess_events` tables; it never changes the original completed ingestion job
into a pending or failed job. Authenticated capture endpoints enqueue one active
run per capture, snapshot analysis settings and baseline state, and expose safe
bounded history. The existing `JobWorker` loop alternates ingestion and
reprocessing under one concurrency guard. `Reanalysis` prepares a private plan
and publishes through durable journals/backups, preserving original media,
transcript and manual filing. Interrupted analysis requires explicit retry;
interrupted publication resumes without repeating paid analysis. Clients poll
owner-scoped run state and refresh capture/gallery data after completion.

Publication retry eligibility is persisted separately from run status, so a
temporarily blocked repair waits at least five seconds while other eligible
work continues. Reanalysis holds an OS-managed SQLite lock in a separate file
per manifest, leaving the main archive database free during processing. A
process crash releases the lock without depending on PID identity. Legacy
ambiguous locks are preserved for operator inspection. Recovery revalidates
capture state and note bytes after gallery I/O, and an already-applied journal
verifies its output without rewriting a valid note. Provider readiness checks
are local: both the selected summary connection and the owner's OpenAI visual
connection must be usable before a run starts analysis.

```text
Apple Shortcut / browser / MCP client
                 |
            Fastify app
          (`src/app.ts`)
          /      |       \
   auth/API   knowledge   OAuth/MCP
       |          |          |
              JobStore (SQLite)
                    |
               JobWorker
                    |
 URL -> yt-dlp -> FFmpeg -> durable video -> transcription -> translation -> analysis
                    |
          media archive + SQLite capture + Obsidian note
```

`src/index.ts` is the composition root. It loads validated configuration, creates storage, initializes services, starts Fastify, and controls worker shutdown. Runtime services receive dependencies through constructors or explicit parameters.

The worker holds an OS-managed exclusive SQLite lock in a separate file on the
shared data volume. A replacement waits without recovering or claiming work
until the incumbent exits or finishes draining. `/health` probes the catalog
connection, independently of worker ownership. Shutdown allows up to eight
seconds for the worker and one more second for lingering HTTP streams before
attempting a non-waiting WAL truncate checkpoint and closing SQLite.
The lock holder clears orphan worker scratch after recovery and prunes expired
auth records and unreferenced videos from old failed jobs on startup and every
six hours. `SAVED_VIDEO_RETENTION_DAYS` defaults to 14; `0` disables video pruning.
Standalone CLI reanalysis uses separate scratch space. AI client requests have
one retry and a three-minute default per attempt; translation and synthesis use
90- and 120-second budgets, respectively.

After media preparation succeeds, the worker writes the source video to the media
volume and commits an owner-scoped saved-video record for the job. Activity can
serve that file through a private Range endpoint while analysis is pending or
failed. Retries rebuild scratch media from the saved file and its retained source
metadata. Completed captures reference the same video and publish their notes,
search records, and remaining assets through the normal archive flow.

## Major boundaries

Optional single-container WireGuard startup adds a Python network supervisor and
anonymous Linux download namespaces. The ordinary Node application keeps direct
network access and its existing unprivileged startup. VPN mode launches that same
application as the ordinary user beneath the supervisor. Only the supervisor has
network/namespace, identity-switching, DNS binding and cancellation capabilities.

DownloadNetworkService owns the shared protection requirement, encrypted singleton
configuration, transition serialization, worker readiness gate and execution
adapter. Its administrator-only HTTP routes share the existing browser session
and origin checks. The browser and member-facing waiting projection never receive
secrets. Upload and pasted configuration share one strict single-peer validation
model; the privileged supervisor independently validates its input.

The supervisor retains WireGuard's encrypted transport socket in the ordinary
namespace while moving its sole tunnel interface to the download namespace.
Namespace-local DNS binds Docker's loopback resolver address and forwards only to
the configured VPN DNS. No physical interface or direct fallback route enters the
download namespace. Generation tokens refuse downloads crossing cancellation or
configuration changes. A missing tunnel/helper blocks capture claims; interrupted
downloads return to queued without consuming an attempt. Existing reanalysis can
continue. Runtime health is independent of VPN readiness.

| Area | Primary files | Responsibility |
|---|---|---|
| HTTP and sessions | `src/app.ts`, `src/auth.ts`, `src/browser-routes.ts` | Input validation, authentication, ownership, response shaping and allowlisted browser return paths; `/`, `/docs/`, `/login` and `/roadmap` serve public pages |
| Capture queue | `src/worker.ts`, `src/failures.ts`, `src/events.ts` | Job lifecycle, retry, recovery, progress events |
| Activity read model | `src/activity.ts`, `src/app.ts`, `src/db.ts` | Owner-scoped counts and pages, safe job and event projections, five-stage timing, bulk retry |
| Acquisition | `src/url.ts`, `src/downloader.ts`, `src/media-processor.ts` | URL allowlisting, bounded download, metadata, audio and frames |
| AI processing | `src/transcriber.ts`, `src/translator.ts`, `src/video-analyzer-factory.ts`, `src/video-observer.ts`, `src/frame-curator.ts`, `src/audio-observer.ts`, `src/analyzer.ts` | Typed model interactions, holistic video triage, post-synthesis frame curation, and knowledge extraction |
| Persistence | `src/db.ts` | SQLite schema, migrations, account-scoped records and queries |
| Archive | `src/archive.ts`, `src/vault-writer.ts`, `src/library-publisher.ts` | Durable media, Markdown notes, library publication |
| Knowledge access | `src/knowledge.ts`, `src/ask.ts`, `src/mcp.ts`, `src/openapi.ts` | Search, role-preserving conversational retrieval, compaction checkpoints, read-only agent access and contracts |
| Connections | `src/oauth.ts`, `src/platform-connections.ts` | MCP authorization and encrypted platform credentials |
| Browser UI | `web/`, `docs/roadmap/2026-09-24/` | Authenticated dashboard consumes HTTP APIs rather than storage directly; the canonical roadmap dashboard and its Markdown source are copied into the UI build for the public `/roadmap` route |
| Operations | `Dockerfile`, `compose*.yaml`, `deploy/`, `scripts/` | Reproducible build, deployment, smoke checks and rollback |

## Dependency direction

Keep dependencies flowing from composition and transport toward focused services and data types:

```text
index/app/worker -> domain services -> db/config/types
web UI          -> HTTP contracts
```

Library browsing uses owner-scoped populated trees and a compact recursive content projection for node maps. Captures in descendant categories are included, with stored summaries and takeaways linked to their source notes. Markdown text is escaped; the browser projection omits archive paths and raw capture records.

Domain services must not depend on initialized server instances or UI code. The UI must not rely on database layout or private archive paths. Cross-cutting services such as events and notifications are injected into the worker.

## Browser modules

`web/main.tsx` composes authentication, navigation, shared Activity state, and the
capture and command dialogs. `web/pages/` contains the sidebar shell, Inbox,
Activity, Knowledge base, capture notes, Ask, authentication, and Settings.
`web/shared/` owns browser HTTP helpers, response types, and formatting; these
modules consume HTTP contracts and never import initialized server services.

The shell owns the selected settings topic and renders the account or workspace
navigation in its single sidebar. Capture notes replace the visible page inside
the shell while preserving that page's browsing state. The capture dialog opens
over the current destination. Shared controls live in `web/components/ui/`, with
colours and geometry defined in `web/design-tokens.css`; page styles remain next
to the corresponding modules in `web/`. Account administration and Shortcut setup
retain their focused modules, using the shared settings controls.

App navigation keeps settings topics in browser history and runs the shared
`web/unsaved-changes.ts` guard before leaving editable settings. Account changes
clear transient private state and advance a session generation so delayed reads,
mutations, and event callbacks cannot populate the next account's workspace.
Inbox layout preference is scoped to the account in browser storage; switching
Rows/Tiles preserves the loaded query results and browsing position.

Ask binds its source panel to an individual answer through `ask-format.ts`, which
also maps persisted failure codes to controlled recovery messages. The thread
tracks whether the reader is following incoming text and preserves citation focus
and reading position across capture-note navigation. Settings setup progression
lives in `web/ai-setup-progress.tsx`; saved configuration remains authoritative.

Ask's contextual turn planner separates app-scoped conversation, clarification and
redirects from archive retrieval and source reuse. The existing harness owns
history, compaction and streaming; no general agent runtime or write tools are
exposed. Reasoning serves archive tasks and saved material and must be distinguished
from saved-source facts. Empty retrieval returns a concise deterministic search
outcome, without another generation call or an exhaustive-absence claim. External
research is outside the assistant's mandate. The
existing nullable message sufficiency is null when archive sufficiency does not
apply, false for an archive miss, and true for an evidence-backed answer. Source
IDs remain validated against owner-scoped retrieved evidence.

## Data and trust boundaries

- Every account-owned job, capture, connection, export, API key, and OAuth grant is scoped to a user.
- API keys carry a persisted full or capture scope. The additive migration preserves full access for existing keys. Capture keys can submit links, inspect owner-scoped Shortcut receipts, and call the bearer-only connection diagnostic; Agent API and MCP knowledge access require full keys (or existing read-only OAuth grants for MCP). The diagnostic returns only credential validity/scope and saved AI configuration readiness, with no job creation.
- Account profile fields and suspension state live on the existing users table through additive migrations. Session, API-key, and OAuth lookups enforce suspension at authentication boundaries while preserving account-owned records. Profile and password mutations act only on the session owner; administrator mutations affect access metadata, never private archive content.
- AI provider credentials and task assignments are separate records. Task assignments own the validated provider, model, and thinking level. Legacy per-provider preferences remain compatible but do not change saved task assignments. Capture jobs snapshot selected models and thinking level at submission or manual retry; Ask uses the current shared analysis assignment. Updating settings does not mutate already queued jobs.
- Explicit AI connection diagnostics use the account's saved task selection with bounded sample requests. They do not create archive or conversation records. Uploaded test audio stays in memory, and responses contain controlled result codes and selection metadata rather than provider output or raw diagnostics.
- Authenticated ingestion retains valid HTTPS submissions as owned jobs. Unsupported-platform bookmarks start in a terminal failure state and cannot enter the capture queue; the downloader keeps its Facebook/Instagram allowlist. Shortcut status reads use capture credentials with the same ownership boundary.
- Unsupported terminal bookmarks have a nullable `jobs.archived_at` visibility field,
  added after the legacy ownership migration. Owner-scoped archive/restore endpoints
  change only that field and return the safe Activity projection. Normal Activity,
  attention, and retry selections exclude archived jobs; the archived filter and
  direct owner detail preserve access to their URLs and event history. Restoring
  never queues work. Older binaries ignore the additive column and can show these
  bookmarks again, while retaining their existing unsupported-platform retry block.
- SQLite is the catalog and queue source of truth. Media and generated notes are referenced durable filesystem artifacts.
- Activity responses use an explicit public projection. Raw job records, diagnostic errors, cookie data, credentials, and internal note paths stay behind the persistence boundary. Failed events persist an optional, allowlisted failure code per attempt; legacy causes are inferred only from known historical message prefixes, otherwise remain unavailable. Raw diagnostic text never supplies UI copy. The failure list pages independently of the capture table; bulk retry selects all eligible account-owned failures in one transaction.
- Social content and model inputs are untrusted. Model outputs are accepted only through explicit structured schemas.
- Platform cookies are filtered by domain, encrypted at rest, materialized only in a mode-`0600` temporary file, and excluded from exports.
- External programs are invoked with bounded inputs and argument arrays; the application does not assemble shell commands.

## Change rules

- A new endpoint needs boundary validation, authentication/authorization coverage, and a stable response contract.
- A schema change needs an in-place migration, tests against existing-shaped data, and a rollback assessment.
- A new pipeline stage needs explicit job status/progress behavior, failure classification, and restart semantics.
- A new export or agent surface must default to the least data necessary and must not reveal internal paths or credentials.
- Update this document when a component, ownership boundary, persistence model, or dependency direction changes.

## Video understanding

FFmpeg samples the full bounded video at `2 fps` through 120 seconds (`1 fps` longer). Stage 1 uses tile-aware near-duplicate comparison to tolerate codec noise while preserving localized text, icon, and color changes and temporal anchors; original media remains archived. Stage 2 (`src/video-observer.ts`) runs holistic `detail: "low"` thumbnail triage alongside transcript, audio classification, and source description before targeted `detail: "high"` observation through the owner's OpenAI vision connection, independently of the selected summary provider. Validated observations go to the chosen text summary provider, including Cerebras. Stage 3 (`src/frame-curator.ts`) maps the finalized takeaways, entities, and grounded items to the minimal set of necessary supporting frames via the explicit OpenAI vision client, with deterministic safeguards preserving grounded items and numbered sections. Missing vision support or invalid evidence fails explicitly. The title is published only after complete analysis.

Runtime instructions are versioned in `src/video-playbook.ts` (`video-understanding/3`); historical `video-understanding/1` and `video-understanding/2` records remain readable. Persisted `videoUnderstanding` contains safe timestamps, coverage, observations, audio evidence, optional curation decisions, and resource provenance, never frame paths. Long videos scan at most 240 evenly distributed candidates with an explicit coverage warning. Automatic similar-print lookup has been removed. Historical resource provenance remains readable. See [video operations](docs/video-understanding.md) for budgets, configuration and reversible maintenance.

### Sampled frame galleries

`src/frame-gallery.ts` defines the sampled-frame and public projection contracts. `src/frame-gallery-store.ts` validates and publishes immutable owner/job-scoped thumbnails and manifests (`version: 1` for legacy/non-curated galleries; `version: 2` for curated galleries with `redundant`/`unneeded` skip reasons, `scannedFrameCount`, and per-frame `supportingNote` labels); `src/frame-gallery-routes.ts` serves only the owned capture's active version. `AnalysisResult.frameGalleryId` is assigned by runtime orchestration, not model output. Ingestion saves this reference with the capture. Reanalysis stages a digest-bound sidecar and publishes before its existing atomic analysis update; rollback restores the previous reference. No SQLite schema migration or legacy backfill is needed. Observation coverage and representative timestamps come from validated video understanding, independently of the sampler's retained decisions.
