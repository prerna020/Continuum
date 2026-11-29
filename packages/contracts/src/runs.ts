import { z } from "zod";

export const localOwnerId = "d241b20b-e97c-4e69-8292-7003178b5306";
export const localProjectId = "855513ba-7d7d-4255-a766-e65112d3e59c";
export const scriptedFixtureId = "text-analysis";

export const runStatuses = [
  "QUEUED",
  "RUNNING",
  "RECOVERING",
  "PAUSED",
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
] as const;

export type RunStatus = (typeof runStatuses)[number];
export type AttemptStatus = (typeof attemptStatuses)[number];
export type ScriptedAction = (typeof scriptedActions)[number];
export type EventType = (typeof eventTypes)[number];
export type StepResult = { count: number };
export type RunEvent = {
  runId: string;
  seq: number;
  type: EventType;
  schemaVersion: number;
  stepId: string | null;
  attemptId: string | null;
  payload: Record<string, unknown>;
  timestamp: Date;
};

export const createRunSchema = z.strictObject({
  projectId: z.uuid().transform((value) => value.toLowerCase()),
  fixtureId: z.literal(scriptedFixtureId),
  task: z
    .string()
    .trim()
    .min(1)
    .max(4096)
    .refine((value) => !value.includes("\u0000")),
  provider: z.literal("scripted"),
  budget: z
    .strictObject({
      maxSteps: z.number().int().min(1).max(30),
    })
    .default({ maxSteps: 30 }),
});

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
