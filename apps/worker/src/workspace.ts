import { ArtifactError, artifactStore } from "@continuum/artifacts";
import { getWorkspaceCheckpoint } from "@continuum/db/checkpoints";
import type { createDatabase } from "@continuum/db";
import { isLiveAttempt } from "@continuum/db/scheduler";
import type { Claim } from "@continuum/db/scheduler";
import { fixtureAction } from "@continuum/runtime";
import { sandboxRunner } from "@continuum/sandbox";
import { createHash } from "node:crypto";

export function workspaceExecutor(
  db: ReturnType<typeof createDatabase>["db"],
  databaseUrl: string,
  root?: string,
) {
  const store = artifactStore(root);
  const address = new URL(databaseUrl);
  address.username = "";
  address.password = "";
  address.search = "";
  const scope = createHash("sha256")
    .update(address.toString())
    .digest("hex")
    .slice(0, 24);
  const runner = sandboxRunner(scope);

  return {
    sweep: () => runner.sweep((attemptId) => isLiveAttempt(db, attemptId)),
    async execute(claim: Claim, signal: AbortSignal) {
      if (claim.action !== "apply_patch" && claim.action !== "run_tests")
        throw new Error("Unknown workspace step");
      const checkpoint =
        claim.checkpointId &&
        (await getWorkspaceCheckpoint(db, claim.runId, claim.checkpointId));
      if (
        !checkpoint ||
        checkpoint.stepIndex !== claim.logicalIndex - 1 ||
        checkpoint.state?.schemaVersion !== 1 ||
        checkpoint.state.scriptVersion !== 1 ||
        checkpoint.state.nextStepIndex !== claim.logicalIndex
      ) {
        throw new ArtifactError("Required checkpoint is missing or invalid");
      }
      const source = await store.load(checkpoint);
      const completed = await runner.execute(
        claim.attemptId,
        checkpoint.imageDigest,
        source,
        fixtureAction(claim.action),
        { signal },
      );
      const artifact = completed.snapshot
        ? await store.stage(completed.snapshot)
        : {
            digest: checkpoint.digest,
            sizeBytes: checkpoint.sizeBytes,
          };
      return {
        result: completed.result,
        artifact: { ...artifact, imageDigest: checkpoint.imageDigest },
      };
    },
  };
}
