import type { AgentState, ForkInput } from "@continuum/contracts";
import { workspaceFixtureId } from "@continuum/contracts";
import { initialAgentState, readAgentState } from "@continuum/runtime";
import { sql } from "drizzle-orm";
import { createHash } from "node:crypto";
import { appendCheckpoint, getWorkspaceCheckpoint } from "./checkpoints.ts";
import type { WorkspaceCheckpoint } from "./checkpoints.ts";
import { RunError } from "./errors.ts";
import {
  enqueueStep,
  enforceRunLimit,
  lockRunCreations,
  ownedRun,
  readCommittedSteps,
  readEvents,
  runDetails,
} from "./runs.ts";
import { appendEvent, transact } from "./scheduler-tx.ts";
import type { Database, Transaction } from "./scheduler-tx.ts";

const readOnly = {
  isolationLevel: "repeatable read",
  accessMode: "read only",
} as const;

async function requiredCheckpoint(
  db: Database | Transaction,
  runId: string,
  checkpointId: string,
) {
  const source = await getWorkspaceCheckpoint(db, runId, checkpointId);
  if (!source) throw new RunError(404, "NOT_FOUND", "Checkpoint not found.");
  return source;
}

export async function ownedCheckpoint(
  db: Database | Transaction,
  ownerId: string,
  checkpointId: string,
) {
  const row = (
    await db.execute<{ run_id: string }>(sql`
    SELECT c.run_id FROM continuum.checkpoints c JOIN continuum.runs r ON r.id = c.run_id
    JOIN continuum.projects p ON p.id = r.project_id WHERE c.id = ${checkpointId} AND p.owner_id = ${ownerId}
  `)
  ).rows[0];
  if (!row) throw new RunError(404, "NOT_FOUND", "Checkpoint not found.");
  return requiredCheckpoint(db, row.run_id, checkpointId);
}

async function commonCheckpoint(
  tx: Transaction,
  leftId: string,
  rightId: string,
) {
  const base = (
    await tx.execute<{ id: string; run_id: string }>(sql`
      WITH RECURSIVE chain(side, id, run_id, parent_id, depth) AS (
        SELECT root.side, c.id, c.run_id, c.parent_checkpoint_id, 0
        FROM (VALUES ('left', ${leftId}::uuid), ('right', ${rightId}::uuid)) AS root(side, id)
        JOIN continuum.checkpoints c ON c.id = root.id
        UNION ALL
        SELECT prev.side, c.id, c.run_id, c.parent_checkpoint_id, prev.depth + 1
        FROM chain prev JOIN continuum.runs r ON r.id = prev.run_id
        JOIN continuum.checkpoints c ON c.id = COALESCE(prev.parent_id, r.fork_checkpoint_id)
        WHERE prev.depth < 4096
      )
      SELECT l.id, l.run_id FROM chain l JOIN chain r ON l.id = r.id
      WHERE l.side = 'left' AND r.side = 'right' ORDER BY l.depth LIMIT 1
    `)
  ).rows[0];
  if (!base)
    throw new RunError(
      409,
      "NO_COMMON_BASE",
      "No common checkpoint within the supported lineage depth.",
    );
  return requiredCheckpoint(tx, base.run_id, base.id);
}

export function compareCheckpoints(
  db: Database,
  ownerId: string,
  leftId: string,
  rightId: string,
) {
  return db.transaction(async (tx) => {
    const left = await ownedCheckpoint(tx, ownerId, leftId);
    if (left.checkpointId === rightId.toLowerCase())
      return { base: left, left, right: left };
    const right = await ownedCheckpoint(tx, ownerId, rightId);
    const base = await commonCheckpoint(
      tx,
      left.checkpointId,
      right.checkpointId,
    );
    return { base, left, right };
  }, readOnly);
}

function forkState(
  source: WorkspaceCheckpoint,
  childRunId: string,
  instruction?: string,
) {
  try {
    if (
      source.state.schemaVersion !== 1 ||
      source.state.scriptVersion !== 1 ||
      source.state.nextStepIndex !== source.stepIndex + 1
    )
      throw new Error("Unsupported checkpoint state");
    const state = source.state.agent
      ? readAgentState(source.state.agent)
      : initialAgentState();
    const messages = [...state.messages];
    const last = messages.at(-1);
    // Older checkpoints held finish in the step result only. Restore its paired tool reply.
    const terminalCall =
      last?.role === "assistant" && last.turn.calls.length === 1
        ? last.turn.calls[0]
        : undefined;
    if (!state.pending.length && terminalCall?.action.kind === "finish") {
      messages.push({
        role: "tool",
        providerCallId: terminalCall.providerCallId,
        result: terminalCall.action,
      });
    }
    if (instruction) {
      for (const call of state.pending) {
        messages.push({
          role: "tool",
          providerCallId: call.providerCallId,
          result: { kind: "fork_skipped" },
        });
      }
      messages.push({ role: "user", content: instruction });
    }
    const pending = instruction
      ? []
      : state.pending.map((call, index) => ({
          ...call,
          id: `${childRunId}:${index}`,
        }));
    return readAgentState({ ...state, messages, pending } satisfies AgentState);
  } catch {
    throw new RunError(
      409,
      "FORK_STATE_LIMIT",
      "The checkpoint state cannot be inherited within the branch context limit.",
    );
  }
}

export async function forkRun(
  db: Database,
  ownerId: string,
  parentRunId: string,
  key: string,
  input: ForkInput,
  verify: (checkpoint: WorkspaceCheckpoint) => Promise<unknown>,
) {
  const route = `POST /v1/runs/${parentRunId.toLowerCase()}/fork`;
  const requestHash = createHash("sha256")
    .update(
      JSON.stringify([
        input.checkpointId.toLowerCase(),
        input.instruction ?? null,
        input.budget.maxSteps,
        input.budget.maxModelAttempts,
        input.budget.deadlineMs,
      ]),
    )
    .digest("hex");

  async function replay(session: Database | Transaction) {
    const found = (
      await session.execute<{
        run_id: string;
        checkpoint_id: string;
        request_hash: string;
      }>(sql`
      SELECT i.resource_id AS run_id, c.id AS checkpoint_id, i.request_hash
      FROM continuum.idempotency_requests i JOIN continuum.checkpoints c ON c.run_id = i.resource_id AND c.step_index = -1
      WHERE i.owner_id = ${ownerId} AND i.route_scope = ${route} AND i.key = ${key}
    `)
    ).rows[0];
    if (!found) return;
    if (found.request_hash !== requestHash)
      throw new RunError(
        409,
        "IDEMPOTENCY_CONFLICT",
        "The key is already associated with a different fork request.",
      );
    return {
      runId: found.run_id,
      status: "QUEUED" as const,
      checkpointId: found.checkpoint_id,
    };
  }

  const parent = await ownedRun(db, ownerId, parentRunId);
  const previous = await replay(db);
  if (previous) return previous;
  const source = await requiredCheckpoint(db, parent.id, input.checkpointId);
  await verify(source);

  return transact(db, async (tx) => {
    await lockRunCreations(tx, ownerId);
    const locked = await ownedRun(tx, ownerId, parent.id, true);
    const previous = await replay(tx);
    if (previous) return previous;
    if (locked.config_json.fixtureId !== workspaceFixtureId)
      throw new RunError(
        409,
        "UNSAFE_FORK",
        "This run cannot fork a workspace.",
      );
    const unsettled = await tx.execute(sql`
      SELECT 1 FROM continuum.effects WHERE run_id = ${locked.id} AND status IN ('INTENT','UNKNOWN') LIMIT 1
    `);
    if (unsettled.rowCount)
      throw new RunError(
        409,
        "UNSAFE_FORK",
        "Resolve the parent's external effects before forking.",
      );
    await enforceRunLimit(tx, locked.project_id);
    const child = (
      await tx.execute<{ id: string }>(sql`
      INSERT INTO continuum.runs (project_id, task, config_json, budget_json, deadline_at, parent_run_id, fork_checkpoint_id)
      VALUES (${locked.project_id}, ${locked.task},
        ${JSON.stringify({ ...locked.config_json, agent: locked.config_json.agent ?? { version: 1, provider: "scripted" } })}::jsonb,
        ${JSON.stringify(input.budget)}::jsonb, clock_timestamp() + ${input.budget.deadlineMs} * interval '1 millisecond',
        ${locked.id}, ${source.checkpointId}) RETURNING id
    `)
    ).rows[0];
    if (!child) throw new Error("Fork insertion returned no row");

    const state = forkState(source, child.id, input.instruction);
    await appendEvent(tx, child.id, "run.created", {
      fixtureId: locked.config_json.fixtureId,
      provider: locked.config_json.provider,
    });
    await appendEvent(tx, child.id, "run.forked", {
      parentRunId: locked.id,
      forkCheckpointId: source.checkpointId,
      instruction: input.instruction ?? null,
      skippedProviderCallIds: input.instruction
        ? (source.state.agent?.pending.map((call) => call.providerCallId) ?? [])
        : [],
    });
    for (const call of state.pending) {
      await appendEvent(tx, child.id, "tool.intent_recorded", {
        logicalActionId: call.id,
        providerCallId: call.providerCallId,
        kind: call.action.kind,
      });
    }
    const seq = await appendEvent(tx, child.id, "checkpoint.committed", {
      stepIndex: -1,
      digest: source.digest,
    });
    const checkpointId = await appendCheckpoint(
      tx,
      child.id,
      -1,
      null,
      seq,
      source,
      state,
    );
    await enqueueStep(
      tx,
      child.id,
      0,
      state.pending[0]?.action.kind ?? "model",
    );
    await tx.execute(sql`
      INSERT INTO continuum.idempotency_requests (owner_id, route_scope, key, request_hash, resource_id)
      VALUES (${ownerId}, ${route}, ${key}, ${requestHash}, ${child.id})
    `);
    return { runId: child.id, status: "QUEUED" as const, checkpointId };
  });
}

export function replayRun(
  db: Database,
  ownerId: string,
  runId: string,
  query: { after: number; limit: number; checkpointId?: string },
) {
  return db.transaction(async (tx) => {
    const run = await ownedRun(tx, ownerId, runId);
    const id = query.checkpointId ?? run.current_checkpoint_id;
    const checkpoint = id ? await requiredCheckpoint(tx, run.id, id) : null;
    const boundary = query.checkpointId ? checkpoint : null;
    const { items, cursor } = await readEvents(
      tx,
      run.id,
      query.after,
      query.limit,
      boundary?.eventSeq,
    );
    return {
      runId: run.id,
      parentRunId: run.parent_run_id,
      forkCheckpointId: run.fork_checkpoint_id,
      checkpoint,
      events: items,
      cursor,
      steps: await readCommittedSteps(tx, run.id, boundary?.stepIndex),
    };
  }, readOnly);
}

export function compareInputs(
  db: Database,
  ownerId: string,
  leftId: string,
  rightId: string,
) {
  return db.transaction(async (tx) => {
    const left = await ownedRun(tx, ownerId, leftId);
    const right = await ownedRun(tx, ownerId, rightId);
    if (
      !left.current_checkpoint_id ||
      !right.current_checkpoint_id ||
      left.id === right.id ||
      left.project_id !== right.project_id
    ) {
      throw new RunError(
        409,
        "NO_COMMON_BASE",
        "Choose two runs with a shared workspace checkpoint.",
      );
    }
    const base = await commonCheckpoint(
      tx,
      left.current_checkpoint_id,
      right.current_checkpoint_id,
    );
    const describe = async (row: typeof left, checkpointId: string) => {
      const run = await runDetails(tx, row);
      const duration = (
        await tx.execute<{ duration_ms: number }>(sql`
        SELECT GREATEST(0, FLOOR(EXTRACT(EPOCH FROM
          COALESCE(finished_at, transaction_timestamp()) - created_at) * 1000))::float8 AS duration_ms
        FROM continuum.runs WHERE id = ${row.id}
      `)
      ).rows[0];
      if (!duration) throw new Error("PostgreSQL returned no run duration");
      return {
        runId: run.runId,
        status: run.status,
        parentRunId: run.parentRunId,
        forkCheckpointId: run.forkCheckpointId,
        checkpoint: await requiredCheckpoint(tx, row.id, checkpointId),
        durationMs: duration.duration_ms,
        modelUsage: run.modelUsage,
        tools: run.steps
          .filter(
            (step) => "kind" in step.result && step.result.kind !== "model",
          )
          .map((step) => ({
            logicalIndex: step.logicalIndex,
            action: step.action,
            result:
              "kind" in step.result && step.result.kind === "run_tests"
                ? {
                    kind: step.result.kind,
                    exitCode: step.result.exitCode,
                    timedOut: step.result.timedOut,
                    stdoutTruncated: step.result.stdoutTruncated,
                    stderrTruncated: step.result.stderrTruncated,
                  }
                : step.result,
          })),
      };
    };
    return {
      base,
      left: await describe(left, left.current_checkpoint_id),
      right: await describe(right, right.current_checkpoint_id),
    };
  }, readOnly);
}
