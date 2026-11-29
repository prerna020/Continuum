ALTER TYPE "continuum"."event_type" ADD VALUE 'model.requested';--> statement-breakpoint
ALTER TYPE "continuum"."event_type" ADD VALUE 'model.completed';--> statement-breakpoint
ALTER TYPE "continuum"."event_type" ADD VALUE 'tool.intent_recorded';--> statement-breakpoint
ALTER TYPE "continuum"."event_type" ADD VALUE 'tool.completed';--> statement-breakpoint
ALTER TYPE "continuum"."scripted_action" ADD VALUE 'model';--> statement-breakpoint
ALTER TYPE "continuum"."scripted_action" ADD VALUE 'list_files';--> statement-breakpoint
ALTER TYPE "continuum"."scripted_action" ADD VALUE 'read_file';--> statement-breakpoint
ALTER TYPE "continuum"."scripted_action" ADD VALUE 'finish';--> statement-breakpoint
ALTER TABLE "continuum"."attempts" ADD COLUMN "model_output_limit" integer;--> statement-breakpoint
ALTER TABLE "continuum"."attempts" ADD CONSTRAINT "attempts_model_output_limit" CHECK ("continuum"."attempts"."model_output_limit" > 0);