import { localProjectId } from "@continuum/contracts";
import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { createInterface } from "node:readline/promises";
import { promisify } from "node:util";
import { atBarrier, startDebuggerLab, stopChild } from "./debugger-lab.ts";

const mode = process.argv[2] ?? "worker";
if (mode !== "worker" && mode !== "sandbox")
  throw new Error("Choose worker or sandbox.");

const lab = await startDebuggerLab(mode);
const input = createInterface({ input: process.stdin, output: process.stdout });
const stop = new AbortController();
try {
  process.once("SIGINT", () => stop.abort());
  process.once("SIGTERM", () => stop.abort());
  input.once("SIGINT", () => stop.abort());

  const run = await lab.sdk.runs.create(
    {
      projectId: localProjectId,
      fixtureId: "broken-calculator",
      provider: "scripted",
      task: "Repair the calculator after " + mode + " loss.",
    },
    { idempotencyKey: randomUUID() },
  );
  console.log("Debugger " + lab.address + "/?run=" + run.runId);
  const held = lab.holdWorker(mode === "worker" ? "run_tests" : "apply_patch");
  const barrier = await atBarrier(held);
  await input.question(
    "Attempt is held. Open the debugger, then press Enter to interrupt it. ",
    { signal: stop.signal },
  );
  if (mode === "sandbox" && barrier.container) {
    await promisify(execFile)("docker", [
      "container",
      "kill",
      barrier.container,
    ]);
  } else if (mode === "worker") {
    await stopChild(held);
  } else {
    throw new Error("No sandbox reached the fault barrier.");
  }
  lab.startWorker();
  await input.question(
    "Watch the attempt expire and the replacement commit. Press Enter to close the lab. ",
    { signal: stop.signal },
  );
} catch (error) {
  if (!stop.signal.aborted) throw error;
} finally {
  input.close();
  await lab.close();
}
