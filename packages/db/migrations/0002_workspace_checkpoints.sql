ALTER TYPE "continuum"."attempt_status" ADD VALUE 'FAILED';--> statement-breakpoint
ALTER TYPE "continuum"."event_type" ADD VALUE 'attempt.failed';--> statement-breakpoint
ALTER TYPE "continuum"."event_type" ADD VALUE 'checkpoint.committed';--> statement-breakpoint
ALTER TYPE "continuum"."scripted_action" ADD VALUE 'apply_patch';--> statement-breakpoint
ALTER TYPE "continuum"."scripted_action" ADD VALUE 'run_tests';--> statement-breakpoint
CREATE TABLE "continuum"."artifacts" (
	"digest" text PRIMARY KEY NOT NULL,
	"size_bytes" integer NOT NULL,
	"verified_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "artifacts_digest" CHECK ("continuum"."artifacts"."digest" ~ '^[a-f0-9]{64}$' AND "continuum"."artifacts"."size_bytes" > 0)
);
--> statement-breakpoint
CREATE TABLE "continuum"."checkpoints" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"run_id" uuid NOT NULL,
	"step_index" integer NOT NULL,
	"event_seq" integer NOT NULL,
	"parent_checkpoint_id" uuid,
	"artifact_digest" text NOT NULL,
	"state_json" jsonb NOT NULL,
	"image_digest" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "checkpoints_run_id_step_index_unique" UNIQUE("run_id","step_index"),
	CONSTRAINT "checkpoints_run_id_id_unique" UNIQUE("run_id","id"),
	CONSTRAINT "checkpoints_boundary" CHECK ("continuum"."checkpoints"."step_index" >= -1 AND ("continuum"."checkpoints"."step_index" = -1) = ("continuum"."checkpoints"."parent_checkpoint_id" IS NULL)),
	CONSTRAINT "checkpoints_image_digest" CHECK ("continuum"."checkpoints"."image_digest" ~ '^sha256:[a-f0-9]{64}$')
);
--> statement-breakpoint
ALTER TABLE "continuum"."runs" ADD COLUMN "current_checkpoint_id" uuid;--> statement-breakpoint
ALTER TABLE "continuum"."checkpoints" ADD CONSTRAINT "checkpoints_run_id_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "continuum"."runs"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "continuum"."checkpoints" ADD CONSTRAINT "checkpoints_artifact_digest_artifacts_digest_fk" FOREIGN KEY ("artifact_digest") REFERENCES "continuum"."artifacts"("digest") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "continuum"."checkpoints" ADD CONSTRAINT "checkpoints_run_id_event_seq_events_run_id_seq_fk" FOREIGN KEY ("run_id","event_seq") REFERENCES "continuum"."events"("run_id","seq") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "continuum"."checkpoints" ADD CONSTRAINT "checkpoints_run_id_parent_checkpoint_id_checkpoints_run_id_id_fk" FOREIGN KEY ("run_id","parent_checkpoint_id") REFERENCES "continuum"."checkpoints"("run_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "checkpoints_artifact_digest" ON "continuum"."checkpoints" USING btree ("artifact_digest");--> statement-breakpoint
ALTER TABLE "continuum"."runs" ADD CONSTRAINT "runs_current_checkpoint_id_checkpoints_id_fk" FOREIGN KEY ("current_checkpoint_id") REFERENCES "continuum"."checkpoints"("id") ON DELETE no action ON UPDATE no action;