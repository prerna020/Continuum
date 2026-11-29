import {
  effectFixtures,
  isEffectFixture,
  maxModelOutputTokens,
  maxStepAttempts,
  workspaceFixtureId,
} from "@continuum/contracts";
import type {
  AttemptStatus,
  AgentConfig,
  ModelFailureCode,
  ModelTurn,
  FixtureId,
  StepAction,
  StepResult,
} from "@continuum/contracts";
import {
  advanceAgent,
  fixturePlan,
  readAgentState,
  reduceRun,
} from "@continuum/runtime";
import { sql } from "drizzle-orm";
import { enqueueStep } from "./runs.ts";
import { appendEvent, runState, transact, updateRun } from "./scheduler-tx.ts";
import type { Database, RunRow, Transaction } from "./scheduler-tx.ts";
import { appendCheckpoint, getWorkspaceCheckpoint } from "./checkpoints.ts";
import type { WorkspaceArtifact } from "./checkpoints.ts";
import { acceptEffect, declareIntent, markUncertain } from "./effects.ts";

export type Claim = {
  runId: string;
  jobId: string;
  stepId: string;
  attemptId: string;
  workerId: string;
  fence: number;
  logicalIndex: number;
  action: StepAction;
  fixtureId: FixtureId;
  checkpointId: string | null;
  deadlineRemainingMs: number | null;
  agent?: AgentConfig;
  task: string;
};

type Job = {
  id: string;
  step_id: string;
  fence: number;
  attempt_count: number;
  action: StepAction;
  logical_index: number;
};
type Attempt = {
  id: string;
  status: AttemptStatus;
  model_output_limit: number | null;
};
const maxActiveLeases = 16;
class LeaseExpiredDuringCommit extends Error {}

export function claimStep(
  db: Database,
  workerId: string,
  leaseMs: number,
  supportsWorkspace = true,
  supportsEffects = false,
): Promise<Claim | undefined> {
  return transact(db, async (tx) => {
    // Only claims take this lock. It makes the global lease cap atomic across workers.
    await tx.execute(sql`SELECT pg_advisory_xact_lock(212760, 1)`);
    const count = (
      await tx.execute<{ count: number }>(sql`
      SELECT count(*)::int AS count FROM continuum.jobs WHERE status = 'LEASED'
    `)
    ).rows[0];
    if (count && count.count >= maxActiveLeases) return;

    const run = (
      await tx.execute<RunRow & { remaining_ms: number | null }>(sql`
      SELECT r.*, CASE WHEN r.deadline_at IS NOT NULL THEN
        GREATEST(0, EXTRACT(EPOCH FROM r.deadline_at - clock_timestamp()) * 1000)::int END AS remaining_ms
      FROM continuum.runs r JOIN continuum.jobs j ON j.run_id = r.id
      WHERE r.status IN ('QUEUED', 'RECOVERING') AND j.status = 'PENDING'
        AND (${supportsWorkspace} OR r.config_json->>'fixtureId' <> ${workspaceFixtureId})
        AND (${supportsEffects} OR r.config_json->>'fixtureId' NOT IN (${effectFixtures[0]}, ${effectFixtures[1]}))
        AND (r.deadline_at IS NULL OR r.deadline_at > clock_timestamp())
        AND j.available_at <= clock_timestamp()
      ORDER BY j.available_at, j.id LIMIT 1 FOR UPDATE OF r SKIP LOCKED
    `)
    ).rows[0];
    if (!run) return;

    const state = reduceRun(runState(run), { type: "claim" });
    const job = (
      await tx.execute<Job>(sql`
      SELECT j.*, s.action, s.logical_index
      FROM continuum.jobs j JOIN continuum.steps s ON s.id = j.step_id
      WHERE j.run_id = ${run.id} AND j.status = 'PENDING' AND j.available_at <= clock_timestamp()
        AND s.logical_index = ${run.next_step_index} AND s.committed_at IS NULL
      FOR UPDATE OF j
    `)
    ).rows[0];
    if (!state || !job) return;

    const fence = run.current_fence + 1;
    await tx.execute(sql`
      UPDATE continuum.jobs SET status = 'LEASED', fence = ${fence},
        lease_owner = ${workerId}, lease_expires_at = LEAST(clock_timestamp() + ${leaseMs} * interval '1 millisecond',
          (SELECT deadline_at FROM continuum.runs WHERE id = ${run.id})),
        attempt_count = attempt_count + 1, updated_at = clock_timestamp()
      WHERE id = ${job.id}
    `);
    const attempt = (
      await tx.execute<Attempt>(sql`
      INSERT INTO continuum.attempts (job_id, run_id, fence, worker_id, started_at)
      VALUES (${job.id}, ${run.id}, ${fence}, ${workerId}, clock_timestamp()) RETURNING id
    `)
    ).rows[0];
    if (!attempt) throw new Error("Attempt insertion returned no row");

    await updateRun(tx, run, state, { invalidateFence: true });
    if (run.next_step_index === 0 && job.attempt_count === 0) {
      await appendEvent(tx, run.id, "run.started");
    }
    await appendEvent(
      tx,
      run.id,
      "attempt.claimed",
      { workerId, fence },
      job.step_id,
      attempt.id,
    );
    return {
      runId: run.id,
      jobId: job.id,
      stepId: job.step_id,
      attemptId: attempt.id,
      workerId,
      fence,
      logicalIndex: job.logical_index,
      action: job.action,
      fixtureId: run.config_json.fixtureId,
      checkpointId: run.current_checkpoint_id,
      deadlineRemainingMs: run.remaining_ms,
      agent: run.config_json.agent,
      task: run.task,
    };
  });
}

async function lockClaim(tx: Transaction, claim: Claim) {
  const run = (
    await tx.execute<RunRow>(sql`
    SELECT * FROM continuum.runs WHERE id = ${claim.runId} FOR UPDATE
  `)
  ).rows[0];
  if (!run) return;

  const job = (
    await tx.execute<{ id: string; expires_at: string | null }>(sql`
    SELECT id, LEAST(lease_expires_at, (SELECT deadline_at FROM continuum.runs WHERE id = ${run.id}))::text AS expires_at
    FROM continuum.jobs WHERE id = ${claim.jobId} AND run_id = ${run.id}
      AND step_id = ${claim.stepId} FOR UPDATE
  `)
  ).rows[0];
  if (!job) return;

  const attempt = (
    await tx.execute<Attempt>(sql`
    SELECT id, status, model_output_limit FROM continuum.attempts WHERE id = ${claim.attemptId} AND job_id = ${job.id}
      AND worker_id = ${claim.workerId} AND fence = ${claim.fence}
  `)
  ).rows[0];
  if (!attempt) return;
  return { run, attempt, expiresAt: job.expires_at };
}

function liveLease(claim: Claim) {
  return sql`id = ${claim.jobId} AND status = 'LEASED' AND fence = ${claim.fence}
    AND lease_owner = ${claim.workerId} AND lease_expires_at > clock_timestamp()
    AND EXISTS (SELECT 1 FROM continuum.runs WHERE id = ${claim.runId}
      AND (deadline_at IS NULL OR deadline_at > clock_timestamp()))`;
}

export function heartbeat(db: Database, claim: Claim, leaseMs: number) {
  return transact(db, async (tx) => {
    const locked = await lockClaim(tx, claim);
    if (
      !locked ||
      locked.run.status !== "RUNNING" ||
      locked.run.current_fence !== claim.fence ||
      locked.attempt.status !== "RUNNING"
    )
      return false;

    const result = await tx.execute(sql`
      UPDATE continuum.jobs SET lease_expires_at = LEAST(clock_timestamp() + ${leaseMs} * interval '1 millisecond',
          (SELECT deadline_at FROM continuum.runs WHERE id = ${claim.runId})),
        updated_at = clock_timestamp() WHERE ${liveLease(claim)}
    `);
    return result.rowCount === 1;
  });
}

async function ensureUnexpired(tx: Transaction, expiresAt: string | null) {
  const lease = await tx.execute<{ active: boolean }>(sql`
    SELECT ${expiresAt}::timestamptz > clock_timestamp() AS active
  `);
  if (!lease.rows[0]?.active) throw new LeaseExpiredDuringCommit();
}

export function beginEffect(db: Database, claim: Claim) {
  return transact(db, async (tx) => {
    const locked = await lockClaim(tx, claim);
    if (
      !locked ||
      claim.action !== "external_effect" ||
      !isEffectFixture(locked.run.config_json.fixtureId) ||
      locked.run.status !== "RUNNING" ||
      locked.run.current_fence !== claim.fence ||
      locked.run.next_step_index !== claim.logicalIndex ||
      locked.attempt.status !== "RUNNING"
    )
      return;
    await ensureUnexpired(tx, locked.expiresAt);
    const intent = await declareIntent(tx, locked.run, claim);
    await ensureUnexpired(tx, locked.expiresAt);
    return intent;
  }).catch((error: unknown) => {
    if (!(error instanceof LeaseExpiredDuringCommit)) throw error;
  });
}

export function commitStep(
  db: Database,
  claim: Claim,
  result: StepResult,
  artifact?: WorkspaceArtifact,
) {
  return transact(db, async (tx) => {
    const locked = await lockClaim(tx, claim);
    if (!locked) return "stale" as const;
    const { run, attempt } = locked;
    if (attempt.status === "COMMITTED") return "already_committed" as const;
    if (
      attempt.status !== "RUNNING" ||
      run.current_fence !== claim.fence ||
      run.next_step_index !== claim.logicalIndex
    )
      return "stale" as const;

    if (run.current_checkpoint_id !== claim.checkpointId)
      return "stale" as const;
    let agentTransition: ReturnType<typeof advanceAgent> | undefined;
    let toolIntent: { id: string; providerCallId: string } | undefined;
    if (run.config_json.fixtureId === workspaceFixtureId) {
      const prior =
        claim.checkpointId &&
        (await getWorkspaceCheckpoint(tx, run.id, claim.checkpointId));
      if (
        !prior ||
        !artifact ||
        !("kind" in result) ||
        result.kind !== claim.action ||
        prior.imageDigest !== artifact.imageDigest ||
        (result.kind === "apply_patch") === (prior.digest === artifact.digest)
      ) {
        throw new Error(
          "Workspace completion does not match its claimed checkpoint",
        );
      }
      if (run.config_json.agent) {
        const state = readAgentState(prior.state.agent);
        if (result.kind === "model" && attempt.model_output_limit === null)
          throw new Error("Model dispatch was not reserved");
        agentTransition = advanceAgent(
          state,
          claim.stepId,
          claim.action,
          result,
        );
        toolIntent = state.pending[0];
      } else if (result.kind !== "apply_patch" && result.kind !== "run_tests") {
        throw new Error("Unexpected legacy workspace result");
      }
    } else if (isEffectFixture(run.config_json.fixtureId)) {
      if (
        artifact ||
        claim.action !== "external_effect" ||
        !("kind" in result) ||
        result.kind !== "external_effect"
      ) {
        throw new Error("Expected a mock effect receipt");
      }
    } else if (artifact || !("count" in result)) {
      throw new Error("Pure completion has unexpected workspace data");
    }
    const nextAction = agentTransition
      ? agentTransition.nextAction
      : fixturePlan(run.config_json.fixtureId)[run.next_step_index + 1];
    const testsFailed =
      !agentTransition &&
      "kind" in result &&
      result.kind === "run_tests" &&
      (result.exitCode !== 0 || result.timedOut);
    const next = reduceRun(runState(run), {
      type: "commit",
      final: !nextAction,
      budgetExhausted: run.next_step_index + 1 >= run.budget_json.maxSteps,
      failed: testsFailed,
    });
    if (!next) return "stale" as const;

    const accepted = await tx.execute(sql`
      UPDATE continuum.jobs SET status = 'COMPLETED', lease_owner = NULL,
        lease_expires_at = NULL, updated_at = clock_timestamp() WHERE ${liveLease(claim)}
    `);
    if (!accepted.rowCount) return "stale" as const;
    if ("kind" in result && result.kind === "external_effect")
      await acceptEffect(tx, claim, result.receipt);
    const step = await tx.execute(sql`
      UPDATE continuum.steps SET result_json = ${JSON.stringify(result)}::jsonb, committed_at = clock_timestamp()
      WHERE id = ${claim.stepId} AND logical_index = ${run.next_step_index} AND committed_at IS NULL
    `);
    if (step.rowCount !== 1)
      throw new Error("Committed step does not match the run cursor");
    await tx.execute(sql`
      UPDATE continuum.attempts SET status = 'COMMITTED', ended_at = clock_timestamp(),
        observed_usage = COALESCE(observed_usage, ${
          "kind" in result && result.kind === "model" && result.usage
            ? JSON.stringify(result.usage)
            : null
        }::jsonb)
      WHERE id = ${attempt.id}
    `);
    await updateRun(tx, run, next, { advance: true });
    const eventResult =
      agentTransition && "kind" in result && result.kind === "run_tests"
        ? {
            kind: result.kind,
            exitCode: result.exitCode,
            timedOut: result.timedOut,
          }
        : result;
    await appendEvent(
      tx,
      run.id,
      "step.committed",
      { logicalIndex: run.next_step_index, result: eventResult },
      claim.stepId,
      attempt.id,
    );
    if (agentTransition && "kind" in result) {
      if (result.kind === "model") {
        await appendEvent(
          tx,
          run.id,
          "model.completed",
          { usage: result.usage },
          claim.stepId,
          attempt.id,
        );
        for (const call of agentTransition.state.pending) {
          await appendEvent(
            tx,
            run.id,
            "tool.intent_recorded",
            {
              logicalActionId: call.id,
              providerCallId: call.providerCallId,
              kind: call.action.kind,
            },
            claim.stepId,
            attempt.id,
          );
        }
      } else if (toolIntent) {
        await appendEvent(
          tx,
          run.id,
          "tool.completed",
          {
            logicalActionId: toolIntent.id,
            providerCallId: toolIntent.providerCallId,
            kind: result.kind,
          },
          claim.stepId,
          attempt.id,
        );
      }
    }
    if (artifact) {
      const seq = await appendEvent(
        tx,
        run.id,
        "checkpoint.committed",
        {
          stepIndex: claim.logicalIndex,
          digest: artifact.digest,
        },
        claim.stepId,
        attempt.id,
      );
      await appendCheckpoint(
        tx,
        run.id,
        claim.logicalIndex,
        claim.checkpointId,
        seq,
        artifact,
        agentTransition?.state,
      );
    }

    if (nextAction && (next.status === "QUEUED" || next.status === "PAUSED")) {
      await enqueueStep(tx, run.id, run.next_step_index + 1, nextAction);
    }
    if (next.status === "PAUSED") await appendEvent(tx, run.id, "run.paused");
    if (next.status === "SUCCEEDED")
      await appendEvent(tx, run.id, "run.succeeded");
    if (next.status === "FAILED")
      await appendEvent(tx, run.id, "run.failed", {
        code: testsFailed ? "TOOL_EXIT" : "BUDGET_EXHAUSTED",
      });

    // The original lease must cover the transaction's writes, including enqueuing the next step.
    await ensureUnexpired(tx, locked.expiresAt);
    return "committed" as const;
  }).catch((error: unknown) => {
    if (error instanceof LeaseExpiredDuringCommit) return "stale" as const;
    throw error;
  });
}

export function reserveModelCall(db: Database, claim: Claim) {
  return transact(db, async (tx) => {
    const locked = await lockClaim(tx, claim);
    if (
      !locked ||
      !locked.run.config_json.agent ||
      claim.action !== "model" ||
      locked.run.status !== "RUNNING" ||
      locked.run.current_fence !== claim.fence ||
      locked.run.next_step_index !== claim.logicalIndex ||
      locked.run.current_checkpoint_id !== claim.checkpointId ||
      locked.attempt.status !== "RUNNING"
    )
      return "stale" as const;
    // An uncertain reservation response is never retried with the same attempt.
    if (locked.attempt.model_output_limit !== null) return "stale" as const;
    await ensureUnexpired(tx, locked.expiresAt);
    const used =
      (
        await tx.execute<{ count: number }>(sql`
      SELECT count(*)::int AS count FROM continuum.attempts WHERE run_id = ${claim.runId}
        AND model_output_limit IS NOT NULL
    `)
      ).rows[0]?.count ?? 0;
    if (used >= (locked.run.budget_json.maxModelAttempts ?? 12))
      return "budget" as const;
    await tx.execute(sql`
      UPDATE continuum.attempts SET model_output_limit = ${maxModelOutputTokens} WHERE id = ${claim.attemptId}
    `);
    await appendEvent(
      tx,
      claim.runId,
      "model.requested",
      {
        provider: locked.run.config_json.agent.provider,
        maxOutputTokens: maxModelOutputTokens,
      },
      claim.stepId,
      claim.attemptId,
    );
    await ensureUnexpired(tx, locked.expiresAt);
    return "reserved" as const;
  }).catch((error: unknown) => {
    if (error instanceof LeaseExpiredDuringCommit) return "stale" as const;
    throw error;
  });
}

export function releaseFailedAttempt(
  db: Database,
  claim: Claim,
  code: ModelFailureCode | "EFFECT_UNAVAILABLE",
) {
  return transact(db, async (tx) => {
    const locked = await lockClaim(tx, claim);
    if (
      !locked ||
      (claim.action !== "model" && claim.action !== "external_effect") ||
      locked.run.status !== "RUNNING" ||
      locked.run.current_fence !== claim.fence ||
      locked.attempt.status !== "RUNNING"
    )
      return;
    const expired = await tx.execute(sql`
      UPDATE continuum.jobs SET lease_expires_at = clock_timestamp(), updated_at = clock_timestamp()
      WHERE ${liveLease(claim)}
    `);
    if (expired.rowCount) {
      await tx.execute(sql`
        UPDATE continuum.attempts SET error_class = ${code} WHERE id = ${claim.attemptId}
      `);
    }
  });
}

export async function recordModelUsage(
  db: Database,
  claim: Claim,
  usage: NonNullable<ModelTurn["usage"]>,
) {
  if (claim.action !== "model") return;
  // Usage is evidence about this dispatch. It cannot move the run cursor or authorize a step.
  await db.execute(sql`
    UPDATE continuum.attempts SET observed_usage = ${JSON.stringify(usage)}::jsonb
    WHERE id = ${claim.attemptId} AND run_id = ${claim.runId} AND job_id = ${claim.jobId}
      AND worker_id = ${claim.workerId} AND fence = ${claim.fence}
      AND model_output_limit IS NOT NULL AND observed_usage IS NULL
  `);
}

export function failStep(
  db: Database,
  claim: Claim,
  code: "ARTIFACT_CORRUPT" | "SANDBOX_POLICY" | ModelFailureCode,
) {
  return transact(db, async (tx) => {
    const locked = await lockClaim(tx, claim);
    if (
      !locked ||
      locked.run.current_fence !== claim.fence ||
      locked.run.next_step_index !== claim.logicalIndex ||
      locked.attempt.status !== "RUNNING"
    )
      return;
    const next = reduceRun(runState(locked.run), { type: "fail" });
    if (!next) return;
    const failed = await tx.execute(sql`
      UPDATE continuum.jobs SET status = 'FAILED', lease_owner = NULL, lease_expires_at = NULL,
        updated_at = clock_timestamp() WHERE ${liveLease(claim)}
    `);
    if (!failed.rowCount) return;
    await tx.execute(sql`
      UPDATE continuum.attempts SET status = 'FAILED', ended_at = clock_timestamp(), error_class = ${code}
      WHERE id = ${claim.attemptId}
    `);
    await updateRun(tx, locked.run, next, { invalidateFence: true });
    await appendEvent(
      tx,
      claim.runId,
      "attempt.failed",
      { code },
      claim.stepId,
      claim.attemptId,
    );
    await appendEvent(tx, claim.runId, "run.failed", { code });
    await ensureUnexpired(tx, locked.expiresAt);
  }).catch((error: unknown) => {
    if (!(error instanceof LeaseExpiredDuringCommit)) throw error;
  });
}

export async function isLiveAttempt(db: Database, attemptId: string) {
  const result = await db.execute(sql`
    SELECT 1 FROM continuum.attempts a JOIN continuum.jobs j ON j.id = a.job_id
    WHERE a.id = ${attemptId} AND a.status = 'RUNNING' AND j.status = 'LEASED'
      AND a.fence = j.fence AND a.worker_id = j.lease_owner AND j.lease_expires_at > clock_timestamp()
      AND EXISTS (SELECT 1 FROM continuum.runs r WHERE r.id = a.run_id
        AND (r.deadline_at IS NULL OR r.deadline_at > clock_timestamp()))
  `);
  return result.rowCount === 1;
}

export function reapExpiredStep(db: Database, retryBaseMs = 1000) {
  return transact(db, async (tx) => {
    const run = (
      await tx.execute<RunRow>(sql`
      SELECT r.* FROM continuum.runs r JOIN continuum.jobs j ON j.run_id = r.id
      WHERE r.status = 'RUNNING' AND j.status = 'LEASED' AND j.lease_expires_at <= clock_timestamp()
        AND (r.deadline_at IS NULL OR r.deadline_at > clock_timestamp())
      ORDER BY j.lease_expires_at, j.id LIMIT 1 FOR UPDATE OF r SKIP LOCKED
    `)
    ).rows[0];
    if (!run) return false;

    const job = (
      await tx.execute<Job>(sql`
      SELECT * FROM continuum.jobs WHERE run_id = ${run.id} AND status = 'LEASED'
        AND lease_expires_at <= clock_timestamp() FOR UPDATE
    `)
    ).rows[0];
    if (!job) return false;
    const exhausted = job.attempt_count >= maxStepAttempts;
    const uncertain =
      isEffectFixture(run.config_json.fixtureId) &&
      (await markUncertain(tx, run.id, !exhausted));
    const block = uncertain && run.config_json.fixtureId === "effect-unsafe";
    const next = reduceRun(
      runState(run),
      block ? { type: "block" } : { type: "expire", exhausted },
    );
    if (!next) return false;

    const attempt = (
      await tx.execute<{ id: string; error_class: string }>(sql`
      UPDATE continuum.attempts SET status = 'EXPIRED', ended_at = clock_timestamp(),
        error_class = COALESCE(error_class, 'LEASE_LOST')
      WHERE job_id = ${job.id} AND fence = ${job.fence} AND status = 'RUNNING' RETURNING id, error_class
    `)
    ).rows[0];
    if (!attempt) throw new Error("Expired lease has no running attempt");

    const retryMs = Math.min(
      15000,
      retryBaseMs * 2 ** (job.attempt_count - 1) +
        Math.floor(Math.random() * retryBaseMs),
    );
    await tx.execute(sql`
      UPDATE continuum.jobs SET status = ${next.status === "FAILED" ? "FAILED" : "PENDING"},
        lease_owner = NULL, lease_expires_at = NULL,
        available_at = clock_timestamp() + ${retryMs} * interval '1 millisecond',
        updated_at = clock_timestamp() WHERE id = ${job.id}
    `);
    await updateRun(tx, run, next, { invalidateFence: true });
    await appendEvent(
      tx,
      run.id,
      "attempt.expired",
      { fence: job.fence, code: attempt.error_class },
      job.step_id,
      attempt.id,
    );
    if (next.status === "FAILED") {
      await appendEvent(tx, run.id, "run.failed", { code: "RETRY_EXHAUSTED" });
    } else if (next.status === "PAUSED") {
      await appendEvent(tx, run.id, "run.paused");
    } else if (next.status !== "BLOCKED") {
      await appendEvent(
        tx,
        run.id,
        "recovery.scheduled",
        { retryMs },
        job.step_id,
      );
    }
    return true;
  });
}

export function reapDeadline(db: Database) {
  return transact(db, async (tx) => {
    const row = (
      await tx.execute<RunRow>(sql`
      SELECT * FROM continuum.runs WHERE finished_at IS NULL AND deadline_at <= clock_timestamp()
      ORDER BY deadline_at, id LIMIT 1 FOR UPDATE SKIP LOCKED
    `)
    ).rows[0];
    if (!row) return false;
    const next = reduceRun(runState(row), { type: "deadline" });
    if (!next) return false;
    await tx.execute(sql`
      UPDATE continuum.jobs SET status = 'FAILED', lease_owner = NULL, lease_expires_at = NULL,
        updated_at = clock_timestamp() WHERE run_id = ${row.id} AND status IN ('PENDING', 'LEASED')
    `);
    await tx.execute(sql`
      UPDATE continuum.attempts SET status = 'FAILED', error_class = 'DEADLINE_EXCEEDED', ended_at = clock_timestamp()
      WHERE run_id = ${row.id} AND status = 'RUNNING'
    `);
    if (isEffectFixture(row.config_json.fixtureId))
      await markUncertain(tx, row.id);
    await updateRun(tx, row, next, { invalidateFence: true });
    await appendEvent(tx, row.id, "run.failed", { code: "DEADLINE_EXCEEDED" });
    return true;
  });
}
