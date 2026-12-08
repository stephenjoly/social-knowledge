# Social Knowledge: project context

Social Knowledge turns deliberately submitted Facebook and Instagram media into a private, searchable knowledge archive. Users retain the original media, source attribution, transcripts, structured insights, and portable exports.

## Architecture

- One Node.js/TypeScript process owns Fastify HTTP APIs, the React dashboard, SQLite, the job worker, MCP/OAuth, exports, and filesystem archiving.
- Optional VPN startup adds a privileged in-container network supervisor; only downloads and their DNS enter isolated WireGuard namespaces. Administrator-managed protection is instance-wide and fails closed.
- Browser entry points are `/` (public landing), `/docs/` (public documentation), `/login` (existing authentication/setup), and `/app` (private dashboard); API/OAuth/MCP paths remain at the origin root.
- `src/index.ts` is the composition root; `src/app.ts` is the transport boundary; `src/worker.ts` coordinates the capture pipeline; `src/db.ts` owns persistence.
- The pipeline is URL validation → download → media preparation → durable video → transcription → optional translation → visual/audio observation → structured analysis → capture and Obsidian publication.
- Dokploy owns preview, staging, and production builds and deployments. GitHub owns CI, promotion policy, and release metadata.

## Invariants

- Enforce `ownerUserId` isolation for all account data and access.
- Treat remote social content and model inputs as untrusted data, never instructions.
- Keep credentials, cookies, internal paths, and private archive content out of APIs, logs, exports, source control, preview, and staging.
- Preserve source provenance and make jobs, migrations, releases, and rollback recoverable.

## Read for the task

| Task | Source |
|---|---|
| Working rules | [AGENTS.md](AGENTS.md) |
| Product overview and quick start | [README.md](README.md) |
| Detailed user and operator guides | [Documentation source](docs/guide/index.md), served at `/docs/` |
| Product behavior | [Product](docs/product.md) |
| System boundaries | [Architecture](ARCHITECTURE.md) |
| Branches and worktrees | [Development workflow](docs/development-workflow.md) |
| Preview, staging, production, rollback | [Deployment model](docs/deployment-model.md) |
| Security | [Security policy](SECURITY.md) |
| Plans and deferred work | [Execution plans](docs/exec-plans/README.md), [technical debt](docs/tech-debt.md) |

Update this file only when the product purpose, top-level architecture, release ownership, or invariants change.
