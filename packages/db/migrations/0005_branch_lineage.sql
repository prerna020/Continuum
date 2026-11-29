ALTER TYPE "continuum"."event_type" ADD VALUE 'run.forked';--> statement-breakpoint
ALTER TABLE "continuum"."runs" ADD COLUMN "parent_run_id" uuid;--> statement-breakpoint
ALTER TABLE "continuum"."runs" ADD COLUMN "fork_checkpoint_id" uuid;--> statement-breakpoint
ALTER TABLE "continuum"."runs" ADD CONSTRAINT "runs_project_id_id_unique" UNIQUE("project_id","id");--> statement-breakpoint
ALTER TABLE "continuum"."runs" ADD CONSTRAINT "runs_project_id_parent_run_id_runs_project_id_id_fk" FOREIGN KEY ("project_id","parent_run_id") REFERENCES "continuum"."runs"("project_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "continuum"."runs" ADD CONSTRAINT "runs_fork_checkpoint_owner_fk" FOREIGN KEY ("parent_run_id","fork_checkpoint_id") REFERENCES "continuum"."checkpoints"("run_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "runs_parent" ON "continuum"."runs" USING btree ("parent_run_id");--> statement-breakpoint
ALTER TABLE "continuum"."runs" ADD CONSTRAINT "runs_fork_pair" CHECK (("continuum"."runs"."parent_run_id" IS NULL) = ("continuum"."runs"."fork_checkpoint_id" IS NULL)
      AND "continuum"."runs"."parent_run_id" IS DISTINCT FROM "continuum"."runs"."id");
