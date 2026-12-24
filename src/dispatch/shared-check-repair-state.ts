/**
 * What the dashboard shows of a shared check failure's base-branch repair
 * (issue #1493) — the `sharedCheckRepair` field `runs.getById` returns for the
 * episode's report run, and `runs.wip` for a holder whose latest run is that
 * report.
 *
 * Read from SWARM's own records only, never from the PM provider: the episode
 * row's repair columns (issue #1489) and the runs of the repair task they name.
 * Pure — the reads live in `sharedCheckFailuresRepository`.
 *
 * - `none` — no repair card is recorded on the episode: the diagnoses did not
 *   blame the base branch, or filing the card failed after its once-only claim
 *   (nothing retries that, so a claim alone never reads as in progress).
 * - `merged` — a Review run of the repair task recorded merge automation's
 *   `merged` outcome, the merge fact the rest of the runs read model keys on
 *   (`countMergedPullRequestsByRepository`). A repair a person merged by hand is
 *   not seen, and keeps reading as `in-progress`.
 * - `in-progress` — any other recorded repair, with the card and the pull request
 *   it produced linked once a run of the repair task recorded them.
 *
 * `exhausted` waits for the bounded repair attempts (issue #1490); until then an
 * abandoned repair also reads as `in-progress`.
 */

import { z } from 'zod';

export const SharedCheckRepairStateSchema = z.enum(['none', 'in-progress', 'merged']);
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
	runs: readonly RepairTaskRun[];
}

/** The repair state of one episode. Pure. */
export function sharedCheckRepairOf(record: SharedCheckRepairRecord): SharedCheckRepair {
	if (!record.repairWorkItemId || !record.repairTaskId) return { state: 'none' };
	const merged = record.runs.some(
		(run) => run.phase === 'review' && run.reviewMergeOutcome === 'merged',
	);
	const workItemUrl = record.runs.find((run) => run.workItemUrl)?.workItemUrl;
	const prUrl = record.runs.find((run) => run.producedPrUrl)?.producedPrUrl;
	return {
		state: merged ? 'merged' : 'in-progress',
		...(workItemUrl ? { workItemUrl } : {}),
		...(prUrl ? { prUrl } : {}),
	};
}
