import {
  scriptedActions,
  isEffectFixture,
  terminalStatuses,
  workspaceActions,
  workspaceFixtureId,
} from "@continuum/contracts";
import type {
  RunStatus,
  ScriptedAction,
  FixtureId,
  SandboxAction,
  WorkspaceAction,
} from "@continuum/contracts";
export * from "./agent.ts";

type RunState = { status: RunStatus; pauseRequested: boolean };
type Action =
  | {
      type:
        | "claim"
        | "pause"
        | "resume"
        | "cancel"
        | "fail"
        | "deadline"
        | "block"
        | "resolve";
    }
  | {
      type: "commit";
      final: boolean;
      budgetExhausted: boolean;
      failed?: boolean;
    }
  | { type: "expire"; exhausted: boolean };

export function isTerminal(status: RunStatus) {
  return terminalStatuses.some((terminal) => terminal === status);
}

export function reduceRun(
  state: RunState,
  action: Action,
): RunState | undefined {
  const { status, pauseRequested } = state;
  if (isTerminal(status)) {
    return action.type === "cancel" && status === "CANCELED"
      ? state
      : undefined;
  }

  switch (action.type) {
    case "deadline":
      return { status: "FAILED", pauseRequested: false };
    case "block":
      if (status === "RUNNING")
        return { status: "BLOCKED", pauseRequested: false };
      break;
    case "resolve":
      if (status === "BLOCKED")
        return { status: "QUEUED", pauseRequested: false };
      break;
    case "claim":
      if (status === "QUEUED" || status === "RECOVERING") {
        return { status: "RUNNING", pauseRequested: false };
      }
      break;
    case "commit":
      if (status === "RUNNING") {
        if (action.failed) return { status: "FAILED", pauseRequested: false };
        if (action.final) return { status: "SUCCEEDED", pauseRequested: false };
        if (action.budgetExhausted)
          return { status: "FAILED", pauseRequested: false };
        return {
          status: pauseRequested ? "PAUSED" : "QUEUED",
          pauseRequested: false,
        };
      }
      break;
    case "fail":
      if (status === "RUNNING")
        return { status: "FAILED", pauseRequested: false };
      break;
    case "expire":
      if (status === "RUNNING") {
        if (action.exhausted)
          return { status: "FAILED", pauseRequested: false };
        return {
          status: pauseRequested ? "PAUSED" : "RECOVERING",
          pauseRequested: false,
        };
      }
      break;
    case "pause":
      if (status === "BLOCKED") return undefined;
      if (status === "PAUSED" || pauseRequested) return state;
      return status === "RUNNING"
        ? { status, pauseRequested: true }
        : { status: "PAUSED", pauseRequested: false };
    case "resume":
      if (status === "PAUSED")
        return { status: "QUEUED", pauseRequested: false };
      break;
    case "cancel":
      return { status: "CANCELED", pauseRequested: false };
  }
}

export function executePureStep(
  action: ScriptedAction,
  task: string,
): { count: number } {
  switch (action) {
    case "word_count":
      return { count: task.split(/\s+/u).length };
    case "character_count":
      return { count: Array.from(task).length };
    case "line_count":
      return { count: task.split(/\r\n|\n|\r/u).length };
  }
}

export function fixturePlan(fixtureId: FixtureId) {
  if (isEffectFixture(fixtureId)) return ["external_effect"] as const;
  return fixtureId === workspaceFixtureId ? workspaceActions : scriptedActions;
}

export function fixtureAction(action: WorkspaceAction): SandboxAction {
  switch (action) {
    case "apply_patch":
      return {
        kind: "apply_patch",
        path: "calculator.mjs",
        before: "left - right",
        after: "left + right",
      };
    case "run_tests":
      return { kind: "run_tests", profile: "calculator" };
  }
}
