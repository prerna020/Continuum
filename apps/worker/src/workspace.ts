import { ArtifactError, artifactStore } from "@continuum/artifacts";
import type { Snapshot } from "@continuum/artifacts";
import type {
  AgentState,
  SandboxAction,
  StepResult,
} from "@continuum/contracts";
import { getWorkspaceCheckpoint } from "@continuum/db/checkpoints";
import type { createDatabase } from "@continuum/db";
import {
  isLiveAttempt,
  recordModelUsage,
  reserveModelCall,
} from "@continuum/db/scheduler";
import type { Claim } from "@continuum/db/scheduler";
import { ModelProviderError, selectProvider } from "@continuum/providers";
import type { RemoteSettings } from "@continuum/providers";
import {
  advanceAgent,
  AgentProtocolError,
  fixtureAction,
  readAgentState,
} from "@continuum/runtime";
import { sandboxRunner, SandboxLostError } from "@continuum/sandbox";
import type { SandboxRunner } from "@continuum/sandbox";
import { createHash } from "node:crypto";

export function workspaceScope(databaseUrl: string) {
  const address = new URL(databaseUrl);
  address.username = "";
  address.password = "";
  address.search = "";
  return createHash("sha256")
    .update(address.toString())
    .digest("hex")
    .slice(0, 24);
}

export function workspaceExecutor(
  db: ReturnType<typeof createDatabase>["db"],
  databaseUrl: string,
  root?: string,
  options: {
    remote?: RemoteSettings;
    executeSandbox?: (
      runner: SandboxRunner,
      ...args: Parameters<SandboxRunner["execute"]>
    ) => ReturnType<SandboxRunner["execute"]>;
  } = {},
) {
  const store = artifactStore(root);
  const runner = sandboxRunner(workspaceScope(databaseUrl));

  return {
    sweep: () => runner.sweep((attemptId) => isLiveAttempt(db, attemptId)),
    async execute(claim: Claim, signal: AbortSignal) {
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
      let state: AgentState | undefined;
      if (claim.agent) {
        try {
          state = readAgentState(checkpoint.state.agent);
        } catch (cause) {
          throw new ArtifactError("Required agent state is invalid", { cause });
        }
      }
      let action: SandboxAction | undefined;
      let result: StepResult | undefined;
      let snapshot: Snapshot | null = null;
      if (state && claim.agent) {
        if (claim.action === "model") {
          if (state.pending.length)
            throw new AgentProtocolError("MODEL_INVALID_OUTPUT");
          const provider = selectProvider(claim.agent, options.remote);
          const reservation = await reserveModelCall(db, claim);
          if (reservation === "budget")
            throw new ModelProviderError("BUDGET_EXHAUSTED");
          if (reservation !== "reserved")
            throw new SandboxLostError("Model lease was lost");
          signal.throwIfAborted();
          try {
            result = await provider.requestTurn({
              task: claim.task,
              messages: state.messages,
              signal,
            });
          } catch (error) {
            if (error instanceof ModelProviderError && error.usage)
              await recordModelUsage(db, claim, error.usage);
            throw error;
          }
          if (result.usage) await recordModelUsage(db, claim, result.usage);
        } else {
          const pending = state.pending[0]?.action;
          if (!pending || pending.kind !== claim.action)
            throw new AgentProtocolError("MODEL_INVALID_OUTPUT");
          if (pending.kind === "finish")
            result = { kind: "finish", summary: pending.summary };
          else action = pending;
        }
      } else {
        if (claim.action !== "apply_patch" && claim.action !== "run_tests")
          throw new Error("Unknown legacy workspace step");
        action = fixtureAction(claim.action);
      }
      if (action) {
        const params = [
          claim.attemptId,
          checkpoint.imageDigest,
          source,
          action,
          { signal },
        ] as const;
        const completed = options.executeSandbox
          ? await options.executeSandbox(runner, ...params)
          : await runner.execute(...params);
        result = completed.result;
        snapshot = completed.snapshot;
      }
      if (!result) throw new Error("Workspace step produced no result");
      if (state) advanceAgent(state, claim.stepId, claim.action, result);
      const artifact = snapshot
        ? await store.stage(snapshot)
        : {
            digest: checkpoint.digest,
            sizeBytes: checkpoint.sizeBytes,
          };
      return {
        result,
        artifact: { ...artifact, imageDigest: checkpoint.imageDigest },
      };
    },
  };
}
