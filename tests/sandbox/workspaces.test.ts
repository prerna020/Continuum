import {
  artifactStore,
  calculatorFixture,
  fileEntry,
  makeSnapshot,
} from "@continuum/artifacts";
import {
  createRunSchema,
  localOwnerId,
  localProjectId,
  workspaceFixtureId,
} from "@continuum/contracts";
import { createDatabase, getDatabaseUrl } from "@continuum/db";
import { getWorkspaceCheckpoint } from "@continuum/db/checkpoints";
import {
  createRun,
  getRun,
  listCheckpoints,
  listEvents,
} from "@continuum/db/runs";
import {
  claimStep,
  commitStep,
  isLiveAttempt,
  reapDeadline,
  reapExpiredStep,
} from "@continuum/db/scheduler";
import type { Claim } from "@continuum/db/scheduler";
import { fixtureAction } from "@continuum/runtime";
import {
  sandboxRunner,
  SandboxLostError,
  SandboxPolicyError,
} from "@continuum/sandbox";
import {
  execFile,
  execFileSync,
  fork,
  spawn,
  spawnSync,
} from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, rm, unlink, writeFile } from "node:fs/promises";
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
const name = "workspace_test_" + randomUUID().replaceAll("-", "");
const url = new URL(adminUrl);
url.pathname = "/" + name;
const databaseUrl = url.toString();
const admin = createDatabase(adminUrl);
const { db, pool } = createDatabase(databaseUrl);
const runner = sandboxRunner(randomBytes(12).toString("hex"));
const input = createRunSchema.parse({
  projectId: localProjectId,
  fixtureId: workspaceFixtureId,
  provider: "scripted",
  task: "Fix the calculator",
});
const get = (runId: string) => getRun(db, localOwnerId, runId);

let created = false;
let imageDigest: string;
let faultImage: string;
let root: string;

beforeAll(async () => {
  const inspect = async (tag: string) =>
    (
      await cli("docker", ["image", "inspect", "--format", "{{.Id}}", tag])
    ).stdout.trim();
  [imageDigest, faultImage] = await Promise.all([
    inspect("continuum-sandbox:phase2"),
    inspect("continuum-sandbox:phase2-fault"),
  ]);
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
  root = await mkdtemp(join(tmpdir(), "continuum-workspace-"));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});
afterAll(async () => {
  try {
    await runner.sweep(async () => false);
  } finally {
    await pool.end();
    try {
      if (created)
        await admin.pool.query(`DROP DATABASE "${name}" WITH (FORCE)`);
    } finally {
      await admin.pool.end();
    }
  }
});

async function create(image = imageDigest) {
  const run = await createRun(
    db,
    localOwnerId,
    randomUUID(),
    input,
    async () => ({
      ...(await artifactStore(root).stage(await calculatorFixture())),
      imageDigest: image,
    }),
  );
  if (!run.checkpointId) throw new Error("Expected an initial checkpoint");
  const checkpoint = await getWorkspaceCheckpoint(
    db,
    run.runId,
    run.checkpointId,
  );
  if (!checkpoint) throw new Error("Initial checkpoint missing");
  return { ...run, checkpoint };
}
async function claim() {
  const value = await claimStep(db, randomUUID(), 30000);
  if (!value) throw new Error("Expected an eligible job");
  return value;
}
async function expire(attempt: Claim) {
  await pool.query(
    "UPDATE continuum.jobs SET lease_expires_at = clock_timestamp() WHERE id = $1",
    [attempt.jobId],
  );
  expect(await reapExpiredStep(db, 0)).toBe(true);
}
const env = () => ({
  ...process.env,
  DATABASE_URL: databaseUrl,
  SANDBOX_IMAGE: imageDigest,
  ARTIFACT_ROOT: root,
  LEASE_MS: "2000",
  HEARTBEAT_MS: "200",
  SWEEP_MS: "100",
});
const workerPath = fileURLToPath(
  new URL("../../apps/worker/src/main.ts", import.meta.url),
);
async function kill(child: ChildProcess) {
  if (child.exitCode !== null || child.signalCode !== null || !child.pid)
    return;
  const exited = once(child, "exit");
  child.kill("SIGKILL");
  await exited;
}
async function patch(
  attempt: Claim,
  checkpoint: Awaited<ReturnType<typeof create>>["checkpoint"],
) {
  const store = artifactStore(root);
  const work = await runner.execute(
    attempt.attemptId,
    checkpoint.imageDigest,
    await store.load(checkpoint),
    fixtureAction("apply_patch"),
  );
  if (!work.snapshot) throw new Error("Patch did not produce a snapshot");
  return {
    result: work.result,
    artifact: {
      ...(await store.stage(work.snapshot)),
      imageDigest: checkpoint.imageDigest,
    },
  };
}

it("runs the trusted tools offline and records genuine test failures and successful patches", async () => {
  const source = await calculatorFixture();
  const run = (
    action: Parameters<typeof runner.execute>[3],
    snapshot = source,
  ) => runner.execute(randomUUID(), imageDigest, snapshot, action);
  const list = await run({ kind: "list_files" });
  expect(list.result).toEqual({
    kind: "list_files",
    paths: ["calculator.mjs", "calculator.test.mjs"],
  });
  const read = await run({
    kind: "read_file",
    path: "calculator.mjs",
    offset: 0,
    limit: 6,
  });
  expect(read.result).toEqual({
    kind: "read_file",
    data: Buffer.from("export").toString("base64"),
    truncated: true,
  });
  await expect(
    run({ kind: "read_file", path: "../outside", offset: 0, limit: 6 }),
  ).rejects.toBeInstanceOf(SandboxPolicyError);

  const failed = await run(fixtureAction("run_tests"));
  expect(failed.result).toMatchObject({
    kind: "run_tests",
    exitCode: 1,
    timedOut: false,
  });
  expect(failed.snapshot).toBeNull();

  const updated = await run(fixtureAction("apply_patch"));
  expect(updated.snapshot).not.toBeNull();
  const passed = await run(
    fixtureAction("run_tests"),
    updated.snapshot ?? undefined,
  );
  expect(passed.result).toMatchObject({
    kind: "run_tests",
    exitCode: 0,
    timedOut: false,
  });
}, 20000);

it("enforces container isolation, hard workspace limits, quiescence, and output bounds", async () => {
  const script = `
    import assert from "node:assert/strict";
    import { existsSync, readFileSync, writeFileSync, unlinkSync, statfsSync } from "node:fs";
    import { spawn } from "node:child_process";
    assert.equal(process.getuid(), 10001);
    const status = readFileSync("/proc/self/status", "utf8");
    assert.match(status, /CapEff:\\s+0+/);
    assert.match(status, /NoNewPrivs:\\s+1/);
    assert.match(status, /Seccomp:\\s+2/);
    assert.equal(process.env.DATABASE_URL, undefined);
    assert.equal(existsSync("/var/run/docker.sock"), false);
    assert.equal(readFileSync("/proc/net/dev", "utf8").trim().split("\\n").length, 3);
    assert.match(readFileSync("/proc/net/dev", "utf8"), /lo:/);
    assert.match(readFileSync("/proc/mounts", "utf8"), / \\/ overlay ro[, ]/);
    assert.equal(readFileSync("/sys/fs/cgroup/cpu.max", "utf8").trim(), "100000 100000");
    assert.equal(Number(readFileSync("/sys/fs/cgroup/memory.max", "utf8")), 512 * 1024 ** 2);
    assert.equal(Number(readFileSync("/sys/fs/cgroup/memory.swap.max", "utf8")), 0);
    assert.equal(Number(readFileSync("/sys/fs/cgroup/pids.max", "utf8")), 128);
    const space = statfsSync("/workspace");
    assert.equal(space.blocks * space.bsize, 20 * 1024 ** 2);
    const temp = statfsSync("/tmp");
    assert.equal(temp.blocks * temp.bsize, 8 * 1024 ** 2);
    try {
      assert.throws(() => writeFileSync("/workspace/full", Buffer.alloc(20 * 1024 ** 2 + 1)), { code: "ENOSPC" });
    } finally { unlinkSync("/workspace/full"); }
    const child = spawn(process.execPath, ["-e", "setTimeout(() => require('node:fs').writeFileSync('leak', 'x'), 60000)"], {
      detached: true, stdio: "ignore",
    });
    child.unref();
    console.error("e".repeat(1100000));
    console.log("x".repeat(1100000));
  `;
  const source = makeSnapshot([
    fileEntry("calculator.test.mjs", Buffer.from(script)),
  ]);
  const { result, snapshot } = await runner.execute(
    randomUUID(),
    imageDigest,
    source,
    fixtureAction("run_tests"),
  );
  expect(result).toMatchObject({
    kind: "run_tests",
    exitCode: 0,
    timedOut: false,
  });
  if (result.kind !== "run_tests") throw new Error("Expected test output");
  expect(result.stdoutTruncated || result.stderrTruncated).toBe(true);
  expect(
    Buffer.byteLength(result.stdout) + Buffer.byteLength(result.stderr),
  ).toBeLessThanOrEqual(1024 * 1024);
  expect(snapshot).toBeNull();
}, 15000);

it("rejects malformed import data and refuses to snapshot links created in a sandbox", async () => {
  const args = [
    "run",
    "--rm",
    "-i",
    "--network=none",
    "--read-only",
    imageDigest,
  ];
  const archive = {
    version: 1,
    entries: [fileEntry("../escape", Buffer.from("content"))],
  };
  const imported = spawnSync("docker", args, {
    input: JSON.stringify({
      snapshot: archive,
      action: { kind: "list_files" },
    }),
    encoding: "utf8",
    timeout: 10000,
  });
  expect(imported.status).toBe(0);
  expect(JSON.parse(imported.stdout)).toEqual({ error: "SANDBOX_POLICY" });

  for (const kind of ["symlinkSync", "linkSync"]) {
    const source = makeSnapshot([
      fileEntry("source", Buffer.from("fixture")),
      fileEntry(
        "calculator.test.mjs",
        Buffer.from(
          `import { ${kind} } from "node:fs"; ${kind}("source", "alias");`,
        ),
      ),
    ]);
    await expect(
      runner.execute(
        randomUUID(),
        imageDigest,
        source,
        fixtureAction("run_tests"),
      ),
    ).rejects.toBeInstanceOf(SandboxPolicyError);
  }
}, 15000);

it("publishes the initial snapshot before an API run is eligible and returns checkpoint history", async ({
  onTestFinished,
}) => {
  const token = randomBytes(32).toString("hex");
  const app = buildApp(databaseUrl, false, token, { root, imageDigest });
  onTestFinished(() => app.close());
  const headers = {
    authorization: "Bearer " + token,
    "idempotency-key": randomUUID(),
  };
  const send = () =>
    app.inject({ method: "POST", url: "/v1/runs", headers, payload: input });
  const [response, replay] = await Promise.all([send(), send()]);
  expect(response.statusCode).toBe(202);
  expect(replay.json()).toEqual(response.json());
  const run = response.json<{ runId: string; checkpointId: string }>();
  expect(run.checkpointId).toBeTypeOf("string");
  expect(await claimStep(db, randomUUID(), 30000, false)).toBeUndefined();
  expect(await claim()).toMatchObject({
    runId: run.runId,
    logicalIndex: 0,
    checkpointId: run.checkpointId,
  });
  const path = "/v1/runs/" + run.runId + "/checkpoints";
  expect((await app.inject({ url: path })).statusCode).toBe(401);
  const checkpoints = (await app.inject({ url: path, headers })).json<{
    items: Awaited<ReturnType<typeof listCheckpoints>>["items"];
  }>();
  expect(checkpoints.items).toMatchObject([
    { stepIndex: -1, imageDigest, parentCheckpointId: null },
  ]);
  const checkpoint = checkpoints.items[0];
  if (!checkpoint) throw new Error("Expected a persisted checkpoint");
  expect(await artifactStore(root).load(checkpoint)).toEqual(
    await calculatorFixture(),
  );
});

async function holdPatch(
  attempt: Claim,
  checkpoint: Awaited<ReturnType<typeof create>>["checkpoint"],
) {
  const source = await artifactStore(root).load(checkpoint);
  const abort = new AbortController();
  let marker = "";
  let ready = false;
  const outcome = runner
    .execute(
      attempt.attemptId,
      checkpoint.imageDigest,
      source,
      fixtureAction("apply_patch"),
      {
        holdPartialWrite: true,
        signal: abort.signal,
        onDiagnostic(text) {
          marker = (marker + text).slice(-512);
          ready ||= marker.includes("continuum-test-mid-write");
        },
      },
    )
    .catch((error: unknown) => error);
  try {
    await vi.waitFor(() => expect(ready).toBe(true), {
      timeout: 8000,
      interval: 50,
    });
    return { abort, outcome };
  } catch (error) {
    abort.abort();
    throw error;
  }
}

it("rolls back the checkpoint pointer and history if inserting the next job fails", async () => {
  const { runId, checkpoint } = await create();
  const attempt = await claim();
  const completed = await patch(attempt, checkpoint);
  await pool.query(
    "INSERT INTO continuum.steps (run_id, logical_index, action) VALUES ($1, 1, 'run_tests')",
    [runId],
  );
  await expect(
    commitStep(db, attempt, completed.result, completed.artifact),
  ).rejects.toMatchObject({ cause: { code: "23505" } });
  expect(await get(runId)).toMatchObject({
    checkpointId: checkpoint.checkpointId,
    nextStepIndex: 0,
    steps: [],
  });
  expect(await listCheckpoints(db, localOwnerId, runId)).toMatchObject({
    items: [{ checkpointId: checkpoint.checkpointId }],
  });
  expect(
    (await listEvents(db, localOwnerId, runId, 0, 100)).items.filter(
      (event) => event.type === "checkpoint.committed",
    ),
  ).toHaveLength(1);
  expect(
    (
      await pool.query(
        "SELECT size_bytes FROM continuum.artifacts WHERE digest = $1",
        [completed.artifact.digest],
      )
    ).rowCount,
  ).toBe(0);
  expect(await artifactStore(root).load(completed.artifact)).toBeDefined();
}, 15000);

it("stops an overlong test command and avoids publishing a new workspace", async () => {
  const source = makeSnapshot([
    fileEntry(
      "calculator.test.mjs",
      Buffer.from(
        "await new Promise((resolve) => setTimeout(resolve, 60000));",
      ),
    ),
  ]);
  const output = await runner.execute(
    randomUUID(),
    imageDigest,
    source,
    fixtureAction("run_tests"),
  );
  expect(output.result).toMatchObject({
    kind: "run_tests",
    timedOut: true,
    exitCode: null,
  });
  expect(output.snapshot).toBeNull();
}, 45000);

it("rolls back after Docker kills a sandbox during a partial write", async ({
  onTestFinished,
}) => {
  const { runId, checkpoint } = await create(faultImage);
  const prior = await claim();
  const active = await holdPatch(prior, checkpoint);
  onTestFinished(() => active.abort.abort());
  await cli("docker", ["kill", runner.nameFor(prior.attemptId)]);
  expect(await active.outcome).toBeInstanceOf(SandboxLostError);
  expect(await get(runId)).toMatchObject({
    checkpointId: checkpoint.checkpointId,
    nextStepIndex: 0,
    steps: [],
  });
  expect(await artifactStore(root).load(checkpoint)).toEqual(
    await calculatorFixture(),
  );
  await expire(prior);
  const fresh = await claim();
  expect(fresh.checkpointId).toBe(checkpoint.checkpointId);
  const completed = await patch(fresh, checkpoint);
  expect(
    await commitStep(db, fresh, completed.result, completed.artifact),
  ).toBe("committed");
  const after = await listCheckpoints(db, localOwnerId, runId);
  expect(after.items.map((item) => item.stepIndex)).toEqual([-1, 0]);
  expect(after.items[1]?.digest).not.toBe(checkpoint.digest);
}, 20000);

it("sweeps an attempt container after the active run reaches its deadline", async ({
  onTestFinished,
}) => {
  const { runId, checkpoint } = await create(faultImage);
  const attempt = await claim();
  const active = await holdPatch(attempt, checkpoint);
  onTestFinished(() => active.abort.abort());
  await pool.query(
    "UPDATE continuum.runs SET deadline_at = clock_timestamp() WHERE id = $1",
    [runId],
  );
  expect(await isLiveAttempt(db, attempt.attemptId)).toBe(false);
  expect(await reapDeadline(db)).toBe(true);
  await runner.sweep((id) => isLiveAttempt(db, id));
  expect(await active.outcome).toBeInstanceOf(SandboxLostError);
  expect(await get(runId)).toMatchObject({
    status: "FAILED",
    checkpointId: checkpoint.checkpointId,
    steps: [],
  });
  await expect(
    cli("docker", ["container", "inspect", runner.nameFor(attempt.attemptId)]),
  ).rejects.toThrow();
}, 20000);

it("isolates a still-running stale workspace, fences its commit, and sweeps the orphan", async ({
  onTestFinished,
}) => {
  const { runId, checkpoint } = await create(faultImage);
  const stale = await claim();
  const active = await holdPatch(stale, checkpoint);
  onTestFinished(() => active.abort.abort());
  await runner.sweep((id) => isLiveAttempt(db, id));
  await cli("docker", [
    "container",
    "inspect",
    runner.nameFor(stale.attemptId),
  ]);
  await expire(stale);
  const fresh = await claim();
  expect(fresh.fence).toBeGreaterThan(stale.fence);
  const completed = await patch(fresh, checkpoint);
  expect(
    await commitStep(db, fresh, completed.result, completed.artifact),
  ).toBe("committed");
  expect(
    await commitStep(db, stale, completed.result, completed.artifact),
  ).toBe("stale");
  expect(
    (await listCheckpoints(db, localOwnerId, runId)).items.map(
      (item) => item.digest,
    ),
  ).toEqual([checkpoint.digest, completed.artifact.digest]);
  await runner.sweep((id) => isLiveAttempt(db, id));
  expect(await active.outcome).toBeInstanceOf(SandboxLostError);
  await expect(
    cli("docker", ["container", "inspect", runner.nameFor(stale.attemptId)]),
  ).rejects.toThrow();
}, 20000);

it("recovers a committed patch after SIGKILL and runs tests against the same artifact", async ({
  onTestFinished,
}) => {
  const { runId, checkpoint } = await create();
  const blocked = fork(
    fileURLToPath(
      new URL("../chaos/hold-workspace-worker.ts", import.meta.url),
    ),
    [],
    {
      execArgv: [],
      env: env(),
      stdio: ["ignore", "ignore", "inherit", "ipc"],
    },
  );
  onTestFinished(() => kill(blocked));
  const controller = new AbortController();
  const signal = AbortSignal.any([
    controller.signal,
    AbortSignal.timeout(10000),
  ]);
  try {
    await Promise.race([
      once(blocked, "message", { signal }),
      once(blocked, "exit", { signal }).then(() => {
        throw new Error("Worker exited before committing its patch");
      }),
    ]);
  } finally {
    controller.abort();
  }
  const before = await get(runId);
  expect(before).toMatchObject({
    status: "RUNNING",
    nextStepIndex: 1,
    steps: [{ action: "apply_patch" }],
  });
  expect(before.checkpointId).not.toBe(checkpoint.checkpointId);
  await kill(blocked);

  const replacement = spawn(process.execPath, [workerPath], {
    env: env(),
    stdio: ["ignore", "ignore", "inherit"],
  });
  onTestFinished(() => kill(replacement));
  const final = await vi.waitFor(
    async () => {
      const snapshot = await get(runId);
      expect(snapshot.status).toBe("SUCCEEDED");
      return snapshot;
    },
    { timeout: 12000, interval: 100 },
  );
  expect(final.steps).toMatchObject([
    before.steps[0],
    { action: "run_tests", result: { exitCode: 0 } },
  ]);
  expect(final.attempts).toMatchObject([
    { status: "COMMITTED" },
    { status: "EXPIRED" },
    { status: "COMMITTED" },
  ]);
  const checkpoints = (await listCheckpoints(db, localOwnerId, runId)).items;
  expect(checkpoints.map((item) => item.stepIndex)).toEqual([-1, 0, 1]);
  expect(checkpoints[1]?.digest).not.toBe(checkpoint.digest);
  expect(checkpoints[2]?.digest).toBe(checkpoints[1]?.digest);
  expect(checkpoints[2]?.parentCheckpointId).toBe(checkpoints[1]?.checkpointId);
}, 26000);

for (const damage of ["missing", "corrupt"]) {
  it(`fails closed when a committed artifact is ${damage}`, async ({
    onTestFinished,
  }) => {
    const { runId, checkpoint } = await create();
    const path = join(root, checkpoint.digest);
    if (damage === "missing") await unlink(path);
    else {
      const bytes = await readFile(path);
      bytes[0] = 0;
      await writeFile(path, bytes);
    }
    const worker = spawn(process.execPath, [workerPath], {
      env: env(),
      stdio: ["ignore", "ignore", "inherit"],
    });
    onTestFinished(() => kill(worker));
    const failed = await vi.waitFor(
      async () => {
        const snapshot = await get(runId);
        expect(snapshot.status).toBe("FAILED");
        return snapshot;
      },
      { timeout: 10000, interval: 100 },
    );
    expect(failed).toMatchObject({
      checkpointId: checkpoint.checkpointId,
      nextStepIndex: 0,
      steps: [],
      attempts: [{ status: "FAILED", errorClass: "ARTIFACT_CORRUPT" }],
    });
    const history = await listEvents(db, localOwnerId, runId, 0, 100);
    expect(history.items.at(-1)).toMatchObject({
      type: "run.failed",
      payload: { code: "ARTIFACT_CORRUPT" },
    });
  }, 14000);
}
