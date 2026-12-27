/**
 * What became of one **worker-update run** (issue #1510) — the run-level answer to
 * "did this machine end up on the build it was asked for?", which is a different
 * question from the machine's own report.
 *
 * The daemon reports `applied` (or `adopted`) *before* it exits to restart, so that
 * report only proves the new build was selected. Completing the run on it is what let
 * the Runs list say **Completed** while the fleet rollout said the same machine never
 * came back. So the run now waits, exactly as a rollout member waits in `verifying`,
 * and settles on the come-back — or on giving up — rather than on the report.
 *
 * Stored in `runs.maintenance_outcome` as free `text` with this enum as the source of
 * truth, like the rollout vocabularies beside it (`./worker-update-rollout.ts`).
 * `null` is "the machine has not answered" — and also every row written before this
 * column existed, and a run settled without an answer (superseded, or reaped by the
 * stale sweep).
 *
 * - `restarting` — the machine reported `applied`/`adopted` and is restarting; not
 *   confirmed yet. The run stays `running`.
 * - `updated` — a daemon came back on the requested build. The run is `completed`.
 * - `already-current` — the machine was already on the requested build, so nothing
 *   restarted and the run completed straight away.
 * - `never-came-back` — it applied, and no daemon came back within the come-back
 *   window, so whether it runs the new build is unknown. The run is `failed`; a later
 *   come-back on the requested build still corrects it to `updated`.
 * - `failed` — the update itself failed or was refused (`failed`/`refused`/`declined`
 *   in the machine's own words), or a daemon came back on a build other than the one
 *   asked for. The run is `failed` and `error` says which.
 */

import { z } from 'zod';

export const WORKER_UPDATE_RUN_OUTCOMES = [
	'restarting',
	'updated',
	'already-current',
	'never-came-back',
	'failed',
] as const;
export const WorkerUpdateRunOutcomeSchema = z.enum(WORKER_UPDATE_RUN_OUTCOMES);
export type WorkerUpdateRunOutcome = z.infer<typeof WorkerUpdateRunOutcomeSchema>;

/**
 * How long a machine that applied may stay silent before the run — and a rollout
 * member alike — gives up on it (issue #1064). One number for both, so the run and
 * the rollout settle on the same fact; see `ABANDON_AFTER_MS` in
 * `../api/worker-update-rollout.ts` for why two minutes.
 */
export const WORKER_UPDATE_COME_BACK_WINDOW_MS = 120_000;

/** {@link WORKER_UPDATE_COME_BACK_WINDOW_MS} in the whole minutes operator-facing messages use. */
export const WORKER_UPDATE_COME_BACK_WINDOW_MINUTES = Math.round(
	WORKER_UPDATE_COME_BACK_WINDOW_MS / 60_000,
);

/**
 * The clause the rollout's member line and the run's error share for a machine that
 * applied and was never heard from again, so the two read as one story.
 */
export const NEVER_CAME_BACK_CLAUSE = `applied the update and never came back within ${WORKER_UPDATE_COME_BACK_WINDOW_MINUTES} minutes`;

/** The run's `error` for a machine that applied and never came back. */
export function neverCameBackRunError(target: string): string {
	return (
		`The machine ${NEVER_CAME_BACK_CLAUSE}, so whether it now runs ${target} is unknown. ` +
		'If it reconnects on that build later, this run is corrected to completed.'
	);
}

/** The run's `error` for a machine whose daemon came back on a build other than the one asked for. */
export function cameBackElsewhereRunError(target: string, commit: string): string {
	return `The machine applied the update but came back on ${commit}, not on ${target}.`;
}

/** The rollout member's line for a machine the rollout had given up on and that came back later. */
export const CAME_BACK_LATE_MESSAGE =
	'came back on the new build after the rollout had given up on it';
