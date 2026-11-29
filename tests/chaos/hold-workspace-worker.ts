import { createDatabase, getDatabaseUrl } from "@continuum/db";
import { randomUUID } from "node:crypto";
import { runWorker } from "../../apps/worker/src/worker.ts";
import { workspaceExecutor } from "../../apps/worker/src/workspace.ts";

const url = getDatabaseUrl(process.env.DATABASE_URL);
const { db, pool } = createDatabase(url);
const workspace = workspaceExecutor(db, url, process.env.ARTIFACT_ROOT);
try {
  await runWorker(db, {
    id: randomUUID(),
    signal: new AbortController().signal,
    leaseMs: 2000,
    heartbeatMs: 200,
    sweepMs: 100,
    pollMs: 50,
    workspace: {
      ...workspace,
      async execute(claim, signal) {
        if (claim.action === "run_tests") {
          process.send?.({ attemptId: claim.attemptId });
          await new Promise((_resolve, reject) => {
            signal.addEventListener(
              "abort",
              () => reject(new Error("Test worker lost its lease")),
              { once: true },
            );
          });
        }
        return workspace.execute(claim, signal);
      },
    },
  });
} finally {
  await pool.end();
}
