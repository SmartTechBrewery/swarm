-- Issue #1492: a shared check failure episode records the failure it opened on — the
-- #1474 signature (the check's latest attempt and first failed step) of the head whose
-- sighting opened it. A head failing the same check in a different step is not absorbed
-- into the episode and is judged per head again. Nullable with no backfill: NULL means
-- "no signature", so existing episodes keep absorbing every head of their check.
ALTER TABLE "shared_check_failure_episodes" ADD COLUMN "failure_signature" jsonb;
