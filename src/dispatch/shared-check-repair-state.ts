/**
 * What the dashboard shows of a shared check failure's base-branch repair
 * (issue #1493) — the `sharedCheckRepair` field `runs.getById` returns for the
 * episode's report run, and `runs.wip` for a holder whose latest run is that
 * report.
 *
 * Read from SWARM's own records only, never from the PM provider: the episode
 * row's repair columns (issues #1489 and #1490) and the runs of the repair task
 * they name. Pure — the reads live in `sharedCheckFailuresRepository`.
 *
 * - `exhausted` — the once-only report that the episode's repair attempts ran out
 *   was claimed (`repair_exhausted_reported_at`, issue #1490): SWARM stopped
 *   repairing and the base branch needs a person. Checked first, because the
 *   last failed attempt's task stays recorded (and may even have merged, as
 *   `still-failing-after-merge`); its card and pull request stay linked.
 * - `none` — no repair card is recorded and none was ever retried: the diagnoses
 *   did not blame the base branch, or filing the first card failed after its
 *   once-only claim (nothing retries that, so a claim alone never reads as in
 *   progress).
 * - `in-progress` between attempts — a failed attempt's successor was claimed
 *   (`repair_attempts` > 1) but its card is not recorded yet, so the active
 *   repair columns are cleared; nothing is linked until it is.
 * - `merged` — the base-branch-health sweep saw the repair's pull request merged
 *   (`repair_merged_at`, which also covers a repair a person merged by hand), or a
 *   Review run of the repair task recorded merge automation's `merged` outcome
 *   (`countMergedPullRequestsByRepository`'s merge fact), which can land before
 *   the sweep's next pass.
 * - `in-progress` — any other recorded repair, with the card and the pull request
 *   it produced linked once a run of the repair task recorded them.
 */

import { z } from 'zod';

export const SharedCheckRepairStateSchema = z.enum(['none', 'in-progress', 'merged', 'exhausted']);
export type SharedCheckRepairState = z.infer<typeof SharedCheckRepairStateSchema>;

/** The API/UI contract — Zod is the source of truth for this shape. */
export const SharedCheckRepairSchema = z.object({
	state: SharedCheckRepairStateSchema,
	/** The repair card, once a run of the repair task recorded its URL. */
	workItemUrl: z.string().optional(),
	/** The repair's pull request, once its Implementation recorded the one it opened. */
	prUrl: z.string().optional(),
});
export type SharedCheckRepair = z.infer<typeof SharedCheckRepairSchema>;

/** One run of an episode's repair task, as {@link sharedCheckRepairOf} reads it. */
export interface RepairTaskRun {
	phase: string;
	workItemUrl: string | null;
	producedPrUrl: string | null;
	reviewMergeOutcome: string | null;
}

/** An episode's recorded repair and the runs of its task, newest first. */
export interface SharedCheckRepairRecord {
	repairWorkItemId: string | null;
	repairTaskId: string | null;
	/** How many repair cards were claimed for the episode; the first claim makes it 1. */
	repairAttempts: number;
	/** When the sweep first saw the active repair's pull request merged. */
	repairMergedAt: Date | null;
	/** When the once-only repairs-exhausted report was claimed. */
	repairExhaustedReportedAt: Date | null;
	runs: readonly RepairTaskRun[];
}

/** The repair state of one episode. Pure. */
export function sharedCheckRepairOf(record: SharedCheckRepairRecord): SharedCheckRepair {
	const workItemUrl = record.runs.find((run) => run.workItemUrl)?.workItemUrl;
	const prUrl = record.runs.find((run) => run.producedPrUrl)?.producedPrUrl;
	const links = { ...(workItemUrl ? { workItemUrl } : {}), ...(prUrl ? { prUrl } : {}) };
	if (record.repairExhaustedReportedAt) return { state: 'exhausted', ...links };
	if (!record.repairWorkItemId || !record.repairTaskId) {
		return { state: record.repairAttempts > 1 ? 'in-progress' : 'none' };
	}
	const merged =
		record.repairMergedAt !== null ||
		record.runs.some((run) => run.phase === 'review' && run.reviewMergeOutcome === 'merged');
	return { state: merged ? 'merged' : 'in-progress', ...links };
}
