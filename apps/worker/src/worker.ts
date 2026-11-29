import type { createDatabase } from "@continuum/db";
import { ArtifactError } from "@continuum/artifacts";
import { isPureAction } from "@continuum/contracts";
import type { ModelFailureCode, StepResult } from "@continuum/contracts";
import type { WorkspaceArtifact } from "@continuum/db/checkpoints";
import { SandboxPolicyError } from "@continuum/sandbox";
import {
  claimStep,
  commitStep,
  failStep,
  heartbeat,
  reapExpiredStep,
  retryModelStep,
} from "@continuum/db/scheduler";
import type { Claim } from "@continuum/db/scheduler";
import { AgentProtocolError, executePureStep } from "@continuum/runtime";
import { ModelProviderError } from "@continuum/providers";
import { setTimeout as delay } from "node:timers/promises";
import type { workspaceExecutor } from "./workspace.ts";

type Database = ReturnType<typeof createDatabase>["db"];
type WorkerOptions = {
  id: string;
  leaseMs: number;
  heartbeatMs: number;
  sweepMs: number;
  pollMs: number;
  signal: AbortSignal;
  workspace?: ReturnType<typeof workspaceExecutor>;
  execute?: (claim: Claim, signal: AbortSignal) => Promise<StepResult>;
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

  let outcome:
    | { result: StepResult; artifact?: WorkspaceArtifact }
    | { code: "ARTIFACT_CORRUPT" | "SANDBOX_POLICY" | ModelFailureCode }
    | { retry: ModelFailureCode };
  try {
    if (!isPureAction(claim.action)) {
      if (!options.workspace) throw new Error("Worker has no workspace runner");
      outcome = await options.workspace.execute(claim, signal);
    } else {
      outcome = {
        result: options.execute
          ? await options.execute(claim, signal)
          : executePureStep(claim.action, claim.task),
      };
    }
  } catch (error) {
    if (error instanceof ModelProviderError)
      outcome = error.retryable ? { retry: error.code } : { code: error.code };
    else if (error instanceof AgentProtocolError)
      outcome = { code: error.code };
    else if (error instanceof ArtifactError)
      outcome = { code: "ARTIFACT_CORRUPT" };
    else if (error instanceof SandboxPolicyError)
      outcome = { code: "SANDBOX_POLICY" };
    else throw error;
  } finally {
    finished.abort();
    await pulses;
  }

  if (leaseLost || options.signal.aborted) return;
  if ("retry" in outcome) {
    await retryModelStep(db, claim, outcome.retry);
    return;
  }
  if ("code" in outcome) {
    await failStep(db, claim, outcome.code);
    return;
  }
  const { result, artifact } = outcome;
  try {
    await commitStep(db, claim, result, artifact);
  } catch {
    // Resolve an uncertain commit by retrying the same fenced write with the existing result.
    // The scheduler recognizes this attempt's prior commit by its durable status.
    if (!options.signal.aborted) await commitStep(db, claim, result, artifact);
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
        await options.workspace?.sweep().catch(() =>
          console.error(
            JSON.stringify({
              event: "worker.sandbox_cleanup_failed",
              workerId: options.id,
            }),
          ),
        );
      }
      if (options.signal.aborted) break;
      const claim = await claimStep(
        db,
        options.id,
        options.leaseMs,
        Boolean(options.workspace),
      );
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
