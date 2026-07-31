CREATE TYPE "public"."background_job_status" AS ENUM('PENDING', 'RUNNING', 'COMPLETED', 'FAILED', 'SUPERSEDED');--> statement-breakpoint
CREATE TYPE "public"."background_job_type" AS ENUM('GENERATE_QUIZ');--> statement-breakpoint
CREATE TYPE "public"."github_check_conclusion" AS ENUM('action_required', 'success', 'failure', 'neutral', 'cancelled', 'skipped', 'timed_out', 'stale', 'startup_failure');--> statement-breakpoint
CREATE TYPE "public"."github_check_status" AS ENUM('queued', 'in_progress', 'completed');--> statement-breakpoint
CREATE TYPE "public"."github_installation_status" AS ENUM('ACTIVE', 'SUSPENDED', 'DELETED');--> statement-breakpoint
CREATE TYPE "public"."pull_request_state" AS ENUM('OPEN', 'CLOSED', 'MERGED');--> statement-breakpoint
CREATE TYPE "public"."question_type" AS ENUM('single_choice', 'completion', 'short_answer');--> statement-breakpoint
CREATE TYPE "public"."quiz_attempt_status" AS ENUM('IN_PROGRESS', 'GRADING', 'COMPLETED', 'FAILED');--> statement-breakpoint
CREATE TYPE "public"."quiz_status" AS ENUM('PENDING', 'GENERATING', 'READY', 'FAILED', 'SUPERSEDED');--> statement-breakpoint
CREATE TYPE "public"."webhook_delivery_status" AS ENUM('RECEIVED', 'PROCESSING', 'PROCESSED', 'FAILED', 'IGNORED');--> statement-breakpoint
CREATE TABLE "answers" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"quiz_id" uuid NOT NULL,
	"quiz_attempt_id" uuid NOT NULL,
	"question_id" uuid NOT NULL,
	"selected_option_id" varchar(64),
	"response_text" text,
	"score" numeric(5, 4),
	"is_correct" boolean,
	"demonstrated_concepts" text[] DEFAULT '{}' NOT NULL,
	"missing_concepts" text[] DEFAULT '{}' NOT NULL,
	"contradictions" text[] DEFAULT '{}' NOT NULL,
	"feedback" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"graded_at" timestamp with time zone,
	CONSTRAINT "answers_attempt_question_unique" UNIQUE("quiz_attempt_id","question_id"),
	CONSTRAINT "answers_exactly_one_response" CHECK (num_nonnulls("answers"."selected_option_id", "answers"."response_text") = 1),
	CONSTRAINT "answers_score_range" CHECK ("answers"."score" is null or "answers"."score" between 0 and 1)
);
--> statement-breakpoint
CREATE TABLE "background_jobs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"type" "background_job_type" NOT NULL,
	"status" "background_job_status" DEFAULT 'PENDING' NOT NULL,
	"repository_id" uuid NOT NULL,
	"pull_request_number" integer NOT NULL,
	"head_sha" varchar(64) NOT NULL,
	"quiz_id" uuid,
	"webhook_delivery_id" uuid,
	"payload" jsonb NOT NULL,
	"attempt_count" integer DEFAULT 0 NOT NULL,
	"max_attempts" integer DEFAULT 5 NOT NULL,
	"available_at" timestamp with time zone DEFAULT now() NOT NULL,
	"locked_at" timestamp with time zone,
	"locked_by" varchar(255),
	"started_at" timestamp with time zone,
	"completed_at" timestamp with time zone,
	"last_error" text,
	"superseded_by_job_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "background_jobs_type_pr_head_unique" UNIQUE("type","repository_id","pull_request_number","head_sha"),
	CONSTRAINT "background_jobs_attempt_count_nonnegative" CHECK ("background_jobs"."attempt_count" >= 0),
	CONSTRAINT "background_jobs_max_attempts_positive" CHECK ("background_jobs"."max_attempts" > 0),
	CONSTRAINT "background_jobs_attempts_within_limit" CHECK ("background_jobs"."attempt_count" <= "background_jobs"."max_attempts"),
	CONSTRAINT "background_jobs_lock_pair" CHECK (("background_jobs"."locked_at" is null) = ("background_jobs"."locked_by" is null))
);
--> statement-breakpoint
CREATE TABLE "comprehension_evidence" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"github_user_id" bigint NOT NULL,
	"repository_id" uuid NOT NULL,
	"pull_request_number" integer NOT NULL,
	"question_id" uuid NOT NULL,
	"answer_id" uuid NOT NULL,
	"concept" varchar(255) NOT NULL,
	"head_sha" varchar(64) NOT NULL,
	"score" numeric(5, 4) NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "comprehension_evidence_answer_concept_unique" UNIQUE("answer_id","concept"),
	CONSTRAINT "comprehension_evidence_score_range" CHECK ("comprehension_evidence"."score" between 0 and 1)
);
--> statement-breakpoint
CREATE TABLE "github_check_runs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"github_check_run_id" bigint NOT NULL,
	"repository_id" uuid NOT NULL,
	"pull_request_number" integer NOT NULL,
	"quiz_id" uuid,
	"head_sha" varchar(64) NOT NULL,
	"name" varchar(255) DEFAULT 'Cognitive Review' NOT NULL,
	"status" "github_check_status" NOT NULL,
	"conclusion" "github_check_conclusion",
	"details_url" text,
	"title" text NOT NULL,
	"summary" text,
	"started_at" timestamp with time zone,
	"completed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "github_check_runs_github_id_unique" UNIQUE("github_check_run_id"),
	CONSTRAINT "github_check_runs_completion_state" CHECK ((
        ("github_check_runs"."status" = 'completed' and "github_check_runs"."conclusion" is not null and "github_check_runs"."completed_at" is not null)
        or
        ("github_check_runs"."status" <> 'completed' and "github_check_runs"."conclusion" is null and "github_check_runs"."completed_at" is null)
      ))
);
--> statement-breakpoint
CREATE TABLE "github_comments" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"github_comment_id" bigint NOT NULL,
	"repository_id" uuid NOT NULL,
	"pull_request_number" integer NOT NULL,
	"last_body_hash" varchar(64),
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "github_comments_github_id_unique" UNIQUE("github_comment_id"),
	CONSTRAINT "github_comments_repository_pr_unique" UNIQUE("repository_id","pull_request_number")
);
--> statement-breakpoint
CREATE TABLE "github_installations" (
	"github_installation_id" bigint PRIMARY KEY NOT NULL,
	"github_account_id" bigint NOT NULL,
	"account_login" varchar(255) NOT NULL,
	"account_type" varchar(32) NOT NULL,
	"status" "github_installation_status" DEFAULT 'ACTIVE' NOT NULL,
	"installed_at" timestamp with time zone DEFAULT now() NOT NULL,
	"suspended_at" timestamp with time zone,
	"deleted_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "openrouter_credentials" (
	"github_installation_id" bigint PRIMARY KEY NOT NULL,
	"encrypted_api_key" text NOT NULL,
	"encryption_iv" varchar(64) NOT NULL,
	"encryption_auth_tag" varchar(64) NOT NULL,
	"encryption_key_version" smallint DEFAULT 1 NOT NULL,
	"key_last_four" varchar(4) NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "openrouter_credentials_last_four_length" CHECK (char_length("openrouter_credentials"."key_last_four") = 4),
	CONSTRAINT "openrouter_credentials_key_version_positive" CHECK ("openrouter_credentials"."encryption_key_version" > 0)
);
--> statement-breakpoint
CREATE TABLE "pull_requests" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"repository_id" uuid NOT NULL,
	"github_pull_request_id" bigint NOT NULL,
	"number" integer NOT NULL,
	"title" text NOT NULL,
	"body" text,
	"state" "pull_request_state" DEFAULT 'OPEN' NOT NULL,
	"is_draft" boolean DEFAULT false NOT NULL,
	"author_github_user_id" bigint NOT NULL,
	"base_sha" varchar(64) NOT NULL,
	"head_sha" varchar(64) NOT NULL,
	"html_url" text NOT NULL,
	"opened_at" timestamp with time zone NOT NULL,
	"closed_at" timestamp with time zone,
	"merged_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "pull_requests_repository_number_unique" UNIQUE("repository_id","number"),
	CONSTRAINT "pull_requests_github_id_unique" UNIQUE("github_pull_request_id"),
	CONSTRAINT "pull_requests_number_positive" CHECK ("pull_requests"."number" > 0)
);
--> statement-breakpoint
CREATE TABLE "questions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"quiz_id" uuid NOT NULL,
	"position" smallint NOT NULL,
	"type" "question_type" NOT NULL,
	"prompt" text NOT NULL,
	"code_snippet" text,
	"options" jsonb,
	"correct_option_id" varchar(64),
	"expected_concepts" text[] DEFAULT '{}' NOT NULL,
	"forbidden_claims" text[] DEFAULT '{}' NOT NULL,
	"grading_rubric" text,
	"explanation" text,
	"concepts" text[] DEFAULT '{}' NOT NULL,
	"source_evidence" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "questions_quiz_position_unique" UNIQUE("quiz_id","position"),
	CONSTRAINT "questions_id_quiz_id_unique" UNIQUE("id","quiz_id"),
	CONSTRAINT "questions_position_positive" CHECK ("questions"."position" > 0),
	CONSTRAINT "questions_content_matches_type" CHECK ((
        ("questions"."type" = 'single_choice' and "questions"."options" is not null and jsonb_array_length("questions"."options") = 4 and "questions"."correct_option_id" is not null)
        or
        ("questions"."type" in ('completion', 'short_answer') and "questions"."options" is null and "questions"."correct_option_id" is null and cardinality("questions"."expected_concepts") > 0)
      )),
	CONSTRAINT "questions_have_concepts" CHECK (cardinality("questions"."concepts") > 0)
);
--> statement-breakpoint
CREATE TABLE "quiz_attempts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"quiz_id" uuid NOT NULL,
	"github_user_id" bigint NOT NULL,
	"attempt_number" integer NOT NULL,
	"head_sha" varchar(64) NOT NULL,
	"status" "quiz_attempt_status" DEFAULT 'IN_PROGRESS' NOT NULL,
	"score" smallint,
	"passed" boolean,
	"started_at" timestamp with time zone DEFAULT now() NOT NULL,
	"submitted_at" timestamp with time zone,
	"completed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "quiz_attempts_quiz_user_number_unique" UNIQUE("quiz_id","github_user_id","attempt_number"),
	CONSTRAINT "quiz_attempts_id_quiz_id_unique" UNIQUE("id","quiz_id"),
	CONSTRAINT "quiz_attempts_number_positive" CHECK ("quiz_attempts"."attempt_number" > 0),
	CONSTRAINT "quiz_attempts_score_range" CHECK ("quiz_attempts"."score" is null or "quiz_attempts"."score" between 0 and 100),
	CONSTRAINT "quiz_attempts_completed_result" CHECK (("quiz_attempts"."status" <> 'COMPLETED') or ("quiz_attempts"."score" is not null and "quiz_attempts"."passed" is not null and "quiz_attempts"."completed_at" is not null))
);
--> statement-breakpoint
CREATE TABLE "quizzes" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"public_id" uuid DEFAULT gen_random_uuid() NOT NULL,
	"repository_id" uuid NOT NULL,
	"pull_request_number" integer NOT NULL,
	"base_sha" varchar(64) NOT NULL,
	"head_sha" varchar(64) NOT NULL,
	"status" "quiz_status" DEFAULT 'PENDING' NOT NULL,
	"passing_score" smallint NOT NULL,
	"question_count" smallint NOT NULL,
	"model" varchar(255) NOT NULL,
	"failure_code" varchar(64),
	"failure_message" text,
	"ready_at" timestamp with time zone,
	"superseded_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "quizzes_public_id_unique" UNIQUE("public_id"),
	CONSTRAINT "quizzes_repository_pr_head_unique" UNIQUE("repository_id","pull_request_number","head_sha"),
	CONSTRAINT "quizzes_id_head_sha_unique" UNIQUE("id","head_sha"),
	CONSTRAINT "quizzes_passing_score_range" CHECK ("quizzes"."passing_score" between 1 and 100),
	CONSTRAINT "quizzes_question_count_range" CHECK ("quizzes"."question_count" between 4 and 10)
);
--> statement-breakpoint
CREATE TABLE "repositories" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"github_installation_id" bigint NOT NULL,
	"github_repository_id" bigint NOT NULL,
	"owner" varchar(255) NOT NULL,
	"name" varchar(255) NOT NULL,
	"full_name" varchar(512) NOT NULL,
	"default_branch" varchar(255),
	"is_private" boolean DEFAULT false NOT NULL,
	"is_archived" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "repositories_github_repository_id_unique" UNIQUE("github_repository_id")
);
--> statement-breakpoint
CREATE TABLE "sessions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"token_hash" varchar(64) NOT NULL,
	"csrf_token_hash" varchar(64) NOT NULL,
	"github_user_id" bigint NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"last_seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	"revoked_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "sessions_token_hash_format" CHECK ("sessions"."token_hash" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "sessions_csrf_token_hash_format" CHECK ("sessions"."csrf_token_hash" ~ '^[0-9a-f]{64}$')
);
--> statement-breakpoint
CREATE TABLE "users" (
	"github_user_id" bigint PRIMARY KEY NOT NULL,
	"github_login" varchar(255) NOT NULL,
	"avatar_url" text,
	"first_signed_in_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_signed_in_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "webhook_deliveries" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"github_delivery_id" varchar(64) NOT NULL,
	"event" varchar(64) NOT NULL,
	"action" varchar(64),
	"payload" jsonb NOT NULL,
	"status" "webhook_delivery_status" DEFAULT 'RECEIVED' NOT NULL,
	"attempt_count" integer DEFAULT 0 NOT NULL,
	"last_error" text,
	"received_at" timestamp with time zone DEFAULT now() NOT NULL,
	"processed_at" timestamp with time zone,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "webhook_deliveries_github_delivery_id_unique" UNIQUE("github_delivery_id"),
	CONSTRAINT "webhook_deliveries_attempt_count_nonnegative" CHECK ("webhook_deliveries"."attempt_count" >= 0)
);
--> statement-breakpoint
ALTER TABLE "answers" ADD CONSTRAINT "answers_quiz_id_quizzes_id_fk" FOREIGN KEY ("quiz_id") REFERENCES "public"."quizzes"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "answers" ADD CONSTRAINT "answers_attempt_quiz_fk" FOREIGN KEY ("quiz_attempt_id","quiz_id") REFERENCES "public"."quiz_attempts"("id","quiz_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "answers" ADD CONSTRAINT "answers_question_quiz_fk" FOREIGN KEY ("question_id","quiz_id") REFERENCES "public"."questions"("id","quiz_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "background_jobs" ADD CONSTRAINT "background_jobs_quiz_id_quizzes_id_fk" FOREIGN KEY ("quiz_id") REFERENCES "public"."quizzes"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "background_jobs" ADD CONSTRAINT "background_jobs_webhook_delivery_id_webhook_deliveries_id_fk" FOREIGN KEY ("webhook_delivery_id") REFERENCES "public"."webhook_deliveries"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "background_jobs" ADD CONSTRAINT "background_jobs_pull_request_fk" FOREIGN KEY ("repository_id","pull_request_number") REFERENCES "public"."pull_requests"("repository_id","number") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "background_jobs" ADD CONSTRAINT "background_jobs_superseded_by_fk" FOREIGN KEY ("superseded_by_job_id") REFERENCES "public"."background_jobs"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "comprehension_evidence" ADD CONSTRAINT "comprehension_evidence_github_user_id_users_github_user_id_fk" FOREIGN KEY ("github_user_id") REFERENCES "public"."users"("github_user_id") ON DELETE restrict ON UPDATE cascade;--> statement-breakpoint
ALTER TABLE "comprehension_evidence" ADD CONSTRAINT "comprehension_evidence_question_id_questions_id_fk" FOREIGN KEY ("question_id") REFERENCES "public"."questions"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "comprehension_evidence" ADD CONSTRAINT "comprehension_evidence_answer_id_answers_id_fk" FOREIGN KEY ("answer_id") REFERENCES "public"."answers"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "comprehension_evidence" ADD CONSTRAINT "comprehension_evidence_pull_request_fk" FOREIGN KEY ("repository_id","pull_request_number") REFERENCES "public"."pull_requests"("repository_id","number") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "github_check_runs" ADD CONSTRAINT "github_check_runs_quiz_id_quizzes_id_fk" FOREIGN KEY ("quiz_id") REFERENCES "public"."quizzes"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "github_check_runs" ADD CONSTRAINT "github_check_runs_pull_request_fk" FOREIGN KEY ("repository_id","pull_request_number") REFERENCES "public"."pull_requests"("repository_id","number") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "github_comments" ADD CONSTRAINT "github_comments_pull_request_fk" FOREIGN KEY ("repository_id","pull_request_number") REFERENCES "public"."pull_requests"("repository_id","number") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "openrouter_credentials" ADD CONSTRAINT "openrouter_credentials_github_installation_id_github_installations_github_installation_id_fk" FOREIGN KEY ("github_installation_id") REFERENCES "public"."github_installations"("github_installation_id") ON DELETE cascade ON UPDATE cascade;--> statement-breakpoint
ALTER TABLE "pull_requests" ADD CONSTRAINT "pull_requests_repository_id_repositories_id_fk" FOREIGN KEY ("repository_id") REFERENCES "public"."repositories"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "questions" ADD CONSTRAINT "questions_quiz_id_quizzes_id_fk" FOREIGN KEY ("quiz_id") REFERENCES "public"."quizzes"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "quiz_attempts" ADD CONSTRAINT "quiz_attempts_github_user_id_users_github_user_id_fk" FOREIGN KEY ("github_user_id") REFERENCES "public"."users"("github_user_id") ON DELETE restrict ON UPDATE cascade;--> statement-breakpoint
ALTER TABLE "quiz_attempts" ADD CONSTRAINT "quiz_attempts_quiz_head_fk" FOREIGN KEY ("quiz_id","head_sha") REFERENCES "public"."quizzes"("id","head_sha") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "quizzes" ADD CONSTRAINT "quizzes_pull_request_fk" FOREIGN KEY ("repository_id","pull_request_number") REFERENCES "public"."pull_requests"("repository_id","number") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "repositories" ADD CONSTRAINT "repositories_github_installation_id_github_installations_github_installation_id_fk" FOREIGN KEY ("github_installation_id") REFERENCES "public"."github_installations"("github_installation_id") ON DELETE restrict ON UPDATE cascade;--> statement-breakpoint
ALTER TABLE "sessions" ADD CONSTRAINT "sessions_github_user_id_users_github_user_id_fk" FOREIGN KEY ("github_user_id") REFERENCES "public"."users"("github_user_id") ON DELETE cascade ON UPDATE cascade;--> statement-breakpoint
CREATE INDEX "answers_attempt_idx" ON "answers" USING btree ("quiz_attempt_id");--> statement-breakpoint
CREATE INDEX "answers_question_idx" ON "answers" USING btree ("question_id");--> statement-breakpoint
CREATE INDEX "background_jobs_poll_idx" ON "background_jobs" USING btree ("status","available_at","created_at") WHERE "background_jobs"."status" in ('PENDING', 'FAILED');--> statement-breakpoint
CREATE INDEX "background_jobs_pull_request_idx" ON "background_jobs" USING btree ("repository_id","pull_request_number","created_at");--> statement-breakpoint
CREATE INDEX "comprehension_evidence_repository_concept_idx" ON "comprehension_evidence" USING btree ("repository_id","concept","created_at");--> statement-breakpoint
CREATE INDEX "comprehension_evidence_user_concept_idx" ON "comprehension_evidence" USING btree ("github_user_id","concept","created_at");--> statement-breakpoint
CREATE INDEX "github_check_runs_pr_head_idx" ON "github_check_runs" USING btree ("repository_id","pull_request_number","head_sha");--> statement-breakpoint
CREATE INDEX "github_check_runs_status_idx" ON "github_check_runs" USING btree ("status","updated_at");--> statement-breakpoint
CREATE INDEX "github_installations_account_idx" ON "github_installations" USING btree ("github_account_id","account_login");--> statement-breakpoint
CREATE INDEX "github_installations_status_idx" ON "github_installations" USING btree ("status");--> statement-breakpoint
CREATE INDEX "pull_requests_repository_state_idx" ON "pull_requests" USING btree ("repository_id","state","updated_at");--> statement-breakpoint
CREATE INDEX "pull_requests_repository_head_sha_idx" ON "pull_requests" USING btree ("repository_id","head_sha");--> statement-breakpoint
CREATE INDEX "questions_quiz_idx" ON "questions" USING btree ("quiz_id");--> statement-breakpoint
CREATE INDEX "questions_concepts_gin_idx" ON "questions" USING gin ("concepts");--> statement-breakpoint
CREATE INDEX "quiz_attempts_quiz_result_idx" ON "quiz_attempts" USING btree ("quiz_id","passed","score");--> statement-breakpoint
CREATE INDEX "quiz_attempts_user_completed_idx" ON "quiz_attempts" USING btree ("github_user_id","completed_at");--> statement-breakpoint
CREATE INDEX "quizzes_repository_pr_created_idx" ON "quizzes" USING btree ("repository_id","pull_request_number","created_at");--> statement-breakpoint
CREATE INDEX "quizzes_status_idx" ON "quizzes" USING btree ("status","updated_at");--> statement-breakpoint
CREATE INDEX "repositories_installation_idx" ON "repositories" USING btree ("github_installation_id");--> statement-breakpoint
CREATE INDEX "repositories_owner_name_idx" ON "repositories" USING btree ("owner","name");--> statement-breakpoint
CREATE UNIQUE INDEX "sessions_token_hash_unique" ON "sessions" USING btree ("token_hash");--> statement-breakpoint
CREATE UNIQUE INDEX "sessions_csrf_token_hash_unique" ON "sessions" USING btree ("csrf_token_hash");--> statement-breakpoint
CREATE INDEX "sessions_user_expires_idx" ON "sessions" USING btree ("github_user_id","expires_at");--> statement-breakpoint
CREATE INDEX "sessions_active_expiry_idx" ON "sessions" USING btree ("expires_at") WHERE "sessions"."revoked_at" is null;--> statement-breakpoint
CREATE INDEX "users_github_login_idx" ON "users" USING btree ("github_login");--> statement-breakpoint
CREATE INDEX "users_last_signed_in_at_idx" ON "users" USING btree ("last_signed_in_at");--> statement-breakpoint
CREATE INDEX "webhook_deliveries_status_received_idx" ON "webhook_deliveries" USING btree ("status","received_at");