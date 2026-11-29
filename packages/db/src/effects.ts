import type {
  EffectFault,
  EffectReceipt,
  EffectRequest,
  EffectResolution,
} from "@continuum/contracts";
import { maxStepAttempts } from "@continuum/contracts";
import { reduceRun } from "@continuum/runtime";
import { sql } from "drizzle-orm";
import { createHash } from "node:crypto";
import { RunError } from "./errors.ts";
import { appendEvent, runState, transact, updateRun } from "./scheduler-tx.ts";
import type { Database, RunRow, Transaction } from "./scheduler-tx.ts";
import type { Claim } from "./scheduler.ts";

type EffectRow = EffectRequest & {
  id: string;
  stepId: string;
  status: "READY" | "INTENT" | "UNKNOWN" | "APPLIED";
  receipt: EffectReceipt | null;
};

const fields = sql`e.id, e.step_id AS "stepId", e.effect_key AS key, e.generation, e.policy,
  e.fault, e.request_hash AS "requestHash", e.status, e.receipt`;

export async function declareIntent(
  tx: Transaction,
  run: RunRow,
  claim: Claim,
) {
  const policy =
    run.config_json.fixtureId === "effect-idempotent" ? "idempotent" : "unsafe";
  const fault: EffectFault = run.config_json.effectFault ?? "drop_after_apply";
  const key = createHash("sha256")
    .update(`continuum:mock-effect:${claim.runId}:${claim.stepId}`)
    .digest("hex");
  const requestHash = createHash("sha256")
    .update(JSON.stringify([policy, fault, "record-mock-effect"]))
    .digest("hex");
  await tx.execute(sql`
    INSERT INTO continuum.effects (run_id, step_id, effect_key, request_hash, policy, fault, status)
    VALUES (${claim.runId}, ${claim.stepId}, ${key}, ${requestHash}, ${policy}, ${fault}, 'READY')
    ON CONFLICT (step_id) DO NOTHING
  `);
  const row = (
    await tx.execute<EffectRow>(sql`
    SELECT ${fields} FROM continuum.effects e WHERE e.run_id = ${claim.runId} AND e.step_id = ${claim.stepId}
  `)
  ).rows[0];
  if (!row) throw new Error("Effect record missing");
  if (row.status === "APPLIED" && row.receipt)
    return { receipt: row.receipt } as const;
  if (
    row.status === "UNKNOWN" ||
    (row.status === "INTENT" && row.policy === "unsafe")
  )
    return;
  await tx.execute(
    sql`UPDATE continuum.effects SET status = 'INTENT' WHERE id = ${row.id}`,
  );
  await appendEvent(
    tx,
    claim.runId,
    "effect.intent_recorded",
    {
      effectId: row.id,
      policy: row.policy,
      generation: row.generation,
    },
    claim.stepId,
    claim.attemptId,
  );
  return {
    request: {
      key: row.key,
      generation: row.generation,
      requestHash: row.requestHash,
      policy: row.policy,
      fault: row.fault,
    },
  } as const;
}

export async function markUncertain(
  tx: Transaction,
  runId: string,
  unsafeOnly = false,
) {
  const updated = await tx.execute<{
    id: string;
    step_id: string;
    policy: string;
  }>(sql`
    UPDATE continuum.effects SET status = 'UNKNOWN'
    WHERE run_id = ${runId} AND status = 'INTENT' AND (${!unsafeOnly} OR policy = 'unsafe')
    RETURNING id, step_id, policy
  `);
  for (const effect of updated.rows) {
    await appendEvent(
      tx,
      runId,
      "effect.unknown",
      { effectId: effect.id, policy: effect.policy },
      effect.step_id,
    );
  }
  return updated.rows.length !== 0;
}

export async function acceptEffect(
  tx: Transaction,
  claim: Claim,
  receipt: EffectReceipt,
) {
  const accepted = await tx.execute(sql`
    UPDATE continuum.effects SET status = 'APPLIED', receipt = ${JSON.stringify(receipt)}::jsonb
    WHERE run_id = ${claim.runId} AND step_id = ${claim.stepId}
      AND effect_key = ${receipt.key} AND generation = ${receipt.generation}
      AND (status = 'INTENT' OR (status = 'APPLIED' AND receipt = ${JSON.stringify(receipt)}::jsonb))
  `);
  if (accepted.rowCount !== 1)
    throw new Error("Receipt does not match the active effect intent");
}

export async function runEffects(db: Database | Transaction, runId: string) {
  return (
    await db.execute<EffectRow>(
      sql`SELECT ${fields} FROM continuum.effects e WHERE e.run_id = ${runId}`,
    )
  ).rows;
}

export async function reconcileEffect(
  db: Database,
  ownerId: string,
  runId: string,
  effectId: string,
  input: EffectResolution,
  verify: (request: EffectRequest) => Promise<EffectReceipt | null>,
) {
  const effect = (
    await db.execute<EffectRow & { run_status: string }>(sql`
    SELECT ${fields}, r.status AS run_status FROM continuum.effects e
    JOIN continuum.runs r ON r.id = e.run_id JOIN continuum.projects p ON p.id = r.project_id
    WHERE e.id = ${effectId} AND e.run_id = ${runId} AND p.owner_id = ${ownerId}
  `)
  ).rows[0];
  if (!effect) throw new RunError(404, "NOT_FOUND", "Effect not found.");
  if (effect.run_status !== "BLOCKED" || effect.status !== "UNKNOWN") {
    throw new RunError(
      409,
      "STATE_CONFLICT",
      "The effect is not awaiting reconciliation.",
    );
  }

  let receipt: EffectReceipt | null;
  try {
    receipt = await verify({
      key: effect.key,
      requestHash: effect.requestHash,
      fault: effect.fault,
      generation: effect.generation,
      policy: effect.policy,
    });
  } catch {
    throw new RunError(
      503,
      "EFFECT_UNAVAILABLE",
      "The mock service could not verify this effect.",
    );
  }
  if (
    (input.decision === "confirm_applied") !== Boolean(receipt) ||
    (receipt &&
      (receipt.key !== effect.key || receipt.generation !== effect.generation))
  ) {
    throw new RunError(
      409,
      "EVIDENCE_CONFLICT",
      "The authoritative mock record disagrees with this resolution.",
    );
  }

  return transact(db, async (tx) => {
    const run = (
      await tx.execute<RunRow>(sql`
      SELECT r.* FROM continuum.runs r JOIN continuum.projects p ON p.id = r.project_id
      WHERE r.id = ${runId} AND p.owner_id = ${ownerId}
        AND (r.deadline_at IS NULL OR r.deadline_at > clock_timestamp()) FOR UPDATE OF r
    `)
    ).rows[0];
    const next = run && reduceRun(runState(run), { type: "resolve" });
    if (!run || !next)
      throw new RunError(
        409,
        "STATE_CONFLICT",
        "The run can no longer resume.",
      );
    const job = await tx.execute(sql`
      SELECT id FROM continuum.jobs WHERE run_id = ${runId} AND step_id = ${effect.stepId}
        AND status = 'PENDING' AND attempt_count < ${maxStepAttempts} FOR UPDATE
    `);
    if (!job.rowCount)
      throw new RunError(
        409,
        "BUDGET_EXHAUSTED",
        "The step has no remaining attempts.",
      );
    const updated = await tx.execute(sql`
      UPDATE continuum.effects SET status = ${receipt ? "APPLIED" : "READY"},
        generation = generation + ${receipt ? 0 : 1}, receipt = ${receipt ? JSON.stringify(receipt) : null}::jsonb
      WHERE id = ${effect.id} AND status = 'UNKNOWN' AND generation = ${effect.generation}
        AND EXISTS (SELECT 1 FROM continuum.runs WHERE id = ${runId}
          AND (deadline_at IS NULL OR deadline_at > clock_timestamp()))
    `);
    if (!updated.rowCount)
      throw new RunError(
        409,
        "STATE_CONFLICT",
        "The effect changed during reconciliation.",
      );
    await updateRun(tx, run, next);
    await appendEvent(
      tx,
      runId,
      "effect.resolved",
      {
        effectId,
        generation: effect.generation,
        decision: input.decision,
        note: input.note,
        ownerId,
        receipt,
      },
      effect.stepId,
    );
    return { runId, effectId, status: next.status };
  });
}
