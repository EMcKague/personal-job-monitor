ALTER TABLE "job_versions" ADD COLUMN "source_valid_through" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "jobs" ADD COLUMN "source_valid_through" timestamp with time zone;