DO $$
BEGIN
	IF EXISTS (
		SELECT 1
		FROM "github_check_runs"
		GROUP BY "repository_id", "pull_request_number", "head_sha"
		HAVING count(*) > 1
	) THEN
		RAISE EXCEPTION 'github_check_runs contains duplicate immutable intents; reconcile them before migration';
	END IF;
END
$$;--> statement-breakpoint
ALTER TABLE "github_check_runs" ALTER COLUMN "github_check_run_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "github_check_runs" ADD COLUMN "external_id" varchar(255);--> statement-breakpoint
ALTER TABLE "github_check_runs" ADD COLUMN "claim_generation" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "github_check_runs" ADD COLUMN "lease_owner" varchar(255);--> statement-breakpoint
ALTER TABLE "github_check_runs" ADD COLUMN "lease_expires_at" timestamp with time zone;--> statement-breakpoint
UPDATE "github_check_runs" AS "check_run"
SET "external_id" = 'cognitive-review:v1:'
	|| "repository"."github_repository_id"::text
	|| ':'
	|| "pull_request"."github_pull_request_id"::text
	|| ':'
	|| "check_run"."head_sha"
FROM "repositories" AS "repository"
JOIN "pull_requests" AS "pull_request"
	ON "pull_request"."repository_id" = "repository"."id"
WHERE "check_run"."repository_id" = "repository"."id"
	AND "check_run"."pull_request_number" = "pull_request"."number";--> statement-breakpoint
ALTER TABLE "github_check_runs" ALTER COLUMN "external_id" SET NOT NULL;--> statement-breakpoint
CREATE INDEX "github_check_runs_unfulfilled_lease_idx" ON "github_check_runs" USING btree ("lease_expires_at","created_at") WHERE "github_check_runs"."github_check_run_id" is null;--> statement-breakpoint
ALTER TABLE "github_check_runs" ADD CONSTRAINT "github_check_runs_external_id_unique" UNIQUE("external_id");--> statement-breakpoint
ALTER TABLE "github_check_runs" ADD CONSTRAINT "github_check_runs_intent_unique" UNIQUE("repository_id","pull_request_number","head_sha");--> statement-breakpoint
ALTER TABLE "github_check_runs" ADD CONSTRAINT "github_check_runs_claim_generation_nonnegative" CHECK ("github_check_runs"."claim_generation" >= 0);--> statement-breakpoint
ALTER TABLE "github_check_runs" ADD CONSTRAINT "github_check_runs_lease_pair" CHECK (("github_check_runs"."lease_owner" is null) = ("github_check_runs"."lease_expires_at" is null));--> statement-breakpoint
ALTER TABLE "github_check_runs" ADD CONSTRAINT "github_check_runs_unfulfilled_state" CHECK ("github_check_runs"."github_check_run_id" is not null or (
        "github_check_runs"."status" = 'queued'
        and "github_check_runs"."conclusion" is null
        and "github_check_runs"."started_at" is null
        and "github_check_runs"."completed_at" is null
      ));--> statement-breakpoint
ALTER TABLE "github_check_runs" ADD CONSTRAINT "github_check_runs_fulfilled_unleased" CHECK ("github_check_runs"."github_check_run_id" is null or (
        "github_check_runs"."lease_owner" is null and "github_check_runs"."lease_expires_at" is null
      ));
