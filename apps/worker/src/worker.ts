import type { createDatabase } from "@continuum/db";
import {
  claimStep,
  commitStep,
  heartbeat,
  reapExpiredStep,
} from "@continuum/db/scheduler";
import type { Claim } from "@continuum/db/scheduler";
import { executePureStep } from "@continuum/runtime";
import { setTimeout as delay } from "node:timers/promises";

type Database = ReturnType<typeof createDatabase>["db"];
type WorkerOptions = {
  id: string;
  leaseMs: number;
  heartbeatMs: number;
  sweepMs: number;
  pollMs: number;
  signal: AbortSignal;
  execute?: (
    claim: Claim,
    signal: AbortSignal,
  ) => Promise<ReturnType<typeof executePureStep>>;
};

async function sleep(ms: number, signal: AbortSignal) {
  try {
    await delay(ms, undefined, { signal });
  } catch (error) {
    if (!(error instanceof Error) || error.name !== "AbortError") throw error;
  }
}

async function processClaim(
  db: Database,
  claim: Claim,
  options: WorkerOptions,
) {
  const finished = new AbortController();
  const signal = AbortSignal.any([options.signal, finished.signal]);
  let leaseLost = false;

  const pulses = (async () => {
    while (!signal.aborted) {
      await sleep(options.heartbeatMs, signal);
      if (signal.aborted) break;
      try {
        if (await heartbeat(db, claim, options.leaseMs)) continue;
      } catch {
        console.error(
          JSON.stringify({
            event: "worker.heartbeat_failed",
            workerId: options.id,
            attemptId: claim.attemptId,
          }),
        );
      }
      leaseLost = true;
      finished.abort();
    }
  })();

  let result: ReturnType<typeof executePureStep>;
  try {
    result = options.execute
      ? await options.execute(claim, signal)
      : executePureStep(claim.action, claim.task);
  } finally {
    finished.abort();
    await pulses;
  }

  if (leaseLost || options.signal.aborted) return;
  try {
    await commitStep(db, claim, result);
  } catch {
    // Resolve an uncertain commit by retrying the same fenced write with the existing result.
    // The scheduler recognizes this attempt's prior commit by its durable status.
    if (!options.signal.aborted) await commitStep(db, claim, result);
  }
}

export async function runWorker(db: Database, options: WorkerOptions) {
  let nextSweep = 0;
  while (!options.signal.aborted) {
    try {
      if (performance.now() >= nextSweep) {
        for (let count = 0; count < 16 && !options.signal.aborted; count++) {
          if (!(await reapExpiredStep(db))) break;
        }
        nextSweep = performance.now() + options.sweepMs;
      }
      if (options.signal.aborted) break;
      const claim = await claimStep(db, options.id, options.leaseMs);
      if (claim && !options.signal.aborted) {
        await processClaim(db, claim, options);
        continue;
      }
    } catch {
      console.error(
        JSON.stringify({
          event: "worker.iteration_failed",
          workerId: options.id,
        }),
      );
    }
    await sleep(options.pollMs, options.signal);
  }
}
