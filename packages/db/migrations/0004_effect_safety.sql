CREATE SCHEMA "continuum_mock";
--> statement-breakpoint
ALTER TYPE "continuum"."event_type" ADD VALUE 'effect.intent_recorded';--> statement-breakpoint
ALTER TYPE "continuum"."event_type" ADD VALUE 'effect.unknown';--> statement-breakpoint
ALTER TYPE "continuum"."event_type" ADD VALUE 'effect.resolved';--> statement-breakpoint
ALTER TYPE "continuum"."run_status" ADD VALUE 'BLOCKED' BEFORE 'SUCCEEDED';--> statement-breakpoint
ALTER TYPE "continuum"."scripted_action" ADD VALUE 'external_effect';--> statement-breakpoint
CREATE TABLE "continuum"."effects" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"run_id" uuid NOT NULL,
	"step_id" uuid NOT NULL,
	"effect_key" text NOT NULL,
	"request_hash" text NOT NULL,
	"generation" integer DEFAULT 1 NOT NULL,
	"policy" text NOT NULL,
	"fault" text NOT NULL,
	"status" text NOT NULL,
	"receipt" jsonb,
	CONSTRAINT "effects_step_id_unique" UNIQUE("step_id"),
	CONSTRAINT "effects_effect_key_unique" UNIQUE("effect_key"),
	CONSTRAINT "effects_status" CHECK ("continuum"."effects"."status" IN ('READY', 'INTENT', 'UNKNOWN', 'APPLIED')
    AND ("continuum"."effects"."status" = 'APPLIED') = ("continuum"."effects"."receipt" IS NOT NULL)
    AND "continuum"."effects"."policy" IN ('idempotent', 'unsafe') AND "continuum"."effects"."generation" BETWEEN 1 AND 3)
);
--> statement-breakpoint
CREATE TABLE "continuum_mock"."effects" (
	"key" text PRIMARY KEY NOT NULL,
	"request_hash" text NOT NULL,
	"generation" integer NOT NULL,
	"policy" text NOT NULL,
	"sealed" boolean DEFAULT false NOT NULL,
	"dispatch_count" integer DEFAULT 0 NOT NULL,
	"application_count" integer DEFAULT 0 NOT NULL,
	"receipt" jsonb,
	CONSTRAINT "mock_effect_counts" CHECK ("continuum_mock"."effects"."generation" BETWEEN 1 AND 3
    AND "continuum_mock"."effects"."dispatch_count" >= "continuum_mock"."effects"."application_count" AND "continuum_mock"."effects"."application_count" >= 0
    AND ("continuum_mock"."effects"."receipt" IS NOT NULL) = ("continuum_mock"."effects"."application_count" > 0))
);
--> statement-breakpoint
ALTER TABLE "continuum"."attempts" ADD COLUMN "observed_usage" jsonb;--> statement-breakpoint
ALTER TABLE "continuum"."runs" ADD COLUMN "deadline_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "continuum"."effects" ADD CONSTRAINT "effects_run_id_step_id_steps_run_id_id_fk" FOREIGN KEY ("run_id","step_id") REFERENCES "continuum"."steps"("run_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "effects_run" ON "continuum"."effects" USING btree ("run_id");--> statement-breakpoint
CREATE INDEX "runs_active_deadline" ON "continuum"."runs" USING btree ("deadline_at") WHERE "continuum"."runs"."finished_at" IS NULL AND "continuum"."runs"."deadline_at" IS NOT NULL;
--> statement-breakpoint
UPDATE continuum.attempts AS a SET observed_usage = s.result_json->'usage'
FROM continuum.jobs AS j JOIN continuum.steps AS s ON s.id = j.step_id
WHERE a.job_id = j.id AND a.status = 'COMMITTED' AND a.model_output_limit IS NOT NULL
  AND s.action = 'model' AND jsonb_typeof(s.result_json->'usage') = 'object';
