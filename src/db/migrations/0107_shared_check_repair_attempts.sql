-- Issue #1490: bound a shared check failure episode's base-branch repairs. `repair_attempts`
-- counts the repair cards filed, `repair_history` keeps each failed attempt and how it
-- ended, `repair_merged_at` is when the sweep first saw the active attempt's pull request
-- merged, and `repair_exhausted_reported_at` is the once-only claim on the report written
-- when the last permitted attempt fails. An episode whose repair was already claimed
-- (issue #1489) has filed its first card, so it starts at one attempt.
ALTER TABLE "shared_check_failure_episodes" ADD COLUMN "repair_attempts" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "shared_check_failure_episodes" ADD COLUMN "repair_history" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "shared_check_failure_episodes" ADD COLUMN "repair_merged_at" timestamp;--> statement-breakpoint
ALTER TABLE "shared_check_failure_episodes" ADD COLUMN "repair_exhausted_reported_at" timestamp;--> statement-breakpoint
UPDATE "shared_check_failure_episodes" SET "repair_attempts" = 1 WHERE "repair_claimed_at" IS NOT NULL;
