import { executePureStep, reduceRun } from "@continuum/runtime";
import { expect, it } from "vitest";

it("honors a running pause only after a nonterminal commit or expiration", () => {
  const running = { status: "RUNNING", pauseRequested: false } as const;
  const requested = reduceRun(running, { type: "pause" });
  expect(requested).toEqual({ status: "RUNNING", pauseRequested: true });
  if (!requested) throw new Error("Expected a pause request");
  expect(
    reduceRun(requested, {
      type: "commit",
      final: false,
      budgetExhausted: false,
    })?.status,
  ).toBe("PAUSED");
  expect(
    reduceRun(requested, { type: "expire", exhausted: false })?.status,
  ).toBe("PAUSED");
  expect(
    reduceRun(requested, {
      type: "commit",
      final: true,
      budgetExhausted: false,
    })?.status,
  ).toBe("SUCCEEDED");
  expect(
    reduceRun(requested, { type: "expire", exhausted: true })?.status,
  ).toBe("FAILED");
});

it("only resumes paused runs and preserves terminal cancellation", () => {
  const paused = { status: "PAUSED", pauseRequested: false } as const;
  expect(reduceRun(paused, { type: "claim" })).toBeUndefined();
  expect(reduceRun(paused, { type: "resume" })?.status).toBe("QUEUED");
  const canceled = reduceRun(paused, { type: "cancel" });
  if (!canceled) throw new Error("Expected a canceled run");
  expect(reduceRun(canceled, { type: "resume" })).toBeUndefined();
  expect(reduceRun(canceled, { type: "cancel" })).toEqual(canceled);
});

it("counts words, Unicode code points, and lines deterministically", () => {
  const task = "one 🐈\r\ntwo";
  expect(executePureStep("word_count", task)).toEqual({ count: 3 });
  expect(executePureStep("character_count", task)).toEqual({ count: 10 });
  expect(executePureStep("line_count", task)).toEqual({ count: 2 });
});
