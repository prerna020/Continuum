import { createDatabase, getDatabaseUrl } from "@continuum/db";
import { isPureAction } from "@continuum/contracts";
import { executePureStep } from "@continuum/runtime";
import { randomUUID } from "node:crypto";
import { runWorker } from "../../apps/worker/src/worker.ts";

const { db, pool } = createDatabase(getDatabaseUrl(process.env.DATABASE_URL));
pool.on("error", () => {});
try {
  await runWorker(db, {
    id: randomUUID(),
    signal: new AbortController().signal,
    leaseMs: 1500,
    heartbeatMs: 100,
    sweepMs: 100,
    pollMs: 50,
    async execute(claim, signal) {
      if (!isPureAction(claim.action)) throw new Error("Expected a pure step");
      if (claim.logicalIndex === 1) {
        // The claim transaction has committed. Hold execution until the test kills this process.
        process.send?.({
          attemptId: claim.attemptId,
          logicalIndex: claim.logicalIndex,
        });
        await new Promise((_resolve, reject) => {
          signal.addEventListener(
            "abort",
            () => {
              if (process.connected) process.send?.("lease-lost");
              reject(Error("Test worker lost its lease"));
            },
            { once: true },
          );
        });
      }
      return executePureStep(claim.action, claim.task);
    },
  });
} finally {
  await pool.end();
}
