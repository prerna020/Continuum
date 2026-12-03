# Continuum

Continuum is a durable execution runtime for AI agents. PostgreSQL records committed steps, and workers restore verified sandbox checkpoints after losing a lease. See the [architecture](docs/architecture.md), [Phase 7 verification](docs/PROGRESS.md#phase-7--hardening-and-evidence), and [raw benchmark results](docs/benchmark-results.json).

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

Run `pnpm dev:api`, `pnpm start:worker`, and optionally `pnpm dev:web` in separate terminals. The API defaults to `http://127.0.0.1:4000`, and the debugger is at `http://127.0.0.1:3000`. The web command reads the root `.env` so its server can authenticate requests to the API.

```sh
curl --fail http://127.0.0.1:4000/health/live
curl --fail http://127.0.0.1:4000/health/ready
```

Use `curl.exe` in Windows PowerShell. Liveness returns HTTP 200 when the API responds. Readiness checks the PostgreSQL schema and access to workspace storage when the sandbox is enabled. `GET /metrics` returns durable scheduler counts using the same bearer token as the runs API.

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

## Try a mock external effect

Set `MOCK_EFFECT_TOKEN` to a generated token of at least 32 characters in the ignored `.env`. The service defaults to loopback port `4010` and uses a separate PostgreSQL schema. Start it in another terminal, then restart the API and worker so they read the same settings.

```powershell
corepack.cmd pnpm start:mock-effects
```

Use the existing authenticated run example with a fresh idempotency key and `provider: "scripted"`. The two fixture IDs exercise different policies.

- `effect-idempotent` deliberately loses the first response after applying the effect. The worker retries with the same key and obtains the original receipt.
- `effect-unsafe` loses the same response and moves to `BLOCKED`. The worker waits for an operator decision.

Read `GET /v1/runs/{runId}` to find the effect ID and outcome. To accept the service's receipt, send an authenticated POST to `/v1/runs/{runId}/effects/{effectId}/resolve` with the JSON body `{"decision":"confirm_applied","note":"Verified the mock application"}`. The API checks the service ledger before storing the decision. To exercise verified non-execution, submit `effect-unsafe` with `effectFault: "drop_before_apply"`, then use `confirm_not_applied` with an audit note. The service seals the old generation before the worker can dispatch a new one. A blocked run can also be canceled.

New runs have a ten-minute wall-clock deadline by default, including time spent paused or blocked. A smaller `budget.deadlineMs` is available for local tests. See [ADR 0005](docs/adr/0005-effect-safety.md) for the effect and usage model.

## Fork, inspect, and compare

Run the scripted calculator demo and keep its run ID. With the API and worker running, the following PowerShell commands find the initial checkpoint and create two branches with different repair instructions.

```powershell
$continuumToken = node --env-file=.env -p 'process.env.API_AUTH_TOKEN'
$continuumHeaders = @{ Authorization = "Bearer $continuumToken" }
$continuumBase = 'http://127.0.0.1:4000/v1'
$parentId = Read-Host 'Calculator run ID'
$checkpoints = Invoke-RestMethod "$continuumBase/runs/$parentId/checkpoints" -Headers $continuumHeaders
$initialId = ($checkpoints.items | Where-Object stepIndex -eq -1).checkpointId

function New-CalculatorBranch($instruction) {
  $requestHeaders = $continuumHeaders + @{ 'Idempotency-Key' = [guid]::NewGuid().ToString() }
  $body = @{ checkpointId = $initialId; instruction = $instruction } | ConvertTo-Json
  Invoke-RestMethod "$continuumBase/runs/$parentId/fork" -Method Post -Headers $requestHeaders -ContentType 'application/json' -Body $body
}
$leftBranch = New-CalculatorBranch 'Use addition.'
$rightBranch = New-CalculatorBranch 'Use negated subtraction.'
```

Check `GET /v1/runs/{runId}` for each child until both are `SUCCEEDED`. Then compare the latest committed workspaces.

```powershell
Invoke-RestMethod "$continuumBase/runs/$($leftBranch.runId)/compare?otherRunId=$($rightBranch.runId)" -Headers $continuumHeaders |
  ConvertTo-Json -Depth 8
```

For historical inspection, read `GET /v1/runs/{runId}/replay?checkpointId={checkpointId}`. You can page events with `after` and `limit`. The checkpoint endpoints `GET /v1/checkpoints/{checkpointId}/files` and `/file?path=calculator.mjs` return metadata and bounded text previews. See [ADR 0006](docs/adr/0006-checkpoint-forks.md) for state inheritance and comparison limits.

To compare saved boundaries, call `client.checkpoints.compare(leftCheckpointId, rightCheckpointId)` or query `GET /v1/checkpoints/{left}/compare?otherCheckpointId={right}`. The response gives the common ancestor and changes from the left snapshot to the right. The selected checkpoint IDs keep the comparison stable as the runs advance.

After your forks finish, evaluate the candidates against their shared baseline. This uses the variables from the PowerShell example above.

```powershell
pnpm evaluate:branches $initialId $leftBranch.runId $rightBranch.runId
```

The JSON report ranks successful forks with a passing test recorded for the candidate's final workspace. Fewer changed paths rank first, with run ID used for ties. The command accepts up to ten candidates and reports why each ineligible run was excluded. It returns a null recommendation if none qualify. See [ADR 0009](docs/adr/0009-checkpoint-comparison-and-evaluation.md).

## Use the debugger

Open the local debugger and choose **New run**. **Broken calculator** with **Scripted** uses the pinned Docker sandbox and requires no model key. Use **Text analysis** to try the controls without a sandbox. The live timeline streams committed events, and its inspector shows the selected event, model observations, tool results, and logs.

Choose an earlier boundary under **Checkpoints** to browse its files or load read-only replay. **Filter paths** searches the snapshot, and selecting a file shows its size, SHA-256, and text when available. Open **Compare checkpoints** to diff from the selected checkpoint to another saved boundary. Pick a checkpoint from the run or enter the **Checkpoint ID** copied from a related run. The result shows the common ancestor and the direction of the diff.

**Fork checkpoint** starts a new run from the selected boundary. To demonstrate two passing implementations, let a scripted parent finish, fork its initial checkpoint with the instruction `Use negated subtraction.`, and then select **Branches** and **Compare**.

Use **Unsafe mock effect** with the mock service running to see the run block on an uncertain response. The debugger asks for an audit note and verifies the operator's decision against the mock ledger.

### Run a recovery demo

With local PostgreSQL running, build the debugger and the sandbox images. The lab creates its own database, artifact directory, and loopback debugger URL. It needs a PostgreSQL role with permission to create a database.

```sh
pnpm build
pnpm sandbox:build
pnpm sandbox:build:fault
pnpm demo:recovery worker
# Or interrupt a sandbox during a partial patch write
pnpm demo:recovery sandbox
```

Open the printed debugger URL, then press Enter at the fault barrier. The worker demo stops during the test step after the patch is committed. The sandbox demo interrupts a partial patch write. Inspect the expired attempt, recovery checkpoint, replacement attempt, and committed test result. Press Enter again to close the lab and remove its disposable resources.

### Use the TypeScript SDK

The private workspace package `@continuum/sdk` uses Node.js `fetch` and the existing HTTP API. Load the API token from your local environment for direct Node clients.

```ts
import { ContinuumClient } from "@continuum/sdk";

const client = new ContinuumClient({
  baseUrl: "http://127.0.0.1:4000",
  token: process.env.API_AUTH_TOKEN,
});
const run = await client.runs.create(
  {
    projectId: "855513ba-7d7d-4255-a766-e65112d3e59c",
    fixtureId: "broken-calculator",
    provider: "scripted",
    task: "Repair the calculator.",
  },
  { idempotencyKey: "calculator-001" },
);
for await (const event of client.runs.events(run.runId)) {
  console.log(event.seq, event.type);
}
```

`runs.events` pages through persisted history until it reaches an incomplete page. For live updates, the dashboard opens the SSE route through its local server proxy. Direct SSE clients must send the API authorization header and can reconnect using `Last-Event-ID`.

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

The integration and sandbox suites require a local PostgreSQL role with permission to create a temporary test database. Health checks use the database in `DATABASE_URL`, and scheduler and sandbox scenarios use disposable databases. Serve the production debugger with `pnpm start:web` after building it.

Run `pnpm db:generate` after changing the Drizzle schema and review the resulting SQL and metadata in `packages/db/migrations`. Apply migrations before checking readiness. Reapplying the migration command to an up-to-date database is safe.

After the production web build and both sandbox images are available, install Chromium and run the Phase 6 browser gate with PostgreSQL running.

```sh
pnpm exec playwright install chromium
pnpm test:e2e
```

Playwright starts its own loopback services and disposable databases with the free scripted provider. On Linux CI, the install command also uses `--with-deps`.

### Reproduce the evidence

After local setup, the production web build, and the sandbox image builds, run the benchmark on a quiet host and keep the images stable until it finishes. The defaults run 30 checkpoint/restart pairs and 100 scripted text runs per worker count. For a smoke run, append `1 10`.

```sh
pnpm benchmark .continuum/benchmark-local.json
```

To continue a partial default run with the same image and environment, use `pnpm benchmark .continuum/benchmark-local.json 30 100 --resume`.

To package the debugger walkthrough privately, run the browser gate with recording enabled in PowerShell:

```powershell
$env:CONTINUUM_DEMO_EVIDENCE = "1"
pnpm test:e2e
Remove-Item Env:CONTINUUM_DEMO_EVIDENCE
```

Playwright writes videos and screenshots to the ignored `.continuum/demo` directory. The lab uses only the built-in scripted fixtures and local mock ledger. The release checks target loopback, a single owner, and trusted fixture code.

## Inspect and back up local state

With Compose PostgreSQL running, use the existing `.env` to select the database and artifact directory.

```sh
pnpm recovery inspect
pnpm recovery inspect 72
pnpm recovery backup .continuum/backups/first
pnpm recovery restore .continuum/backups/first continuum_restored .continuum/restored-artifacts
```

The inventory verifies blobs referenced by checkpoints and reports unreferenced regular files older than 24 hours by default. A failed referenced integrity check returns a nonzero exit code. Aged candidates are for planning while runs may still be staging artifacts.

Keep bundles private. They contain run data and file contents. Backup and restore use the PostgreSQL tools inside the local Compose container. Use the local Compose role with permission to read the cluster identity and create a database. If the mock service is enabled, leave `MOCK_EFFECT_DATABASE_URL` unset or set it to the same database URL as the runtime.

Use fresh bundle, database, and artifact destinations. A complete backup contains `manifest.json`, `database.dump`, and `artifacts/`. If a command fails, its new output directory can contain partial files. Use the manifest and the command's exit status to identify a completed backup.

After a successful restore, review the restored state before setting `DATABASE_URL` and `ARTIFACT_ROOT` to the new targets. Point the mock ledger to that database too. Retain the sandbox images referenced by saved checkpoints before resuming workspace runs. See the [local recovery ADR](docs/adr/0008-local-recovery-tools.md).

## Stop and reset

Stop the worker, mock effect service, web, and API processes with Ctrl+C. A worker that stops with a lease leaves it eligible for recovery after expiry. Run `docker compose --env-file .env -f infra/compose.yaml down` to stop PostgreSQL and retain its data volume.

A reset permanently deletes the local PostgreSQL volume. Back up any needed data and explicitly confirm that you intend to delete it before running `docker compose --env-file .env -f infra/compose.yaml down --volumes`. Start PostgreSQL and apply migrations again to initialize a fresh database.

Use the recovery commands to back up PostgreSQL and its referenced artifacts together. During an application rollback, leave the additive migrations in place and quiesce agent and effect runs before starting an older worker.

See the [project specification](project_specs.md), [as-built architecture](docs/architecture.md), and [implementation progress](docs/PROGRESS.md).
