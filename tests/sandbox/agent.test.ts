import {
  localOwnerId,
  localProjectId,
  workspaceFixtureId,
} from "@continuum/contracts";
import { createDatabase, getDatabaseUrl } from "@continuum/db";
import {
  controlRun,
  getRun,
  listCheckpoints,
  listEvents,
} from "@continuum/db/runs";
import { artifactStore, type Artifact } from "@continuum/artifacts";
import { getRemoteSettings } from "@continuum/providers";
import { execFile, execFileSync, fork, spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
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

const cli = promisify(execFile);
const adminUrl = getDatabaseUrl(process.env.DATABASE_URL);
const name = "agent_test_" + randomUUID().replaceAll("-", "");
const url = new URL(adminUrl);
url.pathname = "/" + name;
const databaseUrl = url.toString();
const admin = createDatabase(adminUrl);
const { db, pool } = createDatabase(databaseUrl);
const entry = fileURLToPath(
  new URL("../../apps/worker/src/main.ts", import.meta.url),
);
const hold = fileURLToPath(
  new URL("../chaos/hold-agent-worker.ts", import.meta.url),
);
let created = false;
let imageDigest: string;
let root: string;

beforeAll(async () => {
  imageDigest = (
    await cli("docker", [
      "image",
      "inspect",
      "--format",
      "{{.Id}}",
      "continuum-sandbox:phase2-fault",
    ])
  ).stdout.trim();
  await admin.pool.query(`CREATE DATABASE "${name}"`);
  created = true;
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
}, 15000);
beforeEach(async () => {
  await pool.query("TRUNCATE continuum.projects, continuum.artifacts CASCADE");
  root = await mkdtemp(join(tmpdir(), "continuum-agent-"));
});
afterEach(() => rm(root, { recursive: true, force: true }));
afterAll(async () => {
  await pool.end();
  try {
    if (created) await admin.pool.query(`DROP DATABASE "${name}" WITH (FORCE)`);
  } finally {
    await admin.pool.end();
  }
});

const env = (extra: NodeJS.ProcessEnv = {}) => ({
  ...process.env,
  DATABASE_URL: databaseUrl,
  ARTIFACT_ROOT: root,
  SANDBOX_IMAGE: imageDigest,
  MODEL_BASE_URL: "",
  MODEL_NAME: "",
  MODEL_API_KEY: "",
  LEASE_MS: "1800",
  HEARTBEAT_MS: "150",
  SWEEP_MS: "100",
  ...extra,
});
const get = (runId: string) => getRun(db, localOwnerId, runId);
const events = async (runId: string) =>
  (await listEvents(db, localOwnerId, runId, 0, 100)).items;

async function terminate(child: ChildProcess) {
  if (child.exitCode !== null || child.signalCode !== null || !child.pid)
    return;
  const exited = once(child, "exit");
  child.kill("SIGKILL");
  await exited;
}

async function receive<T>(child: ChildProcess): Promise<T> {
  const controller = new AbortController();
  const signal = AbortSignal.any([
    controller.signal,
    AbortSignal.timeout(15000),
  ]);
  try {
    return await Promise.race([
      once(child, "message", { signal }).then(([message]) => message as T),
      once(child, "exit", { signal }).then(() => {
        throw new Error("Worker exited before test barrier");
      }),
    ]);
  } finally {
    controller.abort();
  }
}

async function create(options: {
  cleanup: (cleanup: () => Promise<void>) => void;
  remote?: NonNullable<ReturnType<typeof getRemoteSettings>>["config"];
  budget?: { maxSteps: number; maxModelAttempts?: number };
}) {
  const token = randomBytes(32).toString("hex");
  const app = buildApp(
    databaseUrl,
    false,
    token,
    { imageDigest, root },
    options.remote,
  );
  options.cleanup(() => app.close());
  const response = await app.inject({
    method: "POST",
    url: "/v1/runs",
    headers: {
      authorization: "Bearer " + token,
      "idempotency-key": randomUUID(),
    },
    payload: {
      projectId: localProjectId,
      fixtureId: workspaceFixtureId,
      task: "Fix calculator addition",
      provider: options.remote?.provider ?? "scripted",
      budget: options.budget,
    },
  });
  expect(response.statusCode).toBe(202);
  return response.json<{ runId: string; checkpointId: string }>();
}

function terminal(runId: string, status: "SUCCEEDED" | "FAILED") {
  return vi.waitFor(
    async () => {
      const run = await get(runId);
      expect(run.status).toBe(status);
      return run;
    },
    { timeout: 14000, interval: 75 },
  );
}

it.for(["model-before", "model-after", "staged", "paused"])(
  "preserves the last committed boundary at the %s barrier",
  { timeout: 30000 },
  async (mode, { onTestFinished }) => {
    const { runId, checkpointId } = await create({ cleanup: onTestFinished });
    const held = fork(hold, [], {
      env: env({
        CONTINUUM_AGENT_TEST_MODE: mode === "paused" ? "staged" : mode,
      }),
      execArgv: [],
      stdio: ["ignore", "ignore", "inherit", "ipc"],
    });
    onTestFinished(() => terminate(held));
    const barrier = await receive<{
      attemptId: string;
      checkpointId: string;
      artifact?: Artifact;
    }>(held);
    const before = await get(runId);
    const history = (await listCheckpoints(db, localOwnerId, runId)).items;
    expect(before.checkpointId).toBe(barrier.checkpointId);
    if (mode.startsWith("model")) {
      expect(before.steps).toEqual([]);
      expect(before.checkpointId).toBe(checkpointId);
      expect(before.modelUsage.reservedAttempts).toBe(
        mode === "model-after" ? 1 : 0,
      );
    } else {
      expect(barrier.artifact).toBeDefined();
      await artifactStore(root).load(barrier.artifact!);
      expect(
        history.some((item) => item.digest === barrier.artifact?.digest),
      ).toBe(false);
    }

    if (mode === "paused") {
      expect(await controlRun(db, localOwnerId, runId, "pause")).toMatchObject({
        pauseRequested: true,
      });
      held.send("continue");
      await vi.waitFor(async () => {
        const run = await get(runId);
        expect(run.status).toBe("PAUSED");
        expect(run.steps).toHaveLength(before.steps.length + 1);
        expect(run.steps.at(-1)?.action).toBe("apply_patch");
      });
      await controlRun(db, localOwnerId, runId, "resume");
    } else {
      await terminate(held);
      expect(await get(runId)).toMatchObject({
        checkpointId: before.checkpointId,
        steps: before.steps,
      });
      const worker = spawn(process.execPath, [entry], {
        env: env(),
        stdio: ["ignore", "ignore", "inherit"],
      });
      onTestFinished(() => terminate(worker));
    }

    const run = await terminal(runId, "SUCCEEDED");
    expect(run.steps.slice(0, before.steps.length)).toEqual(before.steps);
    expect(
      run.steps.filter((step) => step.action === "apply_patch"),
    ).toHaveLength(1);
    expect(
      run.attempts.find((attempt) => attempt.attemptId === barrier.attemptId)
        ?.status,
    ).toBe(mode === "paused" ? "COMMITTED" : "EXPIRED");
    expect(run.modelUsage.reservedAttempts).toBe(
      mode === "model-after" ? 4 : 3,
    );
    expect(
      run.steps.find((step) => step.action === "run_tests")?.result,
    ).toMatchObject({ exitCode: 0 });
  },
);

it("recovers a batched scripted run across an actual worker kill and a sandbox kill without replaying committed actions", async ({
  onTestFinished,
}) => {
  const { runId, checkpointId } = await create({ cleanup: onTestFinished });
  expect(checkpointId).toBeTypeOf("string");
  const blocked = fork(hold, [], {
    env: env({ CONTINUUM_AGENT_TEST_MODE: "worker" }),
    execArgv: [],
    stdio: ["ignore", "ignore", "inherit", "ipc"],
  });
  onTestFinished(() => terminate(blocked));
  const boundary = await receive<{ attemptId: string; checkpointId: string }>(
    blocked,
  );
  const committedBeforeWorkerKill = await get(runId);
  expect(committedBeforeWorkerKill).toMatchObject({
    nextStepIndex: 2,
    steps: [{ action: "model" }, { action: "list_files" }],
  });
  const prior = (await listCheckpoints(db, localOwnerId, runId)).items.at(-1);
  expect(prior).toMatchObject({
    checkpointId: boundary.checkpointId,
    state: {
      agent: {
        pending: [
          { providerCallId: "script_inspect_1", action: { kind: "read_file" } },
        ],
      },
    },
  });
  await terminate(blocked);

  const replacement = fork(hold, [], {
    env: env({ CONTINUUM_AGENT_TEST_MODE: "sandbox" }),
    execArgv: [],
    stdio: ["ignore", "ignore", "inherit", "ipc"],
  });
  onTestFinished(() => terminate(replacement));
  const interrupted = await receive<{ attemptId: string; container: string }>(
    replacement,
  );
  const committedBeforeSandboxKill = await get(runId);
  expect(committedBeforeSandboxKill).toMatchObject({
    nextStepIndex: 4,
    steps: [
      ...committedBeforeWorkerKill.steps,
      { action: "read_file" },
      { action: "model" },
    ],
  });
  await cli("docker", ["kill", interrupted.container]);

  const result = await terminal(runId, "SUCCEEDED");
  expect(result.steps).toMatchObject([
    ...committedBeforeSandboxKill.steps,
    { action: "apply_patch" },
    { action: "run_tests", result: { exitCode: 0 } },
    { action: "model" },
    {
      action: "finish",
      result: {
        summary: "Fixed calculator addition. The calculator tests passed.",
      },
    },
  ]);
  expect(
    result.attempts
      .filter((attempt) => attempt.status === "EXPIRED")
      .map((attempt) => attempt.attemptId),
  ).toEqual([boundary.attemptId, interrupted.attemptId]);
  const history = await events(runId);
  expect(
    history.filter((event) => event.type === "model.requested"),
  ).toHaveLength(3);
  expect(
    history.filter((event) => event.type === "model.completed"),
  ).toHaveLength(3);
  const intents = history.filter(
    (event) => event.type === "tool.intent_recorded",
  );
  const completed = history.filter((event) => event.type === "tool.completed");
  expect(completed.map((event) => event.payload.logicalActionId)).toEqual(
    intents.map((event) => event.payload.logicalActionId),
  );
  expect(
    new Set(completed.map((event) => event.payload.logicalActionId)).size,
  ).toBe(5);
  expect(
    completed.every(
      (event, index) => event.seq > (intents[index]?.seq ?? Infinity),
    ),
  ).toBe(true);
  const checkpoints = (await listCheckpoints(db, localOwnerId, runId)).items;
  expect(checkpoints).toHaveLength(9);
  expect(checkpoints[5]?.digest).not.toBe(checkpoints[4]?.digest);
  expect(checkpoints.at(-1)?.digest).toBe(checkpoints[5]?.digest);
}, 44000);

async function serveModel(
  cleanup: (fn: () => Promise<void>) => void,
  handler: (request: IncomingMessage, response: ServerResponse) => void,
) {
  const server = createServer((request, response) => {
    request.resume();
    request.on("end", () => handler(request, response));
  });
  cleanup(
    () =>
      new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      ),
  );
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string")
    throw new Error("Model test server address missing");
  const vars = {
    MODEL_BASE_URL: `http://127.0.0.1:${address.port}/v1`,
    MODEL_NAME: "model-fixture",
    MODEL_API_KEY: "ci-http-fixture",
  };
  const settings = getRemoteSettings(vars);
  if (!settings) throw new Error("Model settings missing");
  return { vars, remote: settings.config };
}

it("blocks malformed model output before a tool is enqueued", async ({
  onTestFinished,
}) => {
  const { vars, remote } = await serveModel(
    onTestFinished,
    (_request, response) => {
      response.setHeader("content-type", "application/json");
      response.end(
        JSON.stringify({
          usage: { prompt_tokens: 15, completion_tokens: 3 },
          choices: [
            {
              finish_reason: "tool_calls",
              message: {
                role: "assistant",
                content: null,
                tool_calls: [
                  {
                    id: "fixture_1",
                    type: "function",
                    function: {
                      name: "read_file",
                      arguments: '{"path":"../.env","offset":0,"limit":100}',
                    },
                  },
                ],
              },
            },
          ],
        }),
      );
    },
  );
  const { runId, checkpointId } = await create({
    cleanup: onTestFinished,
    remote,
  });
  const worker = spawn(process.execPath, [entry], {
    env: env(vars),
    stdio: ["ignore", "ignore", "inherit"],
  });
  onTestFinished(() => terminate(worker));
  const result = await terminal(runId, "FAILED");
  expect(result).toMatchObject({
    checkpointId,
    nextStepIndex: 0,
    steps: [],
    attempts: [
      {
        status: "FAILED",
        errorClass: "MODEL_INVALID_OUTPUT",
        reservedOutputTokens: 512,
        observedUsage: { inputTokens: 15, outputTokens: 3 },
      },
    ],
  });
  expect(
    (await events(runId)).filter(
      (event) => event.type === "tool.intent_recorded",
    ),
  ).toHaveLength(0);
}, 18000);

it("preserves the reserved model budget after a retryable provider failure", async ({
  onTestFinished,
}) => {
  let requests = 0;
  const { vars, remote } = await serveModel(
    onTestFinished,
    (_request, response) => {
      requests++;
      response.writeHead(429).end();
    },
  );
  const { runId } = await create({
    cleanup: onTestFinished,
    remote,
    budget: { maxSteps: 30, maxModelAttempts: 1 },
  });
  const worker = spawn(process.execPath, [entry], {
    env: env(vars),
    stdio: ["ignore", "ignore", "inherit"],
  });
  onTestFinished(() => terminate(worker));
  const result = await terminal(runId, "FAILED");
  expect(requests).toBe(1);
  expect(result.attempts).toMatchObject([
    {
      status: "EXPIRED",
      errorClass: "MODEL_RATE_LIMIT",
      reservedOutputTokens: 512,
    },
    {
      status: "FAILED",
      errorClass: "BUDGET_EXHAUSTED",
      reservedOutputTokens: null,
    },
  ]);
  expect(
    (await events(runId)).filter((event) => event.type === "model.requested"),
  ).toHaveLength(1);
}, 18000);
