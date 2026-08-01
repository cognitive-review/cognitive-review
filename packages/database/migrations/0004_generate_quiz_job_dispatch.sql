ALTER TABLE "background_jobs" ADD COLUMN "lease_expires_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "background_jobs" ADD COLUMN "claim_generation" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "background_jobs" ADD COLUMN "last_error_code" varchar(64);--> statement-breakpoint
UPDATE "background_jobs"
SET
  "status" = 'FAILED',
  "available_at" = clock_timestamp(),
  "locked_at" = null,
  "locked_by" = null,
  "lease_expires_at" = null,
  "completed_at" = null,
  "last_error" = null,
  "last_error_code" = CASE
    WHEN "attempt_count" = "max_attempts" THEN 'MAX_ATTEMPTS_EXHAUSTED'
    ELSE 'LEGACY_RUNNING_REQUEUED'
  END,
  "updated_at" = clock_timestamp()
WHERE "status" = 'RUNNING';--> statement-breakpoint
UPDATE "background_jobs" AS "job"
SET
  "status" = 'FAILED',
  "quiz_id" = null,
  "locked_at" = null,
  "locked_by" = null,
  "lease_expires_at" = null,
  "completed_at" = coalesce("job"."completed_at", clock_timestamp()),
  "last_error" = null,
  "last_error_code" = 'LEGACY_COMPLETION_INVALID',
  "updated_at" = clock_timestamp()
WHERE "job"."quiz_id" is not null
  AND NOT EXISTS (
    SELECT 1
    FROM "quizzes" AS "quiz"
    WHERE "quiz"."id" = "job"."quiz_id"
      AND "quiz"."repository_id" = "job"."repository_id"
      AND "quiz"."pull_request_number" = "job"."pull_request_number"
      AND "quiz"."head_sha" = "job"."head_sha"
  );--> statement-breakpoint
UPDATE "background_jobs"
SET
  "status" = 'FAILED',
  "locked_at" = null,
  "locked_by" = null,
  "lease_expires_at" = null,
  "completed_at" = coalesce("completed_at", clock_timestamp()),
  "last_error" = null,
  "last_error_code" = 'LEGACY_COMPLETION_INVALID',
  "updated_at" = clock_timestamp()
WHERE "status" = 'COMPLETED' AND "quiz_id" is null;--> statement-breakpoint
UPDATE "background_jobs"
SET
  "status" = 'FAILED',
  "completed_at" = coalesce("completed_at", clock_timestamp()),
  "last_error" = null,
  "last_error_code" = coalesce("last_error_code", 'MAX_ATTEMPTS_EXHAUSTED'),
  "updated_at" = clock_timestamp()
WHERE "status" in ('PENDING', 'FAILED')
  AND "attempt_count" = "max_attempts";--> statement-breakpoint
UPDATE "background_jobs"
SET
  "locked_at" = null,
  "locked_by" = null,
  "lease_expires_at" = null,
  "completed_at" = CASE
    WHEN "status" = 'PENDING' THEN null
    WHEN "status" = 'FAILED' AND "attempt_count" < "max_attempts" THEN null
    WHEN "status" in ('COMPLETED', 'SUPERSEDED')
      OR "attempt_count" = "max_attempts"
      THEN coalesce("completed_at", clock_timestamp())
    ELSE "completed_at"
  END,
  "last_error" = null,
  "last_error_code" = CASE
    WHEN "status" = 'FAILED' THEN coalesce("last_error_code", 'LEGACY_JOB_FAILURE')
    ELSE "last_error_code"
  END,
  "updated_at" = clock_timestamp()
WHERE "status" <> 'RUNNING';--> statement-breakpoint
ALTER TABLE "quizzes" ADD CONSTRAINT "quizzes_id_job_context_unique" UNIQUE("id","repository_id","pull_request_number","head_sha");--> statement-breakpoint
ALTER TABLE "background_jobs" ADD CONSTRAINT "background_jobs_quiz_context_fk" FOREIGN KEY ("quiz_id","repository_id","pull_request_number","head_sha") REFERENCES "public"."quizzes"("id","repository_id","pull_request_number","head_sha") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "background_jobs_dispatch_poll_idx" ON "background_jobs" USING btree ("available_at","lease_expires_at","created_at") WHERE "background_jobs"."type" = 'GENERATE_QUIZ'
          and "background_jobs"."status" in ('PENDING', 'RUNNING', 'FAILED')
          and "background_jobs"."completed_at" is null;--> statement-breakpoint
ALTER TABLE "background_jobs" ADD CONSTRAINT "background_jobs_lease_pair" CHECK (("background_jobs"."locked_by" is null) = ("background_jobs"."lease_expires_at" is null));--> statement-breakpoint
ALTER TABLE "background_jobs" ADD CONSTRAINT "background_jobs_claim_generation_nonnegative" CHECK ("background_jobs"."claim_generation" >= 0);--> statement-breakpoint
ALTER TABLE "background_jobs" ADD CONSTRAINT "background_jobs_last_error_code_safe" CHECK ("background_jobs"."last_error_code" is null or "background_jobs"."last_error_code" ~ '^[A-Z][A-Z0-9_]{0,63}$');--> statement-breakpoint
ALTER TABLE "background_jobs" ADD CONSTRAINT "background_jobs_last_error_empty" CHECK ("background_jobs"."last_error" is null);--> statement-breakpoint
ALTER TABLE "background_jobs" ADD CONSTRAINT "background_jobs_running_lease" CHECK (("background_jobs"."status" = 'RUNNING') = ("background_jobs"."lease_expires_at" is not null));--> statement-breakpoint
ALTER TABLE "background_jobs" ADD CONSTRAINT "background_jobs_completion_state" CHECK ((
        "background_jobs"."status" in ('PENDING', 'RUNNING')
        and "background_jobs"."completed_at" is null
      ) or (
        "background_jobs"."status" in ('COMPLETED', 'SUPERSEDED')
        and "background_jobs"."completed_at" is not null
      ) or "background_jobs"."status" = 'FAILED');--> statement-breakpoint
ALTER TABLE "background_jobs" ADD CONSTRAINT "background_jobs_exhausted_terminal" CHECK ("background_jobs"."attempt_count" < "background_jobs"."max_attempts"
        or "background_jobs"."status" = 'RUNNING'
        or "background_jobs"."completed_at" is not null);--> statement-breakpoint
ALTER TABLE "background_jobs" ADD CONSTRAINT "background_jobs_completed_has_quiz" CHECK ("background_jobs"."status" <> 'COMPLETED' or "background_jobs"."quiz_id" is not null);
