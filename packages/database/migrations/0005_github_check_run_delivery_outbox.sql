CREATE TYPE "public"."github_check_run_delivery_status" AS ENUM('PENDING', 'RUNNING', 'COMPLETED', 'FAILED', 'SUPERSEDED');--> statement-breakpoint
CREATE TABLE "github_check_run_deliveries" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"idempotency_key" varchar(512) NOT NULL,
	"job_id" uuid NOT NULL,
	"check_run_id" uuid NOT NULL,
	"repository_id" uuid NOT NULL,
	"pull_request_number" integer NOT NULL,
	"head_sha" varchar(64) NOT NULL,
	"quiz_id" uuid,
	"payload" jsonb NOT NULL,
	"status" "github_check_run_delivery_status" DEFAULT 'PENDING' NOT NULL,
	"attempt_count" integer DEFAULT 0 NOT NULL,
	"max_attempts" integer DEFAULT 5 NOT NULL,
	"available_at" timestamp with time zone DEFAULT now() NOT NULL,
	"locked_at" timestamp with time zone,
	"lease_owner" varchar(255),
	"lease_expires_at" timestamp with time zone,
	"claim_generation" integer DEFAULT 0 NOT NULL,
	"last_error_code" varchar(64),
	"provider_delivered_at" timestamp with time zone,
	"completed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "github_check_run_deliveries_idempotency_unique" UNIQUE("idempotency_key"),
	CONSTRAINT "github_check_run_deliveries_job_unique" UNIQUE("job_id"),
	CONSTRAINT "github_check_run_deliveries_attempt_count_nonnegative" CHECK ("github_check_run_deliveries"."attempt_count" >= 0),
	CONSTRAINT "github_check_run_deliveries_max_attempts_positive" CHECK ("github_check_run_deliveries"."max_attempts" > 0),
	CONSTRAINT "github_check_run_deliveries_attempts_within_limit" CHECK ("github_check_run_deliveries"."attempt_count" <= "github_check_run_deliveries"."max_attempts"),
	CONSTRAINT "github_check_run_deliveries_claim_generation_nonnegative" CHECK ("github_check_run_deliveries"."claim_generation" >= 0),
	CONSTRAINT "github_check_run_deliveries_last_error_code_safe" CHECK ("github_check_run_deliveries"."last_error_code" is null or "github_check_run_deliveries"."last_error_code" ~ '^[A-Z][A-Z0-9_]{0,63}$'),
	CONSTRAINT "github_check_run_deliveries_lock_set" CHECK (("github_check_run_deliveries"."locked_at" is null) = ("github_check_run_deliveries"."lease_owner" is null)
        and ("github_check_run_deliveries"."lease_owner" is null) = ("github_check_run_deliveries"."lease_expires_at" is null)),
	CONSTRAINT "github_check_run_deliveries_running_lease" CHECK (("github_check_run_deliveries"."status" = 'RUNNING') = ("github_check_run_deliveries"."lease_expires_at" is not null)),
	CONSTRAINT "github_check_run_deliveries_completion_state" CHECK ((
        "github_check_run_deliveries"."status" in ('PENDING', 'RUNNING')
        and "github_check_run_deliveries"."completed_at" is null
      ) or (
        "github_check_run_deliveries"."status" in ('COMPLETED', 'SUPERSEDED')
        and "github_check_run_deliveries"."completed_at" is not null
      ) or "github_check_run_deliveries"."status" = 'FAILED'),
	CONSTRAINT "github_check_run_deliveries_provider_completion" CHECK (("github_check_run_deliveries"."status" = 'COMPLETED') = ("github_check_run_deliveries"."provider_delivered_at" is not null)),
	CONSTRAINT "github_check_run_deliveries_payload_quiz" CHECK ((
        "github_check_run_deliveries"."payload"->>'kind' = 'action_required'
        and "github_check_run_deliveries"."quiz_id" is not null
        and "github_check_run_deliveries"."payload"->>'quizId' = "github_check_run_deliveries"."quiz_id"::text
      ) or (
        "github_check_run_deliveries"."payload"->>'kind' = 'failure'
        and "github_check_run_deliveries"."quiz_id" is null
        and "github_check_run_deliveries"."payload"->>'failure' in ('configuration', 'quiz_generation')
      ))
);
--> statement-breakpoint
ALTER TABLE "github_check_runs" ADD CONSTRAINT "github_check_runs_id_context_unique" UNIQUE("id","repository_id","pull_request_number","head_sha");--> statement-breakpoint
ALTER TABLE "github_check_run_deliveries" ADD CONSTRAINT "github_check_run_deliveries_job_id_background_jobs_id_fk" FOREIGN KEY ("job_id") REFERENCES "public"."background_jobs"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "github_check_run_deliveries" ADD CONSTRAINT "github_check_run_deliveries_check_context_fk" FOREIGN KEY ("check_run_id","repository_id","pull_request_number","head_sha") REFERENCES "public"."github_check_runs"("id","repository_id","pull_request_number","head_sha") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "github_check_run_deliveries" ADD CONSTRAINT "github_check_run_deliveries_quiz_context_fk" FOREIGN KEY ("quiz_id","repository_id","pull_request_number","head_sha") REFERENCES "public"."quizzes"("id","repository_id","pull_request_number","head_sha") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "github_check_run_deliveries_poll_idx" ON "github_check_run_deliveries" USING btree ("status","available_at","lease_expires_at","created_at");--> statement-breakpoint
CREATE INDEX "github_check_run_deliveries_check_idx" ON "github_check_run_deliveries" USING btree ("check_run_id");
