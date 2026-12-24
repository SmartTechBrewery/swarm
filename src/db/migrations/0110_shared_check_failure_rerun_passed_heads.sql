-- Issue #1491: after a spaced re-run passes, every other affected head has the check
-- re-run once as its operator. `rerun_passed_heads` holds the `<prNumber>:<headSha>`
-- key of each head whose re-run was requested — the once-only claim per head, so a
-- pass retrying an unsettled head never re-runs a head an earlier pass already re-ran.
ALTER TABLE "shared_check_failure_episodes" ADD COLUMN "rerun_passed_heads" jsonb DEFAULT '[]'::jsonb NOT NULL;