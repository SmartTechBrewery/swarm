import type { BadgeTone } from '@/components/ui/badge.js';

/**
 * What became of one worker update, in the words **every** surface uses for it (issue
 * #1510) — the Runs list badge, the run detail callout, and the Workers screen's
 * rollout readout. Before this, the run said "Completed" the instant the machine
 * reported `applied`, while the rollout said the same machine never came back.
 *
 * Stated rather than imported from `src/identity/worker-update-run.ts` — a browser
 * bundle does not pull in a server module — so keep the keys in step with
 * `WORKER_UPDATE_RUN_OUTCOMES` there. An unknown key answers `undefined`, and the
 * caller keeps its plain lifecycle wording rather than inventing one.
 */

/** One outcome's copy. */
export interface WorkerUpdateOutcomeCopy {
	label: string;
	tone: BadgeTone;
	/** One sentence a reader can take at face value, shown as a tooltip or beside the label. */
	description: string;
}

const OUTCOMES: Record<string, WorkerUpdateOutcomeCopy> = {
	restarting: {
		label: 'Restarting',
		tone: 'neutral',
		description:
			'It applied the update and is restarting — not confirmed until it comes back on the requested build.',
	},
	updated: {
		label: 'Updated',
		tone: 'positive',
		description: 'It came back on the requested build.',
	},
	'already-current': {
		label: 'Already current',
		tone: 'positive',
		description: 'It was already on the requested build, so nothing restarted.',
	},
	'never-came-back': {
		label: 'Never came back',
		tone: 'negative',
		description:
			'It applied the update and never came back, so whether it runs the requested build is unknown — look at this machine.',
	},
	failed: {
		label: 'Failed',
		tone: 'negative',
		description: 'The update failed or was refused — its message says why.',
	},
};

/** The copy for a run's `maintenanceOutcome`, or `undefined` for none or an unknown one. */
export function describeWorkerUpdateOutcome(
	outcome: string | null | undefined,
): WorkerUpdateOutcomeCopy | undefined {
	return outcome ? OUTCOMES[outcome] : undefined;
}

/** The machine's reported words that mean "applied, and restarting" (`RESTARTING_WORKER_UPDATE_STATUSES`). */
export function isRestartingReport(status: string | null | undefined): boolean {
	return status === 'applied' || status === 'adopted';
}
