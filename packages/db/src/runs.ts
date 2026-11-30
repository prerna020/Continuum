import type {
  AttemptStatus,
  AgentConfig,
  CreateRun,
  RunEvent,
  StepAction,
  StepResult,
} from "@continuum/contracts";
import {
  isEffectFixture,
  localProjectId,
  workspaceFixtureId,
} from "@continuum/contracts";
import { fixturePlan, initialAgentState, reduceRun } from "@continuum/runtime";
import { sql } from "drizzle-orm";
import { createHash } from "node:crypto";
import { appendEvent, runState, transact, updateRun } from "./scheduler-tx.ts";
import type { Database, RunRow, Transaction } from "./scheduler-tx.ts";
import { appendCheckpoint, listWorkspaceCheckpoints } from "./checkpoints.ts";
import { markUncertain, runEffects } from "./effects.ts";
import { RunError } from "./errors.ts";
import type { ModelTurn } from "@continuum/contracts";
import type { WorkspaceArtifact } from "./checkpoints.ts";

export { RunError } from "./errors.ts";

const route = "POST /v1/runs";

export async function lockRunCreations(tx: Transaction, ownerId: string) {
  await tx.execute(
    sql`SELECT pg_advisory_xact_lock(hashtextextended(${`continuum:create:${ownerId}`}, 0))`,
  );
}

export async function enforceRunLimit(tx: Transaction, projectId: string) {
  const count = (
    await tx.execute<{ count: number }>(sql`
    SELECT count(*)::int AS count FROM continuum.runs WHERE project_id = ${projectId} AND finished_at IS NULL
  `)
  ).rows[0];
  if (count && count.count >= 1000)
    throw new RunError(429, "QUOTA", "The active run limit was reached.");
}

export async function enqueueStep(
  tx: Transaction,
  runId: string,
  index: number,
  action: StepAction,
) {
  await tx.execute(sql`
    WITH step AS (
      INSERT INTO continuum.steps (run_id, logical_index, action)
      VALUES (${runId}, ${index}, ${action})
      RETURNING id
    )
    INSERT INTO continuum.jobs (run_id, step_id) SELECT ${runId}::uuid, id FROM step
  `);
}

export async function createRun(
  db: Database,
  ownerId: string,
  key: string,
  input: CreateRun,
  prepareWorkspace?: () => Promise<WorkspaceArtifact & { agent?: AgentConfig }>,
) {
  const { projectId, task, fixtureId, provider, budget, model, effectFault } =
    input;
  const inputHash = [
    projectId,
    task,
    fixtureId,
    provider,
    budget.maxSteps,
    ...(model || budget.maxModelAttempts !== 12
      ? [model ?? null, budget.maxModelAttempts]
      : []),
    ...(budget.deadlineMs === 600000
      ? []
      : [{ deadlineMs: budget.deadlineMs }]),
    ...(effectFault && effectFault !== "drop_after_apply" ? [effectFault] : []),
  ];
  const hash = createHash("sha256")
    .update(JSON.stringify(inputHash))
    .digest("hex");

  async function replay(session: Database | Transaction) {
    const previous = (
      await session.execute<{
        resource_id: string;
        request_hash: string;
        checkpoint_id: string | null;
      }>(sql`
      SELECT i.resource_id, i.request_hash, c.id AS checkpoint_id FROM continuum.idempotency_requests i
      LEFT JOIN continuum.checkpoints c ON c.run_id = i.resource_id AND c.step_index = -1
      WHERE i.owner_id = ${ownerId} AND i.route_scope = ${route} AND i.key = ${key}
    `)
    ).rows[0];
    if (previous) {
      if (previous.request_hash !== hash) {
        throw new RunError(
          409,
          "IDEMPOTENCY_CONFLICT",
          "The key is already associated with a different request.",
        );
      }
      return {
        runId: previous.resource_id,
        status: "QUEUED" as const,
        checkpointId: previous.checkpoint_id,
      };
    }
  }

  let workspace: (WorkspaceArtifact & { agent?: AgentConfig }) | undefined;
  if (fixtureId === workspaceFixtureId) {
    const previous = await replay(db);
    if (previous) return previous;
    if (projectId !== localProjectId)
      throw new RunError(404, "NOT_FOUND", "Project not found.");
    if (!prepareWorkspace)
      throw new RunError(
        503,
        "SANDBOX_UNAVAILABLE",
        "Configure a pinned sandbox image for this fixture.",
      );
    workspace = await prepareWorkspace();
  }
  if (
    provider === "openai-compatible" &&
    workspace?.agent?.provider !== provider
  ) {
    throw new RunError(
      503,
      "MODEL_CONFIG",
      "The requested provider is unavailable.",
    );
  }

  return transact(db, async (tx) => {
    // Serialize each owner's creations for both idempotency and the queued-run limit.
    await lockRunCreations(tx, ownerId);
    const previous = await replay(tx);
    if (previous) return previous;
    if (projectId !== localProjectId)
      throw new RunError(404, "NOT_FOUND", "Project not found.");
    await tx.execute(sql`
      INSERT INTO continuum.projects (id, owner_id, name)
      VALUES (${projectId}, ${ownerId}, 'Local project') ON CONFLICT (id) DO NOTHING
    `);
    const project = await tx.execute(sql`
      SELECT id FROM continuum.projects WHERE id = ${projectId} AND owner_id = ${ownerId}
    `);
    if (!project.rowCount)
      throw new RunError(404, "NOT_FOUND", "Project not found.");

    await enforceRunLimit(tx, projectId);

    const run = (
      await tx.execute<{ id: string }>(sql`
      INSERT INTO continuum.runs (project_id, task, config_json, budget_json, deadline_at)
      VALUES (${projectId}, ${task}, ${JSON.stringify({ fixtureId, provider, scriptVersion: 1, agent: workspace?.agent, effectFault })}::jsonb,
              ${JSON.stringify(budget)}::jsonb, clock_timestamp() + ${budget.deadlineMs} * interval '1 millisecond')
      RETURNING id
    `)
    ).rows[0];
    if (!run) throw new Error("Run insertion returned no row");
    await appendEvent(tx, run.id, "run.created", { fixtureId, provider });
    let checkpointId: string | null = null;
    if (workspace) {
      const seq = await appendEvent(tx, run.id, "checkpoint.committed", {
        stepIndex: -1,
        digest: workspace.digest,
      });
      checkpointId = await appendCheckpoint(
        tx,
        run.id,
        -1,
        null,
        seq,
        workspace,
        workspace.agent ? initialAgentState() : undefined,
      );
    }
    await enqueueStep(
      tx,
      run.id,
      0,
      workspace?.agent ? "model" : fixturePlan(fixtureId)[0],
    );
    await tx.execute(sql`
      INSERT INTO continuum.idempotency_requests (owner_id, route_scope, key, request_hash, resource_id)
      VALUES (${ownerId}, ${route}, ${key}, ${hash}, ${run.id})
    `);
    return { runId: run.id, status: "QUEUED" as const, checkpointId };
  });
}

function serializeRun(run: RunRow) {
  return {
    runId: run.id,
    projectId: run.project_id,
    status: run.status,
    pauseRequested: run.pause_requested,
    nextStepIndex: run.next_step_index,
    createdAt: run.created_at,
    updatedAt: run.updated_at,
    finishedAt: run.finished_at,
    deadlineAt: run.deadline_at,
    parentRunId: run.parent_run_id,
    forkCheckpointId: run.fork_checkpoint_id,
    task: run.task,
    fixtureId: run.config_json.fixtureId,
    provider: run.config_json.provider,
    checkpointId: run.current_checkpoint_id,
  };
}

export async function listRuns(
  db: Database,
  ownerId: string,
  options: { status?: RunRow["status"]; cursor?: string; limit: number },
) {
  const { status, cursor, limit } = options;
  const cursorFilter = cursor
    ? sql`AND (r.created_at, r.id) < (
    SELECT c.created_at, c.id FROM continuum.runs c JOIN continuum.projects p ON p.id = c.project_id
    WHERE c.id = ${cursor} AND p.owner_id = ${ownerId}
  )`
    : sql.empty();
  const rows = (
    await db.execute<RunRow & { recovered: boolean }>(sql`
    SELECT r.*, EXISTS (
      SELECT 1 FROM continuum.events e WHERE e.run_id = r.id AND e.kind = 'recovery.scheduled'
    ) AS recovered FROM continuum.runs r JOIN continuum.projects p ON p.id = r.project_id
    WHERE p.owner_id = ${ownerId} ${status ? sql`AND r.status = ${status}` : sql.empty()} ${cursorFilter}
    ORDER BY r.created_at DESC, r.id DESC LIMIT ${limit + 1}
  `)
  ).rows;
  const items = rows.slice(0, limit).map((run) => ({
    ...serializeRun(run),
    recovered: run.recovered,
  }));
  return {
    items,
    nextCursor: rows.length > limit ? items.at(-1)?.runId : null,
  };
}

export async function ownedRun(
  db: Database | Transaction,
  ownerId: string,
  runId: string,
  lock = false,
) {
  const run = (
    await db.execute<RunRow>(sql`
    SELECT r.* FROM continuum.runs r JOIN continuum.projects p ON p.id = r.project_id
    WHERE r.id = ${runId} AND p.owner_id = ${ownerId}
    ${lock ? sql`FOR UPDATE OF r` : sql.empty()}
  `)
  ).rows[0];
  if (!run) throw new RunError(404, "NOT_FOUND", "Run not found.");
  return run;
}

export async function getRun(db: Database, ownerId: string, runId: string) {
  return db.transaction(
    async (tx) => runDetails(tx, await ownedRun(tx, ownerId, runId)),
    { isolationLevel: "repeatable read", accessMode: "read only" },
  );
}

export async function readCommittedSteps(
  tx: Transaction,
  runId: string,
  boundary?: number,
) {
  const result = await tx.execute<{
    stepId: string;
    logicalIndex: number;
    action: StepAction;
    result: StepResult;
    committedAt: string;
  }>(sql`
        SELECT id AS "stepId", logical_index AS "logicalIndex", action, result_json AS result, committed_at AS "committedAt"
        FROM continuum.steps WHERE run_id = ${runId} AND committed_at IS NOT NULL
          ${boundary === undefined ? sql.empty() : sql`AND logical_index <= ${boundary}`}
        ORDER BY logical_index
      `);
  return result.rows;
}

export async function runDetails(tx: Transaction, run: RunRow) {
  const runId = run.id;
  const steps = await readCommittedSteps(tx, runId);
  const attempts = await tx.execute<{
    attemptId: string;
    stepId: string;
    logicalIndex: number;
    action: StepAction;
    fence: number;
    workerId: string;
    status: AttemptStatus;
    startedAt: string;
    endedAt: string | null;
    errorClass: string | null;
    reservedOutputTokens: number | null;
    observedUsage: ModelTurn["usage"];
  }>(sql`
        SELECT a.id AS "attemptId", s.id AS "stepId", s.logical_index AS "logicalIndex", s.action,
               a.fence, a.worker_id AS "workerId", a.status, a.started_at AS "startedAt",
               a.ended_at AS "endedAt", a.error_class AS "errorClass", a.model_output_limit AS "reservedOutputTokens",
               a.observed_usage AS "observedUsage"
        FROM continuum.attempts a
        JOIN continuum.jobs j ON j.run_id = a.run_id AND j.id = a.job_id
        JOIN continuum.steps s ON s.run_id = j.run_id AND s.id = j.step_id
        WHERE a.run_id = ${runId} ORDER BY a.started_at, a.id
    `);
  const reservations = attempts.rows.filter(
    (attempt) => attempt.reservedOutputTokens !== null,
  );
  const observed = reservations.flatMap((attempt) =>
    attempt.observedUsage ? [attempt.observedUsage] : [],
  );
  return {
    ...serializeRun(run),
    config: run.config_json,
    budget: run.budget_json,
    steps,
    attempts: attempts.rows,
    effects: await runEffects(tx, runId),
    modelUsage: {
      reservedAttempts: reservations.length,
      reservedOutputTokens: reservations.reduce(
        (total, attempt) => total + (attempt.reservedOutputTokens ?? 0),
        0,
      ),
      observed: observed.length
        ? {
            inputTokens: observed.reduce(
              (total, usage) => total + usage.inputTokens,
              0,
            ),
            outputTokens: observed.reduce(
              (total, usage) => total + usage.outputTokens,
              0,
            ),
          }
        : null,
      uncertainAttempts:
        run.config_json.provider === "openai-compatible"
          ? reservations.length - observed.length
          : 0,
    },
  };
}

export async function listCheckpoints(
  db: Database,
  ownerId: string,
  runId: string,
) {
  await ownedRun(db, ownerId, runId);
  return { items: await listWorkspaceCheckpoints(db, runId) };
}

export async function listEvents(
  db: Database,
  ownerId: string,
  runId: string,
  after: number,
  limit: number,
) {
  await ownedRun(db, ownerId, runId);
  return readEvents(db, runId, after, limit);
}

export async function readEvents(
  db: Database | Transaction,
  runId: string,
  after: number,
  limit: number,
  boundary?: number,
) {
  const rows = (
    await db.execute<RunEvent>(sql`
    SELECT run_id AS "runId", seq, kind AS type, schema_version AS "schemaVersion",
           step_id AS "stepId", attempt_id AS "attemptId", payload_json AS payload, created_at AS timestamp
    FROM continuum.events WHERE run_id = ${runId} AND seq > ${after}
      ${boundary === undefined ? sql.empty() : sql`AND seq <= ${boundary}`}
    ORDER BY seq LIMIT ${limit}
  `)
  ).rows;
  return { items: rows, cursor: rows.at(-1)?.seq ?? after };
}

export function controlRun(
  db: Database,
  ownerId: string,
  runId: string,
  type: "pause" | "resume" | "cancel",
) {
  return transact(db, async (tx) => {
    const run = await ownedRun(tx, ownerId, runId, true);
    if (type !== "cancel" && run.deadline_at) {
      const time = await tx.execute<{ expired: boolean }>(sql`
        SELECT deadline_at <= clock_timestamp() AS expired FROM continuum.runs WHERE id = ${runId}
      `);
      if (time.rows[0]?.expired)
        throw new RunError(
          409,
          "DEADLINE_EXCEEDED",
          "The run deadline has passed.",
        );
    }
    const state = runState(run);
    const next = reduceRun(state, { type });
    if (!next)
      throw new RunError(409, "STATE_CONFLICT", `Cannot ${type} this run.`);

    if (
      next.status !== state.status ||
      next.pauseRequested !== state.pauseRequested
    ) {
      if (type === "cancel") {
        await tx.execute(sql`
          UPDATE continuum.jobs SET status = 'CANCELED', lease_owner = NULL, lease_expires_at = NULL,
                                     updated_at = clock_timestamp()
          WHERE run_id = ${runId} AND status IN ('PENDING', 'LEASED')
        `);
        await tx.execute(sql`
          UPDATE continuum.attempts SET status = 'CANCELED', ended_at = clock_timestamp()
          WHERE run_id = ${runId} AND status = 'RUNNING'
        `);
        if (isEffectFixture(run.config_json.fixtureId))
          await markUncertain(tx, runId);
      }
      await updateRun(tx, run, next, { invalidateFence: type === "cancel" });
      const event =
        type === "cancel"
          ? "run.canceled"
          : type === "resume"
            ? "run.resumed"
            : next.pauseRequested
              ? "run.pause_requested"
              : "run.paused";
      await appendEvent(tx, runId, event);
    }
    return { runId, ...next };
  });
}
