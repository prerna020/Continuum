import { strict as assert } from "node:assert";
import { execFileSync } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import {
  arch,
  availableParallelism,
  cpus,
  release,
  totalmem,
  type,
} from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import { artifactStore, fileEntry, makeSnapshot } from "@continuum/artifacts";
import { localProjectId } from "@continuum/contracts";
import { createDatabase } from "@continuum/db";
import {
  atBarrier,
  startDebuggerLab,
  stopChild,
} from "../examples/coding-agent/debugger-lab.ts";

const [output, trialsArg = "30", batchArg = "100", option] =
  process.argv.slice(2);
const trials = Number(trialsArg);
const batch = Number(batchArg);
assert(
  output &&
    Number.isInteger(trials) &&
    trials > 0 &&
    trials <= 200 &&
    Number.isInteger(batch) &&
    batch > 0 &&
    batch <= 500 &&
    (option === undefined || option === "--resume"),
  "Usage: pnpm benchmark OUTPUT.json [recovery pairs] [runs per worker count] [--resume]",
);

type RecoveryTrial = {
  seed: number;
  baseline: boolean;
  boundarySteps: number;
  repeatedSteps: number;
  boundaryDigest: string;
  finalDigest: string;
  claimMs: number;
  patchCommitMs: number;
  finishMs: number;
  modelReservations: number;
  attempts: number;
};
type SchedulerRun = {
  status: string;
  queue_ms: number;
  duration_ms: number;
  committed: number;
};
type SchedulerSample = {
  workers: number;
  elapsedMs: number;
  peakWaitingLocks: number;
  deadlocks: number;
  runs: SchedulerRun[];
};

const fresh = {
  environment: {
    capturedAt: new Date().toISOString(),
    hardware: {
      cpu: cpus()[0]?.model,
      logicalCpus: availableParallelism(),
      memoryBytes: totalmem(),
    },
    os: { type: type(), release: release(), arch: arch() },
    node: process.version,
    docker: JSON.parse(
      execFileSync(
        "docker",
        [
          "info",
          "--format",
          '{"version":"{{.ServerVersion}}","os":"{{.OSType}}","cpus":{{.NCPU}},"memoryBytes":{{.MemTotal}}}',
        ],
        { encoding: "utf8" },
      ),
    ) as object,
    postgres: "",
    provider: "scripted",
    imageDigest: "",
    fixtureBytes: null as number | null,
    leaseMs: 1800,
    heartbeatMs: 150,
    sweepMs: 100,
    workerPollMs: 200,
  },
  requested: { recoveryPairs: trials, schedulerRunsPerWorkerCount: batch },
  recovery: [] as RecoveryTrial[],
  scheduler: [] as SchedulerSample[],
  snapshots: [] as Array<{
    mib: number;
    sample: number;
    bytes: number;
    stageMs: number;
    verifyMs: number;
  }>,
  complete: false,
  resumes: [] as Array<{ startedAt: string; completedCases: number }>,
  interruptions: [] as Array<{ stage: string; errorType: string }>,
};
await mkdir(dirname(output), { recursive: true });
const prior =
  option === "--resume"
    ? (JSON.parse(await readFile(output, "utf8")) as typeof fresh)
    : undefined;
assert(!prior?.complete, "Choose a new output file for a fresh benchmark.");
assert.deepEqual(prior?.requested ?? fresh.requested, fresh.requested);
const evidence = {
  ...fresh,
  ...prior,
  resumes: prior?.resumes ?? [],
  interruptions: prior?.interruptions ?? [],
};
const lab = await startDebuggerLab();
fresh.environment.imageDigest = lab.imageDigest;
const { pool } = createDatabase(lab.databaseUrl);
const { sdk } = lab;

async function finished(id: string) {
  const signal = AbortSignal.timeout(40000);
  while (true) {
    const run = await sdk.runs.get(id, { signal });
    if (run.finishedAt) return run;
    await delay(120, undefined, { signal });
  }
}

const workspaceInput = {
  projectId: localProjectId,
  fixtureId: "broken-calculator",
  task: "Repair the calculator.",
  provider: "scripted",
} as const;

async function recover(
  key: string,
  baseline: boolean,
): Promise<Omit<RecoveryTrial, "seed" | "baseline">> {
  const original = await sdk.runs.create(workspaceInput, {
    idempotencyKey: key,
  });
  const held = lab.holdWorker();
  const barrier = await atBarrier(held);
  assert.equal(barrier.runId, original.runId);
  const before = await sdk.runs.get(original.runId);
  const checkpoints = (await sdk.runs.checkpoints(original.runId)).items;
  const boundary = checkpoints.find(
    (item) => item.checkpointId === barrier.checkpointId,
  );
  assert(
    boundary &&
      before.checkpointId === boundary.checkpointId &&
      before.steps.length > 0,
  );
  evidence.environment.fixtureBytes ??= checkpoints[0]?.sizeBytes ?? null;

  const killedAt = Date.now();
  await stopChild(held);
  let runId = original.runId;
  if (baseline) {
    await sdk.runs.cancel(runId);
    runId = (
      await sdk.runs.create(workspaceInput, {
        idempotencyKey: key + "-restart",
      })
    ).runId;
  }

  const worker = lab.startWorker();
  try {
    const run = await finished(runId);
    assert.equal(run.status, "SUCCEEDED");
    const expired = before.attempts.find(
      (attempt) =>
        attempt.action === "apply_patch" && attempt.status === "RUNNING",
    );
    assert(expired);
    if (!baseline)
      assert.equal(
        run.attempts.find((item) => item.attemptId === expired.attemptId)
          ?.status,
        "EXPIRED",
      );
    const patch = run.steps.find((step) => step.action === "apply_patch");
    const test = run.steps.find((step) => step.action === "run_tests");
    assert(
      patch &&
        test &&
        "kind" in test.result &&
        test.result.kind === "run_tests" &&
        test.result.exitCode === 0,
    );
    assert.equal(
      run.steps.filter((step) => step.action === "apply_patch").length,
      1,
    );
    const claim = run.attempts.find(
      (attempt) =>
        attempt.stepId === patch.stepId && attempt.status === "COMMITTED",
    );
    assert(claim);
    const stored = (await sdk.runs.checkpoints(runId)).items;
    assert.equal(
      stored.find((item) => item.stepIndex === boundary.stepIndex)?.digest,
      boundary.digest,
    );
    const tip = stored.find((item) => item.checkpointId === run.checkpointId);
    assert(tip);
    await sdk.checkpoints.files(tip.checkpointId);
    if (!baseline)
      assert.deepEqual(run.steps.slice(0, before.steps.length), before.steps);

    return {
      boundarySteps: before.steps.length,
      repeatedSteps: baseline ? before.steps.length : 0,
      boundaryDigest: boundary.digest,
      finalDigest: tip.digest,
      claimMs: Date.parse(claim.startedAt) - killedAt,
      patchCommitMs: Date.parse(patch.committedAt) - killedAt,
      finishMs: Date.parse(run.finishedAt!) - killedAt,
      modelReservations: run.modelUsage.reservedAttempts,
      attempts: run.attempts.length,
    };
  } finally {
    await stopChild(worker);
  }
}

async function scheduler(workers: number): Promise<SchedulerSample> {
  const ids: string[] = [];
  for (let sample = 0; sample < batch; sample++)
    ids.push(
      (
        await sdk.runs.create(
          {
            ...workspaceInput,
            fixtureId: "text-analysis",
            task: "Measure the scripted scheduler.",
          },
          { idempotencyKey: "scheduler-" + workers + "-" + sample },
        )
      ).runId,
    );
  const deadlocks = async () =>
    Number(
      (
        await pool.query<{ deadlocks: string }>(
          "SELECT deadlocks FROM pg_stat_database WHERE datname = current_database()",
        )
      ).rows[0]?.deadlocks ?? 0,
    );
  const deadlocksBefore = await deadlocks();
  const start = Date.now();
  const children = Array.from({ length: workers }, () => lab.startWorker());
  const signal = AbortSignal.timeout(60000);
  let peakWaitingLocks = 0;
  try {
    while (true) {
      const result = (
        await pool.query<{ terminal: number; waiting: number }>(
          `
        SELECT
          (SELECT count(*)::int FROM continuum.runs WHERE id = ANY($1::uuid[]) AND finished_at IS NOT NULL) AS terminal,
          (SELECT count(*)::int FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock') AS waiting
      `,
          [ids],
        )
      ).rows[0];
      assert(result);
      peakWaitingLocks = Math.max(peakWaitingLocks, result.waiting);
      if (result.terminal === ids.length) break;
      await delay(60, undefined, { signal });
    }
    const runs = (
      await pool.query<SchedulerRun>(
        `
      SELECT r.status,
        extract(epoch FROM (min(e.created_at) - r.created_at))::float8 * 1000 AS queue_ms,
        extract(epoch FROM (r.finished_at - r.created_at))::float8 * 1000 AS duration_ms,
        (SELECT count(*)::int FROM continuum.steps s WHERE s.run_id = r.id AND s.committed_at IS NOT NULL) AS committed
      FROM continuum.runs r JOIN continuum.events e ON e.run_id = r.id AND e.kind = 'run.started'
      WHERE r.id = ANY($1::uuid[]) GROUP BY r.id ORDER BY r.created_at, r.id
    `,
        [ids],
      )
    ).rows;
    assert(
      runs.length === batch &&
        runs.every((run) => run.status === "SUCCEEDED" && run.committed === 3),
    );
    return {
      workers,
      elapsedMs: Date.now() - start,
      peakWaitingLocks,
      deadlocks: (await deadlocks()) - deadlocksBefore,
      runs,
    };
  } finally {
    await Promise.all(children.map(stopChild));
  }
}

const save = () => writeFile(output, JSON.stringify(evidence, null, 2) + "\n");
let stage = "setup";
try {
  const { rows } = await pool.query<{ server_version: string }>(
    "SHOW server_version",
  );
  fresh.environment.postgres = rows[0]!.server_version;
  if (prior) {
    assert.deepEqual(
      fresh.environment,
      {
        ...prior.environment,
        capturedAt: fresh.environment.capturedAt,
        fixtureBytes: null,
      },
      "Resume requires the same fixture image, environment, and worker settings.",
    );
    evidence.resumes.push({
      startedAt: fresh.environment.capturedAt,
      completedCases: prior.recovery.length,
    });
  }
  stage = "scheduler";
  for (const workers of [1, 2, 4]) {
    if (!evidence.scheduler.some((item) => item.workers === workers))
      evidence.scheduler.push(await scheduler(workers));
  }
  stage = "snapshots";
  const store = artifactStore(lab.artifactRoot);
  for (const mib of [1, 5, 20]) {
    for (let sample = 1; sample <= 5; sample++) {
      if (
        evidence.snapshots.some(
          (item) => item.mib === mib && item.sample === sample,
        )
      )
        continue;
      const snapshot = makeSnapshot([
        fileEntry("sample.bin", Buffer.alloc(mib * 1024 * 1024, sample)),
      ]);
      const started = performance.now();
      const staged = await store.stage(snapshot);
      const stagedAt = performance.now();
      await store.load(staged);
      evidence.snapshots.push({
        mib,
        sample,
        bytes: staged.sizeBytes,
        stageMs: stagedAt - started,
        verifyMs: performance.now() - stagedAt,
      });
    }
  }
  for (let seed = 1; seed <= trials; seed++) {
    for (const baseline of [seed % 2 === 0, seed % 2 !== 0]) {
      if (
        evidence.recovery.some(
          (item) => item.seed === seed && item.baseline === baseline,
        )
      )
        continue;
      stage = "recovery-" + seed + "-" + Number(baseline);
      const row = await recover(
        "recovery-" + seed + "-" + Number(baseline),
        baseline,
      );
      evidence.recovery.push({ seed, baseline, ...row });
      await save();
    }
    const pair = evidence.recovery.filter((row) => row.seed === seed);
    assert(pair.length === 2 && pair[0]?.finalDigest === pair[1]?.finalDigest);
    if (seed % 5 === 0 || seed === trials)
      console.log("Recovery pairs verified " + seed + "/" + trials);
  }
  evidence.complete = true;
} catch (error) {
  evidence.interruptions.push({
    stage,
    errorType: error instanceof Error ? error.name : "UnknownError",
  });
  throw error;
} finally {
  try {
    await save();
  } finally {
    try {
      await pool.end();
    } finally {
      await lab.close();
    }
  }
}
