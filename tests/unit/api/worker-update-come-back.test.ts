import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Issue #1510 — a worker-update run is settled on what became of the machine, not on
 * the `applied` it reported before restarting. The seam under test is every read and
 * write the decision makes: the runs waiting on a come-back, the machine's declared
 * build, its live lease, the run write and the rollout-member correction. All mocked,
 * because what this module decides is *which* verdict each run gets; the SQL guards
 * behind the writes are pinned in `tests/integration/db/runsRepository.test.ts`.
 */
const {
	listOverdueRestartingWorkerUpdateRuns,
	listWorkerUpdateRunsAwaitingComeBack,
	settleWorkerUpdateComeBack,
} = vi.hoisted(() => ({
	listOverdueRestartingWorkerUpdateRuns: vi.fn(),
	listWorkerUpdateRunsAwaitingComeBack: vi.fn(),
	settleWorkerUpdateComeBack: vi.fn(),
}));
const { reviseAbandonedMembers } = vi.hoisted(() => ({ reviseAbandonedMembers: vi.fn() }));
const { getWorker } = vi.hoisted(() => ({ getWorker: vi.fn() }));
const { getLiveSessionForWorker } = vi.hoisted(() => ({ getLiveSessionForWorker: vi.fn() }));

vi.mock('@/db/repositories/runsRepository.js', () => ({
	listOverdueRestartingWorkerUpdateRuns,
	listWorkerUpdateRunsAwaitingComeBack,
	settleWorkerUpdateComeBack,
}));
vi.mock('@/db/repositories/workerUpdateRolloutsRepository.js', () => ({
	reviseAbandonedMembers,
}));
vi.mock('@/identity/worker-service.js', () => ({ getWorker }));
vi.mock('@/identity/worker-session-service.js', () => ({ getLiveSessionForWorker }));
// The rollout's own give-up line is the one thing read from it — the real constant,
// so a reworded rollout message cannot silently stop matching the correction.
vi.mock('@/api/worker-update-rollout.js', async () => {
	const { NEVER_CAME_BACK_CLAUSE } = await import('@/identity/worker-update-run.js');
	return {
		NEVER_CAME_BACK_MESSAGE: `${NEVER_CAME_BACK_CLAUSE}, so the rollout gave up on it and carried on`,
	};
});

import {
	confirmWorkerUpdateComeBack,
	decideRunComeBack,
	giveUpOnSilentWorkerUpdates,
} from '@/api/worker-update-come-back.js';
import type { WorkerUpdateComeBackRun } from '@/db/repositories/runsRepository.js';

const WORKER_ID = '11111111-1111-4111-8111-111111111111';
const RUN_ID = '22222222-2222-4222-8222-222222222222';
const REQUEST_ID = '33333333-3333-4333-8333-333333333333';
const OLD_COMMIT = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const NEW_COMMIT = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
const REPORTED_AT = new Date('2026-12-27T10:00:00Z');
const NOW = new Date('2026-12-27T10:05:00Z');

function restartingRun(overrides: Partial<WorkerUpdateComeBackRun> = {}): WorkerUpdateComeBackRun {
	return {
		id: RUN_ID,
		workerId: WORKER_ID,
		status: 'running',
		maintenanceRequestId: REQUEST_ID,
		maintenanceTarget: NEW_COMMIT,
		maintenanceOutcome: 'restarting',
		maintenanceReportedAt: REPORTED_AT,
		maintenancePreviousCommit: OLD_COMMIT,
		...overrides,
	};
}

function givenUpRun(overrides: Partial<WorkerUpdateComeBackRun> = {}): WorkerUpdateComeBackRun {
	return restartingRun({ status: 'failed', maintenanceOutcome: 'never-came-back', ...overrides });
}

function onBuild(commit: string) {
	return { build: { commit, dirty: false } };
}

/** A lease the new daemon took after the machine reported. */
const FRESH_LEASE = { acquiredAt: new Date('2026-12-27T10:00:40Z') };
/** A lease the reporting daemon still held — or an old-build reconnect before the report. */
const OLD_LEASE = { acquiredAt: new Date('2026-12-27T09:00:00Z') };

beforeEach(() => {
	for (const mock of [
		listOverdueRestartingWorkerUpdateRuns,
		listWorkerUpdateRunsAwaitingComeBack,
		settleWorkerUpdateComeBack,
		reviseAbandonedMembers,
		getWorker,
		getLiveSessionForWorker,
	]) {
		mock.mockReset();
	}
	settleWorkerUpdateComeBack.mockResolvedValue(true);
	reviseAbandonedMembers.mockResolvedValue(0);
});

describe('decideRunComeBack (issue #1510)', () => {
	it('reads a fresh lease on the requested commit as updated', () => {
		expect(decideRunComeBack(restartingRun(), onBuild(NEW_COMMIT), FRESH_LEASE)).toEqual({
			outcome: 'updated',
		});
	});

	it('says nothing while the only lease predates the report', () => {
		// The daemon reports, then releases and exits — a lease from before that instant
		// is the old process, never the come-back (issue #1071).
		expect(decideRunComeBack(restartingRun(), onBuild(NEW_COMMIT), OLD_LEASE)).toBeUndefined();
		expect(decideRunComeBack(restartingRun(), onBuild(NEW_COMMIT), undefined)).toBeUndefined();
	});

	it('fails a run whose machine came back on another commit, naming it', () => {
		expect(decideRunComeBack(restartingRun(), onBuild(OLD_COMMIT), FRESH_LEASE)).toEqual({
			outcome: 'failed',
			error: expect.stringContaining(`came back on ${OLD_COMMIT}, not on ${NEW_COMMIT}`),
		});
	});

	it('judges a branch target by whether the commit moved off the one it reported from', () => {
		const branch = restartingRun({ maintenanceTarget: 'main' });
		expect(decideRunComeBack(branch, onBuild(NEW_COMMIT), FRESH_LEASE)).toEqual({
			outcome: 'updated',
		});
		expect(decideRunComeBack(branch, onBuild(OLD_COMMIT), FRESH_LEASE)).toMatchObject({
			outcome: 'failed',
		});
	});

	it('decides a commit target by the rollout moved-off test, not by an exact match', () => {
		// A dirty build, or a moved commit that does not prefix the target, is what the
		// rollout settles `done` (`decideComeBack`'s `buildMoved`). The run must read the
		// same machine the same way, or the two views disagree again.
		expect(
			decideRunComeBack(
				restartingRun(),
				{ build: { commit: NEW_COMMIT, dirty: true } },
				FRESH_LEASE,
			),
		).toEqual({ outcome: 'updated' });
		expect(
			decideRunComeBack(
				restartingRun(),
				onBuild('cccccccccccccccccccccccccccccccccccccccc'),
				FRESH_LEASE,
			),
		).toEqual({ outcome: 'updated' });
		expect(
			decideRunComeBack(
				restartingRun(),
				{ build: { commit: OLD_COMMIT, dirty: true } },
				FRESH_LEASE,
			),
		).toMatchObject({ outcome: 'failed' });
	});

	it('lets the lease stand alone where no build was declared on either side', () => {
		const unknown = restartingRun({ maintenanceTarget: 'main', maintenancePreviousCommit: null });
		expect(decideRunComeBack(unknown, { build: null }, FRESH_LEASE)).toEqual({
			outcome: 'updated',
		});
	});

	it('leaves a given-up run alone when the machine came back on the wrong build', () => {
		expect(decideRunComeBack(givenUpRun(), onBuild(OLD_COMMIT), FRESH_LEASE)).toBeUndefined();
	});
});

describe('confirmWorkerUpdateComeBack — the handshake (issue #1510)', () => {
	it('completes the run of a machine that came back on the requested build', async () => {
		listWorkerUpdateRunsAwaitingComeBack.mockResolvedValue([restartingRun()]);
		getWorker.mockResolvedValue(onBuild(NEW_COMMIT));
		getLiveSessionForWorker.mockResolvedValue(FRESH_LEASE);

		await confirmWorkerUpdateComeBack(WORKER_ID, NOW);

		expect(settleWorkerUpdateComeBack).toHaveBeenCalledWith(
			{ runId: RUN_ID },
			{ outcome: 'updated' },
		);
	});

	it('corrects a run — and the rollout member — given up on before the machine came back', async () => {
		listWorkerUpdateRunsAwaitingComeBack.mockResolvedValue([givenUpRun()]);
		getWorker.mockResolvedValue(onBuild(NEW_COMMIT));
		getLiveSessionForWorker.mockResolvedValue(FRESH_LEASE);
		reviseAbandonedMembers.mockResolvedValue(1);

		await confirmWorkerUpdateComeBack(WORKER_ID, NOW);

		expect(settleWorkerUpdateComeBack).toHaveBeenCalledWith(
			{ runId: RUN_ID },
			{ outcome: 'updated' },
		);
		expect(reviseAbandonedMembers).toHaveBeenCalledWith(
			REQUEST_ID,
			'applied the update and never came back within 2 minutes, so the rollout gave up on it and carried on',
			{
				state: 'done',
				message: 'came back on the new build after the rollout had given up on it',
				settledAt: NOW,
			},
		);
	});

	it('does nothing on a reconnect that is not a come-back', async () => {
		listWorkerUpdateRunsAwaitingComeBack.mockResolvedValue([restartingRun()]);
		getWorker.mockResolvedValue(onBuild(OLD_COMMIT));
		getLiveSessionForWorker.mockResolvedValue(OLD_LEASE);

		await confirmWorkerUpdateComeBack(WORKER_ID, NOW);

		expect(settleWorkerUpdateComeBack).not.toHaveBeenCalled();
		expect(reviseAbandonedMembers).not.toHaveBeenCalled();
	});

	it('reads nothing more for a machine with no run waiting', async () => {
		listWorkerUpdateRunsAwaitingComeBack.mockResolvedValue([]);

		await confirmWorkerUpdateComeBack(WORKER_ID, NOW);

		expect(getWorker).not.toHaveBeenCalled();
		expect(settleWorkerUpdateComeBack).not.toHaveBeenCalled();
	});
});

describe('giveUpOnSilentWorkerUpdates — the tick (issue #1510)', () => {
	it('asks only for runs reported longer ago than the come-back window', async () => {
		listOverdueRestartingWorkerUpdateRuns.mockResolvedValue([]);

		await giveUpOnSilentWorkerUpdates(NOW);

		expect(listOverdueRestartingWorkerUpdateRuns).toHaveBeenCalledWith(
			new Date(NOW.getTime() - 120_000),
		);
	});

	it('gives up on a machine that applied and never came back, in the rollout’s words', async () => {
		// The single-machine case: no rollout is involved, and the run still reaches a
		// truthful final status of its own.
		listOverdueRestartingWorkerUpdateRuns.mockResolvedValue([restartingRun()]);
		getWorker.mockResolvedValue(onBuild(OLD_COMMIT));
		getLiveSessionForWorker.mockResolvedValue(undefined);

		await giveUpOnSilentWorkerUpdates(NOW);

		expect(settleWorkerUpdateComeBack).toHaveBeenCalledWith(
			{ runId: RUN_ID },
			{
				outcome: 'never-came-back',
				error: expect.stringMatching(
					new RegExp(
						`applied the update and never came back within 2 minutes, so whether it now runs ${NEW_COMMIT} is unknown`,
					),
				),
			},
		);
		expect(reviseAbandonedMembers).not.toHaveBeenCalled();
	});

	it('settles a machine that is in fact back, should its handshake hook have missed it', async () => {
		listOverdueRestartingWorkerUpdateRuns.mockResolvedValue([restartingRun()]);
		getWorker.mockResolvedValue(onBuild(NEW_COMMIT));
		getLiveSessionForWorker.mockResolvedValue(FRESH_LEASE);

		await giveUpOnSilentWorkerUpdates(NOW);

		expect(settleWorkerUpdateComeBack).toHaveBeenCalledWith(
			{ runId: RUN_ID },
			{ outcome: 'updated' },
		);
	});

	it('carries on past a run it cannot settle', async () => {
		const other = restartingRun({ id: '44444444-4444-4444-8444-444444444444' });
		listOverdueRestartingWorkerUpdateRuns.mockResolvedValue([restartingRun(), other]);
		getWorker.mockRejectedValueOnce(new Error('boom')).mockResolvedValue(onBuild(OLD_COMMIT));
		getLiveSessionForWorker.mockResolvedValue(undefined);

		await giveUpOnSilentWorkerUpdates(NOW);

		expect(settleWorkerUpdateComeBack).toHaveBeenCalledTimes(1);
		expect(settleWorkerUpdateComeBack).toHaveBeenCalledWith(
			{ runId: other.id },
			expect.objectContaining({ outcome: 'never-came-back' }),
		);
	});
});
