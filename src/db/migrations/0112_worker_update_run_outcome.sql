-- Issue #1510: a worker-update run no longer completes on the machine's `applied`
-- report, which is sent before the daemon exits to restart. It stays running until a
-- daemon comes back on the requested build, and records what became of the request
-- (`maintenance_outcome`), when the restart was reported (the instant the come-back
-- window is measured from) and the commit it was moving off. Nothing is backfilled:
-- a run settled before this change keeps the status it was given.
ALTER TABLE "runs" ADD COLUMN "maintenance_outcome" text;--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "maintenance_reported_at" timestamp;--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "maintenance_previous_commit" text;