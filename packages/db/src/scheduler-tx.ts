import type {
  AgentConfig,
  EffectFault,
  EventType,
  FixtureId,
  RunStatus,
} from "@continuum/contracts";
import { isTerminal } from "@continuum/runtime";
import { sql } from "drizzle-orm";
import { setTimeout as delay } from "node:timers/promises";
import type { createDatabase } from "./index.ts";

export type Database = ReturnType<typeof createDatabase>["db"];
export type Transaction = Parameters<Parameters<Database["transaction"]>[0]>[0];

export type RunRow = {
  id: string;
  project_id: string;
  task: string;
  status: RunStatus;
  pause_requested: boolean;
  next_step_index: number;
  current_fence: number;
  current_checkpoint_id: string | null;
  parent_run_id: string | null;
  fork_checkpoint_id: string | null;
  config_json: {
    fixtureId: FixtureId;
    scriptVersion: 1;
    provider: AgentConfig["provider"];
    agent?: AgentConfig;
    effectFault?: EffectFault;
  };
  budget_json: { maxSteps: number; maxModelAttempts?: number };
  created_at: string;
  updated_at: string;
  finished_at: string | null;
  deadline_at: string | null;
};

export function runState(run: RunRow) {
  return { status: run.status, pauseRequested: run.pause_requested };
}

export async function transact<T>(
  db: Database,
  operation: (tx: Transaction) => Promise<T>,
) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await db.transaction(operation);
    } catch (error) {
      const cause = error instanceof Error && error.cause ? error.cause : error;
      const code =
        typeof cause === "object" && cause && "code" in cause
          ? cause.code
          : undefined;
      if ((code !== "40P01" && code !== "40001") || attempt >= 2) throw error;
      await delay(10 * 2 ** attempt);
    }
  }
}

export async function appendEvent(
  tx: Transaction,
  runId: string,
  type: EventType,
  payload: object = {},
  stepId: string | null = null,
  attemptId: string | null = null,
) {
  const inserted = await tx.execute<{ seq: number }>(sql`
    WITH cursor AS (
      UPDATE continuum.runs SET next_event_seq = next_event_seq + 1 WHERE id = ${runId}
      RETURNING next_event_seq - 1 AS seq
    )
    INSERT INTO continuum.events (run_id, seq, kind, step_id, attempt_id, payload_json, created_at)
    SELECT ${runId}::uuid, seq, ${type}::continuum.event_type, ${stepId}::uuid, ${attemptId}::uuid,
           ${JSON.stringify(payload)}::jsonb, clock_timestamp() FROM cursor RETURNING seq
  `);
  const row = inserted.rows[0];
  if (!row) throw new Error("Event insertion returned no sequence");
  return row.seq;
}

export async function updateRun(
  tx: Transaction,
  run: RunRow,
  state: ReturnType<typeof runState>,
  { advance = false, invalidateFence = false } = {},
) {
  await tx.execute(sql`
    UPDATE continuum.runs
    SET status = ${state.status}, pause_requested = ${state.pauseRequested},
        next_step_index = next_step_index + ${advance ? 1 : 0},
        current_fence = current_fence + ${invalidateFence ? 1 : 0},
        updated_at = clock_timestamp(),
        finished_at = CASE WHEN ${isTerminal(state.status)} THEN clock_timestamp() ELSE NULL END
    WHERE id = ${run.id}
  `);
}
