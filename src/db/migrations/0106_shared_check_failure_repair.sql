-- Issue #1489: a shared check failure episode the CI agent blamed on the base branch
-- gets one SWARM repair card. `repair_claimed_at` is the once-only claim on filing it;
-- `repair_work_item_id` / `repair_task_id` name the card and the task its
-- Implementation runs as — read to exempt that task from the WIP limit and to keep
-- the repair's own pull request out of the episode it repairs.
ALTER TABLE "shared_check_failure_episodes" ADD COLUMN "repair_claimed_at" timestamp;--> statement-breakpoint
ALTER TABLE "shared_check_failure_episodes" ADD COLUMN "repair_work_item_id" text;--> statement-breakpoint
ALTER TABLE "shared_check_failure_episodes" ADD COLUMN "repair_task_id" text;
