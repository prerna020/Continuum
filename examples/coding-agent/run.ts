import { localProjectId, workspaceFixtureId } from "@continuum/contracts";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";

const args = process.argv.slice(2);
if (
  args.length > 1 ||
  (args.length === 1 && args[0] !== "--openai-compatible")
) {
  throw new Error("Usage: pnpm demo:agent [--openai-compatible]");
}
const token = process.env.API_AUTH_TOKEN;
if (!token) throw new Error("Set API_AUTH_TOKEN in your local .env.");
const port = Number(process.env.API_PORT ?? 4000);
if (!Number.isInteger(port) || port < 1 || port > 65535)
  throw new Error("Invalid API_PORT.");
const base = `http://127.0.0.1:${port}/v1/runs`;
const provider = args.length ? "openai-compatible" : "scripted";
const signal = AbortSignal.timeout(180_000);
const headers = { authorization: `Bearer ${token}` };

const accepted = await fetch(base, {
  method: "POST",
  headers: {
    ...headers,
    "content-type": "application/json",
    "idempotency-key": randomUUID(),
  },
  body: JSON.stringify({
    projectId: localProjectId,
    fixtureId: workspaceFixtureId,
    task: "Fix the broken calculator addition and run its tests.",
    provider,
    budget: { maxSteps: 14, maxModelAttempts: 4 },
  }),
  signal,
});
if (!accepted.ok)
  throw new Error(`Run creation returned HTTP ${accepted.status}.`);
const { runId } = (await accepted.json()) as { runId: string };
console.log(`Run ${runId}`);

while (!signal.aborted) {
  const response = await fetch(`${base}/${runId}`, { headers, signal });
  if (!response.ok)
    throw new Error(`Run lookup returned HTTP ${response.status}.`);
  const run = (await response.json()) as {
    status: string;
    checkpointId: string | null;
    steps: { action: string; result: { summary?: string } }[];
  };
  if (run.status === "SUCCEEDED") {
    console.log(run.steps.at(-1)?.result.summary ?? run.status);
    console.log(`Checkpoint ${run.checkpointId}`);
    break;
  }
  if (
    run.status === "FAILED" ||
    run.status === "CANCELED" ||
    run.status === "PAUSED"
  ) {
    throw new Error(`Run is ${run.status}. Inspect /v1/runs/${runId}/events.`);
  }
  await delay(500, undefined, { signal });
}
