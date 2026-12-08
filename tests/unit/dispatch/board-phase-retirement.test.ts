import { beforeEach, describe, expect, it, vi } from 'vitest';

import type {
	DispatchRow,
	listRetirableBoardDispatchesForTask as ListRetirable,
	retireWaitingDispatch as RetireWaiting,
} from '@/db/repositories/dispatchesRepository.js';
import type { listRunningBoardDrivenRunsForTask as ListRunning } from '@/db/repositories/runsRepository.js';
import type { requestRunCancellation as RequestCancellation } from '@/queue/cancellation.js';

vi.mock('@/db/repositories/dispatchesRepository.js', () => ({
	listRetirableBoardDispatchesForTask: vi.fn<typeof ListRetirable>(),
	retireWaitingDispatch: vi.fn<typeof RetireWaiting>(),
}));

vi.mock('@/db/repositories/runsRepository.js', () => ({
	listRunningBoardDrivenRunsForTask: vi.fn<typeof ListRunning>(),
}));

vi.mock('@/queue/cancellation.js', () => ({
	requestRunCancellation: vi.fn<typeof RequestCancellation>(),
}));

vi.mock('@/queue/producer.js', () => ({
	removePendingJobById: vi.fn<(jobId: string) => Promise<boolean>>(),
}));

// Only the deterministic id helper is needed, and it is pure — mocked rather than
// imported so the real module's BullMQ/Postgres imports stay out of a unit run.
vi.mock('@/dispatch/dispatcher.js', () => ({
	wakeJobId: (dispatch: { id: string; wakeSeq: number }) =>
		`dispatch_${dispatch.id}_w${dispatch.wakeSeq}`,
}));

import {
	listRetirableBoardDispatchesForTask,
	retireWaitingDispatch,
} from '@/db/repositories/dispatchesRepository.js';
import { listRunningBoardDrivenRunsForTask } from '@/db/repositories/runsRepository.js';
import {
	retireSupersededBoardPhases,
	terminateRunningBoardPhases,
} from '@/dispatch/board-phase-retirement.js';
import { requestRunCancellation } from '@/queue/cancellation.js';
import { removePendingJobById } from '@/queue/producer.js';

/** A waiting board-driven dispatch row, only the columns this module reads. */
function row(overrides: Partial<DispatchRow> = {}): DispatchRow {
	return {
		id: 'd-stale',
		wakeSeq: 3,
		phase: 'implementation',
		runId: 'run-stale',
		...overrides,
	} as DispatchRow;
}

const INPUT = {
	projectId: 'proj-1',
	taskId: '21',
	keepPhase: 'planning' as const,
	excludeDispatchId: 'd-current',
};

/**
 * Stage the waiting rows the read answers with, and make the settle echo the very
 * row it was asked about — so a test asserting on the wake-up job id is asserting
 * on that row's own `wakeSeq` rather than on a fixture default.
 */
function stage(rows: DispatchRow[]): void {
	vi.mocked(listRetirableBoardDispatchesForTask).mockResolvedValue(rows);
	vi.mocked(retireWaitingDispatch).mockImplementation(async (id) => {
		const found = rows.find((candidate) => candidate.id === id);
		return found ? { dispatch: found, runSettled: true } : null;
	});
}

beforeEach(() => {
	vi.mocked(listRetirableBoardDispatchesForTask).mockReset();
	vi.mocked(retireWaitingDispatch).mockReset();
	vi.mocked(removePendingJobById).mockReset().mockResolvedValue(true);
	stage([]);
});

describe('retireSupersededBoardPhases', () => {
	it('threads the card key, the phase to keep, and the asking dispatch into the read', async () => {
		expect(await retireSupersededBoardPhases(INPUT)).toBe(0);
		expect(listRetirableBoardDispatchesForTask).toHaveBeenCalledWith(
			'proj-1',
			'21',
			'planning',
			'd-current',
		);
		// Nothing waiting — no settle, no wake-up removal, nothing logged.
		expect(retireWaitingDispatch).not.toHaveBeenCalled();
		expect(removePendingJobById).not.toHaveBeenCalled();
	});

	// A column that starts no phase is the same rule, not a second one: the read is
	// asked for *every* waiting board phase of the task.
	it('passes an undefined keepPhase through for a column that starts no phase', async () => {
		await retireSupersededBoardPhases({ ...INPUT, keepPhase: undefined });
		expect(listRetirableBoardDispatchesForTask).toHaveBeenCalledWith(
			'proj-1',
			'21',
			undefined,
			'd-current',
		);
	});

	it('settles each waiting row and removes its wake-up under its own wake sequence', async () => {
		stage([row({ id: 'd-1', wakeSeq: 0 }), row({ id: 'd-2', wakeSeq: 7 })]);

		expect(await retireSupersededBoardPhases(INPUT)).toBe(2);
		expect(vi.mocked(retireWaitingDispatch).mock.calls.map(([id]) => id)).toEqual(['d-1', 'd-2']);
		expect(vi.mocked(removePendingJobById).mock.calls.map(([id]) => id)).toEqual([
			'dispatch_d-1_w0',
			'dispatch_d-2_w7',
		]);
	});

	// Issue #1482: the operator dropped that queued work, so its run is recorded as
	// canceled by a board move — not left to read as a failure.
	it('records each retirement as a board-move cancellation', async () => {
		stage([row({ id: 'd-1' })]);

		await retireSupersededBoardPhases({ ...INPUT, keepPhase: undefined });
		expect(retireWaitingDispatch).toHaveBeenCalledWith(
			'd-1',
			expect.stringContaining('Retired — the board card moved to a status that starts no phase'),
			{ source: 'board-move', requestedAt: expect.any(String) },
		);
	});

	// The conditional cancel losing means a worker claimed the dispatch in between —
	// it is executing now, so it is neither counted nor stripped of its wake-up.
	it('counts out a row that was claimed between the read and the settle', async () => {
		stage([row({ id: 'd-claimed' }), row({ id: 'd-waiting' })]);
		// The conditional cancel loses for the one a worker took.
		const settle = vi.mocked(retireWaitingDispatch).getMockImplementation();
		vi.mocked(retireWaitingDispatch).mockImplementation(async (id, reason) =>
			id === 'd-claimed' ? null : ((await settle?.(id, reason)) ?? null),
		);

		expect(await retireSupersededBoardPhases(INPUT)).toBe(1);
		expect(vi.mocked(removePendingJobById).mock.calls.map(([id]) => id)).toEqual([
			'dispatch_d-waiting_w3',
		]);
	});

	it('keeps retiring the remaining rows when a wake-up removal rejects', async () => {
		stage([row({ id: 'd-1' }), row({ id: 'd-2' })]);
		vi.mocked(removePendingJobById).mockRejectedValue(new Error('redis down'));

		expect(await retireSupersededBoardPhases(INPUT)).toBe(2);
	});

	// Fail-open: the failure direction is "a stale phase survives", which is what
	// happened before this rule existed — never failing an otherwise-good dispatch.
	it('swallows a read failure and reports nothing retired', async () => {
		vi.mocked(listRetirableBoardDispatchesForTask).mockRejectedValue(new Error('db down'));
		expect(await retireSupersededBoardPhases(INPUT)).toBe(0);
	});

	it('swallows a settle failure and reports nothing retired', async () => {
		stage([row()]);
		vi.mocked(retireWaitingDispatch).mockRejectedValue(new Error('deadlock'));
		expect(await retireSupersededBoardPhases(INPUT)).toBe(0);
	});

	describe('the reason recorded on the retired dispatch and its run', () => {
		async function reasonFor(keepPhase: 'planning' | undefined): Promise<string> {
			stage([row({ id: 'd-1', phase: 'implementation' })]);
			await retireSupersededBoardPhases({ ...INPUT, keepPhase });
			return vi.mocked(retireWaitingDispatch).mock.calls[0][1];
		}

		it('names both the retired phase and the one the column now asks for', async () => {
			const reason = await reasonFor('planning');
			expect(reason).toContain('Implementation');
			expect(reason).toContain('Planning');
		});

		it('says the column starts no phase when it does not', async () => {
			const reason = await reasonFor(undefined);
			expect(reason).toContain('starts no phase');
			expect(reason).toContain('Implementation');
		});

		// ai/RULES.md §2: shared code speaks the canonical phase vocabulary, never a
		// board's own column names.
		it('carries no board-native status vocabulary', async () => {
			for (const reason of [await reasonFor('planning'), await reasonFor(undefined)]) {
				expect(reason).not.toMatch(/ToDo|Backlog|In progress|In review|Done|Ready/i);
			}
		});
	});
});

describe('terminateRunningBoardPhases (issue #1451)', () => {
	const TERMINATE = { projectId: 'proj-1', repository: 'acme/app', taskId: '21' };

	beforeEach(() => {
		vi.mocked(listRunningBoardDrivenRunsForTask).mockReset().mockResolvedValue([]);
		vi.mocked(requestRunCancellation).mockReset().mockResolvedValue(undefined);
	});

	it('requests Terminate for every running board-driven run, with the Backlog origin', async () => {
		vi.mocked(listRunningBoardDrivenRunsForTask).mockResolvedValue([
			{ id: 'run-plan', phase: 'planning' },
			{ id: 'run-impl', phase: 'implementation' },
		]);

		expect(await terminateRunningBoardPhases(TERMINATE)).toBe(2);

		expect(listRunningBoardDrivenRunsForTask).toHaveBeenCalledWith('proj-1', 'acme/app', '21');
		expect(requestRunCancellation).toHaveBeenCalledTimes(2);
		expect(requestRunCancellation).toHaveBeenCalledWith(
			'run-plan',
			{ source: 'board-backlog', requestedAt: expect.any(String) },
			{ action: 'terminate', projectId: 'proj-1', taskId: '21', phase: 'planning' },
		);
		expect(requestRunCancellation).toHaveBeenCalledWith(
			'run-impl',
			{ source: 'board-backlog', requestedAt: expect.any(String) },
			{ action: 'terminate', projectId: 'proj-1', taskId: '21', phase: 'implementation' },
		);
	});

	it('requests nothing when no board-driven phase is running', async () => {
		expect(await terminateRunningBoardPhases(TERMINATE)).toBe(0);
		expect(requestRunCancellation).not.toHaveBeenCalled();
	});

	it('a failed request for one run still requests the others', async () => {
		vi.mocked(listRunningBoardDrivenRunsForTask).mockResolvedValue([
			{ id: 'run-a', phase: 'planning' },
			{ id: 'run-b', phase: 'implementation' },
		]);
		vi.mocked(requestRunCancellation).mockRejectedValueOnce(new Error('redis down'));

		expect(await terminateRunningBoardPhases(TERMINATE)).toBe(1);
		expect(requestRunCancellation).toHaveBeenCalledTimes(2);
		expect(vi.mocked(requestRunCancellation).mock.calls[1][0]).toBe('run-b');
	});

	it('fails open on a failed read', async () => {
		vi.mocked(listRunningBoardDrivenRunsForTask).mockRejectedValue(new Error('db down'));

		await expect(terminateRunningBoardPhases(TERMINATE)).resolves.toBe(0);
		expect(requestRunCancellation).not.toHaveBeenCalled();
	});
});
