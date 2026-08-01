ALTER TABLE "github_installations" ADD COLUMN "github_updated_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "pull_requests" ADD COLUMN "github_updated_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "repositories" ADD COLUMN "access_revoked_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "repositories" ADD COLUMN "access_updated_at" timestamp with time zone;--> statement-breakpoint
CREATE INDEX "repositories_installation_access_idx" ON "repositories" USING btree ("github_installation_id","access_revoked_at");