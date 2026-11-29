import {
  attemptStatuses,
  eventTypes,
  jobStatuses,
  runStatuses,
  stepActions,
} from "@continuum/contracts";
import type {
  AgentConfig,
  EffectFault,
  EffectReceipt,
  FixtureId,
  ModelTurn,
  StepResult,
} from "@continuum/contracts";
import type { AnyPgColumn, PgTableExtraConfigValue } from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import {
  check,
  foreignKey,
  index,
  integer,
  jsonb,
  primaryKey,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
  boolean,
} from "drizzle-orm/pg-core";
import { continuum, mock } from "./schema.ts";

const runStatus = continuum.enum("run_status", runStatuses);
const stepAction = continuum.enum("scripted_action", stepActions);
const jobStatus = continuum.enum("job_status", jobStatuses);
const attemptStatus = continuum.enum("attempt_status", attemptStatuses);
const eventType = continuum.enum("event_type", eventTypes);
const time = (name: string) => timestamp(name, { withTimezone: true });

export { runStatus, stepAction, jobStatus, attemptStatus, eventType };

export const projects = continuum.table(
  "projects",
  {
    id: uuid().primaryKey(),
    ownerId: uuid("owner_id").notNull(),
    name: text().notNull(),
    createdAt: time("created_at").notNull().defaultNow(),
  },
  (table) => [unique().on(table.ownerId, table.id)],
);

export const runs = continuum.table(
  "runs",
  {
    id: uuid().primaryKey().defaultRandom(),
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id),
    task: text().notNull(),
    status: runStatus().notNull().default("QUEUED"),
    pauseRequested: boolean("pause_requested").notNull().default(false),
    nextStepIndex: integer("next_step_index").notNull().default(0),
    currentFence: integer("current_fence").notNull().default(0),
    nextEventSeq: integer("next_event_seq").notNull().default(1),
    currentCheckpointId: uuid("current_checkpoint_id").references(
      (): AnyPgColumn => checkpoints.id,
    ),
    parentRunId: uuid("parent_run_id"),
    forkCheckpointId: uuid("fork_checkpoint_id"),
    configJson: jsonb("config_json")
      .$type<{
        provider: AgentConfig["provider"];
        fixtureId: FixtureId;
        scriptVersion: 1;
        agent?: AgentConfig;
        effectFault?: EffectFault;
      }>()
      .notNull(),
    budgetJson: jsonb("budget_json")
      .$type<{
        maxSteps: number;
        maxModelAttempts?: number;
        deadlineMs?: number;
      }>()
      .notNull(),
    createdAt: time("created_at").notNull().defaultNow(),
    updatedAt: time("updated_at").notNull().defaultNow(),
    finishedAt: time("finished_at"),
    deadlineAt: time("deadline_at"),
  },
  (table): PgTableExtraConfigValue[] => [
    unique().on(table.projectId, table.id),
    foreignKey({
      columns: [table.projectId, table.parentRunId],
      foreignColumns: [table.projectId, table.id],
    }),
    foreignKey({
      name: "runs_fork_checkpoint_owner_fk",
      columns: [table.parentRunId, table.forkCheckpointId],
      foreignColumns: [
        checkpoints.runId as AnyPgColumn,
        checkpoints.id as AnyPgColumn,
      ],
    }),
    index("runs_parent").on(table.parentRunId),
    check(
      "runs_fork_pair",
      sql`(${table.parentRunId} IS NULL) = (${table.forkCheckpointId} IS NULL)
      AND ${table.parentRunId} IS DISTINCT FROM ${table.id}`,
    ),
    index("runs_active_deadline")
      .on(table.deadlineAt)
      .where(
        sql`${table.finishedAt} IS NULL AND ${table.deadlineAt} IS NOT NULL`,
      ),
    index("runs_project_created").on(
      table.projectId,
      table.createdAt.desc(),
      table.id.desc(),
    ),
    check(
      "runs_cursor_nonnegative",
      sql`${table.nextStepIndex} >= 0 AND ${table.currentFence} >= 0 AND ${table.nextEventSeq} > 0`,
    ),
    check(
      "runs_pause_running",
      sql`NOT ${table.pauseRequested} OR ${table.status} = 'RUNNING'`,
    ),
    check(
      "runs_finished_terminal",
      sql`(${table.finishedAt} IS NOT NULL) = (${table.status} IN ('SUCCEEDED', 'FAILED', 'CANCELED'))`,
    ),
  ],
);

export const steps = continuum.table(
  "steps",
  {
    id: uuid().primaryKey().defaultRandom(),
    runId: uuid("run_id")
      .notNull()
      .references(() => runs.id),
    logicalIndex: integer("logical_index").notNull(),
    action: stepAction().notNull(),
    resultJson: jsonb("result_json").$type<StepResult>(),
    committedAt: time("committed_at"),
  },
  (table) => [
    unique().on(table.runId, table.logicalIndex),
    unique().on(table.runId, table.id),
    check("steps_index_nonnegative", sql`${table.logicalIndex} >= 0`),
    check(
      "steps_result_atomic",
      sql`(${table.resultJson} IS NOT NULL) = (${table.committedAt} IS NOT NULL)`,
    ),
  ],
);

export const jobs = continuum.table(
  "jobs",
  {
    id: uuid().primaryKey().defaultRandom(),
    runId: uuid("run_id").notNull(),
    stepId: uuid("step_id").notNull().unique(),
    status: jobStatus().notNull().default("PENDING"),
    availableAt: time("available_at").notNull().defaultNow(),
    attemptCount: integer("attempt_count").notNull().default(0),
    leaseOwner: uuid("lease_owner"),
    leaseExpiresAt: time("lease_expires_at"),
    fence: integer().notNull().default(0),
    updatedAt: time("updated_at").notNull().defaultNow(),
  },
  (table) => [
    foreignKey({
      columns: [table.runId, table.stepId],
      foreignColumns: [steps.runId, steps.id],
    }),
    unique().on(table.runId, table.id),
    uniqueIndex("jobs_one_active_per_run")
      .on(table.runId)
      .where(sql`${table.status} IN ('PENDING', 'LEASED')`),
    index("jobs_pending_available")
      .on(table.availableAt, table.id)
      .where(sql`${table.status} = 'PENDING'`),
    index("jobs_leased_expiry")
      .on(table.leaseExpiresAt)
      .where(sql`${table.status} = 'LEASED'`),
    check(
      "jobs_lease_shape",
      sql`(${table.status} = 'LEASED') = (${table.leaseOwner} IS NOT NULL) AND (${table.leaseOwner} IS NULL) = (${table.leaseExpiresAt} IS NULL)`,
    ),
  ],
);

export const attempts = continuum.table(
  "attempts",
  {
    id: uuid().primaryKey().defaultRandom(),
    jobId: uuid("job_id").notNull(),
    runId: uuid("run_id").notNull(),
    fence: integer().notNull(),
    workerId: uuid("worker_id").notNull(),
    status: attemptStatus().notNull().default("RUNNING"),
    startedAt: time("started_at").notNull().defaultNow(),
    endedAt: time("ended_at"),
    errorClass: text("error_class"),
    modelOutputLimit: integer("model_output_limit"),
    observedUsage:
      jsonb("observed_usage").$type<NonNullable<ModelTurn["usage"]>>(),
  },
  (table) => [
    unique().on(table.jobId, table.fence),
    unique().on(table.runId, table.id),
    foreignKey({
      columns: [table.runId, table.jobId],
      foreignColumns: [jobs.runId, jobs.id],
    }),
    index("attempts_run_started").on(table.runId, table.startedAt, table.id),
    check(
      "attempts_ended",
      sql`(${table.status} = 'RUNNING') = (${table.endedAt} IS NULL)`,
    ),
    check("attempts_model_output_limit", sql`${table.modelOutputLimit} > 0`),
  ],
);

export const events = continuum.table(
  "events",
  {
    runId: uuid("run_id")
      .notNull()
      .references(() => runs.id),
    seq: integer().notNull(),
    kind: eventType().notNull(),
    schemaVersion: integer("schema_version").notNull().default(1),
    stepId: uuid("step_id"),
    attemptId: uuid("attempt_id"),
    payloadJson: jsonb("payload_json").notNull(),
    createdAt: time("created_at").notNull().defaultNow(),
  },
  (table) => [
    primaryKey({ columns: [table.runId, table.seq] }),
    foreignKey({
      columns: [table.runId, table.stepId],
      foreignColumns: [steps.runId, steps.id],
    }),
    foreignKey({
      columns: [table.runId, table.attemptId],
      foreignColumns: [attempts.runId, attempts.id],
    }),
    check("events_positive_sequence", sql`${table.seq} > 0`),
  ],
);

export const idempotencyRequests = continuum.table(
  "idempotency_requests",
  {
    ownerId: uuid("owner_id").notNull(),
    routeScope: text("route_scope").notNull(),
    key: text().notNull(),
    requestHash: text("request_hash").notNull(),
    resourceId: uuid("resource_id")
      .notNull()
      .references(() => runs.id),
    createdAt: time("created_at").notNull().defaultNow(),
  },
  (table) => [
    primaryKey({ columns: [table.ownerId, table.routeScope, table.key] }),
  ],
);

export const artifacts = continuum.table(
  "artifacts",
  {
    digest: text().primaryKey(),
    sizeBytes: integer("size_bytes").notNull(),
    verifiedAt: time("verified_at").notNull().defaultNow(),
  },
  (table) => [
    check(
      "artifacts_digest",
      sql`${table.digest} ~ '^[a-f0-9]{64}$' AND ${table.sizeBytes} > 0`,
    ),
  ],
);

export const checkpoints = continuum.table(
  "checkpoints",
  {
    id: uuid().primaryKey().defaultRandom(),
    runId: uuid("run_id")
      .notNull()
      .references((): AnyPgColumn => runs.id),
    stepIndex: integer("step_index").notNull(),
    eventSeq: integer("event_seq").notNull(),
    parentCheckpointId: uuid("parent_checkpoint_id"),
    artifactDigest: text("artifact_digest")
      .notNull()
      .references(() => artifacts.digest),
    stateJson: jsonb("state_json").notNull(),
    imageDigest: text("image_digest").notNull(),
    createdAt: time("created_at").notNull().defaultNow(),
  },
  (table) => [
    unique().on(table.runId, table.stepIndex),
    unique().on(table.runId, table.id),
    foreignKey({
      columns: [table.runId, table.eventSeq],
      foreignColumns: [events.runId, events.seq],
    }),
    foreignKey({
      columns: [table.runId, table.parentCheckpointId],
      foreignColumns: [table.runId, table.id],
    }),
    index("checkpoints_artifact_digest").on(table.artifactDigest),
    check(
      "checkpoints_boundary",
      sql`${table.stepIndex} >= -1 AND (${table.stepIndex} = -1) = (${table.parentCheckpointId} IS NULL)`,
    ),
    check(
      "checkpoints_image_digest",
      sql`${table.imageDigest} ~ '^sha256:[a-f0-9]{64}$'`,
    ),
  ],
);

export const effects = continuum.table(
  "effects",
  {
    id: uuid().primaryKey().defaultRandom(),
    runId: uuid("run_id").notNull(),
    stepId: uuid("step_id").notNull().unique(),
    key: text("effect_key").notNull().unique(),
    requestHash: text("request_hash").notNull(),
    generation: integer().notNull().default(1),
    policy: text().notNull(),
    fault: text().notNull(),
    status: text().notNull(),
    receipt: jsonb().$type<EffectReceipt>(),
  },
  (table) => [
    foreignKey({
      columns: [table.runId, table.stepId],
      foreignColumns: [steps.runId, steps.id],
    }),
    index("effects_run").on(table.runId),
    check(
      "effects_status",
      sql`${table.status} IN ('READY', 'INTENT', 'UNKNOWN', 'APPLIED')
    AND (${table.status} = 'APPLIED') = (${table.receipt} IS NOT NULL)
    AND ${table.policy} IN ('idempotent', 'unsafe') AND ${table.generation} BETWEEN 1 AND 3`,
    ),
  ],
);

export const mockEffects = mock.table(
  "effects",
  {
    key: text().primaryKey(),
    requestHash: text("request_hash").notNull(),
    generation: integer().notNull(),
    policy: text().notNull(),
    sealed: boolean().notNull().default(false),
    dispatchCount: integer("dispatch_count").notNull().default(0),
    applicationCount: integer("application_count").notNull().default(0),
    receipt: jsonb().$type<EffectReceipt>(),
  },
  (table) => [
    check(
      "mock_effect_counts",
      sql`${table.generation} BETWEEN 1 AND 3
    AND ${table.dispatchCount} >= ${table.applicationCount} AND ${table.applicationCount} >= 0
    AND (${table.receipt} IS NOT NULL) = (${table.applicationCount} > 0)`,
    ),
  ],
);
