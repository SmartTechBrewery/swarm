-- Issue #1491: while a shared check failure episode stands and the base has not moved,
-- SWARM re-runs the failing check on one representative affected head about 1 h, 3 h
-- and 6 h after the episode opened. `rerun_count` is the attempts claimed (the claim
-- is a conditional update on it), `last_rerun_at` / `rerun_pr_number` /
-- `rerun_head_sha` the latest request, `last_rerun_result` its verdict (`null` while
-- awaited). A passing re-run resolves the episode `rerun-passed`.
ALTER TABLE "shared_check_failure_episodes" ADD COLUMN "rerun_count" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "shared_check_failure_episodes" ADD COLUMN "last_rerun_at" timestamp;--> statement-breakpoint
ALTER TABLE "shared_check_failure_episodes" ADD COLUMN "rerun_head_sha" text;--> statement-breakpoint
ALTER TABLE "shared_check_failure_episodes" ADD COLUMN "rerun_pr_number" text;--> statement-breakpoint
ALTER TABLE "shared_check_failure_episodes" ADD COLUMN "last_rerun_result" text;