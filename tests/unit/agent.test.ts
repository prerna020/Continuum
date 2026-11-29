import { agentActionSchema } from "@continuum/contracts";
import type { ModelTurn } from "@continuum/contracts";
import {
  advanceAgent,
  initialAgentState,
  readAgentState,
} from "@continuum/runtime";
import { expect, it } from "vitest";

const model = (calls: ModelTurn["calls"]): ModelTurn => ({
  kind: "model",
  text: null,
  usage: null,
  calls,
});

it("durably orders a batch and advances one correlated tool result at a time", () => {
  const turn = model([
    { providerCallId: "provider-list", action: { kind: "list_files" } },
    {
      providerCallId: "provider-read",
      action: {
        kind: "read_file",
        path: "calculator.mjs",
        offset: 0,
        limit: 128,
      },
    },
  ]);
  const first = advanceAgent(initialAgentState(), "model-step", "model", turn);
  expect(first.nextAction).toBe("list_files");
  expect(first.state.pending.map((item) => item.id)).toEqual([
    "model-step:0",
    "model-step:1",
  ]);
  const restored = readAgentState(JSON.parse(JSON.stringify(first.state)));
  const second = advanceAgent(restored, "tool-step", "list_files", {
    kind: "list_files",
    paths: ["calculator.mjs"],
  });
  expect(second.nextAction).toBe("read_file");
  expect(second.state.pending.map((item) => item.providerCallId)).toEqual([
    "provider-read",
  ]);
  expect(second.state.messages.at(-1)).toMatchObject({
    role: "tool",
    providerCallId: "provider-list",
  });
});

it("rejects tool path violations, duplicate call IDs, and finish without a passing test", () => {
  expect(
    agentActionSchema.safeParse({
      kind: "apply_patch",
      path: "calculator.test.mjs",
      before: "A",
      after: "B",
    }).success,
  ).toBe(false);
  expect(
    agentActionSchema.safeParse({
      kind: "read_file",
      path: "../.env",
      offset: 0,
      limit: 5,
    }).success,
  ).toBe(false);
  expect(
    agentActionSchema.safeParse({
      kind: "run_tests",
      profile: "calculator",
      args: ["unauthorized"],
    }).success,
  ).toBe(false);
  const duplicate = {
    providerCallId: "duplicate",
    action: { kind: "list_files" as const },
  };
  expect(() =>
    advanceAgent(
      initialAgentState(),
      "model-step",
      "model",
      model([duplicate, duplicate]),
    ),
  ).toThrow("MODEL_INVALID_OUTPUT");
  expect(() =>
    advanceAgent(
      initialAgentState(),
      "model-step",
      "model",
      model([
        {
          providerCallId: "early",
          action: { kind: "finish", summary: "unverified" },
        },
      ]),
    ),
  ).toThrow("MODEL_INVALID_OUTPUT");
});

it("preserves a bounded test observation while enforcing the durable context limit", () => {
  const turn = model([
    {
      providerCallId: "test",
      action: { kind: "run_tests", profile: "calculator" },
    },
  ]);
  const queued = advanceAgent(initialAgentState(), "model-step", "model", turn);
  const result = {
    kind: "run_tests" as const,
    exitCode: 1,
    timedOut: false,
    stdout: "A".repeat(6000),
    stderr: "",
    stdoutTruncated: false,
    stderrTruncated: false,
  };
  const advanced = advanceAgent(queued.state, "test-step", "run_tests", result);
  expect(advanced.state.testsPassed).toBe(false);
  expect(advanced.nextAction).toBe("model");
  expect(advanced.state.messages.at(-1)).toMatchObject({
    role: "tool",
    result: {
      stdout: "A".repeat(4096),
      stdoutTruncated: true,
    },
  });
  expect(() =>
    advanceAgent(
      {
        ...queued.state,
        messages: Array.from({ length: 12 }, (_, id) => ({
          role: "tool",
          providerCallId: `past_${id}`,
          result: { ...result, stdout: "x".repeat(4096) },
        })),
      },
      "test-step",
      "run_tests",
      result,
    ),
  ).toThrow("BUDGET_EXHAUSTED");
});
