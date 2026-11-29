CREATE TYPE "continuum"."attempt_status" AS ENUM('RUNNING', 'COMMITTED', 'EXPIRED', 'CANCELED');--> statement-breakpoint
CREATE TYPE "continuum"."event_type" AS ENUM('run.created', 'run.started', 'attempt.claimed', 'step.committed', 'attempt.expired', 'recovery.scheduled', 'run.pause_requested', 'run.paused', 'run.resumed', 'run.canceled', 'run.succeeded', 'run.failed');--> statement-breakpoint
CREATE TYPE "continuum"."job_status" AS ENUM('PENDING', 'LEASED', 'COMPLETED', 'FAILED', 'CANCELED');--> statement-breakpoint
CREATE TYPE "continuum"."run_status" AS ENUM('QUEUED', 'RUNNING', 'RECOVERING', 'PAUSED', 'SUCCEEDED', 'FAILED', 'CANCELED');--> statement-breakpoint
CREATE TYPE "continuum"."scripted_action" AS ENUM('word_count', 'character_count', 'line_count');--> statement-breakpoint
CREATE TABLE "continuum"."attempts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"job_id" uuid NOT NULL,
	"run_id" uuid NOT NULL,
	"fence" integer NOT NULL,
	"worker_id" uuid NOT NULL,
	"status" "continuum"."attempt_status" DEFAULT 'RUNNING' NOT NULL,
	"started_at" timestamp with time zone DEFAULT now() NOT NULL,
	"ended_at" timestamp with time zone,
	"error_class" text,
	CONSTRAINT "attempts_job_id_fence_unique" UNIQUE("job_id","fence"),
	CONSTRAINT "attempts_run_id_id_unique" UNIQUE("run_id","id"),
	CONSTRAINT "attempts_ended" CHECK (("continuum"."attempts"."status" = 'RUNNING') = ("continuum"."attempts"."ended_at" IS NULL))
);
--> statement-breakpoint
CREATE TABLE "continuum"."events" (
	"run_id" uuid NOT NULL,
	"seq" integer NOT NULL,
	"kind" "continuum"."event_type" NOT NULL,
	"schema_version" integer DEFAULT 1 NOT NULL,
	"step_id" uuid,
	"attempt_id" uuid,
	"payload_json" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "events_run_id_seq_pk" PRIMARY KEY("run_id","seq"),
	CONSTRAINT "events_positive_sequence" CHECK ("continuum"."events"."seq" > 0)
);
--> statement-breakpoint
CREATE TABLE "continuum"."idempotency_requests" (
	"owner_id" uuid NOT NULL,
	"route_scope" text NOT NULL,
	"key" text NOT NULL,
	"request_hash" text NOT NULL,
	"resource_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "idempotency_requests_owner_id_route_scope_key_pk" PRIMARY KEY("owner_id","route_scope","key")
);
--> statement-breakpoint
CREATE TABLE "continuum"."jobs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"run_id" uuid NOT NULL,
	"step_id" uuid NOT NULL,
	"status" "continuum"."job_status" DEFAULT 'PENDING' NOT NULL,
	"available_at" timestamp with time zone DEFAULT now() NOT NULL,
	"attempt_count" integer DEFAULT 0 NOT NULL,
	"lease_owner" uuid,
	"lease_expires_at" timestamp with time zone,
	"fence" integer DEFAULT 0 NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "jobs_step_id_unique" UNIQUE("step_id"),
	CONSTRAINT "jobs_run_id_id_unique" UNIQUE("run_id","id"),
	CONSTRAINT "jobs_lease_shape" CHECK (("continuum"."jobs"."status" = 'LEASED') = ("continuum"."jobs"."lease_owner" IS NOT NULL) AND ("continuum"."jobs"."lease_owner" IS NULL) = ("continuum"."jobs"."lease_expires_at" IS NULL))
);
--> statement-breakpoint
CREATE TABLE "continuum"."projects" (
	"id" uuid PRIMARY KEY NOT NULL,
	"owner_id" uuid NOT NULL,
	"name" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "projects_owner_id_id_unique" UNIQUE("owner_id","id")
);
--> statement-breakpoint
CREATE TABLE "continuum"."runs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"project_id" uuid NOT NULL,
	"task" text NOT NULL,
	"status" "continuum"."run_status" DEFAULT 'QUEUED' NOT NULL,
	"pause_requested" boolean DEFAULT false NOT NULL,
	"next_step_index" integer DEFAULT 0 NOT NULL,
	"current_fence" integer DEFAULT 0 NOT NULL,
	"next_event_seq" integer DEFAULT 1 NOT NULL,
	"config_json" jsonb NOT NULL,
	"budget_json" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"finished_at" timestamp with time zone,
	CONSTRAINT "runs_cursor_nonnegative" CHECK ("continuum"."runs"."next_step_index" >= 0 AND "continuum"."runs"."current_fence" >= 0 AND "continuum"."runs"."next_event_seq" > 0),
	CONSTRAINT "runs_pause_running" CHECK (NOT "continuum"."runs"."pause_requested" OR "continuum"."runs"."status" = 'RUNNING'),
	CONSTRAINT "runs_finished_terminal" CHECK (("continuum"."runs"."finished_at" IS NOT NULL) = ("continuum"."runs"."status" IN ('SUCCEEDED', 'FAILED', 'CANCELED')))
);
--> statement-breakpoint
CREATE TABLE "continuum"."steps" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"run_id" uuid NOT NULL,
	"logical_index" integer NOT NULL,
	"action" "continuum"."scripted_action" NOT NULL,
	"result_json" jsonb,
	"committed_at" timestamp with time zone,
	CONSTRAINT "steps_run_id_logical_index_unique" UNIQUE("run_id","logical_index"),
	CONSTRAINT "steps_run_id_id_unique" UNIQUE("run_id","id"),
	CONSTRAINT "steps_index_nonnegative" CHECK ("continuum"."steps"."logical_index" >= 0),
	CONSTRAINT "steps_result_atomic" CHECK (("continuum"."steps"."result_json" IS NOT NULL) = ("continuum"."steps"."committed_at" IS NOT NULL))
);
--> statement-breakpoint
ALTER TABLE "continuum"."attempts" ADD CONSTRAINT "attempts_run_id_job_id_jobs_run_id_id_fk" FOREIGN KEY ("run_id","job_id") REFERENCES "continuum"."jobs"("run_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "continuum"."events" ADD CONSTRAINT "events_run_id_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "continuum"."runs"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "continuum"."events" ADD CONSTRAINT "events_run_id_step_id_steps_run_id_id_fk" FOREIGN KEY ("run_id","step_id") REFERENCES "continuum"."steps"("run_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "continuum"."events" ADD CONSTRAINT "events_run_id_attempt_id_attempts_run_id_id_fk" FOREIGN KEY ("run_id","attempt_id") REFERENCES "continuum"."attempts"("run_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "continuum"."idempotency_requests" ADD CONSTRAINT "idempotency_requests_resource_id_runs_id_fk" FOREIGN KEY ("resource_id") REFERENCES "continuum"."runs"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "continuum"."jobs" ADD CONSTRAINT "jobs_run_id_step_id_steps_run_id_id_fk" FOREIGN KEY ("run_id","step_id") REFERENCES "continuum"."steps"("run_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "continuum"."runs" ADD CONSTRAINT "runs_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "continuum"."projects"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "continuum"."steps" ADD CONSTRAINT "steps_run_id_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "continuum"."runs"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "attempts_run_started" ON "continuum"."attempts" USING btree ("run_id","started_at","id");--> statement-breakpoint
CREATE UNIQUE INDEX "jobs_one_active_per_run" ON "continuum"."jobs" USING btree ("run_id") WHERE "continuum"."jobs"."status" IN ('PENDING', 'LEASED');--> statement-breakpoint
CREATE INDEX "jobs_pending_available" ON "continuum"."jobs" USING btree ("available_at","id") WHERE "continuum"."jobs"."status" = 'PENDING';--> statement-breakpoint
CREATE INDEX "jobs_leased_expiry" ON "continuum"."jobs" USING btree ("lease_expires_at") WHERE "continuum"."jobs"."status" = 'LEASED';--> statement-breakpoint
CREATE INDEX "runs_project_created" ON "continuum"."runs" USING btree ("project_id","created_at" DESC NULLS LAST,"id" DESC NULLS LAST);