import { runIdSchema } from "@continuum/contracts";
import { ContinuumClient, ContinuumError } from "@continuum/sdk";
import { resolve } from "node:path";
import { getApiToken } from "../apps/api/src/config.ts";

type Exclusion =
  | "NOT_A_FORK"
  | "RUN_NOT_SUCCEEDED"
  | "NO_CHECKPOINT"
  | "BASELINE_NOT_ANCESTOR"
  | "TESTS_NOT_PASSED"
  | "CURRENT_WORKSPACE_UNTESTED";

async function evaluateRun(
  client: ContinuumClient,
  baseline: string,
  runId: string,
  signal?: AbortSignal,
) {
  const options = { signal };
  const run = await client.runs.get(runId, options);
  const exclude = (reason: Exclusion) => ({
    eligible: false as const,
    runId,
    status: run.status,
    reason,
  });

  if (!run.parentRunId) return exclude("NOT_A_FORK");
  if (run.status !== "SUCCEEDED") return exclude("RUN_NOT_SUCCEEDED");
  if (!run.checkpointId) return exclude("NO_CHECKPOINT");

  const comparison = await client.checkpoints
    .compare(baseline, run.checkpointId, options)
    .catch((error: unknown) => {
      if (error instanceof ContinuumError && error.code === "NO_COMMON_BASE")
        return null;
      throw error;
    });
  if (!comparison || comparison.base.checkpointId !== baseline)
    return exclude("BASELINE_NOT_ANCESTOR");

  const test = run.steps.findLast((step) => step.action === "run_tests");
  const result = test?.result;
  if (
    !test ||
    !result ||
    !("kind" in result) ||
    result.kind !== "run_tests" ||
    result.exitCode !== 0 ||
    result.timedOut
  )
    return exclude("TESTS_NOT_PASSED");

  const { items } = await client.runs.checkpoints(runId, options);
  const tested = items.find(
    (checkpoint) => checkpoint.stepIndex === test.logicalIndex,
  );
  if (!tested || tested.digest !== comparison.right.digest)
    return exclude("CURRENT_WORKSPACE_UNTESTED");

  return {
    eligible: true as const,
    runId,
    checkpointId: comparison.right.checkpointId,
    testedCheckpointId: tested.checkpointId,
    changedPaths: comparison.changes.length,
    modelUsage: run.modelUsage,
  };
}

export async function evaluateBranches(
  client: ContinuumClient,
  baselineId: string,
  candidateIds: string[],
  signal?: AbortSignal,
) {
  const parseId = (id: string) => runIdSchema.parse({ id }).id.toLowerCase();
  const baseline = parseId(baselineId);
  const candidates = candidateIds.map(parseId);
  if (
    !candidates.length ||
    candidates.length > 10 ||
    new Set(candidates).size !== candidates.length
  )
    throw new Error("Choose between one and ten distinct candidate runs.");

  await client.checkpoints.compare(baseline, baseline, { signal });
  const evaluated: Awaited<ReturnType<typeof evaluateRun>>[] = [];
  for (const id of candidates)
    evaluated.push(await evaluateRun(client, baseline, id, signal));

  const ranked = evaluated
    .filter((candidate) => candidate.eligible)
    .sort(
      (a, b) =>
        a.changedPaths - b.changedPaths || a.runId.localeCompare(b.runId),
    );
  return {
    baselineCheckpointId: baseline,
    recommendedRunId: ranked[0]?.runId ?? null,
    ranked,
    excluded: evaluated.filter((candidate) => !candidate.eligible),
  };
}

if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename) {
  try {
    const [baseline, ...candidates] = process.argv.slice(2);
    if (!baseline || !candidates.length)
      throw new Error(
        "Usage: pnpm evaluate:branches <baseline-checkpoint-id> <run-id> [run-id ...]",
      );
    const port = Number(process.env.API_PORT ?? 4000);
    if (!Number.isInteger(port) || port < 1 || port > 65535)
      throw new Error("API_PORT must be a valid port.");
    const client = new ContinuumClient({
      baseUrl: "http://127.0.0.1:" + port,
      token: getApiToken(process.env.API_AUTH_TOKEN),
    });
    console.log(
      JSON.stringify(
        await evaluateBranches(
          client,
          baseline,
          candidates,
          AbortSignal.timeout(120000),
        ),
        null,
        2,
      ),
    );
  } catch (error) {
    console.error(
      error instanceof Error ? error.message : "Branch evaluation failed.",
    );
    process.exitCode = 1;
  }
}
