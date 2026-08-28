CREATE TYPE "public"."company_kind" AS ENUM('standard', 'goal');--> statement-breakpoint
CREATE TYPE "public"."delivery_status" AS ENUM('pending', 'sending', 'delivered', 'failed');--> statement-breakpoint
CREATE TYPE "public"."job_event_type" AS ENUM('discovered', 'updated', 'inactivated', 'reactivated');--> statement-breakpoint
CREATE TYPE "public"."match_category" AS ENUM('apply_now', 'goal', 'excluded');--> statement-breakpoint
CREATE TYPE "public"."notification_type" AS ENUM('immediate', 'digest');--> statement-breakpoint
CREATE TYPE "public"."qualification_conf" AS ENUM('high', 'medium', 'low');--> statement-breakpoint
CREATE TYPE "public"."remote_status" AS ENUM('remote', 'hybrid', 'onsite', 'unknown');--> statement-breakpoint
CREATE TYPE "public"."scan_status" AS ENUM('running', 'complete', 'partial', 'failed');--> statement-breakpoint
CREATE TYPE "public"."scan_trigger" AS ENUM('schedule', 'manual', 'stale_finalizer', 'live_smoke');--> statement-breakpoint
CREATE TYPE "public"."source_runtime" AS ENUM('vercel', 'github_actions');--> statement-breakpoint
CREATE TYPE "public"."source_status" AS ENUM('healthy', 'warning', 'failing', 'unsupported', 'policy_blocked', 'cost_blocked', 'paused');--> statement-breakpoint
CREATE TABLE "companies" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"kind" "company_kind" NOT NULL,
	"notes" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"archived_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "job_events" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"scan_run_id" uuid NOT NULL,
	"source_scan_id" uuid NOT NULL,
	"job_id" uuid NOT NULL,
	"event_type" "job_event_type" NOT NULL,
	"match_category" "match_category" NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "job_versions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"job_id" uuid NOT NULL,
	"source_scan_id" uuid NOT NULL,
	"content_hash" text NOT NULL,
	"locations" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"compensation_min" numeric(14, 2),
	"compensation_max" numeric(14, 2),
	"compensation_currency" text,
	"compensation_interval" text,
	"compensation_text" text,
	"description_html" text DEFAULT '' NOT NULL,
	"description_text" text DEFAULT '' NOT NULL,
	"minimum_requirements" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"preferred_qualifications" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"qualification_confidence" "qualification_conf",
	"source_posted_at" timestamp with time zone,
	"source_updated_at" timestamp with time zone,
	"observed_at" timestamp with time zone NOT NULL,
	CONSTRAINT "job_versions_compensation_min_nonnegative" CHECK ("job_versions"."compensation_min" is null or "job_versions"."compensation_min" >= 0),
	CONSTRAINT "job_versions_compensation_max_nonnegative" CHECK ("job_versions"."compensation_max" is null or "job_versions"."compensation_max" >= 0),
	CONSTRAINT "job_versions_compensation_range_valid" CHECK ("job_versions"."compensation_min" is null or "job_versions"."compensation_max" is null or "job_versions"."compensation_min" <= "job_versions"."compensation_max")
);
--> statement-breakpoint
CREATE TABLE "jobs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"source_id" uuid NOT NULL,
	"company_id" uuid NOT NULL,
	"source_job_id" text,
	"canonical_url" text NOT NULL,
	"title" text NOT NULL,
	"title_family" text,
	"seniority" text,
	"match_category" "match_category" NOT NULL,
	"match_reasons" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"locations" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"remote_status" "remote_status" DEFAULT 'unknown' NOT NULL,
	"compensation_min" numeric(14, 2),
	"compensation_max" numeric(14, 2),
	"compensation_currency" text,
	"compensation_interval" text,
	"compensation_text" text,
	"description_html" text DEFAULT '' NOT NULL,
	"description_text" text DEFAULT '' NOT NULL,
	"minimum_requirements" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"preferred_qualifications" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"qualification_confidence" "qualification_conf",
	"content_hash" text NOT NULL,
	"source_posted_at" timestamp with time zone,
	"source_updated_at" timestamp with time zone,
	"first_seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	"inactive_at" timestamp with time zone,
	"active" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "jobs_compensation_min_nonnegative" CHECK ("jobs"."compensation_min" is null or "jobs"."compensation_min" >= 0),
	CONSTRAINT "jobs_compensation_max_nonnegative" CHECK ("jobs"."compensation_max" is null or "jobs"."compensation_max" >= 0),
	CONSTRAINT "jobs_compensation_range_valid" CHECK ("jobs"."compensation_min" is null or "jobs"."compensation_max" is null or "jobs"."compensation_min" <= "jobs"."compensation_max")
);
--> statement-breakpoint
CREATE TABLE "notification_outbox" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"type" "notification_type" NOT NULL,
	"idempotency_key" text NOT NULL,
	"payload" jsonb NOT NULL,
	"status" "delivery_status" DEFAULT 'pending' NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"next_attempt_at" timestamp with time zone DEFAULT now() NOT NULL,
	"locked_until" timestamp with time zone,
	"claim_token" uuid,
	"last_error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "notification_outbox_idempotency_key_unique" UNIQUE("idempotency_key"),
	CONSTRAINT "notification_outbox_attempts_nonnegative" CHECK ("notification_outbox"."attempts" >= 0),
	CONSTRAINT "notification_outbox_claim_state" CHECK (("notification_outbox"."status" = 'sending' and "notification_outbox"."claim_token" is not null and "notification_outbox"."locked_until" is not null) or ("notification_outbox"."status" <> 'sending' and "notification_outbox"."claim_token" is null))
);
--> statement-breakpoint
CREATE TABLE "notifications" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"outbox_id" uuid NOT NULL,
	"scan_run_id" uuid,
	"job_ids" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"type" "notification_type" NOT NULL,
	"recipient" text NOT NULL,
	"status" "delivery_status" DEFAULT 'pending' NOT NULL,
	"resend_message_id" text,
	"error_message" text,
	"sent_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "scan_runs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"idempotency_key" text NOT NULL,
	"runtime" "source_runtime" NOT NULL,
	"trigger" "scan_trigger" NOT NULL,
	"slot" text,
	"local_date" date,
	"status" "scan_status" DEFAULT 'running' NOT NULL,
	"started_at" timestamp with time zone NOT NULL,
	"finished_at" timestamp with time zone,
	"expected_sources" integer DEFAULT 0 NOT NULL,
	"completed_sources" integer DEFAULT 0 NOT NULL,
	"summary" jsonb DEFAULT '{}'::jsonb NOT NULL,
	CONSTRAINT "scan_runs_idempotency_key_unique" UNIQUE("idempotency_key"),
	CONSTRAINT "scan_runs_expected_sources_nonnegative" CHECK ("scan_runs"."expected_sources" >= 0),
	CONSTRAINT "scan_runs_completed_sources_nonnegative" CHECK ("scan_runs"."completed_sources" >= 0)
);
--> statement-breakpoint
CREATE TABLE "source_scans" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"scan_run_id" uuid NOT NULL,
	"source_id" uuid NOT NULL,
	"adapter_type" text NOT NULL,
	"started_at" timestamp with time zone NOT NULL,
	"finished_at" timestamp with time zone NOT NULL,
	"duration_ms" integer NOT NULL,
	"observed_count" integer NOT NULL,
	"complete" boolean NOT NULL,
	"status" "source_status" NOT NULL,
	"diagnostics" jsonb DEFAULT '[]'::jsonb NOT NULL,
	CONSTRAINT "source_scans_duration_nonnegative" CHECK ("source_scans"."duration_ms" >= 0),
	CONSTRAINT "source_scans_observed_count_nonnegative" CHECK ("source_scans"."observed_count" >= 0)
);
--> statement-breakpoint
CREATE TABLE "sources" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"company_id" uuid NOT NULL,
	"name" text NOT NULL,
	"url" text NOT NULL,
	"detected_adapter_type" text NOT NULL,
	"detected_runtime" "source_runtime" NOT NULL,
	"adapter_type" text NOT NULL,
	"adapter_config" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"adapter_version" text,
	"runtime" "source_runtime" NOT NULL,
	"classification_diagnostics" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"adapter_override_type" text,
	"runtime_override" "source_runtime",
	"status" "source_status" DEFAULT 'healthy' NOT NULL,
	"active" boolean DEFAULT true NOT NULL,
	"last_attempted_at" timestamp with time zone,
	"last_succeeded_at" timestamp with time zone,
	"last_match_at" timestamp with time zone,
	"last_job_count" integer,
	"consecutive_failures" integer DEFAULT 0 NOT NULL,
	"consecutive_budget_failures" integer DEFAULT 0 NOT NULL,
	"lease_owner" text,
	"lease_expires_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"archived_at" timestamp with time zone,
	CONSTRAINT "sources_last_job_count_nonnegative" CHECK ("sources"."last_job_count" is null or "sources"."last_job_count" >= 0),
	CONSTRAINT "sources_consecutive_failures_nonnegative" CHECK ("sources"."consecutive_failures" >= 0),
	CONSTRAINT "sources_consecutive_budget_failures_nonnegative" CHECK ("sources"."consecutive_budget_failures" >= 0),
	CONSTRAINT "sources_url_canonical" CHECK ("sources"."url" = (regexp_replace(regexp_replace(lower(regexp_replace(regexp_replace(btrim("sources"."url"), '#.*$', ''), '^([^:]+://[^/?#]+).*$', '\1')), '^https://(.+):0*443$', 'https://\1'), '^http://(.+):0*80$', 'http://\1') || regexp_replace(split_part(regexp_replace(regexp_replace(btrim("sources"."url"), '#.*$', ''), '^[^:]+://[^/?#]+', ''), '?', 1), '/+$', '') || case when strpos(regexp_replace(regexp_replace(btrim("sources"."url"), '#.*$', ''), '^[^:]+://[^/?#]+', ''), '?') = 0 or regexp_replace(regexp_replace(btrim("sources"."url"), '#.*$', ''), '^[^:]+://[^/?#]+', '') ~ '\?$' then '' else substring(regexp_replace(regexp_replace(btrim("sources"."url"), '#.*$', ''), '^[^:]+://[^/?#]+', '') from strpos(regexp_replace(regexp_replace(btrim("sources"."url"), '#.*$', ''), '^[^:]+://[^/?#]+', ''), '?')) end) and "sources"."url" ~ '^https://(\[[0-9a-f:.]+\]|[a-z0-9.-]+)(:0|:[1-9][0-9]*)?(/[^?#]*)?(\?[^#]+)?$' and strpos(split_part(regexp_replace("sources"."url", '^[^:]+://[^/?#]+', ''), '?', 1), chr(92)) = 0 and lower(split_part(regexp_replace("sources"."url", '^[^:]+://[^/?#]+', ''), '?', 1)) !~ '(^|/)(\.|%2e){1,2}(/|$)')
);
--> statement-breakpoint
ALTER TABLE "job_events" ADD CONSTRAINT "job_events_scan_run_id_scan_runs_id_fk" FOREIGN KEY ("scan_run_id") REFERENCES "public"."scan_runs"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "job_events" ADD CONSTRAINT "job_events_source_scan_id_source_scans_id_fk" FOREIGN KEY ("source_scan_id") REFERENCES "public"."source_scans"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "job_events" ADD CONSTRAINT "job_events_job_id_jobs_id_fk" FOREIGN KEY ("job_id") REFERENCES "public"."jobs"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "job_versions" ADD CONSTRAINT "job_versions_job_id_jobs_id_fk" FOREIGN KEY ("job_id") REFERENCES "public"."jobs"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "job_versions" ADD CONSTRAINT "job_versions_source_scan_id_source_scans_id_fk" FOREIGN KEY ("source_scan_id") REFERENCES "public"."source_scans"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "jobs" ADD CONSTRAINT "jobs_source_id_sources_id_fk" FOREIGN KEY ("source_id") REFERENCES "public"."sources"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "jobs" ADD CONSTRAINT "jobs_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "notifications" ADD CONSTRAINT "notifications_outbox_id_notification_outbox_id_fk" FOREIGN KEY ("outbox_id") REFERENCES "public"."notification_outbox"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "notifications" ADD CONSTRAINT "notifications_scan_run_id_scan_runs_id_fk" FOREIGN KEY ("scan_run_id") REFERENCES "public"."scan_runs"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "source_scans" ADD CONSTRAINT "source_scans_scan_run_id_scan_runs_id_fk" FOREIGN KEY ("scan_run_id") REFERENCES "public"."scan_runs"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "source_scans" ADD CONSTRAINT "source_scans_source_id_sources_id_fk" FOREIGN KEY ("source_id") REFERENCES "public"."sources"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sources" ADD CONSTRAINT "sources_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "companies_active_normalized_name_uidx" ON "companies" USING btree (lower(regexp_replace(btrim("name"), '\s+', ' ', 'g'))) WHERE "companies"."archived_at" is null;--> statement-breakpoint
CREATE UNIQUE INDEX "job_events_run_job_type_uidx" ON "job_events" USING btree ("scan_run_id","job_id","event_type");--> statement-breakpoint
CREATE INDEX "job_events_source_scan_id_idx" ON "job_events" USING btree ("source_scan_id");--> statement-breakpoint
CREATE UNIQUE INDEX "job_versions_job_content_hash_uidx" ON "job_versions" USING btree ("job_id","content_hash");--> statement-breakpoint
CREATE INDEX "job_versions_source_scan_id_idx" ON "job_versions" USING btree ("source_scan_id");--> statement-breakpoint
CREATE UNIQUE INDEX "jobs_source_source_job_id_uidx" ON "jobs" USING btree ("source_id","source_job_id") WHERE "jobs"."source_job_id" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "jobs_source_canonical_url_uidx" ON "jobs" USING btree ("source_id","canonical_url") WHERE "jobs"."canonical_url" is not null;--> statement-breakpoint
CREATE INDEX "jobs_company_active_idx" ON "jobs" USING btree ("company_id","active");--> statement-breakpoint
CREATE INDEX "notification_outbox_claim_idx" ON "notification_outbox" USING btree ("status","next_attempt_at","locked_until");--> statement-breakpoint
CREATE UNIQUE INDEX "notifications_outbox_id_uidx" ON "notifications" USING btree ("outbox_id");--> statement-breakpoint
CREATE UNIQUE INDEX "source_scans_run_source_uidx" ON "source_scans" USING btree ("scan_run_id","source_id");--> statement-breakpoint
CREATE INDEX "source_scans_source_id_idx" ON "source_scans" USING btree ("source_id");--> statement-breakpoint
CREATE UNIQUE INDEX "sources_active_normalized_url_uidx" ON "sources" USING btree ("url") WHERE "sources"."archived_at" is null;--> statement-breakpoint
CREATE INDEX "sources_lease_eligibility_idx" ON "sources" USING btree ("runtime","status","active","lease_expires_at");--> statement-breakpoint
CREATE INDEX "sources_company_id_idx" ON "sources" USING btree ("company_id");
