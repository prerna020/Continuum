import { artifactStore, calculatorFixture } from "@continuum/artifacts";
import {
  createRunSchema,
  localOwnerId,
  localProjectId,
} from "@continuum/contracts";
import type { EffectFault, EffectRequest } from "@continuum/contracts";
import { createDatabase, getDatabaseUrl } from "@continuum/db";
import { createRun, controlRun, getRun, listEvents } from "@continuum/db/runs";
import {
  beginEffect,
  claimStep,
  commitStep,
  heartbeat,
  reapDeadline,
  reapExpiredStep,
  recordModelUsage,
  reserveModelCall,
} from "@continuum/db/scheduler";
import { effectClient, EffectTransportError } from "@continuum/effects";
import { execFileSync, spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  expect,
  it,
  vi,
} from "vitest";
import { buildApp } from "../../apps/api/src/app.ts";
import { buildMockEffects } from "../../apps/mock-effects/src/app.ts";

const adminUrl = getDatabaseUrl(process.env.DATABASE_URL);
const databaseName = "effects_test_" + randomUUID().replaceAll("-", "");
const url = new URL(adminUrl);
url.pathname = "/" + databaseName;
const databaseUrl = url.toString();
const admin = createDatabase(adminUrl);
const { db, pool } = createDatabase(databaseUrl);
const workerFile = fileURLToPath(
  new URL("../../apps/worker/src/main.ts", import.meta.url),
);
const token = randomBytes(32).toString("hex");
const apiToken = randomBytes(32).toString("hex");
const authorization = { authorization: "Bearer " + apiToken };
let hasDatabase = false;
let root: string;
let mock: ReturnType<typeof buildMockEffects> | undefined;
let api: ReturnType<typeof buildApp> | undefined;
let port: number;
let client: ReturnType<typeof effectClient>;
const workers: ChildProcess[] = [];

beforeAll(async () => {
  await admin.pool.query(`CREATE DATABASE "${databaseName}"`);
  hasDatabase = true;
  execFileSync(
    process.execPath,
    [
      fileURLToPath(
        new URL("../../packages/db/src/migrate.ts", import.meta.url),
      ),
    ],
    {
      env: { ...process.env, DATABASE_URL: databaseUrl },
      stdio: "pipe",
    },
  );
});
beforeEach(async () => {
  await pool.query(
    "TRUNCATE continuum.projects, continuum_mock.effects CASCADE",
  );
  root = await mkdtemp(join(tmpdir(), "continuum-effects-"));
});
afterEach(async () => {
  for (const worker of workers.splice(0)) await stopWorker(worker);
  await api?.close();
  api = undefined;
  await mock?.close();
  mock = undefined;
  await rm(root, { recursive: true, force: true });
});
afterAll(async () => {
  await pool.end();
  try {
    if (hasDatabase)
      await admin.pool.query(`DROP DATABASE "${databaseName}" WITH (FORCE)`);
  } finally {
    await admin.pool.end();
  }
});

async function startMock(bind = 0) {
  mock = buildMockEffects(databaseUrl, token);
  const endpoint = new URL(
    await mock.listen({ host: "127.0.0.1", port: bind }),
  );
  port = Number(endpoint.port);
  client = effectClient({ port, token });
}
function startWorker() {
  const worker = spawn(process.execPath, [workerFile], {
    env: {
      ...process.env,
      DATABASE_URL: databaseUrl,
      SANDBOX_IMAGE: "",
      MOCK_EFFECT_TOKEN: token,
      MOCK_EFFECT_PORT: String(port),
      LEASE_MS: "1200",
      HEARTBEAT_MS: "100",
      SWEEP_MS: "100",
    },
    stdio: ["ignore", "ignore", "inherit"],
  });
  workers.push(worker);
  return worker;
}
async function stopWorker(worker: ChildProcess) {
  if (!worker.pid || worker.exitCode !== null || worker.signalCode !== null)
    return;
  const exited = once(worker, "exit");
  worker.kill("SIGKILL");
  await exited;
}
const get = (runId: string) => getRun(db, localOwnerId, runId);
const history = async (runId: string) =>
  (await listEvents(db, localOwnerId, runId, 0, 100)).items;
const waitForStatus = (runId: string, status: string) =>
  vi.waitFor(
    async () => {
      const run = await get(runId);
      expect(run.status).toBe(status);
      return run;
    },
    { timeout: 12000, interval: 60 },
  );

async function submit(
  fixtureId: "effect-idempotent" | "effect-unsafe",
  effectFault?: EffectFault,
) {
  api ??= buildApp(databaseUrl, false, apiToken, undefined, undefined, client);
  const response = await api.inject({
    url: "/v1/runs",
    method: "POST",
    headers: {
      ...authorization,
      "idempotency-key": randomUUID(),
    },
    payload: {
      projectId: localProjectId,
      fixtureId,
      provider: "scripted",
      task: "Observe the mock effect",
      effectFault,
    },
  });
  expect(response.statusCode).toBe(202);
  return response.json<{ runId: string }>();
}
async function ledger(key: string) {
  return (
    await pool.query("SELECT * FROM continuum_mock.effects WHERE key = $1", [
      key,
    ])
  ).rows[0];
}

it("retries an idempotent lost response while the independent service applies exactly once", async () => {
  await startMock();
  const { runId } = await submit("effect-idempotent");
  startWorker();
  const run = await waitForStatus(runId, "SUCCEEDED");
  const effect = run.effects[0];
  if (!effect) throw new Error("Missing effect");
  expect(await ledger(effect.key)).toMatchObject({
    application_count: 1,
    dispatch_count: 2,
  });
  expect(run.steps).toMatchObject([
    { result: { kind: "external_effect", receipt: effect.receipt } },
  ]);
  expect(run.attempts).toMatchObject([
    { status: "EXPIRED", errorClass: "EFFECT_UNAVAILABLE" },
    { status: "COMMITTED" },
  ]);
}, 17000);

it("blocks unsafe effects and reconciles the receipt after an independent service restart", async () => {
  await startMock();
  const { runId } = await submit("effect-unsafe");
  startWorker();
  const blocked = await waitForStatus(runId, "BLOCKED");
  const effect = blocked.effects[0];
  if (!effect || !api || !mock) throw new Error("Missing effect service");
  expect(effect.status).toBe("UNKNOWN");
  expect(blocked.attempts).toHaveLength(1);
  expect(await claimStep(db, randomUUID(), 1000, false, true)).toBeUndefined();
  expect(await ledger(effect.key)).toMatchObject({
    application_count: 1,
    dispatch_count: 1,
  });

  await mock.close();
  await startMock(port);
  const path = `/v1/runs/${runId}/effects/${effect.id}/resolve`;
  const resolve = (decision: string, headers = authorization) =>
    api!.inject({
      url: path,
      method: "POST",
      headers,
      payload: { decision, note: "Verified against the service ledger" },
    });
  expect(
    (await resolve("confirm_applied", {} as typeof authorization)).statusCode,
  ).toBe(401);
  expect((await resolve("confirm_not_applied")).json()).toMatchObject({
    code: "EVIDENCE_CONFLICT",
  });
  expect((await resolve("confirm_applied")).statusCode).toBe(200);
  await waitForStatus(runId, "SUCCEEDED");
  expect(await ledger(effect.key)).toMatchObject({
    application_count: 1,
    dispatch_count: 1,
    sealed: true,
  });
  expect((await history(runId)).map((event) => event.type)).toContain(
    "effect.resolved",
  );
}, 17000);

it("requires an authoritative seal before retrying a verified non-execution", async () => {
  await startMock();
  const { runId } = await submit("effect-unsafe", "drop_before_apply");
  const worker = startWorker();
  const run = await waitForStatus(runId, "BLOCKED");
  await stopWorker(worker);
  const effect = run.effects[0];
  if (!effect || !api) throw new Error("Missing effect");
  expect(await ledger(effect.key)).toMatchObject({
    application_count: 0,
    dispatch_count: 1,
  });
  const resolution = await api.inject({
    url: `/v1/runs/${runId}/effects/${effect.id}/resolve`,
    method: "POST",
    headers: authorization,
    payload: { decision: "confirm_not_applied", note: "Seal the old attempt" },
  });
  expect(resolution.statusCode).toBe(200);
  const staleRequest: EffectRequest = {
    key: effect.key,
    requestHash: effect.requestHash,
    generation: effect.generation,
    policy: effect.policy,
    fault: effect.fault,
  };
  await expect(
    client.dispatch(staleRequest, new AbortController().signal),
  ).rejects.toBeInstanceOf(EffectTransportError);
  startWorker();
  await waitForStatus(runId, "SUCCEEDED");
  expect(await ledger(effect.key)).toMatchObject({
    application_count: 1,
    dispatch_count: 2,
    generation: 2,
  });
}, 17000);

it("keeps the mock unsafe policy non-idempotent before it is sealed", async () => {
  await startMock();
  const request: EffectRequest = {
    key: randomBytes(32).toString("hex"),
    requestHash: randomBytes(32).toString("hex"),
    generation: 1,
    policy: "unsafe",
    fault: "drop_after_apply",
  };
  const signal = new AbortController().signal;
  await expect(client.dispatch(request, signal)).rejects.toBeInstanceOf(
    EffectTransportError,
  );
  await expect(client.dispatch(request, signal)).resolves.toMatchObject({
    key: request.key,
  });
  expect(await ledger(request.key)).toMatchObject({ application_count: 2 });
});

it("fences cancellation after an intent and preserves the unknown outcome", async () => {
  await startMock();
  const { runId } = await submit("effect-unsafe");
  const claim = await claimStep(db, randomUUID(), 10000, false, true);
  if (!claim) throw new Error("Effect was not claimable");
  const prepared = await beginEffect(db, claim);
  if (!prepared?.request) throw new Error("Intent was not committed");
  await controlRun(db, localOwnerId, runId, "pause");
  await expect(
    client.dispatch(prepared.request, new AbortController().signal),
  ).rejects.toBeInstanceOf(EffectTransportError);
  await controlRun(db, localOwnerId, runId, "cancel");
  const receipt = (await ledger(prepared.request.key)).receipt;
  expect(
    await commitStep(db, claim, { kind: "external_effect", receipt }),
  ).toBe("stale");
  expect(await get(runId)).toMatchObject({
    status: "CANCELED",
    steps: [],
    effects: [{ status: "UNKNOWN" }],
  });
  expect(await claimStep(db, randomUUID(), 10000, false, true)).toBeUndefined();
});

it("expires paused and active work using the database deadline and leaves no claimable jobs", async () => {
  const createText = () =>
    createRun(
      db,
      localOwnerId,
      randomUUID(),
      createRunSchema.parse({
        projectId: localProjectId,
        fixtureId: "text-analysis",
        provider: "scripted",
        task: "Deadline test",
      }),
    );
  const paused = await createText();
  await controlRun(db, localOwnerId, paused.runId, "pause");
  const active = await createText();
  const claim = await claimStep(db, randomUUID(), 10000);
  if (!claim) throw new Error("No active run to expire");
  await pool.query(
    "UPDATE continuum.runs SET deadline_at = clock_timestamp() WHERE id IN ($1, $2)",
    [paused.runId, active.runId],
  );
  await expect(
    controlRun(db, localOwnerId, paused.runId, "resume"),
  ).rejects.toMatchObject({ code: "DEADLINE_EXCEEDED" });
  expect(await heartbeat(db, claim, 10000)).toBe(false);
  expect(await commitStep(db, claim, { count: 1 })).toBe("stale");
  expect(await reapDeadline(db)).toBe(true);
  expect(await reapDeadline(db)).toBe(true);
  expect(await reapDeadline(db)).toBe(false);
  expect(await get(paused.runId)).toMatchObject({ status: "FAILED" });
  expect(await get(active.runId)).toMatchObject({
    status: "FAILED",
    steps: [],
    attempts: [{ errorClass: "DEADLINE_EXCEEDED" }],
  });
  expect(await claimStep(db, randomUUID(), 10000)).toBeUndefined();
});

it("persists uncertain reservations and records late usage without letting stale attempts commit", async () => {
  const imageDigest = "sha256:" + "a".repeat(64);
  const { runId } = await createRun(
    db,
    localOwnerId,
    randomUUID(),
    createRunSchema.parse({
      projectId: localProjectId,
      fixtureId: "broken-calculator",
      provider: "openai-compatible",
      task: "Accounting only",
      budget: { maxSteps: 30, maxModelAttempts: 1 },
    }),
    async () => ({
      ...(await artifactStore(root).stage(await calculatorFixture())),
      imageDigest,
      agent: {
        version: 1,
        provider: "openai-compatible",
        model: "usage-fixture",
        endpoint: "http://127.0.0.1/v1/chat/completions",
      },
    }),
  );
  const stale = await claimStep(db, randomUUID(), 10000);
  if (!stale) throw new Error("No model attempt");
  expect(await reserveModelCall(db, stale)).toBe("reserved");
  expect(await get(runId)).toMatchObject({
    modelUsage: {
      reservedAttempts: 1,
      reservedOutputTokens: 512,
      uncertainAttempts: 1,
      observed: null,
    },
  });
  await pool.query(
    "UPDATE continuum.jobs SET lease_expires_at = clock_timestamp() WHERE id = $1",
    [stale.jobId],
  );
  expect(await reapExpiredStep(db, 0)).toBe(true);
  const replacement = await claimStep(db, randomUUID(), 10000);
  if (!replacement) throw new Error("No replacement attempt");
  expect(await reserveModelCall(db, replacement)).toBe("budget");

  await recordModelUsage(db, stale, { inputTokens: 20, outputTokens: 7 });
  await recordModelUsage(db, stale, { inputTokens: 999, outputTokens: 999 });
  expect(await get(runId)).toMatchObject({
    modelUsage: {
      reservedAttempts: 1,
      reservedOutputTokens: 512,
      uncertainAttempts: 0,
      observed: { inputTokens: 20, outputTokens: 7 },
    },
    nextStepIndex: 0,
    steps: [],
  });
  expect(
    await commitStep(db, stale, {
      kind: "model",
      calls: [],
      text: null,
      usage: null,
    }),
  ).toBe("stale");
});
