import { z } from "zod";
import type { FinishResult, ModelTurn } from "./agent.ts";
import { effectFaultSchema, effectFixtures } from "./effects.ts";
import type { EffectResult } from "./effects.ts";

export const localOwnerId = "d241b20b-e97c-4e69-8292-7003178b5306";
export const localProjectId = "855513ba-7d7d-4255-a766-e65112d3e59c";
export const scriptedFixtureId = "text-analysis";
export const workspaceFixtureId = "broken-calculator";
export const fixtureIds = [
  scriptedFixtureId,
  workspaceFixtureId,
  ...effectFixtures,
] as const;
export function isEffectFixture(fixture: FixtureId) {
  return effectFixtures.some((candidate) => candidate === fixture);
}

export function getSandboxImage(value?: string) {
  if (!value) return undefined;
  if (!/^sha256:[a-f0-9]{64}$/.test(value))
    throw new Error("SANDBOX_IMAGE must be a pinned Docker image ID.");
  return value;
}

export const runStatuses = [
  "QUEUED",
  "RUNNING",
  "RECOVERING",
  "PAUSED",
  "BLOCKED",
  "SUCCEEDED",
  "FAILED",
  "CANCELED",
] as const;
export const terminalStatuses = ["SUCCEEDED", "FAILED", "CANCELED"] as const;
export const scriptedActions = [
  "word_count",
  "character_count",
  "line_count",
] as const;
export const workspaceActions = ["apply_patch", "run_tests"] as const;
export const stepActions = [
  ...scriptedActions,
  ...workspaceActions,
  "model",
  "list_files",
  "read_file",
  "finish",
  "external_effect",
] as const;
export type FixtureId = (typeof fixtureIds)[number];
export type WorkspaceAction = (typeof workspaceActions)[number];
export const jobStatuses = [
  "PENDING",
  "LEASED",
  "COMPLETED",
  "FAILED",
  "CANCELED",
] as const;
export const attemptStatuses = [
  "RUNNING",
  "COMMITTED",
  "EXPIRED",
  "CANCELED",
  "FAILED",
] as const;
export const eventTypes = [
  "run.created",
  "run.started",
  "attempt.claimed",
  "step.committed",
  "attempt.expired",
  "recovery.scheduled",
  "run.pause_requested",
  "run.paused",
  "run.resumed",
  "run.canceled",
  "run.succeeded",
  "run.failed",
  "attempt.failed",
  "checkpoint.committed",
  "model.requested",
  "model.completed",
  "tool.intent_recorded",
  "tool.completed",
  "effect.intent_recorded",
  "effect.unknown",
  "effect.resolved",
  "run.forked",
] as const;

export type RunStatus = (typeof runStatuses)[number];
export type AttemptStatus = (typeof attemptStatuses)[number];
export type ScriptedAction = (typeof scriptedActions)[number];
export type StepAction = (typeof stepActions)[number];
export function isPureAction(action: StepAction): action is ScriptedAction {
  return scriptedActions.some((candidate) => candidate === action);
}
export type EventType = (typeof eventTypes)[number];
export type StepResult =
  { count: number } | SandboxResult | ModelTurn | FinishResult | EffectResult;
export type SandboxAction =
  | { kind: "list_files"; path?: string }
  | { kind: "read_file"; path: string; offset: number; limit: number }
  | { kind: "apply_patch"; path: string; before: string; after: string }
  | { kind: "run_tests"; profile: "calculator" };

export const sandboxResultSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("list_files"),
    paths: z.array(z.string().max(256)).max(1024),
  }),
  z.strictObject({
    kind: z.literal("read_file"),
    data: z.string().max(87384),
    truncated: z.boolean(),
  }),
  z.strictObject({ kind: z.literal("apply_patch"), path: z.string().max(256) }),
  z.strictObject({
    kind: z.literal("run_tests"),
    exitCode: z.number().int().min(0).max(255).nullable(),
    timedOut: z.boolean(),
    stdout: z.string().max(1048576),
    stderr: z.string().max(1048576),
    stdoutTruncated: z.boolean(),
    stderrTruncated: z.boolean(),
  }),
]);
export type SandboxResult = z.infer<typeof sandboxResultSchema>;
export type RunEvent = {
  runId: string;
  seq: number;
  type: EventType;
  schemaVersion: number;
  stepId: string | null;
  attemptId: string | null;
  payload: Record<string, unknown>;
  timestamp: string;
};

export const runBudgetSchema = z
  .strictObject({
    maxSteps: z.number().int().min(1).max(30).default(30),
    maxModelAttempts: z.number().int().min(1).max(12).default(12),
    deadlineMs: z.number().int().min(1).max(600000).default(600000),
  })
  .default({ maxSteps: 30, maxModelAttempts: 12, deadlineMs: 600000 });

export const createRunSchema = z
  .strictObject({
    projectId: z.uuid().transform((value) => value.toLowerCase()),
    fixtureId: z.enum(fixtureIds),
    task: z
      .string()
      .trim()
      .min(1)
      .max(4096)
      .refine((value) => !value.includes("\u0000")),
    provider: z.enum(["scripted", "openai-compatible"]),
    model: z
      .string()
      .regex(/^[A-Za-z0-9_./:-]{1,128}$/)
      .optional(),
    effectFault: effectFaultSchema.optional(),
    budget: runBudgetSchema,
  })
  .refine((input) =>
    input.provider === "openai-compatible"
      ? input.fixtureId === workspaceFixtureId
      : input.model === undefined,
  )
  .refine(
    (input) =>
      input.effectFault === undefined || isEffectFixture(input.fixtureId),
  );

export type CreateRun = z.infer<typeof createRunSchema>;

export const runIdSchema = z.strictObject({ id: z.uuid() });
export const idempotencyKeySchema = z
  .string()
  .regex(/^[A-Za-z0-9._:-]{1,128}$/);
export const listRunsSchema = z.strictObject({
  status: z.enum(runStatuses).optional(),
  cursor: z.uuid().optional(),
  limit: z.coerce.number().int().min(1).max(100).default(25),
});
export const listEventsSchema = z.strictObject({
  after: z.coerce.number().int().min(0).max(2147483647).default(0),
  limit: z.coerce.number().int().min(1).max(100).default(100),
});
