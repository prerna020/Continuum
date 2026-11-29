# Continuum

Continuum is a project to build a durable execution runtime for AI agents. The local scheduler runs deterministic tasks, records committed steps in PostgreSQL, and restores sandbox workspaces from verified checkpoints after a worker loses its lease.

## Local setup

Use Node.js 24 LTS (`24.12.0` or newer in the 24.x line), pnpm `10.34.9`, Docker Engine with Compose v2 or newer, and Linux containers. The CI workflow uses Node.js `24.14.0`. On Windows, use WSL2 with Docker Desktop integration or Docker Desktop in Linux container mode.

From the repository root, enable the pnpm shim with `corepack enable pnpm` if Corepack is available and pnpm is missing. Otherwise, install the pinned version with `npm install --global pnpm@10.34.9`.

```sh
pnpm install --frozen-lockfile
cp .env.example .env
```

In PowerShell, use `Copy-Item .env.example .env`. Replace both occurrences of `replace-with-local-password` in `.env` with the same local password. A random hex string works as-is in a database URL.

Set `API_AUTH_TOKEN` in your local `.env` to a randomly generated token. To generate a hex token, run `node -p "require('node:crypto').randomBytes(32).toString('hex')"`.

```sh
docker compose --env-file .env -f infra/compose.yaml up -d --wait
pnpm db:migrate
```

Run `pnpm dev:api`, `pnpm start:worker`, and optionally `pnpm dev:web` in separate terminals. The API defaults to `http://127.0.0.1:4000`, and the web shell is at `http://127.0.0.1:3000`.

```sh
curl --fail http://127.0.0.1:4000/health/live
curl --fail http://127.0.0.1:4000/health/ready
```

Use `curl.exe` in Windows PowerShell. Liveness returns HTTP 200 when the API responds. Readiness returns HTTP 200 when the PostgreSQL scheduler schema is available, and HTTP 503 when the probe fails.

## Run the scripted task

Send the API token in the `Authorization: Bearer` header. The following POSIX shell commands read it from the local environment file and create a run. Use a fresh idempotency key for each separate run.

```sh
API_AUTH_TOKEN="$(node --env-file=.env -p 'process.env.API_AUTH_TOKEN')"
curl --fail http://127.0.0.1:4000/v1/runs \
  -H "Authorization: Bearer $API_AUTH_TOKEN" \
  -H 'Idempotency-Key: text-analysis-001' \
  -H 'Content-Type: application/json' \
  --data '{"projectId":"855513ba-7d7d-4255-a766-e65112d3e59c","fixtureId":"text-analysis","provider":"scripted","task":"Hello durable world"}'
```

Reuse the key and the same input to retrieve the original acceptance response. Poll `GET /v1/runs/{runId}` for the latest status and results, and `GET /v1/runs/{runId}/events?after=0&limit=100` for ordered history. Set `after` to the returned cursor for the next page. The three text-analysis steps count words, Unicode code points, and lines. This fixture's `checkpointId` is null because its steps use no workspace.

Send a POST to `/v1/runs/{runId}/pause`, `/resume`, or `/cancel` with the same auth header and an empty request body. An active pause takes effect at the next safe boundary.

## Run the workspace fixture

Build the sandbox image and inspect its immutable local image ID. On Windows, prefix the pnpm command with `corepack.cmd` if your terminal lacks a pnpm shim.

```sh
pnpm sandbox:build
docker image inspect --format '{{.Id}}' continuum-sandbox:phase2
```

Set `SANDBOX_IMAGE` in `.env` to the printed `sha256:...` value. Run the migrations and restart the API and worker. Both processes use `ARTIFACT_ROOT`, which defaults to `.continuum/artifacts`. Keep this directory and the pinned image available for recovery.

With the API and worker running, start the reference coding agent from a third terminal:

```powershell
corepack.cmd pnpm demo:agent
```

The demo submits a new `broken-calculator` run with `provider: "scripted"`. The agent lists and reads the workspace, patches the calculator, runs its tests offline, and reports a summary. `GET /v1/runs/{runId}/checkpoints` lists the initial checkpoint and the checkpoints for each committed model or tool step. Only the patch changes the workspace digest. The earlier text-analysis example still uses its original deterministic steps.

The sandbox is for trusted fixtures on local Linux Docker. See [ADR 0003](docs/adr/0003-workspace-checkpoints.md) for storage, isolation, and durability limits.

## Optional OpenAI-compatible smoke run

Configure `MODEL_BASE_URL` (for example, `https://api.openai.com/v1`), `MODEL_NAME` (a model with Chat Completions function calling), and `MODEL_API_KEY` in your ignored `.env`. Restart the API and worker, then opt in explicitly:

```powershell
corepack.cmd pnpm demo:agent --openai-compatible
```

The smoke runner allows up to four model attempts and 14 committed steps. Each provider call requests at most 512 completion tokens and has a 20-second timeout. The provider may bill for input and output. Expect tool intents, test output, and a final summary in the run record when it succeeds. If the model returns malformed tool calls or exceeds a run budget, inspect the failure in `GET /v1/runs/{runId}/events`. CI uses the local scripted driver and a loopback transport fixture.

See [ADR 0004](docs/adr/0004-durable-agent-loop.md) for provider, tool, and retry decisions.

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
pnpm sandbox:build
pnpm sandbox:build:fault
pnpm test:sandbox
```

The integration and sandbox suites require a local PostgreSQL role with permission to create a temporary test database. Health checks use the database in `DATABASE_URL`, and scheduler and sandbox scenarios use disposable databases. The fault image is for the sandbox test suite. The production web shell can be served with `pnpm start:web` after building it.

Run `pnpm db:generate` after changing the Drizzle schema and review the resulting SQL and metadata in `packages/db/migrations`. Apply migrations before checking readiness. Reapplying the migration command to an up-to-date database is safe.

## Stop and reset

Stop the worker, web, and API processes with Ctrl+C. A worker that stops with a lease leaves it eligible for recovery after expiry. Run `docker compose --env-file .env -f infra/compose.yaml down` to stop PostgreSQL and retain its data volume.

A reset permanently deletes the local PostgreSQL volume. Back up any needed data and explicitly confirm that you intend to delete it before running `docker compose --env-file .env -f infra/compose.yaml down --volumes`. Start PostgreSQL and apply migrations again to initialize a fresh database.

Back up PostgreSQL and the artifact directory together with workers stopped. Retain the pinned images referenced by active checkpoints. During an application rollback, leave the additive migrations in place and quiesce Phase 3 agent runs before starting an older worker.

See the [project specification](project_specs.md), [as-built architecture](docs/architecture.md), and [implementation progress](docs/PROGRESS.md).
