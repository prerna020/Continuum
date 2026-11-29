import {
  agentContextBytes,
  agentStateSchema,
  modelTurnSchema,
} from "@continuum/contracts";
import type { AgentState, StepAction, StepResult } from "@continuum/contracts";

export class AgentProtocolError extends Error {
  readonly code: "MODEL_INVALID_OUTPUT" | "BUDGET_EXHAUSTED";
  constructor(code: AgentProtocolError["code"]) {
    super(code);
    this.code = code;
  }
}

export function initialAgentState(): AgentState {
  return { version: 1, messages: [], pending: [], testsPassed: false };
}

export function readAgentState(value: unknown): AgentState {
  const state = agentStateSchema.safeParse(value);
  if (
    !state.success ||
    Buffer.byteLength(JSON.stringify(state.data)) > agentContextBytes
  ) {
    throw new AgentProtocolError("MODEL_INVALID_OUTPUT");
  }
  return state.data;
}

export function advanceAgent(
  state: AgentState,
  stepId: string,
  action: StepAction,
  result: StepResult,
) {
  if (!("kind" in result) || result.kind !== action)
    throw new AgentProtocolError("MODEL_INVALID_OUTPUT");
  if (result.kind === "external_effect")
    throw new AgentProtocolError("MODEL_INVALID_OUTPUT");

  let next: AgentState;
  let nextAction: StepAction | undefined;
  if (result.kind === "model") {
    if (state.pending.length)
      throw new AgentProtocolError("MODEL_INVALID_OUTPUT");
    const turn = modelTurnSchema.safeParse(result);
    if (!turn.success) throw new AgentProtocolError("MODEL_INVALID_OUTPUT");
    const used = new Set(
      state.messages.flatMap((message) =>
        message.role === "assistant"
          ? message.turn.calls.map((call) => call.providerCallId)
          : [],
      ),
    );
    const pending = turn.data.calls.map((call, index) => {
      if (
        used.has(call.providerCallId) ||
        (call.action.kind === "finish" &&
          (!state.testsPassed || turn.data.calls.length > 1))
      ) {
        throw new AgentProtocolError("MODEL_INVALID_OUTPUT");
      }
      used.add(call.providerCallId);
      return { ...call, id: `${stepId}:${index}` };
    });
    nextAction = pending[0]?.action.kind;
    next = {
      ...state,
      pending,
      messages: [...state.messages, { role: "assistant", turn: turn.data }],
    };
  } else {
    const [call, ...pending] = state.pending;
    if (!call || call.action.kind !== action)
      throw new AgentProtocolError("MODEL_INVALID_OUTPUT");
    if (result.kind === "finish") {
      if (
        call.action.kind !== "finish" ||
        call.action.summary !== result.summary ||
        !state.testsPassed
      ) {
        throw new AgentProtocolError("MODEL_INVALID_OUTPUT");
      }
      next = {
        ...state,
        pending,
        messages: [
          ...state.messages,
          { role: "tool", providerCallId: call.providerCallId, result },
        ],
      };
    } else {
      let observation = result;
      let testsPassed = state.testsPassed;
      if (result.kind === "apply_patch") testsPassed = false;
      if (result.kind === "run_tests") {
        testsPassed = result.exitCode === 0 && !result.timedOut;
        const preview = (value: string) =>
          Buffer.from(value).subarray(0, 4096).toString("utf8");
        observation = {
          ...result,
          stdout: preview(result.stdout),
          stderr: preview(result.stderr),
          stdoutTruncated:
            result.stdoutTruncated || Buffer.byteLength(result.stdout) > 4096,
          stderrTruncated:
            result.stderrTruncated || Buffer.byteLength(result.stderr) > 4096,
        };
      }
      next = {
        ...state,
        pending,
        testsPassed,
        messages: [
          ...state.messages,
          {
            role: "tool",
            providerCallId: call.providerCallId,
            result: observation,
          },
        ],
      };
      nextAction = pending[0]?.action.kind ?? "model";
    }
  }

  if (
    Buffer.byteLength(JSON.stringify(next)) > agentContextBytes ||
    next.messages.length > 30
  ) {
    throw new AgentProtocolError("BUDGET_EXHAUSTED");
  }
  return { state: next, nextAction };
}
