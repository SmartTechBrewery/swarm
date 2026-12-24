import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { AgentCli } from '@/harness/agent-cli.js';
import { logger } from '@/lib/logger.js';
import type { TaskExecutionResult } from '@/transport/protocol.js';
import type { DispatchSelection } from '@/worker/eligibility-gate.js';

// The one DB collaborator, mocked at its module boundary (ai/TESTING.md). Everything
// else here is the policy that decides *whether* to record and when to warn.
const recordWorkerCliLoggedOut = vi.fn<
	(input: {
		workerId: string;
		cli: AgentCli;
		observedAt: Date;
		detail?: string;
		dispatchId?: string;
	}) => Promise<{ created: boolean }>
>(async () => ({ created: true }));
vi.mock('@/db/repositories/workerCliLoginRequiredRepository.js', async () => ({
	...(await vi.importActual<typeof import('@/db/repositories/workerCliLoginRequiredRepository.js')>(
		'@/db/repositories/workerCliLoginRequiredRepository.js',
	)),
	recordWorkerCliLoggedOut: (input: Parameters<typeof recordWorkerCliLoggedOut>[0]) =>
		recordWorkerCliLoggedOut(input),
}));

import { recordReportedCliLoggedOut } from '@/router/dispatcher.js';

const SELECTION: DispatchSelection = {
	workerId: 'w-1',
	workerName: 'mbp-2',
	ownerUserId: 'user-1',
	target: { cli: 'claude' },
	targetIndex: 0,
	cli: 'claude',
	skippedClis: [],
};

const DISPATCH = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const NOW = new Date('2026-12-24T12:00:00Z');
const AUTH_ERROR = 'Implementation agent (claude) exited with code 1 (authentication failed)';

function frame(overrides: Partial<TaskExecutionResult>): TaskExecutionResult {
	return {
		type: 'task-execution-result',
		dispatchId: DISPATCH,
		status: 'failed',
		phase: 'implementation',
		taskId: '1500',
		...overrides,
	} as TaskExecutionResult;
}

const LOGIN_WARNING =
	'Agent CLI on a worker requires a login — taking it out of rotation for that CLI';

describe('recordReportedCliLoggedOut (issue #1500)', () => {
	let warn: ReturnType<typeof vi.spyOn>;

	beforeEach(() => {
		vi.useFakeTimers();
		vi.setSystemTime(NOW);
		recordWorkerCliLoggedOut.mockClear();
		recordWorkerCliLoggedOut.mockResolvedValue({ created: true });
		warn = vi.spyOn(logger, 'warn');
	});

	afterEach(() => {
		warn.mockRestore();
		vi.useRealTimers();
	});

	it('records the selection’s (worker, CLI) for a structural auth frame and warns once', async () => {
		await recordReportedCliLoggedOut(frame({ failureKind: 'auth', error: AUTH_ERROR }), SELECTION);

		expect(recordWorkerCliLoggedOut).toHaveBeenCalledWith({
			workerId: 'w-1',
			cli: 'claude',
			observedAt: NOW,
			detail: AUTH_ERROR,
			dispatchId: DISPATCH,
		});
		const warnings = warn.mock.calls.filter(([message]) => message === LOGIN_WARNING);
		expect(warnings).toHaveLength(1);
		expect(warnings[0]?.[1]).toMatchObject({ worker: 'mbp-2', workerId: 'w-1', cli: 'claude' });
	});

	// Issue #1502: the worker now defers an auth failure, so the frame it sends is
	// `deferred` with the headline as its `reason` — step 1 of the outage sequence.
	it('records the pair from the deferred auth frame a worker now sends', async () => {
		await recordReportedCliLoggedOut(
			frame({ status: 'deferred', failureKind: 'auth', reason: AUTH_ERROR, retryDelayMs: 300_000 }),
			SELECTION,
		);

		expect(recordWorkerCliLoggedOut).toHaveBeenCalledWith({
			workerId: 'w-1',
			cli: 'claude',
			observedAt: NOW,
			detail: AUTH_ERROR,
			dispatchId: DISPATCH,
		});
	});

	// One warn per outage: a refresh of a live record is not news.
	it('refreshes a live record without a second warn', async () => {
		recordWorkerCliLoggedOut.mockResolvedValue({ created: false });

		await recordReportedCliLoggedOut(frame({ failureKind: 'auth', error: AUTH_ERROR }), SELECTION);

		expect(recordWorkerCliLoggedOut).toHaveBeenCalledOnce();
		expect(warn.mock.calls.some(([message]) => message === LOGIN_WARNING)).toBe(false);
	});

	// Never the message text: an SCM/PM token failure can say the same words.
	it('records nothing for an "(authentication failed)" message with no failureKind', async () => {
		await recordReportedCliLoggedOut(frame({ error: AUTH_ERROR }), SELECTION);

		expect(recordWorkerCliLoggedOut).not.toHaveBeenCalled();
	});

	it('records nothing for a cancelled frame', async () => {
		await recordReportedCliLoggedOut(
			frame({ failureKind: 'auth', cancelled: true, error: AUTH_ERROR }),
			SELECTION,
		);

		expect(recordWorkerCliLoggedOut).not.toHaveBeenCalled();
	});

	it('records a deferred auth frame too', async () => {
		await recordReportedCliLoggedOut(
			frame({ status: 'deferred', failureKind: 'auth', reason: AUTH_ERROR }),
			SELECTION,
		);

		expect(recordWorkerCliLoggedOut).toHaveBeenCalledWith(
			expect.objectContaining({ workerId: 'w-1', cli: 'claude', detail: AUTH_ERROR }),
		);
	});

	// Bookkeeping must never fail a settle.
	it('swallows a failed write', async () => {
		recordWorkerCliLoggedOut.mockRejectedValue(new Error('db down'));

		await expect(
			recordReportedCliLoggedOut(frame({ failureKind: 'auth', error: AUTH_ERROR }), SELECTION),
		).resolves.toBeUndefined();
	});
});
