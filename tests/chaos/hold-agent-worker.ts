import { createDatabase, getDatabaseUrl } from "@continuum/db";
import type { WorkspaceArtifact } from "@continuum/db/checkpoints";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { runWorker } from "../../apps/worker/src/worker.ts";
import { workspaceExecutor } from "../../apps/worker/src/workspace.ts";

const mode = process.env.CONTINUUM_AGENT_TEST_MODE;
const databaseUrl = getDatabaseUrl(process.env.DATABASE_URL);
const { db, pool } = createDatabase(databaseUrl);
let heldPatch = false;
const workspace = workspaceExecutor(
  db,
  databaseUrl,
  process.env.ARTIFACT_ROOT,
  {
    executeSandbox(runner, attemptId, image, source, action, options) {
      if (mode !== "sandbox" || action.kind !== "apply_patch" || heldPatch) {
        return runner.execute(attemptId, image, source, action, options);
      }
      heldPatch = true;
      let diagnostic = "";
      let sent = false;
      return runner.execute(attemptId, image, source, action, {
        ...options,
        holdPartialWrite: true,
        onDiagnostic(text) {
          diagnostic = (diagnostic + text).slice(-512);
          if (!sent && diagnostic.includes("continuum-test-mid-write")) {
            sent = true;
            process.send?.({ attemptId, container: runner.nameFor(attemptId) });
          }
        },
      });
    },
  },
);
try {
  await runWorker(db, {
    id: randomUUID(),
    signal: new AbortController().signal,
    leaseMs: 1800,
    heartbeatMs: 150,
    sweepMs: 100,
    pollMs: 50,
    workspace: {
      ...workspace,
      async execute(claim, signal) {
        async function barrier(artifact?: WorkspaceArtifact) {
          const resume = once(process, "message", { signal });
          process.send?.({
            runId: claim.runId,
            checkpointId: claim.checkpointId,
            attemptId: claim.attemptId,
            artifact,
          });
          const [message] = await resume;
          if (message !== "continue")
            throw new Error("Expected the test barrier to be released");
        }
        const firstModel = claim.action === "model" && claim.logicalIndex === 0;
        if (
          (mode === "branch-parent" && claim.action === "apply_patch") ||
          (mode === "after-patch" && claim.action === "run_tests") ||
          (mode === "model-before" && firstModel)
        )
          await barrier();
        if (mode === "worker" && claim.action === "read_file") {
          process.send?.({
            attemptId: claim.attemptId,
            checkpointId: claim.checkpointId,
          });
          await new Promise((_resolve, reject) => {
            signal.addEventListener(
              "abort",
              () => reject(new Error("Test worker lost its lease")),
              { once: true },
            );
          });
        }
        const outcome = await workspace.execute(claim, signal);
        if (
          (mode === "staged" && claim.action === "apply_patch") ||
          (mode === "model-after" && firstModel)
        )
          await barrier(outcome.artifact);
        return outcome;
      },
    },
  });
} finally {
  await pool.end();
}
