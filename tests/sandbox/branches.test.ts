import { artifactStore } from "@continuum/artifacts";
import { forkSchema, localOwnerId, localProjectId } from "@continuum/contracts";
import { createDatabase, getDatabaseUrl } from "@continuum/db";
import {
  compareInputs,
  forkRun,
  ownedCheckpoint,
  replayRun,
} from "@continuum/db/branches";
import { ContinuumClient } from "@continuum/sdk";
import { execFile, execFileSync, fork, spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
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
import { evaluateBranches } from "../../scripts/evaluate-branches.ts";

const adminUrl = getDatabaseUrl(process.env.DATABASE_URL);
const name = "branches_test_" + randomUUID().replaceAll("-", "");
const url = new URL(adminUrl);
url.pathname = "/" + name;
const databaseUrl = url.toString();
const admin = createDatabase(adminUrl);
const { db, pool } = createDatabase(databaseUrl);
const rootDir = new URL("../../", import.meta.url);
const token = randomBytes(32).toString("hex");
const exec = promisify(execFile);
const headers = { authorization: "Bearer " + token };
const workers: ChildProcess[] = [];
let root: string;
let imageDigest: string;
let api: ReturnType<typeof buildApp>;
let exists = false;

beforeAll(async () => {
  imageDigest = execFileSync(
    "docker",
    ["image", "inspect", "--format", "{{.Id}}", "continuum-sandbox:phase2"],
    { encoding: "utf8" },
  ).trim();
  await admin.pool.query(`CREATE DATABASE "${name}"`);
  exists = true;
  execFileSync(
    process.execPath,
    [fileURLToPath(new URL("packages/db/src/migrate.ts", rootDir))],
    {
      env: { ...process.env, DATABASE_URL: databaseUrl },
      stdio: "pipe",
    },
  );
}, 15000);
beforeEach(async () => {
  await pool.query("TRUNCATE continuum.projects, continuum.artifacts CASCADE");
  root = await mkdtemp(join(tmpdir(), "continuum-branch-"));
  api = buildApp(databaseUrl, false, token, { root, imageDigest });
});
afterEach(async () => {
  for (const child of workers.splice(0)) {
    if (!child.pid || child.exitCode !== null || child.signalCode !== null)
      continue;
    const exited = once(child, "exit");
    child.kill("SIGKILL");
    await exited;
  }
  await api.close();
  await rm(root, { recursive: true, force: true });
});
afterAll(async () => {
  await pool.end();
  try {
    if (exists) await admin.pool.query(`DROP DATABASE "${name}" WITH (FORCE)`);
  } finally {
    await admin.pool.end();
  }
});

type Accepted = { runId: string; checkpointId: string };
type Checkpoint = {
  checkpointId: string;
  stepIndex: number;
  digest: string;
  state: unknown;
};

async function submit() {
  const response = await api.inject({
    method: "POST",
    url: "/v1/runs",
    headers: { ...headers, "idempotency-key": randomUUID() },
    payload: {
      projectId: localProjectId,
      fixtureId: "broken-calculator",
      provider: "scripted",
      task: "Repair the calculator.",
      budget: { maxSteps: 17 },
    },
  });
  expect(response.statusCode).toBe(202);
  return response.json<Accepted>();
}
const requestFork = (
  runId: string,
  checkpointId: string,
  key: string,
  instruction?: string,
) =>
  api.inject({
    method: "POST",
    url: `/v1/runs/${runId}/fork`,
    headers: { ...headers, "idempotency-key": key },
    payload: { checkpointId, instruction },
  });
const readRun = async (id: string) =>
  (await api.inject({ url: `/v1/runs/${id}`, headers })).json();
const readCheckpoints = async (id: string) =>
  (await api.inject({ url: `/v1/runs/${id}/checkpoints`, headers })).json<{
    items: Checkpoint[];
  }>();
const readSource = (checkpointId: string) =>
  api.inject({
    url: `/v1/checkpoints/${checkpointId}/file?path=calculator.mjs`,
    headers,
  });

const workerEnv = () => ({
  ...process.env,
  DATABASE_URL: databaseUrl,
  ARTIFACT_ROOT: root,
  SANDBOX_IMAGE: imageDigest,
  MODEL_BASE_URL: "",
  MODEL_API_KEY: "",
  MODEL_NAME: "",
  MOCK_EFFECT_TOKEN: "",
  LEASE_MS: "2200",
  HEARTBEAT_MS: "140",
  SWEEP_MS: "100",
});
const waitFinished = (id: string) =>
  vi.waitFor(
    async () => {
      const current = await readRun(id);
      expect(current.status).toBe("SUCCEEDED");
      return current;
    },
    { timeout: 24000, interval: 80 },
  );

it("forks a running parent's historical pending batch, executes independent branches, and compares their actual files and tests", async () => {
  const parent = await submit();
  const held = fork(
    fileURLToPath(new URL("tests/chaos/hold-agent-worker.ts", rootDir)),
    [],
    {
      env: { ...workerEnv(), CONTINUUM_AGENT_TEST_MODE: "branch-parent" },
      execArgv: [],
      stdio: ["ignore", "ignore", "inherit", "ipc"],
    },
  );
  workers.push(held);
  const controller = new AbortController();
  const signal = AbortSignal.any([
    controller.signal,
    AbortSignal.timeout(15000),
  ]);
  try {
    await Promise.race([
      once(held, "message", { signal }),
      once(held, "exit", { signal }).then(() => {
        throw new Error("Parent worker exited before fork");
      }),
    ]);
  } finally {
    controller.abort();
  }

  const original = await readRun(parent.runId);
  expect(original).toMatchObject({
    status: "RUNNING",
    nextStepIndex: 4,
    budget: { maxSteps: 17 },
  });
  const source = (await readCheckpoints(parent.runId)).items.find(
    (checkpoint) => checkpoint.stepIndex === 0,
  );
  if (!source) throw new Error("Missing historical checkpoint");
  expect(source.checkpointId).not.toBe(original.checkpointId);
  const key = randomUUID();
  const [leftResponse, retry] = await Promise.all([
    requestFork(parent.runId, source.checkpointId, key),
    requestFork(parent.runId, source.checkpointId, key),
  ]);
  expect(leftResponse.statusCode).toBe(202);
  expect(retry.json()).toEqual(leftResponse.json());
  const left = leftResponse.json<Accepted>();
  expect(
    (await requestFork(parent.runId, source.checkpointId, key, "changed"))
      .statusCode,
  ).toBe(409);
  const rightResponse = await requestFork(
    parent.runId,
    source.checkpointId,
    randomUUID(),
    "Use negated subtraction.",
  );
  expect(rightResponse.statusCode).toBe(202);
  const right = rightResponse.json<Accepted>();
  expect(right.runId).not.toBe(left.runId);
  expect(await readRun(left.runId)).toMatchObject({
    nextStepIndex: 0,
    budget: { maxSteps: 30 },
    parentRunId: parent.runId,
    forkCheckpointId: source.checkpointId,
    modelUsage: { reservedAttempts: 0 },
  });
  const leftInitial = (await readCheckpoints(left.runId)).items[0];
  const rightInitial = (await readCheckpoints(right.runId)).items[0];
  expect(leftInitial).toMatchObject({
    digest: source.digest,
    state: {
      agent: {
        pending: [
          { id: `${left.runId}:0`, providerCallId: "script_inspect_0" },
          { id: `${left.runId}:1`, providerCallId: "script_inspect_1" },
        ],
      },
    },
  });
  expect(rightInitial).toMatchObject({
    digest: source.digest,
    state: {
      agent: {
        pending: [],
        messages: [
          expect.anything(),
          { role: "tool", result: { kind: "fork_skipped" } },
          { role: "tool", result: { kind: "fork_skipped" } },
          { role: "user", content: "Use negated subtraction." },
        ],
      },
    },
  });

  const baseUrl = await api.listen({ host: "127.0.0.1", port: 0 });
  const client = new ContinuumClient({ baseUrl, token });
  expect(
    await evaluateBranches(client, source.checkpointId, [left.runId]),
  ).toMatchObject({
    recommendedRunId: null,
    excluded: [{ runId: left.runId, reason: "RUN_NOT_SUCCEEDED" }],
  });

  workers.push(
    spawn(
      process.execPath,
      [fileURLToPath(new URL("apps/worker/src/main.ts", rootDir))],
      {
        env: workerEnv(),
        stdio: ["ignore", "ignore", "inherit"],
      },
    ),
  );
  const [leftFinal, rightFinal] = await Promise.all([
    waitFinished(left.runId),
    waitFinished(right.runId),
  ]);
  expect((await readRun(parent.runId)).checkpointId).toBe(
    original.checkpointId,
  );
  expect((await readSource(original.checkpointId)).json().text).toContain(
    "left - right",
  );
  expect((await readSource(leftFinal.checkpointId)).json().text).toContain(
    "left + right",
  );
  expect((await readSource(rightFinal.checkpointId)).json().text).toContain(
    "left - (-right)",
  );

  const inputs = await compareInputs(db, localOwnerId, left.runId, right.runId);
  expect(inputs.base.checkpointId).toBe(source.checkpointId);

  const compare = await api.inject({
    url: `/v1/runs/${left.runId}/compare?otherRunId=${right.runId}`,
    headers,
  });
  expect(compare.statusCode).toBe(200);
  const comparison = compare.json();
  expect(comparison).toMatchObject({
    base: { checkpointId: source.checkpointId },
    left: {
      durationMs: expect.any(Number),
      tools: expect.arrayContaining([
        {
          logicalIndex: expect.any(Number),
          action: "run_tests",
          result: expect.objectContaining({ exitCode: 0 }),
        },
      ]),
    },
    right: {
      durationMs: expect.any(Number),
      tools: expect.arrayContaining([
        {
          logicalIndex: expect.any(Number),
          action: "run_tests",
          result: expect.objectContaining({ exitCode: 0 }),
        },
      ]),
    },
    changes: [
      {
        path: "calculator.mjs",
        change: "modified",
        lines: expect.arrayContaining([
          { kind: "removed", text: expect.stringContaining("left + right") },
          { kind: "added", text: expect.stringContaining("left - (-right)") },
        ]),
      },
    ],
  });
  expect(comparison.left.changesFromBase[0].lines).toContainEqual({
    kind: "removed",
    text: expect.stringContaining("left - right"),
  });
  expect(comparison.right.changesFromBase[0].lines).toContainEqual({
    kind: "added",
    text: expect.stringContaining("left - (-right)"),
  });

  const counts = () =>
    pool.query(
      "SELECT (SELECT count(*) FROM continuum.jobs) AS jobs, (SELECT count(*) FROM continuum.attempts) AS attempts, (SELECT count(*) FROM continuum.events) AS events",
    );
  const beforeReplay = (await counts()).rows;
  const forward = await client.checkpoints.compare(
    left.checkpointId,
    leftFinal.checkpointId,
  );
  expect(forward).toMatchObject({
    base: { checkpointId: left.checkpointId },
    left: { checkpointId: left.checkpointId, digest: source.digest },
    right: { checkpointId: leftFinal.checkpointId },
    changes: [
      {
        path: "calculator.mjs",
        lines: expect.arrayContaining([
          { kind: "removed", text: expect.stringContaining("left - right") },
          { kind: "added", text: expect.stringContaining("left + right") },
        ]),
      },
    ],
  });
  const reverse = await client.checkpoints.compare(
    leftFinal.checkpointId,
    left.checkpointId,
  );
  expect(reverse.changes[0]?.lines).toContainEqual({
    kind: "added",
    text: expect.stringContaining("left - right"),
  });
  expect(
    await client.checkpoints.compare(source.checkpointId, right.checkpointId),
  ).toMatchObject({
    base: { checkpointId: source.checkpointId },
    changes: [],
  });
  expect(
    await evaluateBranches(client, rightFinal.checkpointId, [left.runId]),
  ).toMatchObject({
    recommendedRunId: null,
    excluded: [{ runId: left.runId, reason: "BASELINE_NOT_ANCESTOR" }],
  });

  const rankedIds = [left.runId, right.runId].sort();
  const { stdout } = await exec(
    process.execPath,
    [
      fileURLToPath(new URL("scripts/evaluate-branches.ts", rootDir)),
      source.checkpointId,
      ...rankedIds.slice().reverse(),
      parent.runId,
    ],
    {
      env: {
        ...process.env,
        API_AUTH_TOKEN: token,
        API_PORT: new URL(baseUrl).port,
      },
    },
  );
  expect(JSON.parse(stdout)).toMatchObject({
    baselineCheckpointId: source.checkpointId,
    recommendedRunId: rankedIds[0],
    ranked: rankedIds.map((runId) => ({
      runId,
      changedPaths: 1,
      testedCheckpointId: expect.any(String),
    })),
    excluded: [{ runId: parent.runId, reason: "NOT_A_FORK" }],
  });

  const replay = await api.inject({
    url: `/v1/runs/${parent.runId}/replay?checkpointId=${source.checkpointId}`,
    headers,
  });
  expect(replay.statusCode).toBe(200);
  expect(replay.json()).toMatchObject({
    checkpoint: { checkpointId: source.checkpointId },
    steps: [{ action: "model" }],
  });
  expect((await counts()).rows).toEqual(beforeReplay);
  expect((await readSource(source.checkpointId)).json().text).toContain(
    "left - right",
  );

  held.send("continue");
  await waitFinished(parent.runId);
  const descendantResponse = await requestFork(
    right.runId,
    rightFinal.checkpointId,
    randomUUID(),
  );
  expect(descendantResponse.statusCode).toBe(202);
  const descendant = descendantResponse.json<Accepted>();
  await waitFinished(descendant.runId);
  const nested = (
    await api.inject({
      url: `/v1/runs/${left.runId}/compare?otherRunId=${descendant.runId}`,
      headers,
    })
  ).json();
  expect(nested.base.checkpointId).toBe(source.checkpointId);
  expect(
    await evaluateBranches(client, source.checkpointId, [descendant.runId]),
  ).toMatchObject({
    recommendedRunId: null,
    excluded: [{ runId: descendant.runId, reason: "TESTS_NOT_PASSED" }],
  });
}, 60000);

it("enforces checkpoint ownership, scope, lineage, and artifact verification on reads and forks", async () => {
  const parent = await submit();
  const other = await submit();
  const outsider = randomUUID();
  const key = randomUUID();
  const body = forkSchema.parse({ checkpointId: parent.checkpointId });
  await expect(
    forkRun(db, outsider, parent.runId, key, body, artifactStore(root).load),
  ).rejects.toMatchObject({ status: 404 });
  await expect(
    ownedCheckpoint(db, outsider, parent.checkpointId),
  ).rejects.toMatchObject({ status: 404 });
  await expect(
    compareInputs(db, outsider, parent.runId, other.runId),
  ).rejects.toMatchObject({ status: 404 });
  await expect(
    replayRun(db, outsider, parent.runId, { after: 0, limit: 50 }),
  ).rejects.toMatchObject({ status: 404 });
  expect(
    (await api.inject({ url: `/v1/checkpoints/${parent.checkpointId}/files` }))
      .statusCode,
  ).toBe(401);
  expect(
    (await requestFork(parent.runId, other.checkpointId, key)).statusCode,
  ).toBe(404);
  expect(
    (
      await api.inject({
        url: `/v1/runs/${parent.runId}/compare?otherRunId=${other.runId}`,
        headers,
      })
    ).statusCode,
  ).toBe(409);
  expect(
    (
      await api.inject({
        url: `/v1/checkpoints/${parent.checkpointId}/file?path=../.env`,
        headers,
      })
    ).statusCode,
  ).toBe(400);
  const manifest = await api.inject({
    url: `/v1/checkpoints/${parent.checkpointId}/files`,
    headers,
  });
  expect(manifest.statusCode).toBe(200);
  expect(manifest.headers["x-content-type-options"]).toBe("nosniff");
  expect(manifest.json()).toMatchObject({
    items: [{ path: "calculator.mjs" }, { path: "calculator.test.mjs" }],
  });

  const comparisonUrl = `/v1/checkpoints/${parent.checkpointId}/compare?otherCheckpointId=`;
  expect(
    (await api.inject({ url: comparisonUrl + other.checkpointId })).statusCode,
  ).toBe(401);
  expect(
    (await api.inject({ url: comparisonUrl + "invalid", headers })).statusCode,
  ).toBe(400);
  expect(
    (
      await api.inject({ url: comparisonUrl + other.checkpointId, headers })
    ).json(),
  ).toMatchObject({ code: "NO_COMMON_BASE" });
  const otherProject = randomUUID();
  await pool.query(
    "INSERT INTO continuum.projects (id, owner_id, name) VALUES ($1, $2, 'Other')",
    [otherProject, outsider],
  );
  await pool.query("UPDATE continuum.runs SET project_id = $1 WHERE id = $2", [
    otherProject,
    other.runId,
  ]);
  expect(
    (await api.inject({ url: comparisonUrl + other.checkpointId, headers }))
      .statusCode,
  ).toBe(404);
  await pool.query("UPDATE continuum.runs SET project_id = $1 WHERE id = $2", [
    localProjectId,
    other.runId,
  ]);

  await pool.query(
    `
    INSERT INTO continuum.effects (run_id, step_id, effect_key, request_hash, status, policy, fault)
    SELECT run_id, id, 'test-effect', 'test-request', 'UNKNOWN', 'unsafe', 'drop_after_apply'
      FROM continuum.steps WHERE run_id = $1
  `,
    [parent.runId],
  );
  expect(
    (await requestFork(parent.runId, parent.checkpointId, key)).json(),
  ).toMatchObject({ code: "UNSAFE_FORK" });

  const checkpoint = (await readCheckpoints(other.runId)).items[0];
  if (!checkpoint) throw new Error("Expected artifact pointer");
  const blob = join(root, checkpoint.digest);
  const damaged = await readFile(blob);
  damaged[0] = 0;
  await writeFile(blob, damaged);
  expect(
    (await requestFork(other.runId, other.checkpointId, randomUUID())).json(),
  ).toMatchObject({ code: "ARTIFACT_CORRUPT" });
  expect((await readSource(other.checkpointId)).json()).toMatchObject({
    code: "ARTIFACT_CORRUPT",
  });
  expect(
    (
      await api.inject({ url: comparisonUrl + parent.checkpointId, headers })
    ).json(),
  ).toMatchObject({ code: "ARTIFACT_CORRUPT" });
});
