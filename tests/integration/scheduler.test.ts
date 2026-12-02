import {
  createRunSchema,
  localOwnerId,
  localProjectId,
  scriptedFixtureId,
} from "@continuum/contracts";
import { createDatabase, getDatabaseUrl } from "@continuum/db";
import { controlRun, createRun, getRun, listEvents } from "@continuum/db/runs";
import {
  claimStep,
  commitStep,
  heartbeat,
  reapExpiredStep,
} from "@continuum/db/scheduler";
import type { Claim } from "@continuum/db/scheduler";
import { execFileSync, fork, spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { buildApp } from "../../apps/api/src/app.ts";

const adminUrl = getDatabaseUrl(process.env.DATABASE_URL);
const databaseName = `scheduler_test_${randomUUID().replaceAll("-", "")}`;
const url = new URL(adminUrl);
url.pathname = `/${databaseName}`;
const databaseUrl = url.toString();

const admin = createDatabase(adminUrl);
const first = createDatabase(databaseUrl);
const second = createDatabase(databaseUrl);
const db = first.db;
let created = false;

const input = {
  projectId: localProjectId,
  fixtureId: scriptedFixtureId,
  provider: "scripted",
  task: "Hello world\nfrom Continuum",
};

beforeAll(async () => {
  await admin.pool.query(`CREATE DATABASE "${databaseName}"`);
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
});

beforeEach(async () => {
  await first.pool.query("TRUNCATE continuum.projects CASCADE");
});

afterAll(async () => {
  try {
    await Promise.all([first.pool.end(), second.pool.end()]);
    if (created)
      await admin.pool.query(`DROP DATABASE "${databaseName}" WITH (FORCE)`);
  } finally {
    await admin.pool.end();
  }
});

const create = (body = input) =>
  createRun(db, localOwnerId, randomUUID(), createRunSchema.parse(body));
const get = (runId: string) => getRun(db, localOwnerId, runId);
const events = (runId: string) => listEvents(db, localOwnerId, runId, 0, 100);
const result = { count: 4 };

function requireClaim(claim: Claim | undefined): Claim {
  if (!claim) throw new Error("Expected an eligible step");
  return claim;
}

async function expire(claim: Claim) {
  await first.pool.query(
    "UPDATE continuum.jobs SET lease_expires_at = clock_timestamp() WHERE id = $1",
    [claim.jobId],
  );
}

async function stopChild(child: ChildProcess) {
  if (child.exitCode !== null || child.signalCode !== null || !child.pid)
    return;
  const exited = once(child, "exit");
  child.kill("SIGKILL");
  await exited;
}

it("deduplicates concurrent authenticated creates and serves scoped pages and structured errors", async ({
  onTestFinished,
}) => {
  const token = randomBytes(32).toString("hex");
  const app = buildApp(databaseUrl, false, token);
  onTestFinished(() => app.close());
  const headers = {
    authorization: `Bearer ${token}`,
    "idempotency-key": randomUUID(),
  };
  const send = (payload = input) =>
    app.inject({ method: "POST", url: "/v1/runs", headers, payload });

  const unauthenticated = await app.inject({ url: "/v1/runs" });
  expect(unauthenticated.statusCode).toBe(401);
  expect(unauthenticated.json()).toMatchObject({
    code: "UNAUTHENTICATED",
    requestId: expect.any(String),
  });
  expect((await send({ ...input, task: "" })).statusCode).toBe(400);

  const [left, right] = await Promise.all([send(), send()]);
  expect(left.statusCode).toBe(202);
  expect(right.statusCode).toBe(202);
  const accepted = left.json<{ runId: string }>();
  expect(right.json()).toEqual(accepted);
  expect(accepted).toMatchObject({ status: "QUEUED", checkpointId: null });
  const conflict = await send({ ...input, task: "different" });
  expect(conflict.statusCode).toBe(409);
  expect(conflict.json()).toMatchObject({ code: "IDEMPOTENCY_CONFLICT" });
  const again = await app.inject({ url: "/v1/runs?status=QUEUED", headers });
  expect(again.json()).toMatchObject({
    items: [{ runId: accepted.runId }],
    nextCursor: null,
  });
  expect(
    (await app.inject({ url: `/v1/runs/${accepted.runId}`, headers }))
      .statusCode,
  ).toBe(200);
  expect(await events(accepted.runId)).toMatchObject({
    items: [{ type: "run.created", seq: 1 }],
    cursor: 1,
  });
  await expect(getRun(db, randomUUID(), accepted.runId)).rejects.toMatchObject({
    status: 404,
  });
  await create();
  const page = (await app.inject({ url: "/v1/runs?limit=1", headers })).json<{
    nextCursor: string;
  }>();
  const next = (
    await app.inject({
      url: `/v1/runs?limit=1&cursor=${page.nextCursor}`,
      headers,
    })
  ).json();
  expect(next).toMatchObject({
    items: [{ runId: accepted.runId }],
    nextCursor: null,
  });

  for (const [action, status] of [
    ["pause", "PAUSED"],
    ["resume", "QUEUED"],
    ["cancel", "CANCELED"],
  ]) {
    const response = await app.inject({
      method: "POST",
      url: `/v1/runs/${accepted.runId}/${action}`,
      headers,
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ status });
  }
  const history = await app.inject({
    url: `/v1/runs/${accepted.runId}/events?after=2&limit=1`,
    headers,
  });
  expect(history.json()).toMatchObject({
    items: [{ seq: 3, type: "run.resumed" }],
    cursor: 3,
  });
  expect((await send()).json()).toEqual(accepted);
  expect((await app.inject({ url: "/metrics" })).statusCode).toBe(401);
  const metrics = await app.inject({ url: "/metrics", headers });
  expect(metrics.statusCode).toBe(200);
  expect(metrics.headers["cache-control"]).toBe("no-store");
  expect(metrics.json()).toMatchObject({
    attemptsClaimed: "0",
    queuedJobs: "1",
    activeLeases: "0",
    runsByStatus: { CANCELED: 1, QUEUED: 1 },
  });
});

it("serializes independent workers and commits exactly one result and next job", async () => {
  const { runId } = await create();
  const claims = await Promise.all([
    claimStep(db, randomUUID(), 10000),
    claimStep(second.db, randomUUID(), 10000),
  ]);
  const claimed = claims.filter((claim) => claim !== undefined);
  expect(claimed).toHaveLength(1);
  const attempt = requireClaim(claimed[0]);

  expect(
    await Promise.all([
      commitStep(db, attempt, result),
      commitStep(second.db, attempt, result),
    ]),
  ).toEqual(expect.arrayContaining(["committed", "already_committed"]));
  const run = await get(runId);
  expect(run).toMatchObject({
    status: "QUEUED",
    nextStepIndex: 1,
    steps: [{ logicalIndex: 0, result }],
  });
  expect(run.attempts).toMatchObject([{ status: "COMMITTED" }]);
  expect(
    requireClaim(await claimStep(second.db, randomUUID(), 10000)),
  ).toMatchObject({ runId, logicalIndex: 1 });
  expect(
    (await events(runId)).items.filter(
      (event) => event.type === "step.committed",
    ),
  ).toHaveLength(1);
});

it("rolls back the accepted result and job transition if the next job cannot be enqueued", async () => {
  const { runId } = await create();
  const attempt = requireClaim(await claimStep(db, randomUUID(), 10000));
  await first.pool.query(
    "INSERT INTO continuum.steps (run_id, logical_index, action) VALUES ($1, 1, 'character_count')",
    [runId],
  );

  await expect(commitStep(db, attempt, result)).rejects.toMatchObject({
    cause: { code: "23505" },
  });
  expect(await get(runId)).toMatchObject({
    status: "RUNNING",
    nextStepIndex: 0,
    steps: [],
    attempts: [{ status: "RUNNING" }],
  });
  expect((await events(runId)).cursor).toBe(3);
  expect(await heartbeat(second.db, attempt, 10000)).toBe(true);

  await first.pool.query(
    "DELETE FROM continuum.steps WHERE run_id = $1 AND logical_index = 1",
    [runId],
  );
  expect(await commitStep(db, attempt, result)).toBe("committed");
  expect(
    requireClaim(await claimStep(second.db, randomUUID(), 10000)).logicalIndex,
  ).toBe(1);
});

it("recovers a lost commit acknowledgement by retrying the same fenced commit", async () => {
  const { runId } = await create();
  const attempt = requireClaim(await claimStep(db, randomUUID(), 10000));
  const transaction = second.db.transaction.bind(second.db);
  const discard = vi
    .spyOn(second.db, "transaction")
    .mockImplementationOnce(async (...args) => {
      await transaction(...args);
      throw new Error("Commit acknowledgement dropped");
    });
  try {
    await expect(commitStep(second.db, attempt, result)).rejects.toThrow(
      "Commit acknowledgement dropped",
    );
  } finally {
    discard.mockRestore();
  }
  expect(await commitStep(db, attempt, result)).toBe("already_committed");
  expect((await get(runId)).steps).toMatchObject([{ logicalIndex: 0, result }]);
  expect(
    (await events(runId)).items.filter(
      (event) => event.type === "step.committed",
    ),
  ).toHaveLength(1);
});

it("rolls back a completion that crosses its lease during the transaction", async () => {
  await first.pool.query(`
    CREATE FUNCTION continuum.delay_step_commit() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      PERFORM pg_sleep(1.2);
      RETURN NEW;
    END;
    $$;
    CREATE TRIGGER delay_step_commit BEFORE UPDATE OF committed_at ON continuum.steps
    FOR EACH ROW EXECUTE FUNCTION continuum.delay_step_commit();
  `);
  try {
    const { runId } = await create();
    const attempt = requireClaim(await claimStep(db, randomUUID(), 1000));
    const started = performance.now();
    expect(await commitStep(db, attempt, result)).toBe("stale");
    expect(performance.now() - started).toBeGreaterThanOrEqual(1000);
    expect(await get(runId)).toMatchObject({
      status: "RUNNING",
      nextStepIndex: 0,
      steps: [],
      attempts: [{ status: "RUNNING" }],
    });
    expect((await events(runId)).cursor).toBe(3);
  } finally {
    await first.pool.query(
      "DROP TRIGGER delay_step_commit ON continuum.steps; DROP FUNCTION continuum.delay_step_commit()",
    );
  }
});

it("rejects expired heartbeats and commits, then fences a stale worker after reclaim", async () => {
  const { runId } = await create();
  const old = requireClaim(await claimStep(db, randomUUID(), 10000));
  expect(await heartbeat(db, old, 10000)).toBe(true);
  await expire(old);
  expect(await heartbeat(db, old, 10000)).toBe(false);
  expect(await commitStep(db, old, result)).toBe("stale");
  expect(await reapExpiredStep(second.db, 0)).toBe(true);
  expect(await get(runId)).toMatchObject({
    status: "RECOVERING",
    nextStepIndex: 0,
  });
  const current = requireClaim(await claimStep(second.db, randomUUID(), 10000));
  expect(current.logicalIndex).toBe(old.logicalIndex);
  expect(current.fence).toBeGreaterThan(old.fence);
  expect(
    await Promise.all([
      commitStep(db, old, { count: 99 }),
      commitStep(second.db, current, result),
    ]),
  ).toEqual(["stale", "committed"]);
  expect(await get(runId)).toMatchObject({ steps: [{ result }] });
});

it("bounds expiration retries and persists the terminal failure", async () => {
  const { runId } = await create();
  for (let index = 0; index < 3; index++) {
    const claim = requireClaim(await claimStep(db, randomUUID(), 10000));
    await expire(claim);
    expect(await reapExpiredStep(second.db, 0)).toBe(true);
  }
  expect(await claimStep(db, randomUUID(), 10000)).toBeUndefined();
  expect(await get(runId)).toMatchObject({
    status: "FAILED",
    nextStepIndex: 0,
    steps: [],
    attempts: [
      { status: "EXPIRED" },
      { status: "EXPIRED" },
      { status: "EXPIRED" },
    ],
  });
  expect((await events(runId)).items.at(-1)).toMatchObject({
    type: "run.failed",
    payload: { code: "RETRY_EXHAUSTED" },
  });
});

it("enforces a committed-step budget before enqueuing more work", async () => {
  const { runId } = await createRun(
    db,
    localOwnerId,
    randomUUID(),
    createRunSchema.parse({
      ...input,
      budget: { maxSteps: 1 },
    }),
  );
  const claim = requireClaim(await claimStep(db, randomUUID(), 10000));
  expect(await commitStep(db, claim, result)).toBe("committed");
  expect(await claimStep(db, randomUUID(), 10000)).toBeUndefined();
  expect(await get(runId)).toMatchObject({
    status: "FAILED",
    nextStepIndex: 1,
    steps: [{ result }],
  });
});

it("pauses at a safe boundary during a concurrent commit and resumes the pending step", async () => {
  const { runId } = await create();
  const claim = requireClaim(await claimStep(db, randomUUID(), 10000));
  await Promise.all([
    controlRun(second.db, localOwnerId, runId, "pause"),
    commitStep(db, claim, result),
  ]);
  expect(await get(runId)).toMatchObject({
    status: "PAUSED",
    pauseRequested: false,
    nextStepIndex: 1,
  });
  expect(await claimStep(db, randomUUID(), 10000)).toBeUndefined();
  await controlRun(second.db, localOwnerId, runId, "resume");
  expect(
    requireClaim(await claimStep(db, randomUUID(), 10000)).logicalIndex,
  ).toBe(1);
});

it("records a pause request durably and honors it while recovering an expired lease", async () => {
  const { runId } = await create();
  const claim = requireClaim(await claimStep(db, randomUUID(), 10000));
  expect(
    await controlRun(second.db, localOwnerId, runId, "pause"),
  ).toMatchObject({ status: "RUNNING", pauseRequested: true });
  await expire(claim);
  expect(await reapExpiredStep(db, 0)).toBe(true);
  expect(await get(runId)).toMatchObject({
    status: "PAUSED",
    pauseRequested: false,
    nextStepIndex: 0,
  });
  await controlRun(second.db, localOwnerId, runId, "resume");
  expect(
    requireClaim(await claimStep(db, randomUUID(), 10000)).logicalIndex,
  ).toBe(0);
});

it("keeps cancellation terminal regardless of whether it or the commit wins the row lock", async () => {
  const { runId } = await create();
  const claim = requireClaim(await claimStep(db, randomUUID(), 10000));
  const [canceled, committed] = await Promise.all([
    controlRun(second.db, localOwnerId, runId, "cancel"),
    commitStep(db, claim, result),
  ]);
  expect(canceled.status).toBe("CANCELED");
  expect(await get(runId)).toMatchObject({
    status: "CANCELED",
    nextStepIndex: committed === "committed" ? 1 : 0,
  });
  expect(await heartbeat(db, claim, 10000)).toBe(false);
  expect(await claimStep(db, randomUUID(), 10000)).toBeUndefined();
  await expect(
    controlRun(db, localOwnerId, runId, "resume"),
  ).rejects.toMatchObject({ status: 409 });

  const next = await create();
  const stale = requireClaim(await claimStep(db, randomUUID(), 10000));
  await controlRun(second.db, localOwnerId, next.runId, "cancel");
  expect(await commitStep(db, stale, result)).toBe("stale");
  expect(await get(next.runId)).toMatchObject({
    steps: [],
    attempts: [{ status: "CANCELED" }],
  });
});

it.for(["worker kill", "database disconnect"])(
  "recovers after %s and preserves the previously committed result",
  { timeout: 30000 },
  async (fault, { onTestFinished }) => {
    const { runId } = await create();
    const env = {
      ...process.env,
      DATABASE_URL: databaseUrl,
      SANDBOX_IMAGE: "",
      LEASE_MS: "1500",
      HEARTBEAT_MS: "100",
      SWEEP_MS: "100",
    };
    const workerDb = new URL(databaseUrl);
    workerDb.searchParams.set("application_name", "phase7_held_worker");
    const blocked = fork(
      fileURLToPath(new URL("../chaos/hold-worker.ts", import.meta.url)),
      [],
      {
        execArgv: [],
        env: { ...env, DATABASE_URL: workerDb.toString() },
        stdio: ["ignore", "ignore", "inherit", "ipc"],
      },
    );
    onTestFinished(() => stopChild(blocked));
    const abort = new AbortController();
    let barrier: { attemptId: string; logicalIndex: number };
    try {
      const signal = AbortSignal.any([
        abort.signal,
        AbortSignal.timeout(12000),
      ]);
      barrier = await Promise.race([
        once(blocked, "message", { signal }).then(
          ([message]) => message as { attemptId: string; logicalIndex: number },
        ),
        once(blocked, "exit", { signal }).then(() => {
          throw new Error("Worker exited before the barrier");
        }),
      ]);
    } finally {
      abort.abort();
    }
    expect(barrier.logicalIndex).toBe(1);
    const before = await get(runId);
    expect(before).toMatchObject({
      status: "RUNNING",
      nextStepIndex: 1,
      steps: [{ logicalIndex: 0, result }],
    });
    if (fault === "database disconnect") {
      const refused = createDatabase(workerDb.toString());
      const aborted = once(blocked, "message", {
        signal: AbortSignal.timeout(12000),
      });
      await admin.pool.query(
        `ALTER DATABASE "${databaseName}" ALLOW_CONNECTIONS false`,
      );
      try {
        const closed = await admin.pool.query(
          "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND application_name = $2",
          [databaseName, "phase7_held_worker"],
        );
        expect(closed.rowCount).toBeGreaterThan(0);
        expect((await aborted)[0]).toBe("lease-lost");
        await expect(refused.pool.query("SELECT 1")).rejects.toMatchObject({
          code: "55000",
        });
        await stopChild(blocked);
      } finally {
        await admin.pool.query(
          `ALTER DATABASE "${databaseName}" ALLOW_CONNECTIONS true`,
        );
        await refused.pool.end();
      }
    } else {
      await stopChild(blocked);
    }
    expect((await get(runId)).steps).toEqual(before.steps);

    const replacement = spawn(
      process.execPath,
      [
        fileURLToPath(
          new URL("../../apps/worker/src/main.ts", import.meta.url),
        ),
      ],
      {
        env,
        stdio: ["ignore", "ignore", "inherit"],
      },
    );
    onTestFinished(() => stopChild(replacement));
    const recovered = await vi.waitFor(
      async () => {
        const snapshot = await get(runId);
        expect(snapshot.status).toBe("SUCCEEDED");
        return snapshot;
      },
      { timeout: 10000, interval: 75 },
    );

    expect(recovered.steps).toMatchObject([
      before.steps[0],
      { logicalIndex: 1, result: { count: 26 } },
      { logicalIndex: 2, result: { count: 2 } },
    ]);
    expect(recovered.attempts).toMatchObject([
      { status: "COMMITTED" },
      { attemptId: barrier.attemptId, status: "EXPIRED" },
      { status: "COMMITTED" },
      { status: "COMMITTED" },
    ]);
    const history = await events(runId);
    expect(history.items.map((event) => event.seq)).toEqual(
      Array.from({ length: history.cursor }, (_, index) => index + 1),
    );
  },
);
