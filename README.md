# Continuum

Continuum is a project to build a durable execution runtime for AI agents. Phase 0 establishes the local development environment, a health API, and a web shell.

## Local setup

Use Node.js 24 LTS (`24.12.0` or newer in the 24.x line), pnpm `10.34.9`, Docker Engine with Compose v2 or newer, and Linux containers. The repository pins the Node version used in CI in `.node-version`. On Windows, use WSL2 with Docker Desktop integration or Docker Desktop in Linux container mode.

From the repository root, enable the pnpm shim with `corepack enable pnpm` if Corepack is available and pnpm is missing. Otherwise, install the pinned version with `npm install --global pnpm@10.34.9`.

```sh
pnpm install --frozen-lockfile
cp .env.example .env
```

In PowerShell, use `Copy-Item .env.example .env`. Replace both occurrences of `replace-with-local-password` in `.env` with the same local password. A random hex string works as-is in a database URL.

```sh
docker compose --env-file .env -f infra/compose.yaml up -d --wait
pnpm db:migrate
```

Run `pnpm dev:api` and `pnpm dev:web` in separate terminals. The web shell is at `http://127.0.0.1:3000`. The API defaults to `http://127.0.0.1:4000`.

```sh
curl --fail http://127.0.0.1:4000/health/live
curl --fail http://127.0.0.1:4000/health/ready
```

Use `curl.exe` in Windows PowerShell. Liveness returns HTTP 200 when the API responds. Readiness returns HTTP 200 after PostgreSQL answers the probe and the baseline schema exists. It returns HTTP 503 when either check fails.

## Verification

```sh
pnpm format:check
pnpm lint
pnpm typecheck
pnpm test
pnpm build
docker compose --env-file .env -f infra/compose.yaml config --quiet
pnpm db:migrate
pnpm test:integration
```

The integration suite requires the migrated PostgreSQL instance. The production web shell can be served with `pnpm start:web` after building it.

Run `pnpm db:generate` after changing the Drizzle schema and review the resulting SQL and metadata in `packages/db/migrations`. Apply migrations before checking readiness. Reapplying the migration command to an up-to-date database is safe.

## Stop and reset

Stop the web and API processes with Ctrl+C. Run `docker compose --env-file .env -f infra/compose.yaml down` to stop PostgreSQL and retain its data volume.

A reset permanently deletes the local PostgreSQL volume. Back up any needed data and explicitly confirm that you intend to delete it before running `docker compose --env-file .env -f infra/compose.yaml down --volumes`. Start PostgreSQL and apply migrations again to initialize a fresh database.

See the [project specification](project_specs.md), [as-built architecture](docs/architecture.md), and [implementation progress](docs/PROGRESS.md).
