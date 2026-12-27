/**
 * Settle a **worker-update run** on what actually became of the machine, not on what
 * it said before it restarted (issue #1510).
 *
 * The daemon reports `applied` (or `adopted`) and only then releases its session and
 * exits to restart, so that report proves the new build was selected and nothing
 * more. `settleWorkerUpdateRun` therefore leaves the run `running` as `restarting`,
 * and this module decides the rest from the two facts a rollout member's come-back is
 * already decided from (`decideComeBack`, `./worker-update-rollout.ts`):
 *
 * - **came back** — a lease taken *after* the report (issue #1071: an earlier one is
 *   the old daemon, or an old-build reconnect), and the build it declares is the one
 *   asked for. The run completes as `updated`.
 * - **came back elsewhere** — such a lease, on a build whose commit never moved off
 *   the one it reported from. The run fails, naming the build it came back on.
 * - **never came back** — no such lease within the come-back window. The run fails as
 *   `never-came-back`, in the words the rollout uses for the same machine.
 *
 * And one correction: a machine given up on that **later** reconnects on the requested
 * build is updated after all, so its run is completed and any rollout member that gave
 * up on the same request reads `done` — rather than both keeping a failure that is no
 * longer true.
 *
 * It runs from the events the rollout already advances on — a machine's handshake
 * (the come-back itself) and the periodic tick (the give-up, and a safety net for a
 * handshake hook that failed) — via `../router/worker-rollout-advance.ts`. That is
 * also what gives an update requested for one machine, outside any rollout, a final
 * status of its own: nothing here reads a rollout to decide a run.
 */

import {
	listOverdueRestartingWorkerUpdateRuns,
	listWorkerUpdateRunsAwaitingComeBack,
	settleWorkerUpdateComeBack,
	type WorkerUpdateComeBackRun,
	type WorkerUpdateComeBackVerdict,
} from '../db/repositories/runsRepository.js';
import { reviseAbandonedMembers } from '../db/repositories/workerUpdateRolloutsRepository.js';
import type { Worker } from '../identity/worker.js';
import { getWorker } from '../identity/worker-service.js';
import { getLiveSessionForWorker, type WorkerSession } from '../identity/worker-session-service.js';
import {
	CAME_BACK_LATE_MESSAGE,
	cameBackElsewhereRunError,
	neverCameBackRunError,
	WORKER_UPDATE_COME_BACK_WINDOW_MS,
} from '../identity/worker-update-run.js';
import { describeError } from '../lib/errors.js';
import { logger } from '../lib/logger.js';
import { NEVER_CAME_BACK_MESSAGE } from './worker-update-rollout.js';

/**
 * What a reconnect says about one restart-reported run, or `undefined` when it says
 * nothing yet: no live session, or one taken before the report.
 *
 * "On the requested build" is the rollout's own test, `decideComeBack`'s `buildMoved`
 * (`./worker-update-rollout.ts`): the declared commit has moved off the one the machine
 * reported from. It is deliberately not `buildIsOnTarget`, which also fails a `dirty`
 * build or one that does not prefix-match a commit target — the rollout settles such a
 * machine `done`, and a run that failed beside it would be the contradiction issue
 * #1510 removed. Where either side declared no build, the fresh lease stands alone,
 * exactly as the rollout decides a member whose build nobody recorded.
 *
 * A come-back elsewhere only fails a run still waiting: one already given up on stays
 * as it is, because it is no more updated than it was.
 */
export function decideRunComeBack(
	run: WorkerUpdateComeBackRun,
	worker: Pick<Worker, 'build'>,
	session: Pick<WorkerSession, 'acquiredAt'> | undefined,
): WorkerUpdateComeBackVerdict | undefined {
	const reportedAt = run.maintenanceReportedAt;
	if (!session?.acquiredAt || !reportedAt) return undefined;
	if (session.acquiredAt.getTime() <= reportedAt.getTime()) return undefined;

	const target = run.maintenanceTarget ?? '';
	const buildMoved =
		worker.build && run.maintenancePreviousCommit
			? worker.build.commit !== run.maintenancePreviousCommit
			: undefined;
	if (buildMoved !== false) return { outcome: 'updated' };
	if (run.status !== 'running') return undefined;
	return {
		outcome: 'failed',
		error: cameBackElsewhereRunError(target, worker.build?.commit ?? 'an undeclared build'),
	};
}

/**
 * Write one verdict, and — when it says the machine is updated — correct any rollout
 * member that gave up on the same request.
 *
 * The member correction is made whether or not this run had been given up on itself:
 * the run's own give-up and the rollout's are two writes on two connections — the run
 * commits at once, the member only when the advance pass that gave up on it commits —
 * so a come-back can land between them in either order. `reviseAbandonedMembers` takes
 * the rollout lock that pass holds before it looks for the give-up, so it waits for an
 * uncommitted one and corrects it; a pass that starts after it sees this lease and
 * never gives up. The correction is guarded to members still failed with the rollout's
 * own give-up line, so it is a no-op everywhere else.
 */
async function applyVerdict(
	run: WorkerUpdateComeBackRun,
	verdict: WorkerUpdateComeBackVerdict,
	now: Date,
): Promise<void> {
	const settled = await settleWorkerUpdateComeBack({ runId: run.id }, verdict);
	if (settled) {
		logger.info('worker update: settled the run on the machine coming back (or not)', {
			runId: run.id,
			workerId: run.workerId,
			target: run.maintenanceTarget,
			outcome: verdict.outcome,
			late: run.status === 'failed',
		});
	}
	if (verdict.outcome !== 'updated' || !run.maintenanceRequestId) return;
	const revised = await reviseAbandonedMembers(run.maintenanceRequestId, NEVER_CAME_BACK_MESSAGE, {
		state: 'done',
		message: CAME_BACK_LATE_MESSAGE,
		settledAt: now,
	});
	if (revised > 0) {
		logger.info('fleet update: a machine the rollout gave up on came back on the new build', {
			workerId: run.workerId,
			requestId: run.maintenanceRequestId,
			members: revised,
		});
	}
}

/**
 * Settle every worker-update run of this machine that its reconnect answers — the
 * handshake half (issue #1510). A no-op for a machine with nothing restarting and
 * nothing given up on, which is one indexed read.
 */
export async function confirmWorkerUpdateComeBack(
	workerId: string,
	now: Date = new Date(),
): Promise<void> {
	const runs = await listWorkerUpdateRunsAwaitingComeBack(workerId);
	if (runs.length === 0) return;
	const [worker, session] = await Promise.all([
		getWorker(workerId),
		getLiveSessionForWorker(workerId),
	]);
	if (!worker) return;
	for (const run of runs) {
		const verdict = decideRunComeBack(run, worker, session);
		if (verdict) await applyVerdict(run, verdict, now);
	}
}

/**
 * Settle every run whose machine reported a restart more than the come-back window
 * ago — the tick half (issue #1510). A machine that is back on the requested build is
 * settled as such (its handshake hook may have failed); every other one is given up
 * on as never having come back. Each run is settled on its own, so one that cannot be
 * read does not hold up the rest.
 */
export async function giveUpOnSilentWorkerUpdates(now: Date = new Date()): Promise<void> {
	let overdue: WorkerUpdateComeBackRun[];
	try {
		overdue = await listOverdueRestartingWorkerUpdateRuns(
			new Date(now.getTime() - WORKER_UPDATE_COME_BACK_WINDOW_MS),
		);
	} catch (err) {
		logger.error('worker update: could not read the runs waiting on a come-back (continuing)', {
			error: describeError(err),
		});
		return;
	}
	for (const run of overdue) {
		try {
			const [worker, session] = run.workerId
				? await Promise.all([getWorker(run.workerId), getLiveSessionForWorker(run.workerId)])
				: [undefined, undefined];
			const verdict = (worker && decideRunComeBack(run, worker, session)) ?? {
				outcome: 'never-came-back' as const,
				error: neverCameBackRunError(run.maintenanceTarget ?? 'the requested build'),
			};
			await applyVerdict(run, verdict, now);
		} catch (err) {
			logger.warn('worker update: settling a run waiting on a come-back failed — continuing', {
				runId: run.id,
				error: describeError(err),
			});
		}
	}
}
