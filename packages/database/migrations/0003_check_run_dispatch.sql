ALTER TABLE "github_check_runs" ADD COLUMN "creation_attempt_count" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "github_check_runs" ADD COLUMN "max_attempts" integer DEFAULT 5 NOT NULL;--> statement-breakpoint
ALTER TABLE "github_check_runs" ADD COLUMN "next_attempt_at" timestamp with time zone DEFAULT now() NOT NULL;--> statement-breakpoint
ALTER TABLE "github_check_runs" ADD COLUMN "last_error_code" varchar(64);--> statement-breakpoint
ALTER TABLE "github_check_runs" ADD COLUMN "abandoned_at" timestamp with time zone;--> statement-breakpoint
CREATE INDEX "github_check_runs_creation_poll_idx" ON "github_check_runs" USING btree ("next_attempt_at","lease_expires_at","created_at") WHERE "github_check_runs"."github_check_run_id" is null and "github_check_runs"."abandoned_at" is null;--> statement-breakpoint
ALTER TABLE "github_check_runs" ADD CONSTRAINT "github_check_runs_creation_attempt_count_nonnegative" CHECK ("github_check_runs"."creation_attempt_count" >= 0);--> statement-breakpoint
ALTER TABLE "github_check_runs" ADD CONSTRAINT "github_check_runs_max_attempts_positive" CHECK ("github_check_runs"."max_attempts" > 0);--> statement-breakpoint
ALTER TABLE "github_check_runs" ADD CONSTRAINT "github_check_runs_creation_attempts_within_limit" CHECK ("github_check_runs"."creation_attempt_count" <= "github_check_runs"."max_attempts");--> statement-breakpoint
ALTER TABLE "github_check_runs" ADD CONSTRAINT "github_check_runs_last_error_code_safe" CHECK ("github_check_runs"."last_error_code" is null or "github_check_runs"."last_error_code" ~ '^[A-Z][A-Z0-9_]{0,63}$');--> statement-breakpoint
ALTER TABLE "github_check_runs" ADD CONSTRAINT "github_check_runs_abandoned_unfulfilled" CHECK ("github_check_runs"."abandoned_at" is null or (
        "github_check_runs"."github_check_run_id" is null
        and "github_check_runs"."lease_owner" is null
        and "github_check_runs"."lease_expires_at" is null
      ));--> statement-breakpoint
ALTER TABLE "github_check_runs" ADD CONSTRAINT "github_check_runs_abandoned_error_code" CHECK ("github_check_runs"."abandoned_at" is null or "github_check_runs"."last_error_code" is not null);
