-- Issue #1488: a completed Respond-to-CI `no-fix` run records what SWARM's CI agent
-- found — the cause it attributed the failure to, the failing tests and its
-- explanation, keyed on the head it was dispatched on. Read back by the once-only
-- shared-check-failure report. Nullable with no backfill: NULL for every other phase,
-- every `fixed` run, every failed attempt and every pre-existing row.
ALTER TABLE "runs" ADD COLUMN "ci_diagnosis" jsonb;
